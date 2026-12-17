import { Router } from 'express'
import type { Pool } from 'pg'
import { z } from 'zod'
import { ApiError } from '../middleware/errorHandler.js'
import type { Category } from '../services/gemini.js'

const categorySchema = z.enum(['Brand', 'Industry', 'Competition', 'General'])

const createNoteSchema = z.object({
  category: categorySchema,
  title: z.string().trim().min(1, 'Title is required.').max(120, 'Title must be 120 characters or less.'),
  text: z.string().trim().min(1, 'Note text is required.').max(1000, 'Note text is limited to 1,000 characters.'),
})

const updateNoteSchema = z
  .object({
    category: categorySchema.optional(),
    title: z.string().trim().min(1).max(120).optional(),
    text: z.string().trim().min(1).max(1000).optional(),
  })
  .refine((data) => data.category !== undefined || data.title !== undefined || data.text !== undefined, {
    message: 'At least one field is required.',
  })

interface NoteRow {
  id: string
  category: Category
  title: string
  text: string
  created_at: Date
  updated_at: Date
}

function toNoteDto(row: NoteRow) {
  return {
    id: row.id,
    category: row.category,
    title: row.title,
    text: row.text,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

export function createNotesRouter(pool: Pool): Router {
  const router = Router()

  router.get('/', async (req, res) => {
    const result = await pool.query<NoteRow>(
      `SELECT id, category, title, text, created_at, updated_at
       FROM notes
       WHERE user_id = $1
       ORDER BY updated_at DESC, created_at DESC`,
      [req.authUser!.id],
    )
    res.json({ notes: result.rows.map(toNoteDto) })
  })

  router.post('/', async (req, res) => {
    const body = createNoteSchema.parse(req.body)
    const result = await pool.query<NoteRow>(
      `INSERT INTO notes (user_id, category, title, text)
       VALUES ($1, $2, $3, $4)
       RETURNING id, category, title, text, created_at, updated_at`,
      [req.authUser!.id, body.category, body.title, body.text],
    )
    res.status(201).json({ note: toNoteDto(result.rows[0]) })
  })

  router.patch('/:id', async (req, res) => {
    const id = z.string().uuid().parse(req.params.id)
    const body = updateNoteSchema.parse(req.body)
    const result = await pool.query<NoteRow>(
      `UPDATE notes
       SET category = COALESCE($3, category),
           title = COALESCE($4, title),
           text = COALESCE($5, text),
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING id, category, title, text, created_at, updated_at`,
      [id, req.authUser!.id, body.category ?? null, body.title ?? null, body.text ?? null],
    )
    if (!result.rowCount) {
      throw new ApiError('NOT_FOUND', 404, 'Note not found.')
    }
    res.json({ note: toNoteDto(result.rows[0]) })
  })

  router.delete('/:id', async (req, res) => {
    const id = z.string().uuid().parse(req.params.id)
    const result = await pool.query('DELETE FROM notes WHERE id = $1 AND user_id = $2', [
      id,
      req.authUser!.id,
    ])
    if (!result.rowCount) {
      throw new ApiError('NOT_FOUND', 404, 'Note not found.')
    }
    res.status(204).end()
  })

  return router
}
