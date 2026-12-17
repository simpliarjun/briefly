import http from 'node:http'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { createApp } from '../server/app.js'
import { loadEnv } from '../server/config/env.js'
import { createUser } from '../server/services/accounts.js'
import { detectVerifiedFileType } from '../server/services/attachments.js'
import { ActiveSessionRegistry, type GeminiClientLike } from '../server/services/gemini.js'
import { createTestPool, resetTestDatabase, TEST_DATABASE_URL } from './helpers/db.js'

let pool: Pool

const testEnv = loadEnv({
  NODE_ENV: 'test',
  PORT: '3001',
  APP_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: TEST_DATABASE_URL,
  DB_SSL: 'false',
  GEMINI_API_KEY: 'test-key',
  GEMINI_MODEL: 'gemini-3.5-flash-lite',
  GEMINI_EFFORT: 'low',
  ENABLE_GOOGLE_SEARCH: 'false',
  DAILY_GENERATION_LIMIT: '10',
  GLOBAL_RPM_LIMIT: '100',
})

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n')
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const WEBP_BYTES = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1')
const FAKE_HTML_BYTES = Buffer.from('<html><script>alert(1)</script></html>')

async function createAuthedUser(email: string) {
  const { tempPassword, user } = await createUser(pool, { email, displayName: 'Attach User' })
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

describe('Magic-byte file validation', () => {
  it('accepts valid PDF, JPEG, PNG, and WebP signatures and rejects spoofed bytes', () => {
    expect(detectVerifiedFileType(PDF_BYTES)).toBe('application/pdf')
    expect(detectVerifiedFileType(JPG_BYTES)).toBe('image/jpeg')
    expect(detectVerifiedFileType(PNG_BYTES)).toBe('image/png')
    expect(detectVerifiedFileType(WEBP_BYTES)).toBe('image/webp')

    expect(() => detectVerifiedFileType(FAKE_HTML_BYTES)).toThrow(/Unsupported file format/i)
    expect(() => detectVerifiedFileType(Buffer.alloc(0))).toThrow(/empty/i)
  })
})

describe('Attachments upload, SSRF URL block & Gemini Files lifecycle', () => {
  it('rejects spoofed extension, >5 attachments, >10MB file, and SSRF URLs', async () => {
    const alice = await createAuthedUser('attach1@example.com')
    const deleteSpy = vi.fn(async () => ({}))
    const fakeGemini: GeminiClientLike = {
      models: { generateContent: vi.fn(async () => ({ text: '{}', candidates: [] })) },
      files: {
        upload: vi.fn(async () => ({
          name: 'files/abc123',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
          mimeType: 'application/pdf',
        })),
        delete: deleteSpy,
      },
    }
    const app = createApp({ pool, env: testEnv, geminiClient: fakeGemini })
    const cookie = await loginAs(app, 'attach1@example.com', alice.password)

    // Spoofed PDF containing HTML
    const spoofed = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field('payload', JSON.stringify({ category: 'General', prompt: 'Summarize' }))
      .attach('files', FAKE_HTML_BYTES, { filename: 'evil.pdf', contentType: 'application/pdf' })
    expect(spoofed.status).toBe(400)
    expect(spoofed.body.error.code).toBe('INVALID_FILE_TYPE')

    // SSRF loopback URL rejected
    const ssrf = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        category: 'General',
        prompt: 'Check metadata',
        links: ['http://169.254.169.254/latest/meta-data/'],
      })
    expect(ssrf.status).toBe(400)
    expect(ssrf.body.error.code).toBe('INVALID_URL')

    // >5 combined attachments rejected
    const tooMany = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field(
        'payload',
        JSON.stringify({
          category: 'General',
          prompt: 'Too many',
          links: ['https://example.com/1', 'https://example.com/2', 'https://example.com/3'],
        }),
      )
      .attach('files', PNG_BYTES, { filename: 'a.png', contentType: 'image/png' })
      .attach('files', JPG_BYTES, { filename: 'b.jpg', contentType: 'image/jpeg' })
      .attach('files', WEBP_BYTES, { filename: 'c.webp', contentType: 'image/webp' })
    expect(tooMany.status).toBe(400)

    // >10MB file rejected by multer
    const oversized = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field('payload', JSON.stringify({ category: 'General', prompt: 'Big file' }))
      .attach('files', Buffer.concat([PDF_BYTES, Buffer.alloc(10 * 1024 * 1024 + 64)]), {
        filename: 'huge.pdf',
        contentType: 'application/pdf',
      })
    expect(oversized.status).toBe(413)
  })

  it('keeps Gemini files alive for follow-up and deletes them on reset, logout, abort, and TTL sweep', async () => {
    const alice = await createAuthedUser('attach2@example.com')
    let fileIdx = 0
    const uploadedNames: string[] = []
    const deletedNames: string[] = []
    const fakeGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async () => ({
          text: JSON.stringify({
            title: 'PDF Analysis',
            lede: 'Lede',
            shortVersion: 'Summary of uploaded PDF.',
            keyPoints: [{ lead: 'Fact.', body: 'From PDF.' }],
            whyItMatters: 'Relevant.',
            dateRangeUsed: '7 days',
            readTime: '2 min read',
            noRecentNews: false,
          }),
          candidates: [],
        })),
      },
      files: {
        upload: vi.fn(async () => {
          const name = `files/file-${++fileIdx}`
          uploadedNames.push(name)
          return {
            name,
            uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
            mimeType: 'application/pdf',
          }
        }),
        delete: vi.fn(async ({ name }) => {
          deletedNames.push(name)
          return {}
        }),
      },
    }

    const registry = new ActiveSessionRegistry()
    const app = createApp({ pool, env: testEnv, geminiClient: fakeGemini, sessionRegistry: registry })
    const cookie = await loginAs(app, 'attach2@example.com', alice.password)

    // 1) Upload PDF -> kept alive for follow-up -> deleted on session/reset
    const gen = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field('payload', JSON.stringify({ category: 'Industry', prompt: 'Summarize report' }))
      .attach('files', PDF_BYTES, { filename: 'report.pdf', contentType: 'application/pdf' })
    expect(gen.status).toBe(200)
    expect(uploadedNames).toEqual(['files/file-1'])
    expect(deletedNames).toEqual([])

    const fu = await request(app)
      .post('/api/summaries/follow-up')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ generationSessionId: gen.body.generationSessionId, followUpPrompt: 'Expand point 1' })
    expect(fu.status).toBe(200)
    expect(deletedNames).toEqual([])

    await request(app)
      .post('/api/summaries/session/reset')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ generationSessionId: gen.body.generationSessionId })
    expect(deletedNames).toEqual(['files/file-1'])

    // 2) Upload PNG -> deleted immediately on logout
    const gen2 = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field('payload', JSON.stringify({ category: 'Brand', prompt: 'Inspect chart' }))
      .attach('files', PNG_BYTES, { filename: 'chart.png', contentType: 'image/png' })
    expect(gen2.status).toBe(200)
    expect(uploadedNames).toEqual(['files/file-1', 'files/file-2'])

    await request(app)
      .post('/api/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
    expect(deletedNames).toEqual(['files/file-1', 'files/file-2'])

    // 3) TTL sweep deletes expired session files
    const cookie2 = await loginAs(app, 'attach2@example.com', alice.password)
    const gen3 = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie2)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field('payload', JSON.stringify({ category: 'General', prompt: 'Sweep test' }))
      .attach('files', JPG_BYTES, { filename: 'photo.jpg', contentType: 'image/jpeg' })
    expect(gen3.status).toBe(200)
    const sessionObj = registry.get(gen3.body.generationSessionId, alice.user.id)!
    sessionObj.lastAccessedAt = Date.now() - 61 * 60 * 1000
    await registry.sweepExpired((name) => fakeGemini.files!.delete({ name }).then(() => undefined))
    expect(deletedNames).toContain('files/file-3')

    // 4) Client abort during generation cleans up newly uploaded file immediately
    let resolveStarted!: () => void
    const started = new Promise<void>((r) => {
      resolveStarted = r
    })
    const slowGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(
          ({ config }) =>
            new Promise((_, reject) => {
              resolveStarted()
              config?.abortSignal?.addEventListener('abort', () => {
                const e = new Error('Aborted')
                e.name = 'AbortError'
                reject(e)
              })
            }),
        ),
      },
      files: fakeGemini.files,
    }
    const appAbort = createApp({ pool, env: testEnv, geminiClient: slowGemini, sessionRegistry: registry })
    const server = http.createServer(appAbort)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    try {
      const form = new FormData()
      form.append('payload', JSON.stringify({ category: 'General', prompt: 'Abort upload' }))
      form.append('files', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'abort.pdf')

      const ctrl = new AbortController()
      const p = fetch(`http://127.0.0.1:${addr.port}/api/summaries/generate`, {
        method: 'POST',
        headers: {
          Cookie: cookie2,
          Origin: 'http://localhost:5173',
          'X-Requested-With': 'fetch',
        },
        body: form,
        signal: ctrl.signal,
      }).catch(() => null)

      await started
      ctrl.abort()
      await p
      await new Promise((r) => setTimeout(r, 60))
      expect(deletedNames).toContain('files/file-4')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
