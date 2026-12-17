import { Router } from 'express'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { UserPreferences } from '../services/accounts.js'

const preferencesSchema = z.object({
  length: z.enum(['Short', 'Balanced', 'Detailed']).optional(),
  format: z.enum(['Key points', 'Paragraphs']).optional(),
  tone: z
    .enum([
      'Neutral Editorial',
      'Crisp Analytical',
      'Executive Direct',
      'Conversational',
      'Professional',
    ])
    .optional(),
  language: z.enum(['English', 'Spanish', 'French']).optional(),
  extra: z.string().trim().max(300).optional(),
  focus: z
    .enum([
      'Balanced',
      'Business & Market Impact',
      'Product & Specs',
      'PR & Sentiment',
      'Executive Brief',
    ])
    .optional(),
  audience: z.enum(['PR & Comms Team', 'Leadership / CXO', 'Product & Strategy']).optional(),
  steering: z.string().trim().max(200).optional(),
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
