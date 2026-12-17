import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

const brandConfigSchema = z.object({
  defaultBrandName: z.string().trim().max(80).default(''),
  sectors: z.array(z.string().trim().min(1)).min(1),
  competitorsBySector: z.record(z.string(), z.array(z.string().trim().min(1))),
})

export type BrandConfig = z.infer<typeof brandConfigSchema>

export function loadBrandConfig(envJson?: string): BrandConfig {
  if (envJson && envJson.trim().length > 0) {
    return brandConfigSchema.parse(JSON.parse(envJson))
  }

  const localPath = path.resolve(process.cwd(), 'config/brand.json')
  const examplePath = path.resolve(process.cwd(), 'config/brand.example.json')
  const targetPath = fs.existsSync(localPath) ? localPath : examplePath
  const raw = fs.readFileSync(targetPath, 'utf8')
  return brandConfigSchema.parse(JSON.parse(raw))
}
