import type { NextFunction, Request, Response } from 'express'
import { MulterError } from 'multer'
import { ZodError } from 'zod'
import { AccountError } from '../services/accounts.js'
import { logger } from '../utils/logger.js'

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        error: {
          code: 'FILE_TOO_LARGE',
          message: 'Each attached file must stay within the upload size limit.',
        },
      })
      return
    }
    const message =
      err.code === 'LIMIT_FILE_COUNT' ? 'You can attach up to 5 items.' : err.message
    res.status(400).json({
      error: {
        code: err.code === 'LIMIT_FILE_COUNT' ? 'ATTACHMENT_LIMIT_EXCEEDED' : 'VALIDATION_ERROR',
        message,
      },
    })
    return
  }

  if (err instanceof ZodError) {
    const message = err.issues.map((i) => i.message).join('; ') || 'Invalid request input.'
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message } })
    return
  }

  if (err instanceof AccountError || err instanceof ApiError) {
    if (err instanceof ApiError && err.retryAfterSeconds) {
      res.setHeader('Retry-After', String(err.retryAfterSeconds))
    }
    res.status(err.status).json({ error: { code: err.code, message: err.message } })
    return
  }

  logger.error({ err, requestId: req.id, path: req.path }, 'Unhandled server error')
  res.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' },
  })
}
