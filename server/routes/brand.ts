import { Router } from 'express'
import type { AppEnv } from '../config/env.js'
import { loadBrandConfig } from '../config/brand.js'

export function createBrandRouter(env: AppEnv): Router {
  const router = Router()
  router.get('/', (_req, res) => {
    const brand = loadBrandConfig(env.BRAND_CONFIG_JSON)
    res.json({
      ...brand,
      limits: {
        maxSingleFileMb: env.MAX_SINGLE_FILE_MB,
        maxUploadTotalMb: env.MAX_UPLOAD_TOTAL_MB,
      },
    })
  })
  return router
}
