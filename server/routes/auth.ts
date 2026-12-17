import { Router } from 'express'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { AppEnv } from '../config/env.js'
import { createRequireAuth } from '../middleware/auth.js'
import { createLoginRateLimiter } from '../middleware/rateLimit.js'
import {
  authenticateLogin,
  changeUserPassword,
  deleteSessionByToken,
  getDailyQuotaStatus,
  getSessionCookieOptions,
  getUserBySessionToken,
  SESSION_COOKIE_NAME,
  SESSION_DAYS,
} from '../services/accounts.js'
import { type ActiveSessionRegistry, createDefaultGeminiClient, type GeminiClientLike } from '../services/gemini.js'
import { parseCookies } from '../utils/security.js'

const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid email address.'),
  password: z.string().min(1, 'Password is required.'),
})

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required.'),
  newPassword: z
    .string()
    .min(12, 'Password must be at least 12 characters.')
    .max(200, 'Password is too long.'),
})

export function createAuthRouter(
  pool: Pool,
  env: AppEnv,
  sessionRegistry?: ActiveSessionRegistry,
  geminiClient?: GeminiClientLike,
): Router {
  const router = Router()
  const isProd = env.NODE_ENV === 'production'
  const baseCookieOptions = getSessionCookieOptions(isProd)
  const requireAuth = createRequireAuth(pool, isProd)
  const loginLimiter = createLoginRateLimiter()

  const cookieOptions = {
    ...baseCookieOptions,
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
  }

  router.post('/login', loginLimiter, async (req, res) => {
    const { email, password } = loginSchema.parse(req.body)
    const { user, rawSessionToken } = await authenticateLogin(pool, email, password)
    const dailyQuota = await getDailyQuotaStatus(pool, user.id, env.DAILY_GENERATION_LIMIT)
    res.cookie(SESSION_COOKIE_NAME, rawSessionToken, cookieOptions)
    res.json({ user: { ...user, dailyQuota } })
  })

  router.post('/logout', async (req, res) => {
    const cookieHeader = req.headers.cookie
    if (cookieHeader) {
      const token = parseCookies(cookieHeader)[SESSION_COOKIE_NAME]
      if (token) {
        if (sessionRegistry) {
          const user = await getUserBySessionToken(pool, token).catch(() => null)
          if (user) {
            const client =
              geminiClient ??
              (env.GEMINI_API_KEY.trim() ? createDefaultGeminiClient(env.GEMINI_API_KEY) : undefined)
            const deleteFile = client?.files
              ? (name: string) => client.files!.delete({ name }).then(() => undefined)
              : undefined
            await sessionRegistry.resetUserSessions(user.id, deleteFile)
          }
        }
        await deleteSessionByToken(pool, token)
      }
    }
    res.clearCookie(SESSION_COOKIE_NAME, baseCookieOptions)
    res.status(204).end()
  })

  router.get('/me', requireAuth, async (req, res) => {
    const user = req.authUser!
    const dailyQuota = await getDailyQuotaStatus(pool, user.id, env.DAILY_GENERATION_LIMIT)
    res.json({ user: { ...user, dailyQuota } })
  })

  router.post('/change-password', requireAuth, async (req, res) => {
    const { currentPassword, newPassword } = changePasswordSchema.parse(req.body)
    await changeUserPassword(pool, req.authUser!.id, currentPassword, newPassword, req.rawSessionToken)
    res.json({ ok: true })
  })

  return router
}
