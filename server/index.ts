import { createApp } from './app.js'
import { loadBrandConfig } from './config/brand.js'
import { loadEnv } from './config/env.js'
import { createPool } from './db/pool.js'
import { ActiveSessionRegistry, createDefaultGeminiClient } from './services/gemini.js'
import { startCleanupScheduler } from './services/retention.js'
import { logger } from './utils/logger.js'

const env = loadEnv()
loadBrandConfig(env.BRAND_CONFIG_JSON)

const pool = createPool(env.DATABASE_URL, env.DB_SSL)
const sessionRegistry = new ActiveSessionRegistry(pool)
const app = createApp({ pool, env, sessionRegistry })

logger.info(
  {
    mode: env.GEMINI_FREE_TIER_MODE ? 'free-tier' : 'paid-tier',
    groundingMode: env.GEMINI_GROUNDING_MODE,
    model: env.GEMINI_MODEL,
    fallbackModel: env.GEMINI_FALLBACK_MODEL || null,
    perUserDailyCap: env.DAILY_GENERATION_LIMIT,
    globalDailyCap: env.GLOBAL_DAILY_GENERATION_LIMIT,
    globalRpmCap: env.GLOBAL_RPM_LIMIT,
    maxUploadTotalMb: env.MAX_UPLOAD_TOTAL_MB,
  },
  'Briefly runtime guardrails initialized',
)

const stopCleanup = startCleanupScheduler(pool, 5 * 60_000, async () => {
  const client = env.GEMINI_API_KEY.trim()
    ? createDefaultGeminiClient(env.GEMINI_API_KEY)
    : undefined
  const deleteFile = client?.files
    ? (name: string) => client.files!.delete({ name }).then(() => undefined)
    : undefined
  await sessionRegistry.sweepExpired(deleteFile)
})

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'Briefly server listening')
})
server.requestTimeout = 300_000

function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down server gracefully')
  stopCleanup()
  server.close(async () => {
    await pool.end().catch((err) => logger.error({ err }, 'Error closing Postgres pool'))
    process.exit(0)
  })
  setTimeout(() => process.exit(1), 10_000).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
