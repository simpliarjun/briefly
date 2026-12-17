import crypto from 'node:crypto'
import { type NextFunction, type Request, type Response, Router } from 'express'
import multer from 'multer'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { AppEnv } from '../config/env.js'
import { ApiError } from '../middleware/errorHandler.js'
import {
  deleteGeminiFiles,
  MAX_ATTACHMENT_COUNT,
  uploadFilesToGemini,
} from '../services/attachments.js'
import {
  extractOrderedUrls,
  type LinkBriefItem,
  type SummaryMode,
} from '../services/briefValidator.js'
import {
  ActiveSessionRegistry,
  type Category,
  createDefaultGeminiClient,
  followUpGroundedSummary,
  type GeminiClientLike,
  type GeminiUploadedFileRef,
  generateGroundedSummary,
  type NoteContext,
} from '../services/gemini.js'
import {
  followUpLinkBrief,
  generateLinkBriefBatch,
} from '../services/linkBriefService.js'
import { discoverBrandNews } from '../services/discoveryService.js'
import { consumeDailyQuota, refundDailyQuota } from '../services/retention.js'

const categorySchema = z.enum(['Brand', 'Industry', 'Competition', 'General'])

export const personaliseSchema = z
  .object({
    focus: z
      .enum([
        'Balanced',
        'Business & Market Impact',
        'Product & Specs',
        'PR & Sentiment',
        'Executive Brief',
      ])
      .optional(),
    tone: z.enum(['Neutral Editorial', 'Crisp Analytical', 'Executive Direct']).optional(),
    audience: z.enum(['PR & Comms Team', 'Leadership / CXO', 'Product & Strategy']).optional(),
    steering: z.string().trim().max(200).optional(),
  })
  .optional()

const generateSchema = z.object({
  mode: z.enum(['auto', 'research', 'link_brief', 'discovery']).optional().default('auto'),
  category: categorySchema,
  prompt: z.string().trim().max(4000).default(''),
  brandName: z.string().trim().max(80).default(''),
  sector: z.string().trim().max(40).default(''),
  competitors: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  dateRange: z.enum(['7 days', '30 days']).default('7 days'),
  timeZone: z.string().trim().min(1).max(80).default('UTC'),
  noteIds: z.array(z.string().uuid()).max(20).default([]),
  links: z.array(z.string().trim().max(2000)).max(5).default([]),
  personalise: personaliseSchema,
})

const followUpSchema = z.object({
  generationSessionId: z.string().uuid(),
  followUpPrompt: z.string().trim().max(4000).default(''),
  noteIds: z.array(z.string().uuid()).max(20).default([]),
  personalise: personaliseSchema,
})

const linkBriefItemSchema = z.discriminatedUnion('status', [
  z.object({
    itemId: z.string().trim().min(1),
    status: z.literal('ok'),
    url: z.string().trim().min(1).max(2000),
    headline: z.string().trim().min(1).max(600),
    description: z.string().trim().min(1).max(8000),
    plainText: z.string().trim().min(1).max(10000),
    attempts: z.number().int().min(1).default(1),
  }),
  z.object({
    itemId: z.string().trim().min(1),
    status: z.literal('unable_to_process'),
    url: z.string().trim().min(1).max(2000),
    reason: z.string().trim().min(1).max(500),
    message: z.string().trim().min(1).max(600),
    attempts: z.number().int().min(1).default(1),
  }),
])

const saveSummarySchema = z.object({
  summaryId: z.string().uuid().optional(),
  mode: z.enum(['research', 'link_brief']).optional().default('research'),
  category: categorySchema,
  brandName: z.string().trim().max(80).default(''),
  sector: z.string().trim().max(40).default(''),
  prompt: z.string().trim().max(4000).default(''),
  dateRange: z.string().trim().min(1).max(40).default('7 days'),
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(500).optional(),
  lede: z.string().trim().min(1).max(4000),
  shortVersion: z.string().trim().min(1).max(12000),
  keyPoints: z
    .array(z.object({ lead: z.string().trim().min(1), body: z.string().trim().min(1) }))
    .max(20)
    .default([]),
  whyItMatters: z.string().trim().min(1).max(4000),
  readTime: z.string().trim().min(1).max(40).default('3 min read'),
  competitors: z.array(z.string().trim().max(80)).max(20).default([]),
  attachmentFilenames: z.array(z.string().trim().max(260)).max(10).default([]),
  usedNoteTitles: z.array(z.string().trim().max(120)).max(20).default([]),
  linkBriefItems: z.array(linkBriefItemSchema).max(10).optional().default([]),
})

const listQuerySchema = z.object({
  q: z.string().trim().max(200).optional().default(''),
  category: z.string().trim().optional().default('All categories'),
  range: z.string().trim().optional().default('Any time'),
  deleted: z.enum(['true', 'false']).optional().default('false'),
})

interface SummaryRow {
  id: string
  mode: SummaryMode
  category: Category
  brand_name: string
  sector: string
  title: string
  description: string
  prompt: string
  date_range: string
  lede: string
  short_version: string
  key_points: Array<{ lead: string; body: string }>
  why_it_matters: string
  read_time: string
  competitors: string[]
  attachment_filenames: string[]
  used_note_titles: string[]
  link_brief_items: LinkBriefItem[]
  deleted_at: Date | null
  created_at: Date
  updated_at: Date
  expires_at: Date
}

function toSummaryDto(row: SummaryRow) {
  return {
    id: row.id,
    mode: row.mode ?? 'research',
    category: row.category,
    brandName: row.brand_name,
    sector: row.sector,
    title: row.title,
    description: row.description,
    prompt: row.prompt,
    dateRange: row.date_range,
    lede: row.lede,
    shortVersion: row.short_version,
    keyPoints: row.key_points,
    whyItMatters: row.why_it_matters,
    readTime: row.read_time,
    competitors: row.competitors,
    attachmentFilenames: row.attachment_filenames,
    usedNoteTitles: row.used_note_titles,
    linkBriefItems: Array.isArray(row.link_brief_items) ? row.link_brief_items : [],
    deletedAt: row.deleted_at ? row.deleted_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
  }
}

async function loadUserNotes(pool: Pool, userId: string, noteIds: string[]): Promise<NoteContext[]> {
  if (noteIds.length === 0) return []
  const res = await pool.query<{ id: string; title: string; text: string; category: Category }>(
    'SELECT id, title, text, category FROM notes WHERE user_id = $1 AND id = ANY($2::uuid[])',
    [userId, noteIds],
  )
  return res.rows
}

export function createSummariesRouter(deps: {
  pool: Pool
  env: AppEnv
  geminiClient?: GeminiClientLike
  sessionRegistry: ActiveSessionRegistry
}): Router {
  const router = Router()
  const { pool, env, sessionRegistry } = deps

  const getGemini = () => deps.geminiClient ?? createDefaultGeminiClient(env.GEMINI_API_KEY)
  const maxSingleBytes = env.MAX_SINGLE_FILE_MB * 1024 * 1024
  const maxTotalBytes = env.MAX_UPLOAD_TOTAL_MB * 1024 * 1024
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxSingleBytes, files: MAX_ATTACHMENT_COUNT },
  })
  const maybeUploadFiles = (req: Request, res: Response, next: NextFunction) => {
    if (req.is('multipart/form-data')) {
      upload.array('files', MAX_ATTACHMENT_COUNT)(req, res, next)
      return
    }
    next()
  }

  router.post('/generate', maybeUploadFiles, async (req, res) => {
    let rawBody: unknown = req.body
    if (req.is('multipart/form-data') && typeof req.body?.payload === 'string') {
      try {
        rawBody = JSON.parse(req.body.payload)
      } catch {
        throw new ApiError('VALIDATION_ERROR', 400, 'Invalid multipart payload JSON.')
      }
    }
    const parsed = generateSchema.parse(rawBody)
    const orderedUrls = extractOrderedUrls(parsed.prompt, parsed.links)
    const isLinkBriefMode =
      parsed.mode === 'link_brief' || (parsed.mode === 'auto' && orderedUrls.length > 0)
    const rawFiles = (Array.isArray(req.files) ? req.files : []) as Array<{
      buffer: Buffer
      originalname: string
    }>

    const totalFileBytes = rawFiles.reduce((sum, f) => sum + f.buffer.length, 0)
    if (totalFileBytes > maxTotalBytes) {
      throw new ApiError(
        'PAYLOAD_TOO_LARGE',
        413,
        `Total attachments must be ${env.MAX_UPLOAD_TOTAL_MB} MB or smaller.`,
      )
    }

    if (rawFiles.length + parsed.links.length > MAX_ATTACHMENT_COUNT) {
      throw new ApiError(
        'ATTACHMENT_LIMIT_EXCEEDED',
        400,
        `You can attach up to ${MAX_ATTACHMENT_COUNT} items.`,
      )
    }

    if (
      !parsed.prompt &&
      parsed.noteIds.length === 0 &&
      orderedUrls.length === 0 &&
      rawFiles.length === 0
    ) {
      throw new ApiError(
        'VALIDATION_ERROR',
        400,
        'Enter a question, attach a file or link, or import a note.',
      )
    }

    const user = req.authUser!
    const notes = await loadUserNotes(pool, user.id, parsed.noteIds)
    const client = getGemini()
    const deleteFile = client.files
      ? (name: string) => client.files!.delete({ name }).then(() => undefined)
      : undefined
    await sessionRegistry.resetUserSessions(user.id, deleteFile)
    // Lazy cleanup of expired ephemeral files on serverless deployments
    await sessionRegistry.sweepExpired(deleteFile).catch(() => {})

    const abortController = new AbortController()
    const onAborted = () => abortController.abort()
    const onClose = () => {
      if (!res.writableFinished) abortController.abort()
    }
    req.on('aborted', onAborted)
    res.on('close', onClose)

    const sessionId = crypto.randomUUID()
    let uploadedFiles: GeminiUploadedFileRef[] = []
    let quotaCharged = false
    try {
      if (!isLinkBriefMode) {
        uploadedFiles = await uploadFilesToGemini(
          client,
          rawFiles,
          abortController.signal,
          maxSingleBytes,
        )
        await sessionRegistry.trackUploadedFiles(user.id, sessionId, uploadedFiles)
      }
      const dailyQuota = await consumeDailyQuota(
        pool,
        user.id,
        env.DAILY_GENERATION_LIMIT,
        env.GLOBAL_DAILY_GENERATION_LIMIT,
        env.GLOBAL_RPM_LIMIT,
      )
      quotaCharged = true

      if (isLinkBriefMode) {
        const batch = await generateLinkBriefBatch(
          client,
          sessionRegistry,
          env,
          {
            sessionId,
            userId: user.id,
            category: parsed.category,
            urls: orderedUrls,
            originalPrompt: parsed.prompt,
            brandName: parsed.brandName,
            sector: parsed.sector,
            competitors: parsed.competitors,
            timeZone: parsed.timeZone,
            preferences: user.preferences,
            personalise: parsed.personalise,
            notes,
            attachmentLabels: orderedUrls.map((u) => ({
              kind: 'link' as const,
              label: new URL(u).hostname,
            })),
          },
          abortController.signal,
        )
        res.json({
          ...batch,
          dailyQuota,
        })
      } else if (parsed.mode === 'discovery' && uploadedFiles.length === 0) {
        const discovery = await discoverBrandNews(
          client,
          sessionRegistry,
          env,
          {
            sessionId,
            userId: user.id,
            category: parsed.category,
            prompt: parsed.prompt,
            brandName: parsed.brandName,
            sector: parsed.sector,
            competitors: parsed.competitors,
            dateRange: parsed.dateRange,
            timeZone: parsed.timeZone,
            preferences: user.preferences,
            personalise: parsed.personalise,
            notes,
          },
          abortController.signal,
        )
        let effectiveQuota = dailyQuota
        if (discovery.refundQuota) {
          await refundDailyQuota(pool, user.id).catch(() => {})
          effectiveQuota = { ...dailyQuota, used: Math.max(0, dailyQuota.used - 1) }
        }
        if (discovery.result.retryAfterSeconds) {
          res.setHeader('Retry-After', String(discovery.result.retryAfterSeconds))
        }
        res.json({
          generationSessionId: discovery.generationSessionId,
          mode: 'discovery',
          result: discovery.result,
          dailyQuota: effectiveQuota,
        })
      } else {
        const generated = await generateGroundedSummary(
          client,
          sessionRegistry,
          env,
          {
            sessionId,
            userId: user.id,
            category: parsed.category,
            prompt: parsed.prompt,
            brandName: parsed.brandName,
            sector: parsed.sector,
            competitors: parsed.competitors,
            dateRange: parsed.dateRange,
            timeZone: parsed.timeZone,
            preferences: user.preferences,
            personalise: parsed.personalise,
            notes,
            uploadedFiles,
            urls: orderedUrls,
            attachmentLabels: [
              ...uploadedFiles.map((f) => ({
                kind: (f.mimeType === 'application/pdf' ? 'pdf' : 'image') as 'pdf' | 'image',
                label: f.originalName,
              })),
            ],
          },
          abortController.signal,
        )
        res.json({
          ...generated,
          mode: 'research',
          dailyQuota,
        })
      }
    } catch (err) {
      if (quotaCharged) {
        await refundDailyQuota(pool, user.id).catch(() => {})
      }
      await sessionRegistry.deleteSession(sessionId, user.id, deleteFile).catch(() => {})
      await deleteGeminiFiles(client, uploadedFiles).catch(() => {})
      if (abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        if (!res.headersSent) res.status(499).end()
        return
      }
      throw err
    } finally {
      req.off('aborted', onAborted)
      res.off('close', onClose)
    }
  })

  router.post('/follow-up', async (req, res) => {
    const parsed = followUpSchema.parse(req.body)
    if (!parsed.followUpPrompt && parsed.noteIds.length === 0) {
      throw new ApiError('VALIDATION_ERROR', 400, 'Enter a follow-up question or import a note.')
    }

    const user = req.authUser!
    const extraNotes = await loadUserNotes(pool, user.id, parsed.noteIds)

    // Verify session exists before charging quota
    const existingSession = await sessionRegistry.getOrLoad(parsed.generationSessionId, user.id)
    if (!existingSession) {
      throw new ApiError(
        'SESSION_NOT_FOUND',
        404,
        'Active summary session expired. Please generate a new summary.',
      )
    }

    const dailyQuota = await consumeDailyQuota(
      pool,
      user.id,
      env.DAILY_GENERATION_LIMIT,
      env.GLOBAL_DAILY_GENERATION_LIMIT,
      env.GLOBAL_RPM_LIMIT,
    )
    const abortController = new AbortController()
    const onAborted = () => abortController.abort()
    const onClose = () => {
      if (!res.writableFinished) abortController.abort()
    }
    req.on('aborted', onAborted)
    res.on('close', onClose)

    try {
      const client = getGemini()
      if (existingSession.mode === 'link_brief') {
        const refined = await followUpLinkBrief(client, sessionRegistry, env, {
          userId: user.id,
          generationSessionId: parsed.generationSessionId,
          followUpPrompt: parsed.followUpPrompt,
          personalise: parsed.personalise,
          extraNotes,
          signal: abortController.signal,
        })
        res.json({ ...refined, dailyQuota })
      } else {
        const refined = await followUpGroundedSummary(client, sessionRegistry, env, {
          userId: user.id,
          generationSessionId: parsed.generationSessionId,
          followUpPrompt: parsed.followUpPrompt,
          personalise: parsed.personalise,
          extraNotes,
          signal: abortController.signal,
        })
        res.json({ ...refined, mode: 'research', dailyQuota })
      }
    } catch (err) {
      await refundDailyQuota(pool, user.id).catch(() => {})
      if (abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        if (!res.headersSent) res.status(499).end()
        return
      }
      throw err
    } finally {
      req.off('aborted', onAborted)
      res.off('close', onClose)
    }
  })

  router.post('/session/reset', async (req, res) => {
    const sessionId = typeof req.body?.generationSessionId === 'string' ? req.body.generationSessionId : undefined
    const client = deps.geminiClient ?? (env.GEMINI_API_KEY.trim() ? createDefaultGeminiClient(env.GEMINI_API_KEY) : undefined)
    const deleteFile = client?.files ? (name: string) => client.files!.delete({ name }).then(() => undefined) : undefined

    if (sessionId) {
      await sessionRegistry.deleteSession(sessionId, req.authUser!.id, deleteFile)
    } else {
      await sessionRegistry.resetUserSessions(req.authUser!.id, deleteFile)
    }
    res.status(204).end()
  })

  router.get('/', async (req, res) => {
    const query = listQuerySchema.parse(req.query)
    const userId = req.authUser!.id
    const showDeleted = query.deleted === 'true'

    const conditions: string[] = ['user_id = $1', 'expires_at > NOW()']
    const params: unknown[] = [userId]

    if (showDeleted) {
      conditions.push("deleted_at IS NOT NULL AND deleted_at > NOW() - INTERVAL '30 days'")
    } else {
      conditions.push('deleted_at IS NULL')
    }

    if (query.category && query.category !== 'All categories') {
      params.push(query.category)
      conditions.push(`category = $${params.length}`)
    }

    if (!showDeleted && query.range && query.range !== 'Any time') {
      if (query.range === 'Today') {
        conditions.push("created_at >= date_trunc('day', NOW())")
      } else if (query.range === 'Last 7 days') {
        conditions.push("created_at >= NOW() - INTERVAL '7 days'")
      } else if (query.range === 'Last 30 days') {
        conditions.push("created_at >= NOW() - INTERVAL '30 days'")
      }
    }

    if (query.q) {
      params.push(`%${query.q}%`)
      conditions.push(`(title ILIKE $${params.length} OR description ILIKE $${params.length} OR short_version ILIKE $${params.length} OR link_brief_items::text ILIKE $${params.length})`)
    }

    const orderCol = showDeleted ? 'deleted_at DESC' : 'created_at DESC'
    const result = await pool.query<SummaryRow>(
      `SELECT id, mode, category, brand_name, sector, title, description, prompt, date_range,
              lede, short_version, key_points, why_it_matters, read_time, competitors,
              attachment_filenames, used_note_titles, link_brief_items, deleted_at, created_at, updated_at, expires_at
       FROM summaries
       WHERE ${conditions.join(' AND ')}
       ORDER BY ${orderCol}
       LIMIT 100`,
      params,
    )
    res.json({ summaries: result.rows.map(toSummaryDto) })
  })

  router.get('/:id', async (req, res) => {
    const id = z.string().uuid().parse(req.params.id)
    const result = await pool.query<SummaryRow>(
      `SELECT id, mode, category, brand_name, sector, title, description, prompt, date_range,
              lede, short_version, key_points, why_it_matters, read_time, competitors,
              attachment_filenames, used_note_titles, link_brief_items, deleted_at, created_at, updated_at, expires_at
       FROM summaries
       WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND expires_at > NOW()`,
      [id, req.authUser!.id],
    )
    if (!result.rowCount) {
      throw new ApiError('NOT_FOUND', 404, 'Summary not found.')
    }
    res.json({ summary: toSummaryDto(result.rows[0]) })
  })

  router.post('/', async (req, res) => {
    const body = saveSummarySchema.parse(req.body)
    const userId = req.authUser!.id
    const description = body.description?.trim() || body.lede.slice(0, 220)

    const persistedItems = body.mode === 'link_brief' ? body.linkBriefItems : []

    if (body.summaryId) {
      const updated = await pool.query<SummaryRow>(
        `UPDATE summaries
         SET mode = $3, category = $4, brand_name = $5, sector = $6, title = $7, description = $8,
             prompt = $9, date_range = $10, lede = $11, short_version = $12,
             key_points = $13::jsonb, why_it_matters = $14, read_time = $15,
             competitors = $16::jsonb, attachment_filenames = $17::jsonb,
             used_note_titles = $18::jsonb, link_brief_items = $19::jsonb, updated_at = NOW()
         WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND expires_at > NOW()
         RETURNING id, mode, category, brand_name, sector, title, description, prompt, date_range,
                   lede, short_version, key_points, why_it_matters, read_time, competitors,
                   attachment_filenames, used_note_titles, link_brief_items, deleted_at, created_at, updated_at, expires_at`,
        [
          body.summaryId,
          userId,
          body.mode,
          body.category,
          body.brandName,
          body.sector,
          body.title,
          description,
          body.prompt,
          body.dateRange,
          body.lede,
          body.shortVersion,
          JSON.stringify(body.keyPoints),
          body.whyItMatters,
          body.readTime,
          JSON.stringify(body.competitors),
          JSON.stringify(body.attachmentFilenames),
          JSON.stringify(body.usedNoteTitles),
          JSON.stringify(persistedItems),
        ],
      )
      if (!updated.rowCount) {
        throw new ApiError('NOT_FOUND', 404, 'Saved summary not found.')
      }
      res.status(200).json({ summary: toSummaryDto(updated.rows[0]) })
      return
    }

    const inserted = await pool.query<SummaryRow>(
      `INSERT INTO summaries (
         user_id, mode, category, brand_name, sector, title, description, prompt, date_range,
         lede, short_version, key_points, why_it_matters, read_time, competitors,
         attachment_filenames, used_note_titles, link_brief_items
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15::jsonb, $16::jsonb, $17::jsonb, $18::jsonb)
       RETURNING id, mode, category, brand_name, sector, title, description, prompt, date_range,
                 lede, short_version, key_points, why_it_matters, read_time, competitors,
                 attachment_filenames, used_note_titles, link_brief_items, deleted_at, created_at, updated_at, expires_at`,
      [
        userId,
        body.mode,
        body.category,
        body.brandName,
        body.sector,
        body.title,
        description,
        body.prompt,
        body.dateRange,
        body.lede,
        body.shortVersion,
        JSON.stringify(body.keyPoints),
        body.whyItMatters,
        body.readTime,
        JSON.stringify(body.competitors),
        JSON.stringify(body.attachmentFilenames),
        JSON.stringify(body.usedNoteTitles),
        JSON.stringify(persistedItems),
      ],
    )
    res.status(201).json({ summary: toSummaryDto(inserted.rows[0]) })
  })

  router.delete('/:id', async (req, res) => {
    const id = z.string().uuid().parse(req.params.id)
    const deleted = await pool.query(
      `UPDATE summaries
       SET deleted_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND expires_at > NOW()`,
      [id, req.authUser!.id],
    )
    if (!deleted.rowCount) {
      throw new ApiError('NOT_FOUND', 404, 'Summary not found.')
    }
    res.json({ ok: true, recoverableDays: 30 })
  })

  router.post('/:id/restore', async (req, res) => {
    const id = z.string().uuid().parse(req.params.id)
    const restored = await pool.query<SummaryRow>(
      `UPDATE summaries
       SET deleted_at = NULL, updated_at = NOW()
       WHERE id = $1 AND user_id = $2
         AND deleted_at IS NOT NULL
         AND deleted_at > NOW() - INTERVAL '30 days'
         AND expires_at > NOW()
       RETURNING id, mode, category, brand_name, sector, title, description, prompt, date_range,
                 lede, short_version, key_points, why_it_matters, read_time, competitors,
                 attachment_filenames, used_note_titles, link_brief_items, deleted_at, created_at, updated_at, expires_at`,
      [id, req.authUser!.id],
    )
    if (!restored.rowCount) {
      throw new ApiError('NOT_FOUND', 404, 'Summary cannot be restored or has expired.')
    }
    res.json({ summary: toSummaryDto(restored.rows[0]) })
  })

  return router
}
