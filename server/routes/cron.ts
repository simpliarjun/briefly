import crypto from 'node:crypto'
import { Router } from 'express'
import type { Pool } from 'pg'
import type { AppEnv } from '../config/env.js'
import { ApiError } from '../middleware/errorHandler.js'
import {
  type ActiveSessionRegistry,
  createDefaultGeminiClient,
  type GeminiClientLike,
} from '../services/gemini.js'
import { purgeExpiredData } from '../services/retention.js'

function isValidBearerToken(headerValue: string | undefined, expectedSecret: string): boolean {
  if (!expectedSecret || !headerValue) return false
  const prefix = 'Bearer '
  if (!headerValue.startsWith(prefix)) return false
  const provided = headerValue.slice(prefix.length)
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expectedSecret, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

export function createCronRouter(
  pool: Pool,
  env: AppEnv,
  sessionRegistry: ActiveSessionRegistry,
  geminiClient?: GeminiClientLike,
): Router {
  const router = Router()

  router.get('/maintenance', async (req, res) => {
    if (!isValidBearerToken(req.get('Authorization'), env.CRON_SECRET)) {
      throw new ApiError('UNAUTHORIZED', 401, 'Unauthorized cron invocation.')
    }

    const usersRes = await pool.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM users')
    const purged = await purgeExpiredData(pool)

    const client =
      geminiClient ??
      (env.GEMINI_API_KEY.trim() ? createDefaultGeminiClient(env.GEMINI_API_KEY) : undefined)
    const deleteFile = client?.files
      ? (name: string) => client.files!.delete({ name }).then(() => undefined)
      : undefined
    const ephemeralFilesCleaned = await sessionRegistry.sweepExpired(deleteFile)

    res.json({
      ok: true,
      userCount: usersRes.rows[0]?.count ?? 0,
      purged,
      ephemeralFilesCleaned,
      timestamp: new Date().toISOString(),
    })
  })

  return router
}
