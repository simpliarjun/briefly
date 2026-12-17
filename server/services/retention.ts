import type { Pool } from 'pg'
import { withTransaction } from '../db/pool.js'
import { ApiError } from '../middleware/errorHandler.js'
import { logger } from '../utils/logger.js'

export interface PurgeResult {
  sessionsDeleted: number
  expiredSummariesDeleted: number
  purgedTrashDeleted: number
  expiredGenerationSessionsDeleted: number
}

function secondsUntilNextUtcMidnight(): number {
  const now = new Date()
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0)
  return Math.max(60, Math.ceil((next - now.getTime()) / 1000))
}

export async function consumeDailyQuota(
  pool: Pool,
  userId: string,
  userDailyLimit: number,
  globalDailyLimit = 1000,
  globalRpmLimit = 1000,
): Promise<{ used: number; limit: number }> {
  return withTransaction(pool, async (client) => {
    const windowKey = Math.floor(Date.now() / 60_000)
    const rpmRes = await client.query<{ request_count: number }>(
      `INSERT INTO rpm_buckets (window_key, request_count, updated_at)
       VALUES ($1, 1, NOW())
       ON CONFLICT (window_key)
       DO UPDATE SET request_count = rpm_buckets.request_count + 1, updated_at = NOW()
       WHERE rpm_buckets.request_count < $2
       RETURNING request_count`,
      [windowKey, globalRpmLimit],
    )
    if (!rpmRes.rowCount) {
      const retryAfter = Math.max(5, 60 - (Math.floor(Date.now() / 1000) % 60))
      throw new ApiError(
        'UPSTREAM_RATE_LIMIT',
        429,
        'Free Tier rate limit is active right now. Please wait a moment and try again.',
        retryAfter,
      )
    }

    const globalRes = await client.query<{ generation_count: number }>(
      `INSERT INTO global_daily_usage (usage_date, generation_count)
       VALUES ((NOW() AT TIME ZONE 'UTC')::date, 1)
       ON CONFLICT (usage_date)
       DO UPDATE SET generation_count = global_daily_usage.generation_count + 1
       WHERE global_daily_usage.generation_count < $1
       RETURNING generation_count`,
      [globalDailyLimit],
    )
    if (!globalRes.rowCount) {
      throw new ApiError(
        'DAILY_LIMIT_REACHED',
        429,
        'Shared daily summary capacity has been reached for today. Please come back tomorrow.',
        secondsUntilNextUtcMidnight(),
      )
    }

    const res = await client.query<{ generation_count: number }>(
      `INSERT INTO daily_usage (user_id, usage_date, generation_count)
       VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date, 1)
       ON CONFLICT (user_id, usage_date)
       DO UPDATE SET generation_count = daily_usage.generation_count + 1
       WHERE daily_usage.generation_count < $2
       RETURNING generation_count`,
      [userId, userDailyLimit],
    )
    if (!res.rowCount) {
      throw new ApiError(
        'DAILY_LIMIT_REACHED',
        429,
        'You’ve used your summaries for today. Please come back tomorrow.',
        secondsUntilNextUtcMidnight(),
      )
    }
    return { used: res.rows[0].generation_count, limit: userDailyLimit }
  })
}

export async function refundDailyQuota(pool: Pool, userId: string): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE daily_usage
       SET generation_count = GREATEST(0, generation_count - 1)
       WHERE user_id = $1 AND usage_date = (NOW() AT TIME ZONE 'UTC')::date`,
      [userId],
    )
    await client.query(
      `UPDATE global_daily_usage
       SET generation_count = GREATEST(0, generation_count - 1)
       WHERE usage_date = (NOW() AT TIME ZONE 'UTC')::date`,
    )
  })
}

export async function purgeExpiredData(pool: Pool): Promise<PurgeResult> {
  const [sessionsRes, expiredRes, trashRes, genSessionsRes] = await Promise.all([
    pool.query('DELETE FROM sessions WHERE expires_at <= NOW()'),
    pool.query('DELETE FROM summaries WHERE expires_at <= NOW()'),
    pool.query(
      "DELETE FROM summaries WHERE deleted_at IS NOT NULL AND deleted_at <= NOW() - INTERVAL '30 days'",
    ),
    pool.query('DELETE FROM generation_sessions WHERE expires_at <= NOW()'),
    pool.query("DELETE FROM rpm_buckets WHERE updated_at < NOW() - INTERVAL '1 hour'"),
  ])
  return {
    sessionsDeleted: sessionsRes.rowCount ?? 0,
    expiredSummariesDeleted: expiredRes.rowCount ?? 0,
    purgedTrashDeleted: trashRes.rowCount ?? 0,
    expiredGenerationSessionsDeleted: genSessionsRes.rowCount ?? 0,
  }
}

export function startCleanupScheduler(
  pool: Pool,
  intervalMs = 5 * 60_000,
  onSweep?: () => Promise<void> | void,
): () => void {
  const timer = setInterval(async () => {
    try {
      await purgeExpiredData(pool)
      if (onSweep) await onSweep()
    } catch (err) {
      logger.error({ err }, 'Scheduled retention cleanup failed')
    }
  }, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
