import { Router } from 'express'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { UserPreferences } from '../services/accounts.js'

const preferencesSchema = z.object({
  length: z.enum(['Short', 'Balanced', 'Detailed']),
  format: z.enum(['Key points', 'Paragraphs']),
  tone: z.enum(['Conversational', 'Professional']),
  language: z.enum(['English', 'Spanish', 'French']),
  extra: z.string().trim().max(300).default(''),
})

const themeSchema = z.object({
  theme: z.enum(['light', 'dark']),
})

export function createProfileRouter(pool: Pool): Router {
  const router = Router()

  router.patch('/preferences', async (req, res) => {
    const prefs = preferencesSchema.parse(req.body)
    const updated = await pool.query<{ preferences: UserPreferences }>(
      `UPDATE users
       SET preferences = $2::jsonb, updated_at = NOW()
       WHERE id = $1
       RETURNING preferences`,
      [req.authUser!.id, JSON.stringify(prefs)],
    )
    res.json({ preferences: updated.rows[0].preferences })
  })

  router.patch('/theme', async (req, res) => {
    const { theme } = themeSchema.parse(req.body)
    const updated = await pool.query<{ theme: 'light' | 'dark' }>(
      `UPDATE users
       SET theme = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING theme`,
      [req.authUser!.id, theme],
    )
    res.json({ theme: updated.rows[0].theme })
  })

  return router
}
