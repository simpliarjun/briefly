import crypto from 'node:crypto'
import type { GenerateContentConfig } from '@google/genai'
import { z } from 'zod'
import { loadBrandConfig } from '../config/brand.js'
import type { AppEnv } from '../config/env.js'
import { ApiError } from '../middleware/errorHandler.js'
import {
  buildLinkBriefFollowUpPrompt,
  buildLinkBriefSystemInstruction,
  buildLinkBriefUserPrompt,
  buildPublisherCleanupPrompt,
} from '../prompts/linkBrief.js'
import { logger } from '../utils/logger.js'
import type { UserPreferences } from './accounts.js'
import {
  assemblePlainText,
  findPublisherLeaks,
  formatBatchPlainText,
  type LinkBriefItem,
  sanitizeBriefText,
} from './briefValidator.js'
import {
  type ActiveSessionRegistry,
  type Category,
  type GeminiClientLike,
  type GeminiGenerateResponse,
  type GeminiUploadedFileRef,
  isModelUnavailableError,
  mapEffortToThinkingLevel,
  mapGeminiError,
  type NoteContext,
  runSingleModelWithTransientRetry,
  waitWithAbort,
} from './gemini.js'

const MAX_URL_ATTEMPTS = 3

const singleBriefResponseSchema = z.object({
  unableToProcess: z.boolean().optional().default(false),
  reason: z.string().trim().optional().default(''),
  headline: z.string().trim().optional().default(''),
  description: z.string().trim().optional().default(''),
})

const followUpBriefsResponseSchema = z.object({
  items: z.array(
    z.object({
      url: z.string().trim().optional(),
      headline: z.string().trim().min(1),
      description: z.string().trim().min(1),
    }),
  ),
})

const SINGLE_LINK_BRIEF_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['unableToProcess'],
  properties: {
    unableToProcess: { type: 'boolean' },
    reason: { type: 'string' },
    headline: { type: 'string' },
    description: { type: 'string' },
  },
}

const FOLLOW_UP_BRIEFS_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['headline', 'description'],
        properties: {
          url: { type: 'string' },
          headline: { type: 'string' },
          description: { type: 'string' },
        },
      },
    },
  },
}

function buildUnableMessage(reason: string): { reason: string; message: string } {
  const clean =
    sanitizeBriefText(reason).replace(/\.+$/, '') || 'Article content could not be read'
  return {
    reason: clean,
    message: `UNABLE TO PROCESS: ${clean}. Please paste the article text.`,
  }
}

function resolveBrandContext(
  env: AppEnv,
  category: Category,
  brandName?: string,
  sector?: string,
  competitors?: string[],
) {
  const cfg = loadBrandConfig(env.BRAND_CONFIG_JSON)
  const resolvedSector = sector?.trim() || cfg.sectors[0] || 'Tech'
  const resolvedBrand = brandName?.trim() || cfg.defaultBrandName || ''
  const resolvedCompetitors =
    competitors && competitors.length > 0
      ? competitors
      : cfg.competitorsBySector[resolvedSector] ?? []

  return {
    brandName: resolvedBrand,
    industry: resolvedSector,
    competitors: resolvedCompetitors,
    category,
  }
}

async function callLinkBriefModel(
  client: GeminiClientLike,
  env: AppEnv,
  params: {
    systemInstruction: string
    contents: unknown
    useUrlContext: boolean
    responseJsonSchema?: Record<string, unknown>
    signal: AbortSignal
  },
): Promise<GeminiGenerateResponse> {
  const config: GenerateContentConfig = {
    systemInstruction: params.systemInstruction,
    // Strictly never attach googleSearch in Link Brief Mode
    ...(params.useUrlContext ? { tools: [{ urlContext: {} }] } : {}),
    responseMimeType: 'application/json',
    responseJsonSchema: params.responseJsonSchema ?? SINGLE_LINK_BRIEF_JSON_SCHEMA,
    maxOutputTokens: env.GEMINI_MAX_OUTPUT_TOKENS,
    thinkingConfig: { thinkingLevel: mapEffortToThinkingLevel(env.GEMINI_EFFORT) },
    abortSignal: params.signal,
  }

  try {
    return await runSingleModelWithTransientRetry(
      client,
      { model: env.GEMINI_MODEL, contents: params.contents, config },
      params.signal,
    )
  } catch (err) {
    if (params.signal.aborted || (err instanceof Error && err.name === 'AbortError')) throw err
    if (
      env.GEMINI_FALLBACK_MODEL &&
      env.GEMINI_FALLBACK_MODEL !== env.GEMINI_MODEL &&
      isModelUnavailableError(err)
    ) {
      logger.warn(
        { primaryModel: env.GEMINI_MODEL, fallbackModel: env.GEMINI_FALLBACK_MODEL },
        'Primary Gemini model unavailable in Link Brief mode, switching to fallback',
      )
      return await runSingleModelWithTransientRetry(
        client,
        { model: env.GEMINI_FALLBACK_MODEL, contents: params.contents, config },
        params.signal,
      )
    }
    throw err
  }
}

type ParsedModelBrief =
  | { ok: true; headline: string; description: string }
  | { ok: false; reason: string }

function parseSingleBriefResponse(
  response: GeminiGenerateResponse,
  usedUrlContext: boolean,
): ParsedModelBrief {
  const urlMeta = response.candidates?.[0]?.urlContextMetadata?.urlMetadata
  if (
    usedUrlContext &&
    Array.isArray(urlMeta) &&
    urlMeta.length > 0 &&
    !urlMeta.some((entry) => entry.urlRetrievalStatus === 'URL_RETRIEVAL_STATUS_SUCCESS')
  ) {
    const rawText = (response.text || '').trim()
    if (rawText.startsWith('{')) {
      try {
        const parsed = singleBriefResponseSchema.safeParse(JSON.parse(rawText))
        if (parsed.success && parsed.data.reason) {
          return { ok: false, reason: parsed.data.reason }
        }
      } catch {
        // ignore JSON parse failure when urlRetrievalStatus already indicates retrieval failure
      }
    }
    return { ok: false, reason: 'Could not retrieve readable content from this URL' }
  }

  const rawText = (response.text || '').trim()
  if (!rawText) {
    return { ok: false, reason: 'Empty response returned for article' }
  }

  const plainUnable = rawText.match(/^UNABLE TO PROCESS:\s*(.+?)(?:\.\s*Please paste.*)?$/i)
  if (plainUnable) {
    return { ok: false, reason: plainUnable[1] }
  }

  const jsonSlice = rawText.match(/\{[\s\S]*\}/)?.[0] ?? rawText
  try {
    const parsed = singleBriefResponseSchema.parse(JSON.parse(jsonSlice))
    if (parsed.unableToProcess) {
      return { ok: false, reason: parsed.reason || 'Article could not be accessed or read' }
    }
    const unableInline = parsed.headline.match(/^UNABLE TO PROCESS:\s*(.+?)(?:\.\s*Please paste.*)?$/i)
    if (unableInline) {
      return { ok: false, reason: unableInline[1] }
    }
    if (!parsed.headline.trim() || !parsed.description.trim()) {
      return { ok: false, reason: 'Article body could not be extracted' }
    }
    return { ok: true, headline: parsed.headline, description: parsed.description }
  } catch {
    return { ok: false, reason: 'Could not parse structured article brief' }
  }
}

async function sanitizeAndGuardPublisherLeak(
  client: GeminiClientLike,
  env: AppEnv,
  systemInstruction: string,
  url: string,
  rawHeadline: string,
  rawDescription: string,
  signal: AbortSignal,
): Promise<{ headline: string; description: string; plainText: string }> {
  const headline = sanitizeBriefText(rawHeadline)
  let description = sanitizeBriefText(rawDescription)

  const leakedTokens = findPublisherLeaks(description, url)
  if (leakedTokens.length > 0) {
    try {
      const cleanupRes = await callLinkBriefModel(client, env, {
        systemInstruction,
        contents: [
          {
            text: buildPublisherCleanupPrompt({
              url,
              headline,
              description,
              leakedTokens,
            }),
          },
        ],
        useUrlContext: false,
        signal,
      })
      const cleaned = parseSingleBriefResponse(cleanupRes, false)
      if (cleaned.ok) {
        description = sanitizeBriefText(cleaned.description)
      }
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) throw err
      logger.warn({ err, url }, 'Publisher-leak cleanup pass failed; returning original validated text')
    }
  }

  return {
    headline,
    description,
    plainText: assemblePlainText(headline, url, description),
  }
}

function isUpstreamQuotaError(err: unknown): boolean {
  if (err instanceof ApiError) return err.code === 'UPSTREAM_RATE_LIMIT'
  const status = (err as { status?: number })?.status
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return status === 429 || msg.includes('429') || msg.includes('resource_exhausted')
}

async function processSingleUrlWithAutoRetry(
  client: GeminiClientLike,
  env: AppEnv,
  params: {
    itemId: string
    url: string
    category: Category
    systemInstruction: string
    siblingDescriptions: string[]
    notes?: NoteContext[]
    allowThrowOnFirstQuotaError?: boolean
    signal: AbortSignal
  },
): Promise<LinkBriefItem> {
  const baseDelayMs = process.env.NODE_ENV === 'test' ? 10 : 1000
  let lastReason = 'Could not access article content'

  for (let attempt = 1; attempt <= MAX_URL_ATTEMPTS; attempt++) {
    if (params.signal.aborted) {
      const err = new Error('Aborted')
      err.name = 'AbortError'
      throw err
    }

    try {
      const response = await callLinkBriefModel(client, env, {
        systemInstruction: params.systemInstruction,
        contents: [
          {
            text: buildLinkBriefUserPrompt({
              url: params.url,
              category: params.category,
              siblingDescriptions: params.siblingDescriptions,
              notes: params.notes,
            }),
          },
        ],
        useUrlContext: true,
        signal: params.signal,
      })

      const parsed = parseSingleBriefResponse(response, true)
      if (parsed.ok) {
        const clean = await sanitizeAndGuardPublisherLeak(
          client,
          env,
          params.systemInstruction,
          params.url,
          parsed.headline,
          parsed.description,
          params.signal,
        )
        return {
          itemId: params.itemId,
          status: 'ok',
          url: params.url,
          headline: clean.headline,
          description: clean.description,
          plainText: clean.plainText,
          attempts: attempt,
        }
      }

      lastReason = parsed.reason
    } catch (err) {
      if (params.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err
      }
      if (isUpstreamQuotaError(err)) {
        if (params.allowThrowOnFirstQuotaError) {
          mapGeminiError(err)
        }
        lastReason = 'Rate limit temporarily busy while accessing this URL'
        break
      }
      lastReason = err instanceof Error ? err.message : 'Unable to fetch article URL'
    }

    if (attempt < MAX_URL_ATTEMPTS) {
      await waitWithAbort(baseDelayMs * attempt, params.signal)
    }
  }

  const unable = buildUnableMessage(lastReason)
  return {
    itemId: params.itemId,
    status: 'unable_to_process',
    url: params.url,
    reason: unable.reason,
    message: unable.message,
    attempts: MAX_URL_ATTEMPTS,
  }
}

export async function generateLinkBriefBatch(
  client: GeminiClientLike,
  registry: ActiveSessionRegistry,
  env: AppEnv,
  input: {
    sessionId?: string
    userId: string
    category: Category
    urls: string[]
    originalPrompt: string
    brandName: string
    sector: string
    competitors: string[]
    timeZone: string
    preferences: UserPreferences
    notes: NoteContext[]
    attachmentLabels: Array<{ kind: 'pdf' | 'image' | 'link'; label: string }>
  },
  signal: AbortSignal,
): Promise<{
  generationSessionId: string
  mode: 'link_brief'
  batchId: string
  items: LinkBriefItem[]
  plainText: string
}> {
  const brandCtx = resolveBrandContext(
    env,
    input.category,
    input.brandName,
    input.sector,
    input.competitors,
  )
  const systemInstruction = buildLinkBriefSystemInstruction(brandCtx)

  const items: LinkBriefItem[] = []
  const siblingDescriptions: string[] = []

  for (let i = 0; i < input.urls.length; i++) {
    const url = input.urls[i]
    const item = await processSingleUrlWithAutoRetry(client, env, {
      itemId: crypto.randomUUID(),
      url,
      category: input.category,
      systemInstruction,
      siblingDescriptions,
      notes: input.notes,
      allowThrowOnFirstQuotaError: i === 0,
      signal,
    })
    items.push(item)
    if (item.status === 'ok') {
      siblingDescriptions.push(item.description)
    }
  }

  const generationSessionId = input.sessionId ?? crypto.randomUUID()
  const now = Date.now()
  await registry.save({
    id: generationSessionId,
    userId: input.userId,
    category: input.category,
    brandName: brandCtx.brandName,
    sector: brandCtx.industry,
    competitors: brandCtx.competitors,
    originalPrompt: input.originalPrompt,
    dateRange: '7 days',
    timeZone: input.timeZone,
    preferences: input.preferences,
    notesSnapshot: input.notes,
    uploadedFiles: [],
    urls: input.urls,
    attachmentLabels: input.attachmentLabels,
    mode: 'link_brief',
    linkBriefItems: items,
    lastSummaryText: formatBatchPlainText(items),
    createdAt: now,
    lastAccessedAt: now,
  })

  return {
    generationSessionId,
    mode: 'link_brief',
    batchId: generationSessionId,
    items,
    plainText: formatBatchPlainText(items),
  }
}

export async function retryLinkBriefUrl(
  client: GeminiClientLike,
  registry: ActiveSessionRegistry,
  env: AppEnv,
  input: {
    userId: string
    batchId?: string
    itemId: string
    url: string
    category: Category
    brandName?: string
    sector?: string
    competitors?: string[]
    existingDescriptions?: string[]
  },
  signal: AbortSignal,
): Promise<{ item: LinkBriefItem }> {
  const session = input.batchId ? await registry.getOrLoad(input.batchId, input.userId) : null
  const brandCtx = resolveBrandContext(
    env,
    input.category,
    input.brandName ?? session?.brandName,
    input.sector ?? session?.sector,
    input.competitors ?? session?.competitors,
  )
  const siblingDescriptions =
    input.existingDescriptions && input.existingDescriptions.length > 0
      ? input.existingDescriptions
      : (session?.linkBriefItems ?? [])
          .filter((item): item is Extract<LinkBriefItem, { status: 'ok' }> =>
            item.status === 'ok' && item.itemId !== input.itemId,
          )
          .map((item) => item.description)

  const item = await processSingleUrlWithAutoRetry(client, env, {
    itemId: input.itemId,
    url: input.url,
    category: input.category,
    systemInstruction: buildLinkBriefSystemInstruction(brandCtx),
    siblingDescriptions,
    notes: session?.notesSnapshot,
    allowThrowOnFirstQuotaError: true,
    signal,
  })

  if (session) {
    const nextItems = (session.linkBriefItems ?? []).map((prev) =>
      prev.itemId === input.itemId ? item : prev,
    )
    session.linkBriefItems = nextItems
    session.lastSummaryText = formatBatchPlainText(nextItems)
    session.lastAccessedAt = Date.now()
    await registry.save(session)
  }

  return { item }
}

export async function recoverLinkBriefFallback(
  client: GeminiClientLike,
  registry: ActiveSessionRegistry,
  env: AppEnv,
  input: {
    userId: string
    batchId?: string
    itemId: string
    originalUrl: string
    category: Category
    pastedText?: string
    uploadedFile?: GeminiUploadedFileRef
    existingDescriptions?: string[]
  },
  signal: AbortSignal,
): Promise<{ item: LinkBriefItem }> {
  const session = input.batchId ? await registry.getOrLoad(input.batchId, input.userId) : null
  const brandCtx = resolveBrandContext(
    env,
    input.category,
    session?.brandName,
    session?.sector,
    session?.competitors,
  )
  const siblingDescriptions =
    input.existingDescriptions && input.existingDescriptions.length > 0
      ? input.existingDescriptions
      : (session?.linkBriefItems ?? [])
          .filter((item): item is Extract<LinkBriefItem, { status: 'ok' }> =>
            item.status === 'ok' && item.itemId !== input.itemId,
          )
          .map((item) => item.description)

  const systemInstruction = buildLinkBriefSystemInstruction(brandCtx)
  const userText = buildLinkBriefUserPrompt({
    url: input.originalUrl,
    category: input.category,
    pastedText: input.pastedText,
    hasPdf: Boolean(input.uploadedFile),
    siblingDescriptions,
    notes: session?.notesSnapshot,
  })

  const contents: unknown[] = [
    ...(input.uploadedFile
      ? [{ fileData: { fileUri: input.uploadedFile.uri, mimeType: input.uploadedFile.mimeType } }]
      : []),
    { text: userText },
  ]

  let response: GeminiGenerateResponse
  try {
    response = await callLinkBriefModel(client, env, {
      systemInstruction,
      contents,
      useUrlContext: false,
      signal,
    })
  } catch (err) {
    mapGeminiError(err)
  }

  const parsed = parseSingleBriefResponse(response, false)
  let item: LinkBriefItem
  if (!parsed.ok) {
    const unable = buildUnableMessage(parsed.reason)
    item = {
      itemId: input.itemId,
      status: 'unable_to_process',
      url: input.originalUrl,
      reason: unable.reason,
      message: unable.message,
      attempts: 1,
    }
  } else {
    const clean = await sanitizeAndGuardPublisherLeak(
      client,
      env,
      systemInstruction,
      input.originalUrl,
      parsed.headline,
      parsed.description,
      signal,
    )
    item = {
      itemId: input.itemId,
      status: 'ok',
      url: input.originalUrl,
      headline: clean.headline,
      description: clean.description,
      plainText: clean.plainText,
      attempts: 1,
    }
  }

  if (session) {
    const nextItems = (session.linkBriefItems ?? []).map((prev) =>
      prev.itemId === input.itemId ? item : prev,
    )
    session.linkBriefItems = nextItems
    session.lastSummaryText = formatBatchPlainText(nextItems)
    session.lastAccessedAt = Date.now()
    await registry.save(session)
  }

  return { item }
}

export async function followUpLinkBrief(
  client: GeminiClientLike,
  registry: ActiveSessionRegistry,
  env: AppEnv,
  input: {
    userId: string
    generationSessionId: string
    followUpPrompt: string
    extraNotes: NoteContext[]
    signal: AbortSignal
  },
): Promise<{
  generationSessionId: string
  mode: 'link_brief'
  batchId: string
  items: LinkBriefItem[]
  plainText: string
}> {
  const session = await registry.getOrLoad(input.generationSessionId, input.userId)
  if (!session) {
    throw new ApiError(
      'SESSION_NOT_FOUND',
      404,
      'Active summary session expired. Please generate a new summary.',
    )
  }

  const mergedNotes = [
    ...session.notesSnapshot,
    ...input.extraNotes.filter((n) => !session.notesSnapshot.some((prev) => prev.id === n.id)),
  ]
  const currentOkItems = (session.linkBriefItems ?? []).filter(
    (item): item is Extract<LinkBriefItem, { status: 'ok' }> => item.status === 'ok',
  )
  const targetUrls = currentOkItems.map((i) => i.url)
  const brandCtx = resolveBrandContext(
    env,
    session.category,
    session.brandName,
    session.sector,
    session.competitors,
  )
  const systemInstruction = buildLinkBriefSystemInstruction(brandCtx)

  const promptText = buildLinkBriefFollowUpPrompt({
    category: session.category,
    urls: targetUrls,
    currentItemsText: currentOkItems.map((i) => i.plainText).join('\n\n---\n\n'),
    followUpPrompt: input.followUpPrompt,
    notes: mergedNotes,
  })

  let response: GeminiGenerateResponse
  try {
    response = await callLinkBriefModel(client, env, {
      systemInstruction,
      contents: [{ text: promptText }],
      useUrlContext: targetUrls.length > 0,
      responseJsonSchema: FOLLOW_UP_BRIEFS_JSON_SCHEMA,
      signal: input.signal,
    })
  } catch (err) {
    mapGeminiError(err)
  }

  const rawText = (response.text || '').trim()
  const jsonSlice = rawText.match(/\{[\s\S]*\}/)?.[0] ?? rawText
  let refinedArray: Array<{ url?: string; headline: string; description: string }> = []
  try {
    const parsed = followUpBriefsResponseSchema.parse(JSON.parse(jsonSlice))
    refinedArray = parsed.items
  } catch {
    throw new ApiError('UPSTREAM_ERROR', 502, 'Could not refine Link Briefs cleanly. Please try again.')
  }

  const nextOkMap = new Map<string, LinkBriefItem>()
  for (let idx = 0; idx < currentOkItems.length; idx++) {
    const orig = currentOkItems[idx]
    const updated = refinedArray[idx]
    if (!updated) {
      nextOkMap.set(orig.itemId, orig)
      continue
    }
    const clean = await sanitizeAndGuardPublisherLeak(
      client,
      env,
      systemInstruction,
      orig.url,
      updated.headline,
      updated.description,
      input.signal,
    )
    nextOkMap.set(orig.itemId, {
      ...orig,
      headline: clean.headline,
      description: clean.description,
      plainText: clean.plainText,
    })
  }

  const updatedItems = (session.linkBriefItems ?? []).map((item) =>
    item.status === 'ok' ? nextOkMap.get(item.itemId) ?? item : item,
  )

  session.notesSnapshot = mergedNotes
  session.linkBriefItems = updatedItems
  session.lastSummaryText = formatBatchPlainText(updatedItems)
  session.lastAccessedAt = Date.now()
  await registry.save(session)

  return {
    generationSessionId: session.id,
    mode: 'link_brief',
    batchId: session.id,
    items: updatedItems,
    plainText: formatBatchPlainText(updatedItems),
  }
}
