import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import { createPool } from '../db/pool.js'
import {
  type AccountCounts,
  createUser,
  deactivateUser,
  listUsers,
  reactivateUser,
  resetUserPassword,
} from '../services/accounts.js'

function loadAdminEnv(args: string[]): string[] {
  const envIdx = args.indexOf('--env')
  let customEnvPath: string | undefined
  const rest = [...args]
  if (envIdx !== -1 && rest[envIdx + 1]) {
    customEnvPath = rest[envIdx + 1]
    rest.splice(envIdx, 2)
  }

  const adminDefault = path.resolve(process.cwd(), '.env.admin')
  if (customEnvPath) {
    dotenv.config({ path: path.resolve(process.cwd(), customEnvPath) })
  } else if (fs.existsSync(adminDefault)) {
    dotenv.config({ path: adminDefault })
  } else {
    dotenv.config()
  }
  return rest
}

function formatCounts(c: AccountCounts): string {
  return `Active: ${c.active} / ${c.maxActive} | Lifetime: ${c.lifetime} / ${c.maxLifetime}`
}

async function main() {
  const args = loadAdminEnv(process.argv.slice(2))
  const [command, ...params] = args

  const databaseUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL
  if (!databaseUrl) {
    throw new Error('ADMIN_DATABASE_URL or DATABASE_URL must be set in .env.admin or .env')
  }
  const useSsl = process.env.DB_SSL === 'true' || process.env.DB_SSL === '1'
  const pool = createPool(databaseUrl, useSsl)

  try {
    switch (command) {
      case 'add': {
        const [email, ...nameParts] = params
        const displayName = nameParts.join(' ').trim()
        if (!email || !displayName) {
          throw new Error('Usage: pnpm admin:users add <email> <displayName>')
        }
        const res = await createUser(pool, { email, displayName })
        console.log(`Created user: ${res.user.email} (${res.user.displayName})`)
        console.log(`Temporary password (one-time display): ${res.tempPassword}`)
        console.log(formatCounts(res.counts))
        break
      }
      case 'list': {
        const res = await listUsers(pool)
        console.log(formatCounts(res.counts))
        if (!res.users.length) {
          console.log('No users created yet.')
        } else {
          for (const u of res.users) {
            const status = u.isActive ? 'active' : 'deactivated'
            const pwdFlag = u.mustChangePassword ? 'must-change-password' : 'password-set'
            console.log(`- ${u.email} | ${u.displayName} | ${status} | ${pwdFlag}`)
          }
        }
        break
      }
      case 'deactivate': {
        const [email] = params
        if (!email) throw new Error('Usage: pnpm admin:users deactivate <email>')
        const res = await deactivateUser(pool, email)
        console.log(`Deactivated user: ${res.user.email} (active sessions revoked)`)
        console.log(formatCounts(res.counts))
        break
      }
      case 'reactivate': {
        const [email] = params
        if (!email) throw new Error('Usage: pnpm admin:users reactivate <email>')
        const res = await reactivateUser(pool, email)
        console.log(`Reactivated user: ${res.user.email}`)
        console.log(formatCounts(res.counts))
        break
      }
      case 'reset-password': {
        const [email] = params
        if (!email) throw new Error('Usage: pnpm admin:users reset-password <email>')
        const res = await resetUserPassword(pool, email)
        console.log(`Password reset for ${res.user.email} (active sessions revoked, must change on login)`)
        console.log(`Temporary password (one-time display): ${res.tempPassword}`)
        console.log(formatCounts(res.counts))
        break
      }
      default:
        console.error(
          'Commands: add <email> <displayName> | list | deactivate <email> | reactivate <email> | reset-password <email>',
        )
        process.exitCode = 1
    }
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
