import 'dotenv/config'
import { z } from 'zod'

const boolFlag = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? fallback : v === 'true' || v === '1'))

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  APP_ORIGIN: z.string().min(1).default('http://localhost:5173'),
  SESSION_SECRET: z.string().optional().default(''),
  CRON_SECRET: z.string().optional().default(''),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DB_SSL: boolFlag(false),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_FREE_TIER_MODE: boolFlag(true),
  GEMINI_GROUNDING_MODE: z.enum(['auto', 'required', 'off']).optional(),
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_FALLBACK_MODEL: z.string().trim().optional().default(''),
  GEMINI_DISCOVERY_MODEL: z.string().trim().optional().default(''),
  GEMINI_DISCOVERY_MAX_ITEMS: z.coerce.number().int().min(1).max(10).default(6),
  GEMINI_EFFORT: z.enum(['low', 'medium', 'high']).default('low'),
  GEMINI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(256).max(16384).default(2048),
  ENABLE_GOOGLE_SEARCH: z.enum(['true', 'false', '1', '0']).optional(),
  DAILY_GENERATION_LIMIT: z.coerce.number().int().min(1).max(500).default(10),
  GLOBAL_DAILY_GENERATION_LIMIT: z.coerce.number().int().min(1).max(2000).default(40),
  GLOBAL_RPM_LIMIT: z.coerce.number().int().min(1).max(120).default(4),
  MAX_SINGLE_FILE_MB: z.coerce.number().int().min(1).max(20).default(4),
  MAX_UPLOAD_TOTAL_MB: z.coerce.number().int().min(1).max(20).default(4),
  BRAND_CONFIG_JSON: z.string().optional(),
})

export type GroundingMode = 'auto' | 'required' | 'off'

export type AppEnv = Omit<z.infer<typeof envSchema>, 'ENABLE_GOOGLE_SEARCH' | 'GEMINI_GROUNDING_MODE'> & {
  GEMINI_GROUNDING_MODE: GroundingMode
  ENABLE_GOOGLE_SEARCH: boolean
}

export function loadEnv(source: Record<string, string | undefined> = process.env): AppEnv {
  const parsed = envSchema.safeParse(source)
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid environment configuration: ${details}`)
  }

  const raw = parsed.data
  let groundingMode: GroundingMode
  if (raw.GEMINI_GROUNDING_MODE) {
    groundingMode = raw.GEMINI_GROUNDING_MODE
  } else if (raw.ENABLE_GOOGLE_SEARCH !== undefined) {
    groundingMode =
      raw.ENABLE_GOOGLE_SEARCH === 'true' || raw.ENABLE_GOOGLE_SEARCH === '1'
        ? 'required'
        : 'off'
  } else {
    groundingMode = 'auto'
  }

  return {
    NODE_ENV: raw.NODE_ENV,
    PORT: raw.PORT,
    APP_ORIGIN: raw.APP_ORIGIN,
    SESSION_SECRET: raw.SESSION_SECRET,
    CRON_SECRET: raw.CRON_SECRET,
    DATABASE_URL: raw.DATABASE_URL,
    DB_SSL: raw.DB_SSL,
    GEMINI_API_KEY: raw.GEMINI_API_KEY,
    GEMINI_FREE_TIER_MODE: raw.GEMINI_FREE_TIER_MODE,
    GEMINI_GROUNDING_MODE: groundingMode,
    GEMINI_MODEL: raw.GEMINI_MODEL,
    GEMINI_FALLBACK_MODEL: raw.GEMINI_FALLBACK_MODEL,
    GEMINI_DISCOVERY_MODEL:
      raw.GEMINI_DISCOVERY_MODEL ||
      (raw.GEMINI_FREE_TIER_MODE ? 'gemini-2.5-flash-lite' : raw.GEMINI_MODEL),
    GEMINI_DISCOVERY_MAX_ITEMS: raw.GEMINI_DISCOVERY_MAX_ITEMS,
    GEMINI_EFFORT: raw.GEMINI_EFFORT,
    GEMINI_MAX_OUTPUT_TOKENS: raw.GEMINI_MAX_OUTPUT_TOKENS,
    ENABLE_GOOGLE_SEARCH: groundingMode !== 'off',
    DAILY_GENERATION_LIMIT: raw.DAILY_GENERATION_LIMIT,
    GLOBAL_DAILY_GENERATION_LIMIT: raw.GLOBAL_DAILY_GENERATION_LIMIT,
    GLOBAL_RPM_LIMIT: raw.GLOBAL_RPM_LIMIT,
    MAX_SINGLE_FILE_MB: raw.MAX_SINGLE_FILE_MB,
    MAX_UPLOAD_TOTAL_MB: raw.MAX_UPLOAD_TOTAL_MB,
    BRAND_CONFIG_JSON: raw.BRAND_CONFIG_JSON,
  }
}
