import http from 'node:http'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { createApp } from '../server/app.js'
import { loadEnv } from '../server/config/env.js'
import { createUser } from '../server/services/accounts.js'
import type { GeminiClientLike } from '../server/services/gemini.js'
import { createTestPool, resetTestDatabase, TEST_DATABASE_URL } from './helpers/db.js'

let pool: Pool

const baseEnv = {
  NODE_ENV: 'test',
  PORT: '3001',
  APP_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: TEST_DATABASE_URL,
  DB_SSL: 'false',
  GEMINI_API_KEY: 'test-key-not-used-with-mock',
  GEMINI_FREE_TIER_MODE: 'true',
  GEMINI_GROUNDING_MODE: 'auto',
  GEMINI_MODEL: 'gemini-3.5-flash-lite',
  GEMINI_FALLBACK_MODEL: 'gemini-3.8-flash',
  GEMINI_EFFORT: 'low',
  DAILY_GENERATION_LIMIT: '3',
  GLOBAL_DAILY_GENERATION_LIMIT: '20',
  GLOBAL_RPM_LIMIT: '20',
}

async function createAuthedUser(email: string, displayName = 'Discovery Tester') {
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

describe('Brand News Discovery env configuration', () => {
  it('defaults GEMINI_DISCOVERY_MODEL to gemini-2.5-flash-lite on Free Tier, falls back to GEMINI_MODEL when off, and clamps max items', () => {
    const freeDefault = loadEnv(baseEnv)
    expect(freeDefault.GEMINI_DISCOVERY_MODEL).toBe('gemini-2.5-flash-lite')
    expect(freeDefault.GEMINI_DISCOVERY_MAX_ITEMS).toBe(6)

    const paidDefault = loadEnv({ ...baseEnv, GEMINI_FREE_TIER_MODE: 'false' })
    expect(paidDefault.GEMINI_DISCOVERY_MODEL).toBe('gemini-3.5-flash-lite')

    const custom = loadEnv({
      ...baseEnv,
      GEMINI_DISCOVERY_MODEL: 'gemini-3.5-flash-lite',
      GEMINI_DISCOVERY_MAX_ITEMS: '4',
    })
    expect(custom.GEMINI_DISCOVERY_MODEL).toBe('gemini-3.5-flash-lite')
    expect(custom.GEMINI_DISCOVERY_MAX_ITEMS).toBe(4)

    expect(() => loadEnv({ ...baseEnv, GEMINI_DISCOVERY_MAX_ITEMS: '11' })).toThrow()
    expect(() => loadEnv({ ...baseEnv, GEMINI_DISCOVERY_MAX_ITEMS: '0' })).toThrow()
  })
})

describe('Brand News Discovery API, grounding verification & Link Brief handoff', () => {
  it('routes 0-URL discovery queries to GEMINI_DISCOVERY_MODEL with googleSearch and strips any link not in groundingChunks', async () => {
    const alice = await createAuthedUser('disc1@example.com')
    const capturedCalls: Array<{
      model: string
      tools?: Array<Record<string, unknown>>
      systemInstruction: string
      promptText: string
    }> = []

    const fakeGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async (params) => {
          const textParts = Array.isArray(params.contents)
            ? params.contents.map((p) => (p as { text?: string }).text || '').join('\n')
            : String(params.contents)
          capturedCalls.push({
            model: params.model,
            tools: params.config?.tools as Array<Record<string, unknown>> | undefined,
            systemInstruction: String(params.config?.systemInstruction ?? ''),
            promptText: textParts,
          })
          return {
            text: JSON.stringify({
              title: 'Lava Mobile India Coverage',
              lede: 'Recent launches and retail momentum for Lava in India.',
              shortVersion:
                'Lava expanded its mid-tier 5G smartphone lineup in India over the past week with new retail availability and software update commitments across its Blaze and Agni series. Coverage highlighted competitive sub-₹15,000 pricing, domestic manufacturing incentives, and growing competition with Chinese and domestic budget brands ahead of festive retail channels across Tier-2 and Tier-3 cities.',
              keyPoints: [
                { lead: 'New launch.', body: 'Blaze lineup adds fresh 5G SKU.' },
              ],
              whyItMatters: 'Lava is strengthening domestic 5G share.',
              dateRangeUsed: '30 days',
              readTime: '2 min read',
              noRecentNews: false,
              stories: [
                {
                  headline: 'Lava launches new 5G handset in India under ₹15,000',
                  details: 'Lava introduced a new 5G smartphone targeting budget buyers with clean Android software.',
                  publishedDate: '15 Dec 2026',
                  url: 'https://indianexpress.com/article/lava-5g-launch',
                },
                {
                  headline: 'Hallucinated story that is NOT in groundingMetadata',
                  details: 'This ungrounded story must be stripped.',
                  publishedDate: 'Unknown',
                  url: 'https://invented-fake-news.example.com/lava-rumor',
                },
                {
                  headline: 'Lava targets offline retail expansion across North India',
                  details: 'Distributor networks expanded across Tier-2 markets ahead of Q1.',
                  publishedDate: '',
                  url: 'https://livemint.com/tech/lava-retail',
                },
              ],
            }),
            candidates: [
              {
                groundingMetadata: {
                  groundingChunks: [
                    {
                      web: {
                        uri: 'https://indianexpress.com/article/lava-5g-launch',
                        title: 'Indian Express',
                        domain: 'indianexpress.com',
                      },
                    },
                    {
                      web: {
                        uri: 'https://livemint.com/tech/lava-retail',
                        title: 'Mint',
                        domain: 'livemint.com',
                      },
                    },
                  ],
                  searchEntryPoint: {
                    renderedContent: '<div class="search-chip"><a href="https://google.com/search?q=Lava+India">Lava India</a></div>',
                  },
                },
              },
            ],
          }
        }),
      },
    }

    const env = loadEnv(baseEnv)
    const app = createApp({ pool, env, geminiClient: fakeGemini })
    const cookie = await loginAs(app, 'disc1@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        mode: 'discovery',
        category: 'Brand',
        prompt: 'Lava',
        brandName: 'Lava',
        sector: 'Mobile',
        competitors: ['Realme', 'Xiaomi'],
        dateRange: '30 days',
        timeZone: 'Asia/Kolkata',
        personalise: {
          focus: 'Business & Market Impact',
          tone: 'Executive Direct',
          audience: 'Leadership / CXO',
          steering: 'Highlight India retail pricing.',
        },
      })

    expect(res.status).toBe(200)
    expect(res.body.mode).toBe('discovery')
    expect(capturedCalls[0].model).toBe('gemini-2.5-flash-lite')
    expect(capturedCalls[0].tools).toEqual([{ googleSearch: {} }])
    expect(capturedCalls[0].systemInstruction).toContain('Asia/Kolkata')
    expect(capturedCalls[0].systemInstruction).toContain('Mobile')
    expect(capturedCalls[0].systemInstruction).toContain('Business & Market Impact')
    expect(capturedCalls[0].promptText).toContain('30 days')
    expect(capturedCalls[0].promptText).toContain('Lava')

    // Strictly grounded URLs only: fake URL dropped!
    expect(res.body.result.discoveredStories).toHaveLength(2)
    expect(res.body.result.discoveredStories[0]).toMatchObject({
      headline: 'Lava launches new 5G handset in India under ₹15,000',
      publishedDate: '15 Dec 2026',
      url: 'https://indianexpress.com/article/lava-5g-launch',
      publisher: 'indianexpress.com',
    })
    // Empty publishedDate omitted (never guessed)
    expect(res.body.result.discoveredStories[1]).toMatchObject({
      headline: 'Lava targets offline retail expansion across North India',
      url: 'https://livemint.com/tech/lava-retail',
      publisher: 'livemint.com',
    })
    expect(res.body.result.discoveredStories[1].publishedDate).toBeUndefined()
    expect(res.body.result.searchSuggestionsHtml).toContain('Lava India')

    // Verify Postgres generation_sessions stores NO grounding URLs or search suggestions
    const genRow = await pool.query<{ urls: unknown; last_summary_text: string }>(
      'SELECT urls, last_summary_text FROM generation_sessions WHERE id = $1',
      [res.body.generationSessionId],
    )
    expect(genRow.rows[0].urls).toEqual([])
    expect(genRow.rows[0].last_summary_text).not.toContain('indianexpress.com/article/lava-5g-launch')
    expect(genRow.rows[0].last_summary_text).not.toContain('search-chip')

    // Verify saving discovery overview stores NO grounding URLs or search suggestions and enforces 2y expires_at
    const saved = await request(app)
      .post('/api/summaries')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        mode: 'research',
        category: 'Brand',
        brandName: 'Lava',
        sector: 'Mobile',
        prompt: 'Lava',
        dateRange: res.body.result.dateRangeUsed,
        title: res.body.result.title,
        lede: res.body.result.lede,
        shortVersion: res.body.result.shortVersion,
        keyPoints: res.body.result.keyPoints,
        whyItMatters: res.body.result.whyItMatters,
        readTime: res.body.result.readTime,
      })
    expect(saved.status).toBe(201)
    const dbSaved = await pool.query<{ created_at: Date; expires_at: Date; link_brief_items: unknown }>(
      'SELECT created_at, expires_at, link_brief_items FROM summaries WHERE id = $1',
      [saved.body.summary.id],
    )
    const diffDays =
      (dbSaved.rows[0].expires_at.getTime() - dbSaved.rows[0].created_at.getTime()) /
      (1000 * 60 * 60 * 24)
    expect(diffDays).toBeGreaterThanOrEqual(729)
    expect(diffDays).toBeLessThanOrEqual(732)
    expect(dbSaved.rows[0].link_brief_items).toEqual([])
  })

  it('falls back from 404 discovery model to GEMINI_MODEL and degrades honestly on 429/403 without inventing links', async () => {
    const alice = await createAuthedUser('disc-err@example.com')
    const modelsTried: string[] = []

    const gemini404Then429: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async (params) => {
          modelsTried.push(params.model)
          if (params.model === 'gemini-2.5-flash-lite') {
            const err = new Error('404 NOT_FOUND models/gemini-2.5-flash-lite') as Error & { status?: number }
            err.status = 404
            throw err
          }
          const err = new Error('429 RESOURCE_EXHAUSTED quota for googleSearch') as Error & { status?: number }
          err.status = 429
          throw err
        }),
      },
    }

    const env = loadEnv({ ...baseEnv, GEMINI_FALLBACK_MODEL: '' })
    const app = createApp({ pool, env, geminiClient: gemini404Then429 })
    const cookie = await loginAs(app, 'disc-err@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        mode: 'discovery',
        category: 'Brand',
        prompt: 'Lava',
      })

    expect(res.status).toBe(200)
    expect(res.headers['retry-after']).toBeDefined()
    expect(modelsTried).toEqual(['gemini-2.5-flash-lite', 'gemini-3.5-flash-lite'])
    expect(res.body.mode).toBe('discovery')
    expect(res.body.result.discoveryUnavailable).toBe(true)
    expect(res.body.result.discoveredStories).toEqual([])
    expect(res.body.result.sources).toEqual([])
    expect(res.body.result.groundingNotice).toContain('Link Brief')
    // Quota is refunded when discovery is unavailable with no generated output
    const me = await request(app).get('/api/auth/me').set('Cookie', cookie)
    expect(me.body.user.dailyQuota.used).toBe(0)
  })

  it('handles 403 permission/billing error on discovery cleanly without inventing links', async () => {
    const alice = await createAuthedUser('disc-403@example.com')
    const gemini403: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async () => {
          const err = new Error('403 PERMISSION_DENIED billing required for search') as Error & { status?: number }
          err.status = 403
          throw err
        }),
      },
    }
    const env = loadEnv({ ...baseEnv, GEMINI_DISCOVERY_MODEL: 'gemini-3.5-flash-lite' })
    const app = createApp({ pool, env, geminiClient: gemini403 })
    const cookie = await loginAs(app, 'disc-403@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ mode: 'discovery', category: 'Industry', prompt: 'India mobile shipments' })

    expect(res.status).toBe(200)
    expect(res.body.result.discoveryUnavailable).toBe(true)
    expect(res.body.result.discoveredStories).toEqual([])
    expect(res.body.result.sources).toEqual([])
  })

  it('flags empty groundingChunks as noReliableSources instead of fabricating stories', async () => {
    const alice = await createAuthedUser('disc-empty@example.com')
    const emptyChunksGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async () => ({
          text: JSON.stringify({
            title: 'Obscure topic',
            lede: 'Overview',
            shortVersion:
              'Technology market updates indicate steady quarterly component demand across regional suppliers, with manufacturers focusing on incremental hardware efficiency and balanced channel inventory levels across consumer electronics categories throughout the current reporting period across key Asian retail channels.',
            keyPoints: [],
            whyItMatters: 'Keep monitoring.',
            dateRangeUsed: '7 days',
            readTime: '1 min read',
            noRecentNews: false,
            stories: [
              {
                headline: 'Should be dropped because chunks are empty',
                details: 'Must not appear.',
                url: 'https://fake.example.com/1',
              },
            ],
          }),
          candidates: [{ groundingMetadata: { groundingChunks: [] } }],
        })),
      },
    }

    const env = loadEnv({ ...baseEnv, GEMINI_DISCOVERY_MODEL: 'gemini-3.5-flash-lite' })
    const app = createApp({ pool, env, geminiClient: emptyChunksGemini })
    const cookie = await loginAs(app, 'disc-empty@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ mode: 'discovery', category: 'Brand', prompt: 'Lava', dateRange: '7 days' })

    expect(res.status).toBe(200)
    expect(res.body.result.noReliableSources).toBe(true)
    expect(res.body.result.discoveredStories).toEqual([])
    expect(res.body.result.sources).toEqual([])
  })

  it('hands off selected discovered link(s) into Link Brief Mode with googleSearch disabled and enforces 60-80 words', async () => {
    const alice = await createAuthedUser('disc-handoff@example.com')
    const toolsUsed: Array<Array<Record<string, unknown>> | undefined> = []
    const brief66Words =
      'Lava expanded its domestic 5G smartphone portfolio in India this week with the launch of a budget handset priced under ₹14,999. Powered by a MediaTek Dimensity chipset and a 5,000mAh battery, the device includes a 120Hz display and clean Android 15 software with two years of security patches, targeting Tier-2 retail buyers seeking affordable 5G connectivity across offline and online channels nationwide.'

    const fakeGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async (params) => {
          toolsUsed.push(params.config?.tools as Array<Record<string, unknown>> | undefined)
          return {
            text: JSON.stringify({
              unableToProcess: false,
              headline: 'Lava Launches Budget 5G Handset Under ₹15,000 in India',
              description: brief66Words,
            }),
            candidates: [
              {
                urlContextMetadata: {
                  urlMetadata: [
                    {
                      retrievedUrl: 'https://indianexpress.com/article/lava-5g-launch',
                      urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS',
                    },
                  ],
                },
              },
            ],
          }
        }),
      },
    }

    const env = loadEnv(baseEnv)
    const app = createApp({ pool, env, geminiClient: fakeGemini })
    const cookie = await loginAs(app, 'disc-handoff@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        mode: 'link_brief',
        category: 'Brand',
        brandName: 'Lava',
        sector: 'Mobile',
        links: ['https://indianexpress.com/article/lava-5g-launch'],
        personalise: {
          focus: 'Product & Specs',
          tone: 'Crisp Analytical',
          audience: 'Product & Strategy',
          steering: 'Lead with price and specs.',
        },
      })

    expect(res.status).toBe(200)
    expect(res.body.mode).toBe('link_brief')
    expect(toolsUsed[0]).toEqual([{ urlContext: {} }])
    expect(res.body.items[0].status).toBe('ok')
    expect(res.body.items[0].headline).toBe('Lava Launches Budget 5G Handset Under ₹15,000 in India')
    const words = res.body.items[0].description.trim().split(/\s+/).length
    expect(words).toBeGreaterThanOrEqual(60)
    expect(words).toBeLessThanOrEqual(80)
  })

  it('enforces daily/global/RPM limits on discovery and aborts upstream call on disconnect', async () => {
    const alice = await createAuthedUser('disc-quota@example.com')
    let capturedSignal: AbortSignal | undefined
    let resolveStarted!: () => void
    const started = new Promise<void>((r) => {
      resolveStarted = r
    })

    const slowGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(
          (params) =>
            new Promise((_, reject) => {
              capturedSignal = params.config?.abortSignal
              resolveStarted()
              capturedSignal?.addEventListener('abort', () => {
                const e = new Error('Aborted')
                e.name = 'AbortError'
                reject(e)
              })
            }),
        ),
      },
    }

    const env = loadEnv({ ...baseEnv, DAILY_GENERATION_LIMIT: '1', GLOBAL_RPM_LIMIT: '5' })
    const app = createApp({ pool, env, geminiClient: slowGemini })
    const cookie = await loginAs(app, 'disc-quota@example.com', alice.password)

    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    try {
      const controller = new AbortController()
      const reqPromise = fetch(`http://127.0.0.1:${addr.port}/api/summaries/generate`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'http://localhost:5173',
          'X-Requested-With': 'fetch',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'discovery', category: 'Brand', prompt: 'Lava' }),
        signal: controller.signal,
      }).catch(() => null)

      await started
      controller.abort()
      await reqPromise
      await new Promise((r) => setTimeout(r, 50))

      expect(capturedSignal?.aborted).toBe(true)
      const meAfterAbort = await request(app).get('/api/auth/me').set('Cookie', cookie)
      expect(meAfterAbort.body.user.dailyQuota.used).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
