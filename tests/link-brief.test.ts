import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { createApp } from '../server/app.js'
import { loadEnv } from '../server/config/env.js'
import {
  buildLinkBriefSystemInstruction,
  buildPersonalisationBlock,
} from '../server/prompts/linkBrief.js'
import { createUser } from '../server/services/accounts.js'
import {
  assemblePlainText,
  containsPublisherLeak,
  countWords,
  extractOrderedUrls,
  extractPublisherTokens,
  hasNonEnglishBodyLeak,
  needsHeadlineTranslation,
  sanitizeBriefText,
} from '../server/services/briefValidator.js'
import type { GeminiClientLike } from '../server/services/gemini.js'
import { createTestPool, resetTestDatabase, TEST_DATABASE_URL } from './helpers/db.js'

let pool: Pool

const testEnv = loadEnv({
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
  GLOBAL_RPM_LIMIT: '100',
  MAX_SINGLE_FILE_MB: '4',
  MAX_UPLOAD_TOTAL_MB: '4',
})

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n')
const FAKE_HTML_BYTES = Buffer.from('<html>not a pdf</html>')

async function createAuthedUser(email: string) {
  const { tempPassword, user } = await createUser(pool, { email, displayName: 'Brief User' })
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

describe('Link Brief URL extraction, prompt builder & output validator', () => {
  it('extracts numbered/multiline URLs in exact order, deduplicates exact matches, and preserves trailing-slash fidelity', () => {
    const urls = extractOrderedUrls(
      '1) https://example.com/news?a=1&b=2\n2) https://gadgets360.com\nhttps://example.com/news?a=1&b=2',
      ['https://technosports.co.in/article/hmd-solo-2/'],
    )
    expect(urls).toEqual([
      'https://example.com/news?a=1&b=2',
      'https://gadgets360.com',
      'https://technosports.co.in/article/hmd-solo-2/',
    ])

    expect(() => extractOrderedUrls('http://127.0.0.1/internal', [])).toThrow(/Private or local/i)
  })

  it('builds server system instruction without shortened Example 1 headline and includes silent FINAL SELF-CHECK', () => {
    const prompt = buildLinkBriefSystemInstruction({
      brandName: 'Acme Mobile',
      industry: 'Mobile',
      competitors: ['Samsung', 'Apple'],
      category: 'Competition',
    })
    expect(prompt).toContain('Acme Mobile')
    expect(prompt).toContain('Mobile')
    expect(prompt).toContain('Samsung, Apple')
    expect(prompt).toContain('Competition')
    expect(prompt).toContain('UNABLE TO PROCESS: [one-line reason]. Please paste the article text.')
    expect(prompt).toContain('Devanagari script')
    expect(prompt).not.toContain('Electronic component exports surge 57% in H1')
    expect(prompt).toContain('HMD Solo 2 Could Launch Soon as Official-Looking Design Renders Surface Online')
    expect(prompt).toContain('Ai+ Smartphone Crosses 5 Million Sales in India as Shipments Grow 306%')
    expect(prompt).toContain('FINAL SELF-CHECK')
  })

  it('strips accidental labels/markdown/quotes/emojis while preserving Devanagari Hindi headlines and exact URL on line 2', () => {
    const cleanHeadline = sanitizeBriefText(
      '**Headline:** "HMD Solo 2 Could Launch Soon as Official-Looking Design Renders Surface Online With New Features"',
    )
    expect(cleanHeadline).toBe(
      'HMD Solo 2 Could Launch Soon as Official-Looking Design Renders Surface Online With New Features',
    )

    const hindiHeadline = sanitizeBriefText('Headline: भारत में स्मार्टफोन निर्यात 57% बढ़ा 🚀')
    expect(hindiHeadline).toBe('भारत में स्मार्टफोन निर्यात 57% बढ़ा')

    const cleanDescription = sanitizeBriefText(
      'Description: **HMD** rolled out a black colourway. Sales reached 5 million units. Shipment growth hit 306% YoY. Counterpoint Research confirmed the trend. More models follow next quarter.',
    )
    const plain = assemblePlainText(
      hindiHeadline,
      'https://news.example.com/story?id=42',
      cleanDescription,
    )
    expect(plain).toBe(
      [
        'भारत में स्मार्टफोन निर्यात 57% बढ़ा',
        '',
        'https://news.example.com/story?id=42',
        '',
        'HMD rolled out a black colourway. Sales reached 5 million units. Shipment growth hit 306% YoY. Counterpoint Research confirmed the trend. More models follow next quarter.',
      ].join('\n'),
    )
  })

  it('detects hosting publisher domain leaks cleanly without false positives on cited research firms', () => {
    expect(extractPublisherTokens('https://www.gadgets360.com/mobiles/news')).toContain('gadgets360')
    expect(extractPublisherTokens('https://www.technosports.co.in/story')).toContain('technosports')
    expect(extractPublisherTokens('https://financialexpress.com/business/tech')).toContain('financial express')

    expect(
      containsPublisherLeak(
        'According to Gadgets360, HMD Solo 2 renders surfaced online.',
        'https://www.gadgets360.com/mobiles/news',
      ),
    ).toBe(true)

    expect(
      containsPublisherLeak(
        'Counterpoint Research reported 306% YoY growth while Evan Blass shared renders.',
        'https://www.technosports.co.in/story',
      ),
    ).toBe(false)

    // Domain-to-outlet aliases (including subdomains) catch hosting outlets without affecting unrelated domains or cited analysts
    expect(containsPublisherLeak('Mint reported the launch details today.', 'https://www.livemint.com/tech/story')).toBe(true)
    expect(containsPublisherLeak('Economic Times noted rising component imports.', 'https://economictimes.indiatimes.com/tech/story')).toBe(true)
    expect(containsPublisherLeak('Times of India covered the rollout.', 'https://timesofindia.indiatimes.com/tech/story')).toBe(true)
    expect(containsPublisherLeak('Navbharat Times published the Hindi report.', 'https://navbharat.indiatimes.com/tech/story')).toBe(true)
    expect(containsPublisherLeak('Indian Express shared early pricing details.', 'https://indianexpress.com/article/tech/story')).toBe(true)
    expect(containsPublisherLeak('Hindustan Times cited dealership checks.', 'https://auto.hindustantimes.com/news/story')).toBe(true)
    expect(containsPublisherLeak('NDTV Gadgets 360 confirmed the charging wattage.', 'https://www.gadgets360.com/mobiles/news')).toBe(true)
    expect(containsPublisherLeak('Dainik Jagran highlighted the price cut.', 'https://www.jagran.com/technology/story')).toBe(true)
    expect(containsPublisherLeak('Dainik Bhaskar reported store availability.', 'https://www.bhaskar.com/tech-auto/story')).toBe(true)
    expect(containsPublisherLeak('Amar Ujala detailed the festival offers.', 'https://www.amarujala.com/technology/story')).toBe(true)
    expect(containsPublisherLeak('The phone comes in a mint colourway.', 'https://example.org/mobiles/launch')).toBe(false)
    expect(containsPublisherLeak('IDC, Counterpoint Research, and CyberMedia Research tracked shipments.', 'https://www.livemint.com/tech/story')).toBe(false)
  })
})

describe('Dual-Mode Routing, Auto-Retry, Recovery & Saved History', () => {
  it('routes 1+ URLs to Link Brief Mode with zero googleSearch calls, zero server fetch, and removes publisher leaks', async () => {
    const user = await createAuthedUser('linkmode@example.com')
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const generateCalls: Array<{ tools: unknown; contentsText: string }> = []

    const fakeGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async ({ contents, config }) => {
          const textBlob = JSON.stringify(contents)
          generateCalls.push({ tools: config?.tools ?? [], contentsText: textBlob })

          // First call for URL 1 intentionally leaks hosting publisher "TechnoSports"
          if (!textBlob.includes('Remove the hosting media publication name') && textBlob.includes('technosports.co.in')) {
            return {
              text: JSON.stringify({
                unableToProcess: false,
                headline: 'HMD Solo 2 Could Launch Soon as Official-Looking Design Renders Surface Online',
                description:
                  'TechnoSports reports that HMD appears set to introduce its Solo lineup in select global markets with the Solo 2, a higher-end budget phone tipped by Evan Blass on December 15, 2026. Purported renders show a black colourway with a flat rear cover, a pill-shaped rear camera module, an LED ring flash, and a flat hole-punch screen with thick bezels, though launch timing remains unconfirmed.',
              }),
              candidates: [
                {
                  urlContextMetadata: {
                    urlMetadata: [
                      {
                        retrievedUrl: 'https://www.technosports.co.in/hmd-solo-2',
                        urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS',
                      },
                    ],
                  },
                },
              ],
            }
          }

          // Targeted cleanup pass for publisher leak keeps Evan Blass and omits TechnoSports
          if (textBlob.includes('Remove the hosting media publication name')) {
            return {
              text: JSON.stringify({
                unableToProcess: false,
                headline: 'HMD Solo 2 Could Launch Soon as Official-Looking Design Renders Surface Online',
                description:
                  'HMD appears set to introduce its Solo lineup in select global markets with the Solo 2, a higher-end budget handset tipped by Evan Blass on December 15, 2026. Purported renders display a black colourway featuring a flat rear cover, a pill-shaped rear camera module, an LED ring flash, and a flat hole-punch display framed by thick bezels, though launch plans remain unconfirmed.',
              }),
            }
          }

          // URL 2 receives sibling description for anti-duplication
          expect(textBlob).toContain('tipped by Evan Blass')
          return {
            text: JSON.stringify({
              unableToProcess: false,
              headline: 'Ai+ Smartphone Crosses 5 Million Sales in India as Shipments Grow 306%',
              description:
                'Ai+ Smartphone says it has crossed 5 million cumulative sales in India roughly 17 months after starting operations in July 2025. Counterpoint Research reported 306% year-on-year shipment growth in Q3 2026 while overall Indian smartphone shipments declined 20% over the same quarter. Offering eight devices across its Nova 5G and Pulse 4G ranges, Ai+ is also expanding into tablets and AIoT accessories.',
            }),
            candidates: [
              {
                urlContextMetadata: {
                  urlMetadata: [
                    {
                      retrievedUrl: 'https://counterpoint.example.org/ai-plus',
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

    const app = createApp({ pool, env: testEnv, geminiClient: fakeGemini })
    const cookie = await loginAs(app, 'linkmode@example.com', user.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        category: 'Competition',
        prompt: '1) https://www.technosports.co.in/hmd-solo-2\n2) https://counterpoint.example.org/ai-plus',
        brandName: 'NovaPhone',
        sector: 'Mobile',
        competitors: ['HMD', 'Ai+'],
      })

    expect(res.status).toBe(200)
    expect(res.body.mode).toBe('link_brief')
    expect(res.body.items).toHaveLength(2)

    // Never uses googleSearch or server fetch on user URLs
    for (const call of generateCalls) {
      expect(JSON.stringify(call.tools)).not.toContain('googleSearch')
    }
    const externalFetchCalls = fetchSpy.mock.calls.filter(
      ([target]) => String(target).includes('technosports') || String(target).includes('counterpoint'),
    )
    expect(externalFetchCalls).toHaveLength(0)
    fetchSpy.mockRestore()

    // Exact unmodified URL on line 2, publisher stripped, cited entity kept, missing brandName never forced in
    expect(res.body.items[0].status).toBe('ok')
    expect(res.body.items[0].description).not.toMatch(/technosports/i)
    expect(res.body.items[0].description).toContain('Evan Blass')
    expect(res.body.items[0].description).not.toContain('NovaPhone')
    expect(res.body.items[0].plainText).toBe(
      `HMD Solo 2 Could Launch Soon as Official-Looking Design Renders Surface Online\n\nhttps://www.technosports.co.in/hmd-solo-2\n\nHMD appears set to introduce its Solo lineup in select global markets with the Solo 2, a higher-end budget handset tipped by Evan Blass on December 15, 2026. Purported renders display a black colourway featuring a flat rear cover, a pill-shaped rear camera module, an LED ring flash, and a flat hole-punch display framed by thick bezels, though launch plans remain unconfirmed.`,
    )
    expect(res.body.items[1].status).toBe('ok')
    expect(res.body.items[1].description).toContain('Counterpoint Research')
  })

  it('auto-retries failed URL up to 2 times, returns partial success batch, and resolves item #2 via retry, pasted text, and PDF fallback', async () => {
    const user = await createAuthedUser('retry@example.com')
    const deleteSpy = vi.fn(async () => ({}))
    const uploadSpy = vi.fn(async () => ({
      name: 'files/fallback-pdf-1',
      uri: 'https://generativelanguage.googleapis.com/v1beta/files/fallback-pdf-1',
      mimeType: 'application/pdf',
    }))

    let modeCalls = 0
    const fakeGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async ({ contents, config }) => {
          modeCalls++
          const textBlob = JSON.stringify(contents)
          expect(JSON.stringify(config?.tools ?? [])).not.toContain('googleSearch')

          if (textBlob.includes('untrusted_follow_up_instruction')) {
            return {
              text: JSON.stringify({
                items: [
                  {
                    url: 'https://ok-story.example.com',
                    headline: 'Electronic component exports surge 57% in H1',
                    description:
                      "India's electronics exports increased 44% year-on-year to $31.97 billion during H1 FY27 as non-smartphone shipments climbed 56.5% to reach $13.79 billion. Mounted PCB shipments expanded 3,219%, memory ICs jumped 2,332%, and solid-state storage surged 1,681%, lifting non-smartphone products to a 43.2% share of total exports across components, semiconductor-related assemblies, and telecom equipment.",
                  },
                  {
                    url: 'https://paywalled.example.com/report',
                    headline: 'Q3 Semiconductor Packaging Capacity Triples in Gujarat',
                    description:
                      'Gujarat semiconductor OSAT packaging capacity tripled to 1.2 million chips per day during Q3 following the commissioning of new commercial assembly and test lines across industrial clusters. Plant operators cited stronger demand from domestic handset assemblers and automotive electronics suppliers as localisation incentives accelerated equipment installation, cleanroom qualification, and workforce hiring across western fabrication corridors.',
                  },
                ],
              }),
            }
          }

          if (textBlob.includes('https://ok-story.example.com')) {
            return {
              text: JSON.stringify({
                unableToProcess: false,
                headline: 'Electronic component exports surge 57% in H1',
                description:
                  "India's electronics exports rose 44% year-on-year to $31.97 billion during the first half of FY27, driven by a 56.5% jump in non-smartphone exports to $13.79 billion across key industrial hubs. Shipments of mounted printed circuit boards surged 3,219%, memory integrated circuits rose 2,332%, and solid-state storage devices climbed 1,681%, pushing non-smartphone goods to 43.2% of total Indian electronics exports across global supply chains.",
              }),
            }
          }

          if (textBlob.includes('https://paywalled.example.com/report') && modeCalls <= 4) {
            return {
              text: JSON.stringify({
                unableToProcess: true,
                reason: 'Paywall prevented full article access',
              }),
              candidates: [
                {
                  urlContextMetadata: {
                    urlMetadata: [
                      {
                        retrievedUrl: 'https://paywalled.example.com/report',
                        urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_ERROR',
                      },
                    ],
                  },
                },
              ],
            }
          }

          return {
            text: JSON.stringify({
              unableToProcess: false,
              headline: 'Q3 Semiconductor Packaging Capacity Triples in Gujarat',
              description:
                'Gujarat OSAT packaging output tripled to 1.2 million units per day during Q3 following the ramp-up of new commercial assembly and test lines across industrial parks. Suppliers reported firmer bookings from domestic smartphone brands and automotive electronics customers, supported by capital subsidies, faster equipment customs clearance, and newly trained engineering teams supporting high-volume testing.',
            }),
          }
        }),
      },
      files: {
        upload: uploadSpy,
        delete: deleteSpy,
      },
    }

    const app = createApp({ pool, env: testEnv, geminiClient: fakeGemini })
    const cookie = await loginAs(app, 'retry@example.com', user.password)

    // 2-link batch where #1 succeeds and #2 fails after initial attempt + 2 retries (= 3 attempts)
    const batchRes = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        category: 'Industry',
        prompt: 'https://ok-story.example.com\nhttps://paywalled.example.com/report',
      })

    expect(batchRes.status).toBe(200)
    expect(batchRes.body.items).toHaveLength(2)
    expect(batchRes.body.items[0].status).toBe('ok')
    expect(batchRes.body.items[1]).toMatchObject({
      status: 'unable_to_process',
      url: 'https://paywalled.example.com/report',
      attempts: 3,
    })
    expect(batchRes.body.items[1].message).toMatch(/^UNABLE TO PROCESS: .+\. Please paste the article text\.$/)

    const failedItemId = batchRes.body.items[1].itemId
    const batchId = batchRes.body.batchId

    // Pasted article text fallback replaces item #2 and passes sibling description
    const textFallback = await request(app)
      .post('/api/briefs/fallback')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        batchId,
        itemId: failedItemId,
        originalUrl: 'https://paywalled.example.com/report',
        category: 'Industry',
        pastedText: 'OSAT output tripled to 1.2 million units per day in Q3 in Gujarat.',
        existingDescriptions: [batchRes.body.items[0].description],
      })
    expect(textFallback.status).toBe(200)
    expect(textFallback.body.item.status).toBe('ok')
    expect(textFallback.body.item.url).toBe('https://paywalled.example.com/report')
    expect(textFallback.body.item.plainText.split('\n\n')[1]).toBe('https://paywalled.example.com/report')

    // Reject spoofed non-PDF file on multipart /api/briefs/fallback
    const badPdf = await request(app)
      .post('/api/briefs/fallback')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field(
        'payload',
        JSON.stringify({
          batchId,
          itemId: failedItemId,
          originalUrl: 'https://paywalled.example.com/report',
          category: 'Industry',
        }),
      )
      .attach('file', FAKE_HTML_BYTES, { filename: 'spoof.pdf', contentType: 'application/pdf' })
    expect(badPdf.status).toBe(400)
    expect(badPdf.body.error.code).toBe('INVALID_FILE_TYPE')

    // Valid %PDF- upload fallback succeeds and deletes temporary Gemini file immediately
    const pdfFallback = await request(app)
      .post('/api/briefs/fallback')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .field(
        'payload',
        JSON.stringify({
          batchId,
          itemId: failedItemId,
          originalUrl: 'https://paywalled.example.com/report',
          category: 'Industry',
          existingDescriptions: [batchRes.body.items[0].description],
        }),
      )
      .attach('file', PDF_BYTES, { filename: 'report.pdf', contentType: 'application/pdf' })
    expect(pdfFallback.status).toBe(200)
    expect(pdfFallback.body.item.status).toBe('ok')
    expect(uploadSpy).toHaveBeenCalledTimes(1)
    expect(deleteSpy).toHaveBeenCalledWith({ name: 'files/fallback-pdf-1' })

    // Retry single URL endpoint succeeds once URL becomes accessible
    const retryRes = await request(app)
      .post('/api/briefs/retry-url')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        batchId,
        itemId: failedItemId,
        url: 'https://paywalled.example.com/report',
        category: 'Industry',
      })
    expect(retryRes.status).toBe(200)
    expect(retryRes.body.item.status).toBe('ok')
    expect(retryRes.body.item.url).toBe('https://paywalled.example.com/report')

    // Follow-up refinement in Link Brief mode disables googleSearch
    const followUp = await request(app)
      .post('/api/summaries/follow-up')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        generationSessionId: batchRes.body.generationSessionId,
        followUpPrompt: 'Tighten the wording slightly.',
      })
    expect(followUp.status).toBe(200)
    expect(followUp.body.mode).toBe('link_brief')
    expect(followUp.body.items).toHaveLength(2)

    // Saving a link_brief preserves user's exact URLs in Postgres for reopen while keeping research mode isolated
    const saved = await request(app)
      .post('/api/summaries')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        mode: 'link_brief',
        category: 'Industry',
        brandName: '',
        sector: 'Tech',
        prompt: 'https://ok-story.example.com',
        dateRange: '7 days',
        title: batchRes.body.items[0].headline,
        lede: batchRes.body.items[0].description,
        shortVersion: batchRes.body.items[0].description,
        keyPoints: [],
        whyItMatters: 'Source-only link brief.',
        readTime: '1 min read',
        linkBriefItems: [batchRes.body.items[0]],
      })
    expect(saved.status).toBe(201)
    expect(saved.body.summary.mode).toBe('link_brief')
    expect(saved.body.summary.linkBriefItems[0].url).toBe('https://ok-story.example.com')

    const reopened = await request(app)
      .get(`/api/summaries/${saved.body.summary.id}`)
      .set('Cookie', cookie)
    expect(reopened.status).toBe(200)
    expect(reopened.body.summary.mode).toBe('link_brief')
    expect(reopened.body.summary.linkBriefItems[0].url).toBe('https://ok-story.example.com')
  })

  it('routes 0-URL prompts to Research Mode cleanly without breaking existing workflow', async () => {
    const user = await createAuthedUser('research@example.com')
    const fakeGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async () => ({
          text: JSON.stringify({
            title: 'Semiconductor Demand Holds Steady',
            lede: 'Global chip shipments edged up this quarter.',
            shortVersion: 'Foundry orders stabilized across mobile SoCs.',
            keyPoints: [{ lead: 'Orders.', body: 'Foundry utilization rose to 82%.' }],
            whyItMatters: 'Relevant to component planning.',
            dateRangeUsed: '7 days',
            readTime: '2 min read',
            noRecentNews: false,
          }),
          candidates: [
            {
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: 'https://example.org/chips', title: 'Chip Report', domain: 'example.org' } },
                ],
              },
            },
          ],
        })),
      },
    }

    const app = createApp({ pool, env: testEnv, geminiClient: fakeGemini })
    const cookie = await loginAs(app, 'research@example.com', user.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        category: 'Industry',
        prompt: 'Latest semiconductor demand trends',
      })

    expect(res.status).toBe(200)
    expect(res.body.mode).toBe('research')
    expect(res.body.result.title).toBe('Semiconductor Demand Holds Steady')
    expect(res.body.result.sources).toHaveLength(1)
  })
})

describe('Hardcoded 60-80 Word, Headline Script, English Body & Live Personalise Enforcement', () => {
  const words68 =
    'HMD appears set to introduce its Solo lineup in select global markets with the Solo 2, a higher-end budget handset tipped by Evan Blass on December 15, 2026. Purported renders display a black colourway featuring a flat rear panel, a pill-shaped camera island, an LED ring flash, and a flat hole-punch screen bordered by thick bezels, though HMD has not confirmed launch plans or pricing details yet.'

  it('deterministically counts words, detects foreign non-Hindi headlines, and catches non-English body leaks', () => {
    expect(countWords('India exports surged 44.5% to $31.97 billion in H1 FY27—up sharply!')).toBe(12)
    expect(countWords('India exports surged 44.5% to $31.97 billion in H1 FY27!')).toBe(10)
    expect(countWords('भारत में स्मार्टफोन निर्यात 57% बढ़ा')).toBe(6)
    expect(countWords(words68)).toBeGreaterThanOrEqual(60)
    expect(countWords(words68)).toBeLessThanOrEqual(80)

    expect(needsHeadlineTranslation('Apple expands Chennai display assembly operations in Q4')).toBe(false)
    expect(needsHeadlineTranslation('भारत में स्मार्टफोन निर्यात 57% बढ़ा')).toBe(false)
    expect(needsHeadlineTranslation('தமிழ்நாட்டில் புதிய செமிகண்டக்டர் ஆலை திறப்பு')).toBe(true)
    expect(needsHeadlineTranslation('富士通が次世代AIチップを発表')).toBe(true)

    expect(hasNonEnglishBodyLeak(words68)).toBe(false)
    expect(hasNonEnglishBodyLeak('कंपनी ने भारत में नया स्मार्टफोन लॉन्च किया है और इसकी कीमत ₹14,999 है।')).toBe(true)
  })

  it('hardcodes 60-80 word limits, Hindi-only Devanagari exception, and Personalise directives in prompts', () => {
    const instr = buildLinkBriefSystemInstruction({
      brandName: 'Lava',
      industry: 'Mobile',
      competitors: ['Xiaomi', 'Realme'],
      category: 'Competition',
      personalise: {
        focus: 'Product & Specs',
        tone: 'Executive Direct',
        audience: 'Leadership / CXO',
        steering: 'Highlight India pricing and battery specs first.',
      },
    })

    expect(instr).toMatch(/60\s*(?:to|and|–|-)\s*80\s*words/i)
    expect(instr).toContain('Marathi')
    expect(instr).toContain('ALWAYS be written in English')
    expect(instr).toContain('Product & Specs')
    expect(instr).toContain('Executive Direct')
    expect(instr).toContain('Leadership / CXO')
    expect(instr).toContain('Highlight India pricing and battery specs first.')
    expect(instr).toContain('NEVER override')

    const blockDefault = buildPersonalisationBlock(
      { focus: 'Balanced', tone: 'Neutral Editorial', audience: 'PR & Comms Team', steering: '' },
      'Tech',
    )
    const blockCustom = buildPersonalisationBlock(
      { focus: 'Business & Market Impact', tone: 'Crisp Analytical', audience: 'Leadership / CXO', steering: 'Focus on margin impact.' },
      'Mobile',
    )
    expect(blockCustom).not.toBe(blockDefault)
  })

  it('repairs out-of-range word counts (<60 / >80), translates non-Hindi headlines & non-English descriptions, and wires Personalise end-to-end', async () => {
    const user = await createAuthedUser('hardcode@example.com')
    const short45 =
      'HMD plans to launch its Solo 2 smartphone soon in global markets after new renders surfaced online. The device features a flat rear cover, an LED ring flash, a pill camera bump, and thick screen bezels ahead of any official confirmation from the company.'
    const words66 =
      'HMD plans to introduce the Solo 2 smartphone in select global markets after leaked renders appeared online, according to Evan Blass on December 15, 2026. Images show a black finish paired with a flat back cover, a pill-shaped rear camera housing, an integrated LED ring flash, and a hole-punch display with thick bezels, though the brand has not confirmed any launch timeline.'

    const capturedSystemInstructions: string[] = []
    const fakeGemini: GeminiClientLike = {
      models: {
        generateContent: vi.fn(async ({ contents, config }) => {
          capturedSystemInstructions.push(String(config?.systemInstruction ?? ''))
          const textBlob = JSON.stringify(contents)

          if (textBlob.includes('WordCountRepair')) {
            return {
              text: JSON.stringify({
                unableToProcess: false,
                headline: 'South Korea Expands Fab Subsidies for Mobile Chips',
                description: words66,
              }),
            }
          }
          if (textBlob.includes('ScriptRepair')) {
            return {
              text: JSON.stringify({
                unableToProcess: false,
                headline: 'South Korea Expands Fab Subsidies for Mobile Chips',
                description: words66,
              }),
            }
          }

          if (textBlob.includes('https://tamil-news.example.com/fab')) {
            return {
              text: JSON.stringify({
                unableToProcess: false,
                headline: 'தமிழ்நாட்டில் புதிய சிப் ஆலை திறப்பு',
                description: short45,
              }),
              candidates: [
                {
                  urlContextMetadata: {
                    urlMetadata: [
                      { retrievedUrl: 'https://tamil-news.example.com/fab', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
                    ],
                  },
                },
              ],
            }
          }

          if (textBlob.includes('https://hindi-news.example.com/mobile')) {
            return {
              text: JSON.stringify({
                unableToProcess: false,
                headline: 'भारत में नए 5G फोन की कीमत ₹14,999 से शुरू',
                description: words68,
              }),
              candidates: [
                {
                  urlContextMetadata: {
                    urlMetadata: [
                      { retrievedUrl: 'https://hindi-news.example.com/mobile', urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' },
                    ],
                  },
                },
              ],
            }
          }

          return {
            text: JSON.stringify({
              unableToProcess: false,
              headline: 'Fallback Chip Fab Report',
              description: words66,
            }),
          }
        }),
      },
    }

    const app = createApp({ pool, env: testEnv, geminiClient: fakeGemini })
    const cookie = await loginAs(app, 'hardcode@example.com', user.password)

    const res = await request(app)
      .post('/api/summaries/generate')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        category: 'Competition',
        sector: 'Mobile',
        prompt: 'https://tamil-news.example.com/fab\nhttps://hindi-news.example.com/mobile',
        personalise: {
          focus: 'Business & Market Impact',
          tone: 'Crisp Analytical',
          audience: 'Leadership / CXO',
          steering: 'Lead with subsidy allocation amounts.',
        },
      })

    expect(res.status).toBe(200)
    expect(res.body.mode).toBe('link_brief')
    expect(res.body.items).toHaveLength(2)

    // Item 1: Tamil headline translated to English + description repaired into 60-80 words
    expect(res.body.items[0].headline).toBe('South Korea Expands Fab Subsidies for Mobile Chips')
    expect(countWords(res.body.items[0].description)).toBeGreaterThanOrEqual(60)
    expect(countWords(res.body.items[0].description)).toBeLessThanOrEqual(80)

    // Item 2: Hindi Devanagari headline preserved verbatim untouched + English 60-80 word summary
    expect(res.body.items[1].headline).toBe('भारत में नए 5G फोन की कीमत ₹14,999 से शुरू')
    expect(countWords(res.body.items[1].description)).toBeGreaterThanOrEqual(60)
    expect(countWords(res.body.items[1].description)).toBeLessThanOrEqual(80)

    // Personalise directives wired into every Gemini systemInstruction
    expect(capturedSystemInstructions[0]).toContain('Business & Market Impact')
    expect(capturedSystemInstructions[0]).toContain('Lead with subsidy allocation amounts.')

    // Retry & Fallback endpoints also honor per-request personalise override
    const retryRes = await request(app)
      .post('/api/briefs/retry-url')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        batchId: res.body.batchId,
        itemId: res.body.items[0].itemId,
        url: 'https://tamil-news.example.com/fab',
        category: 'Competition',
        sector: 'Mobile',
        personalise: {
          focus: 'PR & Sentiment',
          tone: 'Executive Direct',
          audience: 'PR & Comms Team',
          steering: 'Note spokesperson framing.',
        },
      })
    expect(retryRes.status).toBe(200)
    expect(capturedSystemInstructions.some((s) => s.includes('Note spokesperson framing.'))).toBe(true)

    const fallbackRes = await request(app)
      .post('/api/briefs/fallback')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Requested-With', 'fetch')
      .send({
        batchId: res.body.batchId,
        itemId: res.body.items[0].itemId,
        originalUrl: 'https://tamil-news.example.com/fab',
        category: 'Competition',
        sector: 'Mobile',
        pastedText: 'South Korea unveiled expanded semiconductor fab subsidies for domestic mobile chip makers in Q4.',
        personalise: {
          focus: 'Product & Specs',
          tone: 'Crisp Analytical',
          audience: 'Product & Strategy',
          steering: 'Highlight fab node sizes.',
        },
      })
    expect(fallbackRes.status).toBe(200)
    expect(capturedSystemInstructions.some((s) => s.includes('Highlight fab node sizes.'))).toBe(true)
  })
})
