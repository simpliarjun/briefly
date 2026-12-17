import fs from 'node:fs'
import path from 'node:path'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { createApp } from '../server/app.js'
import { loadEnv } from '../server/config/env.js'
import { createPool } from '../server/db/pool.js'
import { createUser } from '../server/services/accounts.js'
import type { GeminiClientLike } from '../server/services/gemini.js'
import { createTestPool, resetTestDatabase, TEST_DATABASE_URL } from './helpers/db.js'

let pool: Pool

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])

const baseEnv = {
  NODE_ENV: 'test',
  PORT: '3001',
  APP_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: TEST_DATABASE_URL,
  DB_SSL: 'false',
  GEMINI_API_KEY: 'test-free-key',
  GEMINI_MODEL: 'gemini-3.5-flash-lite',
  GEMINI_FALLBACK_MODEL: 'gemini-3.8-flash',
  GEMINI_FREE_TIER_MODE: 'true',
  GEMINI_GROUNDING_MODE: 'auto',
  GEMINI_EFFORT: 'low',
  GEMINI_MAX_OUTPUT_TOKENS: '2048',
  DAILY_GENERATION_LIMIT: '10',
  GLOBAL_DAILY_GENERATION_LIMIT: '40',
  GLOBAL_RPM_LIMIT: '10',
  MAX_SINGLE_FILE_MB: '4',
  MAX_UPLOAD_TOTAL_MB: '4',
  CRON_SECRET: 'test-cron-secret-value-1234',
}

async function createAuthedUser(email: string, name = 'Free Tester') {
  const { tempPassword, user } = await createUser(pool, { email, displayName: name })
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

describe('Free Tier Guardrails, Grounding Fallback & Vercel Stateless Readiness', () => {
  it('protects GET /api/cron/maintenance with CRON_SECRET and purges expired rows + Gemini files', async () => {
    const alice = await createAuthedUser('cron@example.com')
    const deleteSpy = vi.fn(async () => ({}))
    const fakeGemini: GeminiClientLike = {
      models: { generateContent: vi.fn(async () => ({ text: '{}', candidates: [] })) },
      files: {
        upload: vi.fn(async () => ({ name: 'files/x', uri: 'https://example.com/files/x', mimeType: 'image/png' })),
        delete: deleteSpy,
      },
    }

    const env = loadEnv(baseEnv)
    const app = createApp({ pool, env, geminiClient: fakeGemini })

    const unauth = await request(app).get('/api/cron/maintenance')
    expect(unauth.status).toBe(401)

    const wrong = await request(app)
      .get('/api/cron/maintenance')
      .set('Authorization', 'Bearer wrong-secret')
    expect(wrong.status).toBe(401)

    // Seed expired session, expired 2y summary, and expired ephemeral Gemini file
    await pool.query(
      `INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, 'expired_hash', NOW() - INTERVAL '1 hour')`,
      [alice.user.id],
    )
    await pool.query(
      `INSERT INTO summaries (user_id, category, title, description, prompt, lede, short_version, why_it_matters, expires_at)
       VALUES ($1, 'General', 'Old', 'Old', 'Prompt', 'Lede', 'Short', 'Why', NOW() - INTERVAL '1 day')`,
      [alice.user.id],
    )
    await pool.query(
      `INSERT INTO ephemeral_gemini_files (user_id, session_id, gemini_file_name, expires_at)
       VALUES ($1, gen_random_uuid(), 'files/expired-temp-1', NOW() - INTERVAL '5 minutes')`,
      [alice.user.id],
    )

    const ok = await request(app)
      .get('/api/cron/maintenance')
      .set('Authorization', `Bearer ${baseEnv.CRON_SECRET}`)
    expect(ok.status).toBe(200)
    expect(ok.body.ok).toBe(true)
    expect(ok.body.userCount).toBe(1)
    expect(ok.body.purged.sessionsDeleted).toBeGreaterThanOrEqual(1)
    expect(ok.body.purged.expiredSummariesDeleted).toBeGreaterThanOrEqual(1)
    expect(ok.body.ephemeralFilesCleaned).toBe(1)
    expect(deleteSpy).toHaveBeenCalledWith({ name: 'files/expired-temp-1' })

    const remainingFiles = await pool.query('SELECT count(*)::int AS c FROM ephemeral_gemini_files')
    expect(remainingFiles.rows[0].c).toBe(0)
  })

  it('falls back gracefully without googleSearch on 429 in GEMINI_GROUNDING_MODE=auto and returns notice without fabricating sources', async () => {
    const alice = await createAuthedUser('fallback@example.com')
    const calls: Array<{ model: string; hasSearch: boolean }> = []
    const env = loadEnv(baseEnv)

    const fakeGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async (params) => {
          const tools = (params.config?.tools as Array<Record<string, unknown>> | undefined) ?? []
          const hasSearch = tools.some((t) => 'googleSearch' in t)
          calls.push({ model: params.model, hasSearch })
          if (hasSearch) {
            const err = new Error('429 RESOURCE_EXHAUSTED quota for googleSearch') as Error & { status?: number }
            err.status = 429
            throw err
          }
          return {
            text: JSON.stringify({
              title: 'Fallback Briefing',
              lede: 'Prepared from prompt and notes.',
              shortVersion:
                'Market briefings generated from user-supplied notes highlight stable smartphone component pricing through the current fiscal quarter despite tighter live web search quotas. Industry analysts noted balanced memory inventories, steady organic light-emitting diode display panel lead times, and continued manufacturer focus on mid-tier 5G battery capacity upgrades across Indian retail channels, while awaiting fuller shipment confirmations in upcoming quarterly financial results.',
              keyPoints: [{ lead: 'Context used.', body: 'Focused on your inputs.' }],
              whyItMatters: 'Honest grounding-free fallback.',
              dateRangeUsed: '7 days',
              readTime: '1 min read',
              noRecentNews: false,
            }),
            candidates: [],
          }
        }),
      },
    }

    const app = createApp({ pool, env, geminiClient: fakeGemini })
    const cookie = await loginAs(app, 'fallback@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'Brand', prompt: 'Summarize latest brand mentions' })

    expect(res.status).toBe(200)
    expect(calls).toEqual([
      { model: 'gemini-3.5-flash-lite', hasSearch: true },
      { model: 'gemini-3.5-flash-lite', hasSearch: false },
    ])
    expect(res.body.result.sources).toEqual([])
    expect(res.body.result.noReliableSources).toBe(false)
    expect(res.body.result.groundingNotice).toContain('Live web search is unavailable')
  })

  it('bounds retries on upstream 429 and returns 429 JSON with Retry-After without fabricating sources', async () => {
    const alice = await createAuthedUser('ratelimit429@example.com')
    let callCount = 0
    const env = loadEnv({ ...baseEnv, GEMINI_GROUNDING_MODE: 'required', GEMINI_FALLBACK_MODEL: '' })

    const always429: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async () => {
          callCount++
          const err = new Error('429 RESOURCE_EXHAUSTED') as Error & { status?: number }
          err.status = 429
          throw err
        }),
      },
    }

    const app = createApp({ pool, env, geminiClient: always429 })
    const cookie = await loginAs(app, 'ratelimit429@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'General', prompt: 'Top stories' })

    expect(res.status).toBe(429)
    expect(callCount).toBe(1)
    expect(res.headers['retry-after']).toBeDefined()
    expect(res.body.error.code).toBe('UPSTREAM_RATE_LIMIT')
  })

  it('enforces global daily cap and global RPM cap atomically in Postgres across users', async () => {
    const alice = await createAuthedUser('global1@example.com')
    const bob = await createAuthedUser('global2@example.com')
    const env = loadEnv({
      ...baseEnv,
      GEMINI_GROUNDING_MODE: 'required',
      DAILY_GENERATION_LIMIT: '10',
      GLOBAL_DAILY_GENERATION_LIMIT: '2',
      GLOBAL_RPM_LIMIT: '2',
    })

    const okGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async () => ({
          text: JSON.stringify({
            title: 'Title',
            lede: 'Lede',
            shortVersion: 'Short',
            keyPoints: [],
            whyItMatters: 'Why',
            dateRangeUsed: '7 days',
            readTime: '1 min read',
            noRecentNews: false,
          }),
          candidates: [{ groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com', title: 'Ex' } }] } }],
        })),
      },
    }

    const app = createApp({ pool, env, geminiClient: okGemini })
    const cAlice = await loginAs(app, 'global1@example.com', alice.password)
    const cBob = await loginAs(app, 'global2@example.com', bob.password)

    const r1 = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cAlice)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'General', prompt: 'One' })
    expect(r1.status).toBe(200)

    const r2 = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cBob)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'General', prompt: 'Two' })
    expect(r2.status).toBe(200)

    // 3rd call hits global daily / RPM limit
    const r3 = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cBob)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'General', prompt: 'Three' })
    expect(r3.status).toBe(429)
    expect(r3.headers['retry-after']).toBeDefined()
  })

  it('rejects single or combined uploads over MAX_UPLOAD_TOTAL_MB with clean 413 JSON error', async () => {
    const alice = await createAuthedUser('limit413@example.com')
    const env = loadEnv({ ...baseEnv, MAX_SINGLE_FILE_MB: '4', MAX_UPLOAD_TOTAL_MB: '4' })
    const fakeGemini: GeminiClientLike = {
      models: { generateContent: vi.fn(async () => ({ text: '{}', candidates: [] })) },
      files: {
        upload: vi.fn(async () => ({ name: 'files/1', uri: 'https://example.com/1', mimeType: 'image/png' })),
        delete: vi.fn(async () => ({})),
      },
    }

    const app = createApp({ pool, env, geminiClient: fakeGemini })
    const cookie = await loginAs(app, 'limit413@example.com', alice.password)

    // Combined 2 x 2.5MB = 5MB > 4MB total cap
    const chunk25 = Buffer.concat([PNG_BYTES, Buffer.alloc(Math.floor(2.5 * 1024 * 1024))])
    const totalOver = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field('payload', JSON.stringify({ category: 'General', prompt: 'Analyze images' }))
      .attach('files', chunk25, { filename: 'one.png', contentType: 'image/png' })
      .attach('files', chunk25, { filename: 'two.png', contentType: 'image/png' })

    expect(totalOver.status).toBe(413)
    expect(totalOver.body.error.code).toBe('PAYLOAD_TOO_LARGE')
  })

  it('supports stateless follow-ups and ephemeral file deletion across separate server instances (no RAM state)', async () => {
    const alice = await createAuthedUser('stateless@example.com')
    const deleteSpy = vi.fn(async () => ({}))
    const env = loadEnv({ ...baseEnv, GEMINI_GROUNDING_MODE: 'off' })

    const fakeGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async () => ({
          text: JSON.stringify({
            title: 'Stateless File Analysis',
            lede: 'Lede',
            shortVersion: 'Summary',
            keyPoints: [],
            whyItMatters: 'Why',
            dateRangeUsed: '7 days',
            readTime: '1 min read',
            noRecentNews: false,
          }),
          candidates: [],
        })),
      },
      files: {
        upload: vi.fn(async () => ({ name: 'files/serverless-99', uri: 'https://example.com/99', mimeType: 'image/png' })),
        delete: deleteSpy,
      },
    }

    // Instance 1 handles generate
    const app1 = createApp({ pool, env, geminiClient: fakeGemini })
    const cookie = await loginAs(app1, 'stateless@example.com', alice.password)
    const gen = await request(app1)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field('payload', JSON.stringify({ category: 'General', prompt: 'Summarize PNG' }))
      .attach('files', PNG_BYTES, { filename: 'shot.png', contentType: 'image/png' })
    expect(gen.status).toBe(200)
    const sessionId = gen.body.generationSessionId

    // Instance 2 (fresh Express app, empty RAM) handles follow-up + logout cleanup
    const app2 = createApp({ pool, env, geminiClient: fakeGemini })
    const fu = await request(app2)
      .post('/api/summaries/follow-up')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ generationSessionId: sessionId, followUpPrompt: 'Refine details' })
    expect(fu.status).toBe(200)

    const out = await request(app2)
      .post('/api/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
    expect(out.status).toBe(204)
    expect(deleteSpy).toHaveBeenCalledWith({ name: 'files/serverless-99' })
  })

  it('configures Vercel Hobby maxDuration=300, daily maintenance cron, and serverless max:1 pool sizing', async () => {
    const vercelCfg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8'),
    ) as {
      functions?: Record<string, { maxDuration?: number }>
      crons?: Array<{ path: string; schedule: string }>
    }

    expect(vercelCfg.functions?.['api/index.ts']?.maxDuration).toBe(300)
    expect(vercelCfg.crons).toEqual([{ path: '/api/cron/maintenance', schedule: '0 3 * * *' }])

    const serverlessPool = createPool(
      'postgres://user:pass@aws-0.pooler.supabase.com:6543/postgres?sslmode=require',
      true,
      true,
    )
    expect(serverlessPool.options.max).toBe(1)
    expect(serverlessPool.options.connectionString).not.toContain('sslmode=require')
    expect(serverlessPool.options.ssl).toEqual({ rejectUnauthorized: false })
    await serverlessPool.end()
  })
})
