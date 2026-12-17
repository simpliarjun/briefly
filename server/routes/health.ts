import { Router } from 'express'
import type { Pool } from 'pg'

export function createHealthRouter(pool: Pool): Router {
  const router = Router()
  router.get('/', async (_req, res) => {
    try {
      await pool.query('SELECT 1')
      res.json({ ok: true, db: 'ok' })
    } catch {
      res.status(503).json({ error: { code: 'DB_UNAVAILABLE', message: 'Database unavailable.' } })
    }
  })
  return router
}
