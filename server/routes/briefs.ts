import { type NextFunction, type Request, type Response, Router } from 'express'
import multer from 'multer'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { AppEnv } from '../config/env.js'
import { ApiError } from '../middleware/errorHandler.js'
import {
  deleteGeminiFiles,
  detectVerifiedFileType,
  uploadFilesToGemini,
} from '../services/attachments.js'
import {
  type ActiveSessionRegistry,
  createDefaultGeminiClient,
  type GeminiClientLike,
  type GeminiUploadedFileRef,
  validateExternalUrl,
} from '../services/gemini.js'
import {
  recoverLinkBriefFallback,
  retryLinkBriefUrl,
} from '../services/linkBriefService.js'
import { consumeDailyQuota, refundDailyQuota } from '../services/retention.js'
import { personaliseSchema } from './summaries.js'

const categorySchema = z.enum(['Brand', 'Industry', 'Competition', 'General'])

const retryUrlSchema = z.object({
  batchId: z.string().uuid().optional(),
  itemId: z.string().trim().min(1).max(100),
  url: z.string().trim().min(1).max(2000),
  category: categorySchema,
  sector: z.string().trim().max(40).optional(),
  personalise: personaliseSchema,
  existingDescriptions: z.array(z.string().trim().max(4000)).max(20).optional().default([]),
})

const fallbackSchema = z.object({
  batchId: z.string().uuid().optional(),
  itemId: z.string().trim().min(1).max(100),
  originalUrl: z.string().trim().min(1).max(2000),
  category: categorySchema,
  sector: z.string().trim().max(40).optional(),
  personalise: personaliseSchema,
  pastedText: z.string().trim().max(40000).optional().default(''),
  existingDescriptions: z.array(z.string().trim().max(4000)).max(20).optional().default([]),
})

export function createBriefsRouter(deps: {
  pool: Pool
  env: AppEnv
  geminiClient?: GeminiClientLike
  sessionRegistry: ActiveSessionRegistry
}): Router {
  const router = Router()
  const { pool, env, sessionRegistry } = deps
  const getGemini = () => deps.geminiClient ?? createDefaultGeminiClient(env.GEMINI_API_KEY)
  const maxSingleBytes = env.MAX_SINGLE_FILE_MB * 1024 * 1024

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxSingleBytes, files: 1 },
  })

  const maybeSinglePdf = (req: Request, res: Response, next: NextFunction) => {
    if (req.is('multipart/form-data')) {
      upload.single('file')(req, res, next)
      return
    }
    next()
  }

  router.post('/retry-url', async (req, res) => {
    const parsed = retryUrlSchema.parse(req.body)
    validateExternalUrl(parsed.url)

    const user = req.authUser!
    const client = getGemini()
    const abortController = new AbortController()
    const onAborted = () => abortController.abort()
    const onClose = () => {
      if (!res.writableFinished) abortController.abort()
    }
    req.on('aborted', onAborted)
    res.on('close', onClose)

    const dailyQuota = await consumeDailyQuota(
      pool,
      user.id,
      env.DAILY_GENERATION_LIMIT,
      env.GLOBAL_DAILY_GENERATION_LIMIT,
      env.GLOBAL_RPM_LIMIT,
    )

    try {
      const result = await retryLinkBriefUrl(
        client,
        sessionRegistry,
        env,
        {
          userId: user.id,
          batchId: parsed.batchId,
          itemId: parsed.itemId,
          url: parsed.url.trim(),
          category: parsed.category,
          sector: parsed.sector,
          preferences: user.preferences,
          personalise: parsed.personalise,
          existingDescriptions: parsed.existingDescriptions,
        },
        abortController.signal,
      )
      res.json({ ...result, dailyQuota })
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

  router.post('/fallback', maybeSinglePdf, async (req, res) => {
    let rawBody: unknown = req.body
    if (req.is('multipart/form-data') && typeof req.body?.payload === 'string') {
      try {
        rawBody = JSON.parse(req.body.payload)
      } catch {
        throw new ApiError('VALIDATION_ERROR', 400, 'Invalid multipart payload JSON.')
      }
    }

    const parsed = fallbackSchema.parse(rawBody)
    validateExternalUrl(parsed.originalUrl)

    const file = req.file
    if (file) {
      if (file.buffer.length > maxSingleBytes) {
        throw new ApiError(
          'FILE_TOO_LARGE',
          413,
          `PDF file must be ${env.MAX_SINGLE_FILE_MB} MB or smaller.`,
        )
      }
      const verifiedMime = detectVerifiedFileType(file.buffer)
      if (verifiedMime !== 'application/pdf') {
        throw new ApiError('INVALID_FILE_TYPE', 400, 'Upload a valid PDF file.')
      }
    } else if (!parsed.pastedText.trim()) {
      throw new ApiError(
        'VALIDATION_ERROR',
        400,
        'Paste the article text or upload a PDF file to continue.',
      )
    }

    const user = req.authUser!
    const client = getGemini()
    const abortController = new AbortController()
    const onAborted = () => abortController.abort()
    const onClose = () => {
      if (!res.writableFinished) abortController.abort()
    }
    req.on('aborted', onAborted)
    res.on('close', onClose)

    let uploadedFiles: GeminiUploadedFileRef[] = []
    let quotaCharged = false
    try {
      if (file) {
        uploadedFiles = await uploadFilesToGemini(
          client,
          [{ buffer: file.buffer, originalname: file.originalname || 'article.pdf' }],
          abortController.signal,
          maxSingleBytes,
        )
      }

      const dailyQuota = await consumeDailyQuota(
        pool,
        user.id,
        env.DAILY_GENERATION_LIMIT,
        env.GLOBAL_DAILY_GENERATION_LIMIT,
        env.GLOBAL_RPM_LIMIT,
      )
      quotaCharged = true

      const result = await recoverLinkBriefFallback(
        client,
        sessionRegistry,
        env,
        {
          userId: user.id,
          batchId: parsed.batchId,
          itemId: parsed.itemId,
          originalUrl: parsed.originalUrl.trim(),
          category: parsed.category,
          sector: parsed.sector,
          preferences: user.preferences,
          personalise: parsed.personalise,
          pastedText: parsed.pastedText,
          uploadedFile: uploadedFiles[0],
          existingDescriptions: parsed.existingDescriptions,
        },
        abortController.signal,
      )
      res.json({ ...result, dailyQuota })
    } catch (err) {
      if (quotaCharged) {
        await refundDailyQuota(pool, user.id).catch(() => {})
      }
      if (abortController.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        if (!res.headersSent) res.status(499).end()
        return
      }
      throw err
    } finally {
      await deleteGeminiFiles(client, uploadedFiles).catch(() => {})
      req.off('aborted', onAborted)
      res.off('close', onClose)
    }
  })

  return router
}
