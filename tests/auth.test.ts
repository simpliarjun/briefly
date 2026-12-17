import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { createApp } from '../server/app.js'
import { loadEnv } from '../server/config/env.js'
import {
  createUser,
  deactivateUser,
  getAccountCounts,
  reactivateUser,
  resetUserPassword,
} from '../server/services/accounts.js'
import { sha256Hex } from '../server/utils/security.js'
import { createTestPool, resetTestDatabase, TEST_DATABASE_URL } from './helpers/db.js'

let pool: Pool

const testEnv = loadEnv({
  NODE_ENV: 'test',
  PORT: '3001',
  APP_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: TEST_DATABASE_URL,
  DB_SSL: 'false',
  GEMINI_API_KEY: '',
  GEMINI_MODEL: 'gemini-3.8-flash',
  GEMINI_EFFORT: 'medium',
  DAILY_GENERATION_LIMIT: '20',
})

beforeAll(async () => {
  pool = await createTestPool()
})

beforeEach(async () => {
  await resetTestDatabase(pool)
})

afterAll(async () => {
  if (pool) await pool.end()
})

describe('Account limits & DB invariants', () => {
  it('enforces max 6 active accounts and rejects the 7th atomically', async () => {
    for (let i = 1; i <= 6; i++) {
      const res = await createUser(pool, {
        email: `user${i}@example.com`,
        displayName: `User ${i}`,
      })
      expect(res.counts).toEqual({ active: i, maxActive: 6, lifetime: i, maxLifetime: 10 })
    }

    await expect(
      createUser(pool, { email: 'user7@example.com', displayName: 'User 7' }),
    ).rejects.toMatchObject({ code: 'MAX_ACTIVE_ACCOUNTS_REACHED' })

    expect(await getAccountCounts(pool)).toEqual({
      active: 6,
      maxActive: 6,
      lifetime: 6,
      maxLifetime: 10,
    })
  })

  it('prevents concurrent race past 6 active accounts', async () => {
    for (let i = 1; i <= 5; i++) {
      await createUser(pool, { email: `race${i}@example.com`, displayName: `Race ${i}` })
    }

    const results = await Promise.allSettled([
      createUser(pool, { email: 'race6a@example.com', displayName: 'Race 6A' }),
      createUser(pool, { email: 'race6b@example.com', displayName: 'Race 6B' }),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((await getAccountCounts(pool)).active).toBe(6)
  })

  it('enforces max 10 lifetime accounts even after deactivating earlier accounts', async () => {
    for (let i = 1; i <= 6; i++) {
      await createUser(pool, { email: `life${i}@example.com`, displayName: `Life ${i}` })
    }
    for (let i = 1; i <= 4; i++) {
      await deactivateUser(pool, `life${i}@example.com`)
    }
    expect(await getAccountCounts(pool)).toEqual({
      active: 2,
      maxActive: 6,
      lifetime: 6,
      maxLifetime: 10,
    })

    for (let i = 7; i <= 10; i++) {
      await createUser(pool, { email: `life${i}@example.com`, displayName: `Life ${i}` })
    }
    expect(await getAccountCounts(pool)).toEqual({
      active: 6,
      maxActive: 6,
      lifetime: 10,
      maxLifetime: 10,
    })

    await deactivateUser(pool, 'life5@example.com')
    await expect(
      createUser(pool, { email: 'life11@example.com', displayName: 'Life 11' }),
    ).rejects.toMatchObject({ code: 'MAX_LIFETIME_ACCOUNTS_REACHED' })
  })

  it('allows reactivating only when active < 6 without incrementing lifetime count', async () => {
    for (let i = 1; i <= 6; i++) {
      await createUser(pool, { email: `re${i}@example.com`, displayName: `Re ${i}` })
    }
    await deactivateUser(pool, 're1@example.com')
    await createUser(pool, { email: 're7@example.com', displayName: 'Re 7' })

    await expect(reactivateUser(pool, 're1@example.com')).rejects.toMatchObject({
      code: 'MAX_ACTIVE_ACCOUNTS_REACHED',
    })

    await deactivateUser(pool, 're2@example.com')
    const reactivated = await reactivateUser(pool, 're1@example.com')
    expect(reactivated.user.isActive).toBe(true)
    expect(reactivated.counts).toEqual({
      active: 6,
      maxActive: 6,
      lifetime: 7,
      maxLifetime: 10,
    })
  })

  it('blocks hard deletes on users via BEFORE DELETE trigger and enables RLS on all tables', async () => {
    await createUser(pool, { email: 'nodelete@example.com', displayName: 'No Delete' })
    await expect(pool.query('DELETE FROM users WHERE email = $1', ['nodelete@example.com'])).rejects.toThrow(
      /Hard delete on users is prohibited/,
    )

    const rls = await pool.query<{ relname: string; relrowsecurity: boolean }>(
      `SELECT relname, relrowsecurity FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'`,
    )
    expect(rls.rows.length).toBeGreaterThanOrEqual(7)
    for (const row of rls.rows) {
      expect(row.relrowsecurity).toBe(true)
    }

    const policies = await pool.query('SELECT policyname FROM pg_policies WHERE schemaname = $1', ['public'])
    expect(policies.rows).toHaveLength(0)
  })
})

describe('Auth HTTP endpoints, sessions, CSRF, lockout & forced password gate', () => {
  it('GET /api/health checks DB and GET /api/brand requires auth', async () => {
    const app = createApp({ pool, env: testEnv })
    const health = await request(app).get('/api/health')
    expect(health.status).toBe(200)
    expect(health.body).toEqual({ ok: true, db: 'ok' })

    const brand = await request(app).get('/api/brand')
    expect(brand.status).toBe(401)
    expect(brand.body.error.code).toBe('UNAUTHORIZED')
  })

  it('enforces forced password change gate, CSRF protection, and session hashing', async () => {
    const { tempPassword } = await createUser(pool, {
      email: 'alice@example.com',
      displayName: 'Alice',
    })
    const app = createApp({ pool, env: testEnv })

    // Missing CSRF header rejected
    const noCsrf = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .send({ email: 'alice@example.com', password: tempPassword })
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.error.code).toBe('CSRF_REJECTED')

    // Untrusted Origin rejected
    const badOrigin = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .set('X-Requested-With', 'fetch')
      .send({ email: 'alice@example.com', password: tempPassword })
    expect(badOrigin.status).toBe(403)

    // Login succeeds with temp password
    const login = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ email: 'alice@example.com', password: tempPassword })
    expect(login.status).toBe(200)
    expect(login.body.user.mustChangePassword).toBe(true)

    const setCookie = login.headers['set-cookie'] as string[] | undefined
    expect(setCookie?.[0]).toContain('HttpOnly')
    expect(setCookie?.[0]).toContain('SameSite=Lax')
    const rawCookie = setCookie![0].split(';')[0]
    const rawToken = rawCookie.split('=')[1]

    // DB stores SHA-256 hash, never raw token
    const dbSession = await pool.query<{ token_hash: string }>(
      'SELECT token_hash FROM sessions LIMIT 1',
    )
    expect(dbSession.rows[0].token_hash).toBe(sha256Hex(rawToken))
    expect(dbSession.rows[0].token_hash).not.toBe(rawToken)

    // Forced password change blocks /api/brand with 403
    const blocked = await request(app).get('/api/brand').set('Cookie', rawCookie)
    expect(blocked.status).toBe(403)
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED')

    // Rejects wrong current password or short password (<12)
    const shortPwd = await request(app)
      .post('/api/auth/change-password')
      .set('Cookie', rawCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ currentPassword: tempPassword, newPassword: 'short' })
    expect(shortPwd.status).toBe(400)

    const wrongCurrent = await request(app)
      .post('/api/auth/change-password')
      .set('Cookie', rawCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ currentPassword: 'WrongTempPassword123', newPassword: 'NewStrongPassword123!' })
    expect(wrongCurrent.status).toBe(401)

    // Valid password change unlocks non-auth routes
    const changed = await request(app)
      .post('/api/auth/change-password')
      .set('Cookie', rawCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ currentPassword: tempPassword, newPassword: 'NewStrongPassword123!' })
    expect(changed.status).toBe(200)

    const brand = await request(app).get('/api/brand').set('Cookie', rawCookie)
    expect(brand.status).toBe(200)
    expect(brand.body.sectors).toEqual(['Tech', 'Mobile', 'Lifestyle', 'Other'])
  })

  it('locks account after 5 consecutive failed logins and distinguishes deactivated accounts', async () => {
    const { tempPassword } = await createUser(pool, {
      email: 'bob@example.com',
      displayName: 'Bob',
    })
    const app = createApp({ pool, env: testEnv })

    for (let i = 0; i < 4; i++) {
      const fail = await request(app)
        .post('/api/auth/login')
        .set('Origin', 'http://localhost:5173')
        .set('X-Requested-With', 'fetch')
        .send({ email: 'bob@example.com', password: 'WrongPassword123' })
      expect(fail.status).toBe(401)
      expect(fail.body.error.code).toBe('INVALID_CREDENTIALS')
    }

    const fifth = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ email: 'bob@example.com', password: 'WrongPassword123' })
    expect(fifth.status).toBe(423)
    expect(fifth.body.error.code).toBe('ACCOUNT_LOCKED')
    expect(fifth.body.error.message).toMatch(/15|14/)

    // Even valid password fails while locked
    const duringLock = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ email: 'bob@example.com', password: tempPassword })
    expect(duringLock.status).toBe(423)
    expect(duringLock.body.error.code).toBe('ACCOUNT_LOCKED')

    // Deactivation returns 403 on login
    await deactivateUser(pool, 'bob@example.com')
    const deactivatedLogin = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ email: 'bob@example.com', password: tempPassword })
    expect(deactivatedLogin.status).toBe(403)
    expect(deactivatedLogin.body.error.code).toBe('ACCOUNT_DEACTIVATED')
  })

  it('immediately invalidates active sessions on deactivation or admin password reset', async () => {
    const { tempPassword } = await createUser(pool, {
      email: 'carol@example.com',
      displayName: 'Carol',
    })
    const app = createApp({ pool, env: testEnv })

    const login1 = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ email: 'carol@example.com', password: tempPassword })
    const cookie1 = (login1.headers['set-cookie'] as string[])[0].split(';')[0]

    expect((await request(app).get('/api/auth/me').set('Cookie', cookie1)).status).toBe(200)

    const reset = await resetUserPassword(pool, 'carol@example.com')
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie1)).status).toBe(401)

    // Login again with new temp password, then deactivate
    const login2 = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ email: 'carol@example.com', password: reset.tempPassword })
    const cookie2 = (login2.headers['set-cookie'] as string[])[0].split(';')[0]
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie2)).status).toBe(200)

    await deactivateUser(pool, 'carol@example.com')
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie2)).status).toBe(401)
  })

  it('rate-limits repeated login attempts per IP', async () => {
    const app = createApp({ pool, env: testEnv })
    let saw429 = false
    for (let i = 0; i < 25; i++) {
      const res = await request(app)
        .post('/api/auth/login')
        .set('Origin', 'http://localhost:5173')
        .set('X-Requested-With', 'fetch')
        .send({ email: `nobody${i}@example.com`, password: 'SomePassword123' })
      if (res.status === 429) {
        saw429 = true
        expect(res.body.error.code).toBe('RATE_LIMITED')
        break
      }
    }
    expect(saw429).toBe(true)
  })

  it('clears session cookie with matching Secure/SameSite flags in production and revokes other sessions on password change', async () => {
    const { tempPassword } = await createUser(pool, {
      email: 'dave@example.com',
      displayName: 'Dave',
    })
    const prodEnv = loadEnv({
      NODE_ENV: 'production',
      PORT: '3001',
      APP_ORIGIN: 'https://briefly.example.com',
      DATABASE_URL: TEST_DATABASE_URL,
      DB_SSL: 'false',
      GEMINI_API_KEY: '',
      GEMINI_MODEL: 'gemini-3.8-flash',
      GEMINI_EFFORT: 'medium',
      DAILY_GENERATION_LIMIT: '20',
      SESSION_SECRET: '0123456789abcdef0123456789abcdef',
      CRON_SECRET: 'abcdef0123456789abcdef0123456789',
    })
    const prodApp = createApp({ pool, env: prodEnv })

    const login1 = await request(prodApp)
      .post('/api/auth/login')
      .set('Origin', 'https://briefly.example.com')
      .set('X-Requested-With', 'fetch')
      .send({ email: 'dave@example.com', password: tempPassword })
    const login2 = await request(prodApp)
      .post('/api/auth/login')
      .set('Origin', 'https://briefly.example.com')
      .set('X-Requested-With', 'fetch')
      .send({ email: 'dave@example.com', password: tempPassword })

    const cookie1 = (login1.headers['set-cookie'] as string[])[0].split(';')[0]
    const cookie2 = (login2.headers['set-cookie'] as string[])[0].split(';')[0]

    // Changing password keeps current session alive and invalidates other active sessions
    const changed = await request(prodApp)
      .post('/api/auth/change-password')
      .set('Cookie', cookie1)
      .set('Origin', 'https://briefly.example.com')
      .set('X-Requested-With', 'fetch')
      .send({ currentPassword: tempPassword, newPassword: 'DaveNewPassword123!' })
    expect(changed.status).toBe(200)
    expect((await request(prodApp).get('/api/auth/me').set('Cookie', cookie1)).status).toBe(200)
    expect((await request(prodApp).get('/api/auth/me').set('Cookie', cookie2)).status).toBe(401)

    // Logout clears session cookie with matching Secure, HttpOnly, and SameSite=Lax flags
    const logoutRes = await request(prodApp)
      .post('/api/auth/logout')
      .set('Cookie', cookie1)
      .set('Origin', 'https://briefly.example.com')
      .set('X-Requested-With', 'fetch')
    expect(logoutRes.status).toBe(204)
    const setCookieHeader = (logoutRes.headers['set-cookie'] as string[]).join(';')
    expect(setCookieHeader).toContain('HttpOnly')
    expect(setCookieHeader).toContain('Secure')
    expect(setCookieHeader).toContain('SameSite=Lax')
  })
})
