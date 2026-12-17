import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { createApp } from '../server/app.js'
import { loadEnv } from '../server/config/env.js'
import { createUser } from '../server/services/accounts.js'
import { createTestPool, resetTestDatabase, TEST_DATABASE_URL } from './helpers/db.js'

let pool: Pool

const testEnv = loadEnv({
  NODE_ENV: 'test',
  PORT: '3001',
  APP_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: TEST_DATABASE_URL,
  DB_SSL: 'false',
  GEMINI_API_KEY: '',
  GEMINI_MODEL: 'gemini-3.5-flash-lite',
  GEMINI_EFFORT: 'low',
  ENABLE_GOOGLE_SEARCH: 'false',
  DAILY_GENERATION_LIMIT: '20',
})

async function createAuthedUser(email: string, displayName: string) {
  const { tempPassword, user } = await createUser(pool, { email, displayName })
  await pool.query('UPDATE users SET must_change_password = FALSE WHERE id = $1', [user.id])
  return { user, password: tempPassword }
}

async function loginAs(app: ReturnType<typeof createApp>, email: string, password: string) {
  const res = await request(app)
    .post('/api/auth/login')
    .set('Origin', 'http://localhost:5173')
    .set('X-Requested-With', 'fetch')
    .send({ email, password })
  return (res.headers['set-cookie'] as string[])[0].split(';')[0]
}

beforeAll(async () => {
  pool = await createTestPool()
})

beforeEach(async () => {
  await resetTestDatabase(pool)
})

afterAll(async () => {
  if (pool) await pool.end()
})

describe('Notes CRUD, limits & cross-user isolation', () => {
  it('creates, updates, enforces 1000-char max, isolates per user, and deletes notes', async () => {
    const alice = await createAuthedUser('notes_a@example.com', 'Alice')
    const bob = await createAuthedUser('notes_b@example.com', 'Bob')
    const app = createApp({ pool, env: testEnv })

    const aliceCookie = await loginAs(app, 'notes_a@example.com', alice.password)
    const bobCookie = await loginAs(app, 'notes_b@example.com', bob.password)

    // >1000 chars rejected
    const tooLong = await request(app)
      .post('/api/notes')
      .set('Cookie', aliceCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'Brand', title: 'Long', text: 'x'.repeat(1001) })
    expect(tooLong.status).toBe(400)

    const created = await request(app)
      .post('/api/notes')
      .set('Cookie', aliceCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'Brand', title: 'Q4 Launch', text: 'Focus on battery efficiency.' })
    expect(created.status).toBe(201)
    const noteId = created.body.note.id

    // Bob cannot see, edit, or delete Alice's note
    const bobList = await request(app).get('/api/notes').set('Cookie', bobCookie)
    expect(bobList.body.notes).toEqual([])

    const bobPatch = await request(app)
      .patch(`/api/notes/${noteId}`)
      .set('Cookie', bobCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ title: 'Hijacked' })
    expect(bobPatch.status).toBe(404)

    const bobDel = await request(app)
      .delete(`/api/notes/${noteId}`)
      .set('Cookie', bobCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
    expect(bobDel.status).toBe(404)

    // Alice updates & deletes
    const patched = await request(app)
      .patch(`/api/notes/${noteId}`)
      .set('Cookie', aliceCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ title: 'Q4 Launch Updated', text: 'Focus on privacy and speed.' })
    expect(patched.status).toBe(200)
    expect(patched.body.note.title).toBe('Q4 Launch Updated')

    const del = await request(app)
      .delete(`/api/notes/${noteId}`)
      .set('Cookie', aliceCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
    expect(del.status).toBe(204)

    const aliceAfter = await request(app).get('/api/notes').set('Cookie', aliceCookie)
    expect(aliceAfter.body.notes).toEqual([])
  })
})

describe('Profile preferences & theme persistence', () => {
  it('persists preferences and theme in Postgres across sessions', async () => {
    const alice = await createAuthedUser('prefs@example.com', 'Prefs User')
    const app = createApp({ pool, env: testEnv })
    const cookie = await loginAs(app, 'prefs@example.com', alice.password)

    const prefRes = await request(app)
      .patch('/api/profile/preferences')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        length: 'Detailed',
        format: 'Paragraphs',
        tone: 'Professional',
        language: 'Spanish',
        extra: 'Include regulatory impact.',
      })
    expect(prefRes.status).toBe(200)
    expect(prefRes.body.preferences.length).toBe('Detailed')

    const themeRes = await request(app)
      .patch('/api/profile/theme')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ theme: 'dark' })
    expect(themeRes.status).toBe(200)
    expect(themeRes.body.theme).toBe('dark')

    const me = await request(app).get('/api/auth/me').set('Cookie', cookie)
    expect(me.body.user.theme).toBe('dark')
    expect(me.body.user.preferences.language).toBe('Spanish')
  })
})
