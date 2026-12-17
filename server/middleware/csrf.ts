import type { NextFunction, Request, Response } from 'express'

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

function normalizeOrigin(raw: string): string | null {
  try {
    return new URL(raw).origin
  } catch {
    return null
  }
}

export function createCsrfMiddleware(appOriginConfig: string, nodeEnv: string) {
  const allowedOrigins = new Set(
    appOriginConfig
      .split(',')
      .map((s) => normalizeOrigin(s.trim()))
      .filter((v): v is string => Boolean(v)),
  )
  if (nodeEnv !== 'production') {
    allowedOrigins.add('http://localhost:5173')
    allowedOrigins.add('http://127.0.0.1:5173')
  }
  for (const host of [process.env.VERCEL_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL]) {
    if (host) {
      const origin = normalizeOrigin(host.startsWith('http') ? host : `https://${host}`)
      if (origin) allowedOrigins.add(origin)
    }
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!MUTATING_METHODS.has(req.method)) {
      next()
      return
    }

    if (req.get('X-Requested-With') !== 'fetch') {
      res.status(403).json({
        error: { code: 'CSRF_REJECTED', message: 'Missing required request header.' },
      })
      return
    }

    const rawOrigin = req.get('Origin') || req.get('Referer')
    const origin = rawOrigin ? normalizeOrigin(rawOrigin) : null
    if (!origin || !allowedOrigins.has(origin)) {
      res.status(403).json({
        error: { code: 'CSRF_REJECTED', message: 'Origin verification failed.' },
      })
      return
    }

    next()
  }
}
