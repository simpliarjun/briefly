import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import type { Pool } from 'pg'
import { createPool } from './pool.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = fs.existsSync(path.resolve(__dirname, 'migrations'))
  ? path.resolve(__dirname, 'migrations')
  : path.resolve(process.cwd(), 'server/db/migrations')

export async function runMigrations(pool: Pool): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
  `)

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()

  const applied: string[] = []
  for (const file of files) {
    const existing = await pool.query<{ version: string }>(
      'SELECT version FROM schema_migrations WHERE version = $1',
      [file],
    )
    if (existing.rowCount && existing.rowCount > 0) continue

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(sql)
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file])
      await client.query('COMMIT')
      applied.push(file)
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }
  return applied
}

async function main() {
  const adminEnvPath = path.resolve(process.cwd(), '.env.admin')
  if (fs.existsSync(adminEnvPath)) {
    dotenv.config({ path: adminEnvPath })
  } else {
    dotenv.config()
  }

  const databaseUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL
  if (!databaseUrl) {
    throw new Error('ADMIN_DATABASE_URL or DATABASE_URL must be set in .env.admin or .env')
  }

  const useSsl = process.env.DB_SSL === 'true' || process.env.DB_SSL === '1'
  const pool = createPool(databaseUrl, useSsl)
  try {
    const applied = await runMigrations(pool)
    console.log(
      applied.length
        ? `Applied migrations: ${applied.join(', ')}`
        : 'All migrations already applied.',
    )
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Migration failed:', err)
    process.exit(1)
  })
}
