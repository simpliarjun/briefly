import type { NextFunction, Request, Response } from 'express'
import type { Pool } from 'pg'
import {
  getSessionCookieOptions,
  getUserBySessionToken,
  SESSION_COOKIE_NAME,
  type UserSummary,
} from '../services/accounts.js'
import { parseCookies } from '../utils/security.js'

declare global {
  namespace Express {
    interface Request {
      authUser?: UserSummary
      rawSessionToken?: string
    }
  }
}

export function createRequireAuth(pool: Pool, isProd = process.env.NODE_ENV === 'production') {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const cookies = parseCookies(req.headers.cookie)
    const token = cookies[SESSION_COOKIE_NAME]
    if (!token) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Please log in.' } })
      return
    }

    const user = await getUserBySessionToken(pool, token)
    if (!user) {
      res.clearCookie(SESSION_COOKIE_NAME, getSessionCookieOptions(isProd))
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Your session has expired. Please log in again.' },
      })
      return
    }

    req.authUser = user
    req.rawSessionToken = token
    next()
  }
}

export function requirePasswordChanged(req: Request, res: Response, next: NextFunction): void {
  if (req.authUser?.mustChangePassword) {
    res.status(403).json({
      error: {
        code: 'PASSWORD_CHANGE_REQUIRED',
        message: 'Set a new password before continuing.',
      },
    })
    return
  }
  next()
}
