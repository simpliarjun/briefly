import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import express, { type Express } from 'express'
import helmet from 'helmet'
import type { Pool } from 'pg'
import { pinoHttp } from 'pino-http'
import type { AppEnv } from './config/env.js'
import { createRequireAuth, requirePasswordChanged } from './middleware/auth.js'
import { createCsrfMiddleware } from './middleware/csrf.js'
import { errorHandler } from './middleware/errorHandler.js'
import { createAuthRouter } from './routes/auth.js'
import { createBrandRouter } from './routes/brand.js'
import { createBriefsRouter } from './routes/briefs.js'
import { createCronRouter } from './routes/cron.js'
import { createHealthRouter } from './routes/health.js'
import { createNotesRouter } from './routes/notes.js'
import { createProfileRouter } from './routes/profile.js'
import { createSummariesRouter } from './routes/summaries.js'
import { ActiveSessionRegistry, type GeminiClientLike } from './services/gemini.js'
import { logger } from './utils/logger.js'

export interface AppDeps {
  pool: Pool
  env: AppEnv
  geminiClient?: GeminiClientLike
  sessionRegistry?: ActiveSessionRegistry
}

export function createApp({ pool, env, geminiClient, sessionRegistry }: AppDeps): Express {
  const app = express()
  const registry = sessionRegistry ?? new ActiveSessionRegistry(pool)
  app.set('trust proxy', 1)

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'blob:', 'data:'],
          connectSrc: ["'self'"],
          frameSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
    }),
  )

  app.use(
    pinoHttp({
      logger,
      genReqId: () => crypto.randomUUID(),
    }),
  )

  app.use(express.json({ limit: '1mb' }))

  app.use('/api/health', createHealthRouter(pool))
  app.use('/api/cron', createCronRouter(pool, env, registry, geminiClient))
  app.use('/api', createCsrfMiddleware(env.APP_ORIGIN, env.NODE_ENV))
  app.use('/api/auth', createAuthRouter(pool, env, registry, geminiClient))

  const requireAuth = createRequireAuth(pool, env.NODE_ENV === 'production')
  app.use('/api/brand', requireAuth, requirePasswordChanged, createBrandRouter(env))
  app.use('/api/notes', requireAuth, requirePasswordChanged, createNotesRouter(pool))
  app.use('/api/profile', requireAuth, requirePasswordChanged, createProfileRouter(pool))
  app.use(
    '/api/summaries',
    requireAuth,
    requirePasswordChanged,
    createSummariesRouter({ pool, env, geminiClient, sessionRegistry: registry }),
  )
  app.use(
    '/api/briefs',
    requireAuth,
    requirePasswordChanged,
    createBriefsRouter({ pool, env, geminiClient, sessionRegistry: registry }),
  )

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'API route not found.' } })
  })

  if (env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist')
    if (fs.existsSync(distDir)) {
      app.use(
        express.static(distDir, {
          setHeaders: (res, filePath) => {
            if (filePath.endsWith('.html')) {
              res.setHeader('Cache-Control', 'no-cache')
            } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
              res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
            }
          },
        }),
      )
      app.get('/*splat', (_req, res) => {
        res.setHeader('Cache-Control', 'no-cache')
        res.sendFile(path.join(distDir, 'index.html'))
      })
    }
  }

  app.use(errorHandler)
  return app
}
