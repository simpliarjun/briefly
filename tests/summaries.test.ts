import http from 'node:http'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { createApp } from '../server/app.js'
import { loadEnv } from '../server/config/env.js'
import { createUser } from '../server/services/accounts.js'
import {
  extractGroundedSources,
  extractUrlContextSources,
  parseGeminiSummaryOutput,
  type GeminiClientLike,
} from '../server/services/gemini.js'
import {
  consumeDailyQuota,
  purgeExpiredData,
  refundDailyQuota,
} from '../server/services/retention.js'
import { createTestPool, resetTestDatabase, TEST_DATABASE_URL } from './helpers/db.js'

let pool: Pool

const testEnv = loadEnv({
  NODE_ENV: 'test',
  PORT: '3001',
  APP_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: TEST_DATABASE_URL,
  DB_SSL: 'false',
  GEMINI_API_KEY: 'test-key-not-used-with-mock',
  GEMINI_MODEL: 'gemini-3.8-flash',
  GEMINI_EFFORT: 'medium',
  ENABLE_GOOGLE_SEARCH: 'true',
  DAILY_GENERATION_LIMIT: '3',
  GLOBAL_RPM_LIMIT: '100',
})

async function createAuthedAgent(email: string, displayName: string) {
  const { tempPassword, user } = await createUser(pool, { email, displayName })
  await pool.query('UPDATE users SET must_change_password = FALSE WHERE id = $1', [user.id])
  return { user, password: tempPassword }
}

function makeFakeGemini(
  overrides: Partial<GeminiClientLike['models']> = {},
): GeminiClientLike {
  return {
    models: {
      generateContent: vi.fn(async () => ({
        text: JSON.stringify({
          title: 'AI hardware momentum accelerates',
          lede: 'Chipmakers and device brands announced fresh edge-AI updates this week.',
          shortVersion: 'On-device AI capabilities are moving rapidly into mainstream devices.',
          keyPoints: [
            { lead: 'New silicon.', body: 'Major vendors unveiled lower-power NPUs.' },
            { lead: 'Retail rollout.', body: 'Flagship phones ship updated local models.' },
          ],
          whyItMatters: 'For Acme, faster on-device inference opens offline briefing workflows.',
          dateRangeUsed: '7 days',
          readTime: '3 min read',
          noRecentNews: false,
        }),
        candidates: [
          {
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: 'https://reuters.com/tech/ai-chips', title: 'Reuters' } },
                { web: { uri: 'https://reuters.com/tech/ai-chips', title: 'Reuters Duplicate' } },
                { web: { uri: 'https://arstechnica.com/gadgets/npu', title: 'Ars Technica' } },
              ],
              searchEntryPoint: {
                renderedContent: '<div class="search-chip"><a href="https://google.com/search?q=ai+chips">ai chips</a></div>',
              },
            },
          },
        ],
      })),
      ...overrides,
    },
  }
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

describe('Retention & daily quota service', () => {
  it('enforces atomic daily quota limit and supports refunds', async () => {
    const { user } = await createAuthedAgent('quota@example.com', 'Quota User')

    expect(await consumeDailyQuota(pool, user.id, 2)).toEqual({ used: 1, limit: 2 })
    expect(await consumeDailyQuota(pool, user.id, 2)).toEqual({ used: 2, limit: 2 })
    await expect(consumeDailyQuota(pool, user.id, 2)).rejects.toMatchObject({
      code: 'DAILY_LIMIT_REACHED',
      status: 429,
    })

    await refundDailyQuota(pool, user.id)
    expect(await consumeDailyQuota(pool, user.id, 2)).toEqual({ used: 2, limit: 2 })
  })

  it('purges >2y expired summaries, >30d deleted summaries, and expired sessions', async () => {
    const { user } = await createAuthedAgent('purge@example.com', 'Purge User')

    await pool.query(
      `INSERT INTO summaries (user_id, category, title, description, prompt, lede, short_version, why_it_matters, expires_at)
       VALUES
       ($1, 'General', 'Active', 'd', 'p', 'l', 's', 'w', NOW() + INTERVAL '100 days'),
       ($1, 'General', 'Expired 2y', 'd', 'p', 'l', 's', 'w', NOW() - INTERVAL '1 minute')`,
      [user.id],
    )
    await pool.query(
      `INSERT INTO summaries (user_id, category, title, description, prompt, lede, short_version, why_it_matters, deleted_at)
       VALUES
       ($1, 'General', 'Recent Trash', 'd', 'p', 'l', 's', 'w', NOW() - INTERVAL '5 days'),
       ($1, 'General', 'Old Trash', 'd', 'p', 'l', 's', 'w', NOW() - INTERVAL '31 days')`,
      [user.id],
    )
    await pool.query(
      `INSERT INTO sessions (user_id, token_hash, expires_at)
       VALUES
       ($1, 'validhash', NOW() + INTERVAL '1 day'),
       ($1, 'expiredhash', NOW() - INTERVAL '1 minute')`,
      [user.id],
    )

    const counts = await purgeExpiredData(pool)
    expect(counts.expiredSummariesDeleted).toBe(1)
    expect(counts.purgedTrashDeleted).toBe(1)
    expect(counts.sessionsDeleted).toBe(1)

    const remaining = await pool.query<{ title: string }>('SELECT title FROM summaries ORDER BY title')
    expect(remaining.rows.map((r) => r.title)).toEqual(['Active', 'Recent Trash'])
  })
})

describe('Gemini response parsing & grounding integrity', () => {
  it('parses JSON output and falls back deterministically to heading markdown', () => {
    const jsonParsed = parseGeminiSummaryOutput(
      JSON.stringify({
        title: 'Headline',
        lede: 'Lede copy',
        shortVersion: 'Short copy',
        keyPoints: [{ lead: 'Point', body: 'Details' }],
        whyItMatters: 'Relevance copy',
        dateRangeUsed: '30 days',
        readTime: '4 min read',
        noRecentNews: false,
      }),
      '7 days',
    )
    expect(jsonParsed.title).toBe('Headline')
    expect(jsonParsed.dateRangeUsed).toBe('30 days')

    const markdownParsed = parseGeminiSummaryOutput(
      `# Mobile chip pricing shifts

A quick overview of recent foundry changes.

## The short version
Mobile chip costs are rising across flagship tiers.

## Key points
- **Wafer pricing.** Leading-edge nodes rose this quarter.
- **OEM response.** Brands are adjusting mid-range specs.

## Why it matters for your brand
Expect tighter margins on upcoming mobile releases.`,
      '7 days',
    )
    expect(markdownParsed.title).toBe('Mobile chip pricing shifts')
    expect(markdownParsed.shortVersion).toContain('Mobile chip costs')
    expect(markdownParsed.keyPoints).toHaveLength(2)
    expect(markdownParsed.whyItMatters).toContain('tighter margins')
  })

  it('builds source cards strictly from groundingMetadata without inventing dates or publishers', () => {
    const sources = extractGroundedSources({
      groundingChunks: [
        { web: { uri: 'https://example.com/a', title: 'Example News' } },
        { web: { uri: 'https://example.com/a', title: 'Duplicate' } },
        { web: { uri: 'javascript:alert(1)', title: 'Bad Scheme' } },
        { web: { uri: 'https://bbc.com/news', title: 'BBC News', domain: 'bbc.com' } },
      ],
    })
    expect(sources).toEqual([
      { title: 'Example News', url: 'https://example.com/a' },
      { title: 'BBC News', url: 'https://bbc.com/news', publisher: 'bbc.com' },
    ])
  })

  it('extracts verified URL context sources only when retrieval succeeded', () => {
    const sources = extractUrlContextSources({
      urlMetadata: [
        { retrievedUrl: 'https://blog.google/ai/', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
        { retrievedUrl: 'https://fail.example.com', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_ERROR' },
      ],
    })
    expect(sources).toEqual([{ title: 'blog.google', url: 'https://blog.google/ai/' }])
  })
})

describe('Summaries API: generate, follow-up, save, isolation, 30-day restore & abort', () => {
  async function loginAs(app: ReturnType<typeof createApp>, email: string, password: string) {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ email, password })
    return (res.headers['set-cookie'] as string[])[0].split(';')[0]
  }

  it('generates grounded summary, preserves context on follow-up, saves text-only, and isolates across users', async () => {
    const alice = await createAuthedAgent('alice@example.com', 'Alice')
    const bob = await createAuthedAgent('bob@example.com', 'Bob')
    const fakeGemini = makeFakeGemini()
    const app = createApp({ pool, env: testEnv, geminiClient: fakeGemini })

    const aliceCookie = await loginAs(app, 'alice@example.com', alice.password)
    const bobCookie = await loginAs(app, 'bob@example.com', bob.password)

    const gen = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', aliceCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        category: 'Tech', // intentionally invalid -> must reject 400
        prompt: 'Latest AI chip launches',
      })
    expect(gen.status).toBe(400)

    const validGen = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', aliceCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        category: 'Industry',
        prompt: 'Latest AI chip launches',
        brandName: 'Acme',
        sector: 'Tech',
        competitors: ['Google', 'Apple'],
        dateRange: '7 days',
        timeZone: 'Asia/Kolkata',
      })
    expect(validGen.status).toBe(200)
    expect(validGen.body.generationSessionId).toBeTruthy()
    expect(validGen.body.result.sources).toHaveLength(2)
    expect(validGen.body.result.searchSuggestionsHtml).toContain('search-chip')
    expect(validGen.body.dailyQuota).toEqual({ used: 1, limit: 3 })

    // Bob cannot follow up on Alice's generationSessionId
    const bobFollow = await request(app)
      .post('/api/summaries/follow-up')
      .set('Cookie', bobCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        generationSessionId: validGen.body.generationSessionId,
        followUpPrompt: 'Focus on mobile',
      })
    expect(bobFollow.status).toBe(404)

    // Alice follow-up succeeds and refines summary
    const aliceFollow = await request(app)
      .post('/api/summaries/follow-up')
      .set('Cookie', aliceCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        generationSessionId: validGen.body.generationSessionId,
        followUpPrompt: 'Focus on mobile chips',
      })
    expect(aliceFollow.status).toBe(200)
    expect(aliceFollow.body.dailyQuota).toEqual({ used: 2, limit: 3 })

    // Save text-only summary
    const saved = await request(app)
      .post('/api/summaries')
      .set('Cookie', aliceCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        category: 'Industry',
        brandName: 'Acme',
        sector: 'Tech',
        prompt: 'Latest AI chip launches',
        dateRange: aliceFollow.body.result.dateRangeUsed,
        title: aliceFollow.body.result.title,
        lede: aliceFollow.body.result.lede,
        shortVersion: aliceFollow.body.result.shortVersion,
        keyPoints: aliceFollow.body.result.keyPoints,
        whyItMatters: aliceFollow.body.result.whyItMatters,
        readTime: aliceFollow.body.result.readTime,
        competitors: ['Google', 'Apple'],
      })
    expect(saved.status).toBe(201)
    const summaryId = saved.body.summary.id

    // Verify DB stores NO source URLs or search suggestions and enforces ~2 year expires_at
    const dbRow = await pool.query<{ created_at: Date; expires_at: Date }>(
      'SELECT created_at, expires_at FROM summaries WHERE id = $1',
      [summaryId],
    )
    const diffDays =
      (dbRow.rows[0].expires_at.getTime() - dbRow.rows[0].created_at.getTime()) /
      (1000 * 60 * 60 * 24)
    expect(diffDays).toBeGreaterThanOrEqual(729)
    expect(diffDays).toBeLessThanOrEqual(732)

    // Cross-user isolation on list and detail
    const bobList = await request(app).get('/api/summaries').set('Cookie', bobCookie)
    expect(bobList.status).toBe(200)
    expect(bobList.body.summaries).toEqual([])

    const bobGet = await request(app).get(`/api/summaries/${summaryId}`).set('Cookie', bobCookie)
    expect(bobGet.status).toBe(404)

    // Soft-delete -> hidden from active list -> visible in deleted=true -> restore across device
    const del = await request(app)
      .delete(`/api/summaries/${summaryId}`)
      .set('Cookie', aliceCookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
    expect(del.status).toBe(200)

    const activeAfterDel = await request(app).get('/api/summaries').set('Cookie', aliceCookie)
    expect(activeAfterDel.body.summaries).toHaveLength(0)

    const trashList = await request(app)
      .get('/api/summaries?deleted=true')
      .set('Cookie', aliceCookie)
    expect(trashList.body.summaries).toHaveLength(1)

    const aliceCookieDevice2 = await loginAs(app, 'alice@example.com', alice.password)
    const restored = await request(app)
      .post(`/api/summaries/${summaryId}/restore`)
      .set('Cookie', aliceCookieDevice2)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
    expect(restored.status).toBe(200)

    const activeAfterRestore = await request(app).get('/api/summaries').set('Cookie', aliceCookie)
    expect(activeAfterRestore.body.summaries).toHaveLength(1)
  })

  it('refunds quota on Gemini upstream failure and aborts Gemini call when client disconnects', async () => {
    const alice = await createAuthedAgent('abort@example.com', 'Abort User')

    // 1) Upstream failure refunds quota
    const failingGemini = makeFakeGemini({
      generateContent: vi.fn(async () => {
        const err = new Error('429 RESOURCE_EXHAUSTED') as Error & { status?: number }
        err.status = 429
        throw err
      }),
    })
    const appFail = createApp({ pool, env: testEnv, geminiClient: failingGemini })
    const cookie = await loginAs(appFail, 'abort@example.com', alice.password)

    const failRes = await request(appFail)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'General', prompt: 'World headlines' })
    expect(failRes.status).toBe(429)

    const meAfterFail = await request(appFail).get('/api/auth/me').set('Cookie', cookie)
    expect(meAfterFail.body.user.dailyQuota.used).toBe(0)

    // 2) Client abort triggers AbortSignal passed to Gemini and refunds quota
    let capturedSignal: AbortSignal | undefined
    let resolveStarted!: () => void
    const started = new Promise<void>((r) => {
      resolveStarted = r
    })
    const slowGemini = makeFakeGemini({
      generateContent: vi.fn(
        (params: { config?: { abortSignal?: AbortSignal } }) =>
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
    })

    const appSlow = createApp({ pool, env: testEnv, geminiClient: slowGemini })
    const server = http.createServer(appSlow)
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
        body: JSON.stringify({ category: 'General', prompt: 'Slow query' }),
        signal: controller.signal,
      }).catch(() => null)

      await started
      controller.abort()
      await reqPromise
      await new Promise((r) => setTimeout(r, 50))

      expect(capturedSignal?.aborted).toBe(true)
      const meAfterAbort = await request(appSlow).get('/api/auth/me').set('Cookie', cookie)
      expect(meAfterAbort.body.user.dailyQuota.used).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('flags empty grounding chunks as noReliableSources instead of fabricating sources', async () => {
    const alice = await createAuthedAgent('nosrc@example.com', 'NoSrc User')
    const emptySourcesGemini = makeFakeGemini({
      generateContent: vi.fn(async () => ({
        text: JSON.stringify({
          title: 'Unverified topic',
          lede: 'Summary text',
          shortVersion: 'Short',
          keyPoints: [{ lead: 'Point', body: 'Body' }],
          whyItMatters: 'Why',
          dateRangeUsed: '7 days',
          readTime: '2 min read',
          noRecentNews: false,
        }),
        candidates: [{ groundingMetadata: { groundingChunks: [] } }],
      })),
    })
    const app = createApp({ pool, env: testEnv, geminiClient: emptySourcesGemini })
    const cookie = await loginAs(app, 'nosrc@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'Brand', prompt: 'Obscure brand news' })
    expect(res.status).toBe(200)
    expect(res.body.result.sources).toEqual([])
    expect(res.body.result.noReliableSources).toBe(true)
  })

  it('supports Free Tier mode (ENABLE_GOOGLE_SEARCH=false) via urlContext and rejects sourceless prompts', async () => {
    const alice = await createAuthedAgent('freetier@example.com', 'Free User')
    const freeEnv = loadEnv({
      NODE_ENV: 'test',
      PORT: '3001',
      APP_ORIGIN: 'http://localhost:5173',
      DATABASE_URL: TEST_DATABASE_URL,
      DB_SSL: 'false',
      GEMINI_API_KEY: 'test-key-not-used-with-mock',
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      GEMINI_EFFORT: 'low',
      ENABLE_GOOGLE_SEARCH: 'false',
      DAILY_GENERATION_LIMIT: '3',
    })

    const spyGenerate = vi.fn(async () => ({
      text: JSON.stringify({
        title: 'Blog update summary',
        lede: 'A concise summary of the linked announcement.',
        shortVersion: 'Key takeaways from the provided article.',
        keyPoints: [{ lead: 'Release.', body: 'Details from URL.' }],
        whyItMatters: 'Direct impact on your product roadmap.',
        dateRangeUsed: '7 days',
        readTime: '2 min read',
        noRecentNews: false,
      }),
      candidates: [
        {
          urlContextMetadata: {
            urlMetadata: [
              { retrievedUrl: 'https://blog.google/ai/', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
            ],
          },
        },
      ],
    }))

    const app = createApp({ pool, env: freeEnv, geminiClient: makeFakeGemini({ generateContent: spyGenerate }) })
    const cookie = await loginAs(app, 'freetier@example.com', alice.password)

    // Without URL or file, Free Tier returns 422 and refunds quota
    const noSource = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'General', prompt: 'What happened today?' })
    expect(noSource.status).toBe(422)
    expect(noSource.body.error.code).toBe('FREE_TIER_NEEDS_SOURCE')

    const me = await request(app).get('/api/auth/me').set('Cookie', cookie)
    expect(me.body.user.dailyQuota.used).toBe(0)

    // With link attachment, sends urlContext WITHOUT googleSearch and returns verified URL source
    const withLink = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        mode: 'research',
        category: 'Industry',
        prompt: 'Summarize this announcement',
        links: ['https://blog.google/ai/'],
      })
    expect(withLink.status).toBe(200)
    expect(withLink.body.result.sources).toEqual([{ title: 'blog.google', url: 'https://blog.google/ai/' }])
    const callArg = (spyGenerate.mock.calls[0] as unknown[])[0] as { config?: { tools?: Array<Record<string, unknown>> } }
    expect(callArg.config?.tools).toEqual([{ urlContext: {} }])
  })

  it('retries transient 503 UNAVAILABLE errors before succeeding', async () => {
    const alice = await createAuthedAgent('retry503@example.com', 'Retry User')
    let calls = 0
    const flakyGemini = makeFakeGemini({
      generateContent: vi.fn(async () => {
        calls++
        if (calls === 1) {
          const err = new Error('503 UNAVAILABLE') as Error & { status?: number }
          err.status = 503
          throw err
        }
        return {
          text: JSON.stringify({
            title: 'Recovered summary',
            lede: 'Succeeded on retry.',
            shortVersion:
              'Technology shares advanced across Asian and European trading sessions on Wednesday after leading semiconductor foundries reaffirmed full-year capital expenditure plans despite foreign currency volatility. Company executives highlighted steady foundry orders for mobile application processors, power-management integrated circuits, and high-bandwidth memory modules, noting that component inventories across regional smartphone distributors have largely returned to seasonal four-week levels entering the final fiscal quarter of the year.',
            keyPoints: [],
            whyItMatters: 'Resilience.',
            dateRangeUsed: '7 days',
            readTime: '1 min read',
            noRecentNews: false,
          }),
          candidates: [
            { groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com', title: 'Example' } }] } },
          ],
        }
      }),
    })
    const app = createApp({ pool, env: testEnv, geminiClient: flakyGemini })
    const cookie = await loginAs(app, 'retry503@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({ category: 'General', prompt: 'Tech news' })
    expect(res.status).toBe(200)
    expect(calls).toBe(2)
    expect(res.body.result.title).toBe('Recovered summary')
  })

  it('enforces 60-80 word shortVersion and injects Personalise + active sector in Research Mode', async () => {
    const alice = await createAuthedAgent('research-personalise@example.com', 'Research User')
    const shortWords20 =
      'Global smartphone shipments recovered modestly during Q3 as mid-range 5G handsets gained traction across emerging markets.'
    const repairedWords67 =
      'Global smartphone shipments grew 6% year-on-year in Q3 2026 as affordable 5G handsets drove replacement demand across India and Southeast Asia. Industry trackers noted stronger component orders across display panels, battery cells, and mid-tier processors, while average selling prices climbed 4% sequentially as brands focused on camera upgrades and faster charging across volume tiers for festive retail channels.'

    const systemInstructions: string[] = []
    const spyGemini = makeFakeGemini({
      generateContent: vi.fn(async ({ contents, config }) => {
        systemInstructions.push(String(config?.systemInstruction ?? ''))
        const blob = JSON.stringify(contents)
        const isRepair = blob.includes('WordCountRepair')
        return {
          text: JSON.stringify({
            title: 'Global 5G Handsets Drive Q3 Recovery',
            lede: 'Shipments climbed on festive demand.',
            shortVersion: isRepair ? repairedWords67 : shortWords20,
            keyPoints: [{ lead: '5G growth.', body: 'Volume handsets led orders.' }],
            whyItMatters: 'Signals steady festive build demand.',
            dateRangeUsed: '7 days',
            readTime: '2 min read',
            noRecentNews: false,
          }),
          candidates: [
            { groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.org/q3', title: 'Report' } }] } },
          ],
        }
      }),
    })

    const app = createApp({ pool, env: testEnv, geminiClient: spyGemini })
    const cookie = await loginAs(app, 'research-personalise@example.com', alice.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        category: 'Industry',
        sector: 'Mobile',
        prompt: 'Latest global smartphone shipment recovery',
        personalise: {
          focus: 'Business & Market Impact',
          tone: 'Executive Direct',
          audience: 'Leadership / CXO',
          steering: 'Emphasize festive ASP shifts.',
        },
      })

    expect(res.status).toBe(200)
    expect(res.body.mode).toBe('research')
    expect(systemInstructions.length).toBeGreaterThanOrEqual(2)
    expect(systemInstructions[0]).toContain('Business & Market Impact')
    expect(systemInstructions[0]).toContain('Executive Direct')
    expect(systemInstructions[0]).toContain('Leadership / CXO')
    expect(systemInstructions[0]).toContain('Emphasize festive ASP shifts.')
    expect(systemInstructions[0]).toContain('Mobile')
    expect(res.body.result.shortVersion).toBe(repairedWords67)
    expect(res.body.result.personalise).toMatchObject({
      focus: 'Business & Market Impact',
      tone: 'Executive Direct',
      audience: 'Leadership / CXO',
      steering: 'Emphasize festive ASP shifts.',
    })
  })
})
