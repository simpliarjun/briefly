import type { Express } from 'express'
import type { Pool } from 'pg'
import { createApp } from '../server/app.js'
import { loadBrandConfig } from '../server/config/brand.js'
import { loadEnv } from '../server/config/env.js'
import { createPool } from '../server/db/pool.js'
import { ActiveSessionRegistry } from '../server/services/gemini.js'
import { logger } from '../server/utils/logger.js'

const globalForApp = globalThis as typeof globalThis & {
  __brieflyPool?: Pool
  __brieflyApp?: Express
}

function getApp(): Express {
  if (globalForApp.__brieflyApp) {
    return globalForApp.__brieflyApp
  }

  const env = loadEnv()
  loadBrandConfig(env.BRAND_CONFIG_JSON)

  const pool = globalForApp.__brieflyPool ?? createPool(env.DATABASE_URL, env.DB_SSL, true)
  globalForApp.__brieflyPool = pool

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
    'Briefly serverless runtime guardrails initialized',
  )

  const app = createApp({
    pool,
    env,
    sessionRegistry: new ActiveSessionRegistry(pool),
  })
  globalForApp.__brieflyApp = app
  return app
}

export default getApp()
