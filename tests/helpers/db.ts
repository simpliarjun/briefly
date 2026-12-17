import type { Pool } from 'pg'
import { createPool } from '../../server/db/pool.js'
import { runMigrations } from '../../server/db/migrate.js'

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgres://arjungupta@127.0.0.1:5432/briefly_test'

export async function createTestPool(): Promise<Pool> {
  const pool = createPool(TEST_DATABASE_URL, false)
  await runMigrations(pool)
  return pool
}

export async function resetTestDatabase(pool: Pool): Promise<void> {
  await pool.query('DROP TRIGGER IF EXISTS trg_prevent_user_hard_delete ON users')
  await pool.query('TRUNCATE ephemeral_gemini_files, generation_sessions, global_daily_usage, rpm_buckets, sessions, notes, summaries, daily_usage, users RESTART IDENTITY CASCADE')
  await pool.query('UPDATE account_counters SET lifetime_created = 0 WHERE id = 1')
  await pool.query(`
    CREATE TRIGGER trg_prevent_user_hard_delete
      BEFORE DELETE ON users
      FOR EACH ROW
      EXECUTE FUNCTION prevent_user_hard_delete()
  `)
}
