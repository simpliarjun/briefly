import type { Pool } from 'pg'
import { type DbQueryable, withTransaction } from '../db/pool.js'
import {
  generateRandomToken,
  generateTempPassword,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from '../utils/security.js'

export const MAX_ACTIVE_ACCOUNTS = 6
export const MAX_LIFETIME_ACCOUNTS = 10
export const MAX_FAILED_LOGIN_ATTEMPTS = 5
export const LOCKOUT_MINUTES = 15
export const SESSION_DAYS = 14
export const SESSION_COOKIE_NAME = 'briefly_session'

export function getSessionCookieOptions(isProd: boolean) {
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax' as const,
    path: '/',
  }
}

export class AccountError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'AccountError'
  }
}

export type PersonaliseFocus =
  | 'Balanced'
  | 'Business & Market Impact'
  | 'Product & Specs'
  | 'PR & Sentiment'
  | 'Executive Brief'

export type PersonaliseTone =
  | 'Neutral Editorial'
  | 'Crisp Analytical'
  | 'Executive Direct'

export type PersonaliseAudience =
  | 'PR & Comms Team'
  | 'Leadership / CXO'
  | 'Product & Strategy'

export interface PersonaliseSettings {
  focus: PersonaliseFocus
  tone: PersonaliseTone
  audience: PersonaliseAudience
  steering: string
}

export interface UserPreferences {
  length?: 'Short' | 'Balanced' | 'Detailed'
  format?: 'Key points' | 'Paragraphs'
  tone?: PersonaliseTone | 'Conversational' | 'Professional'
  language?: 'English' | 'Spanish' | 'French'
  extra?: string
  focus?: PersonaliseFocus
  audience?: PersonaliseAudience
  steering?: string
}

export interface UserSummary {
  id: string
  email: string
  displayName: string
  isActive: boolean
  mustChangePassword: boolean
  theme: 'light' | 'dark'
  preferences: UserPreferences
  createdAt: string
}

export interface AccountCounts {
  active: number
  maxActive: typeof MAX_ACTIVE_ACCOUNTS
  lifetime: number
  maxLifetime: typeof MAX_LIFETIME_ACCOUNTS
}

interface UserDbRow {
  id: string
  email: string
  display_name: string
  password_hash: string
  is_active: boolean
  must_change_password: boolean
  failed_login_attempts: number
  locked_until: Date | null
  preferences: UserPreferences
  theme: 'light' | 'dark'
  created_at: Date
}

function toUserSummary(row: UserDbRow): UserSummary {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    isActive: row.is_active,
    mustChangePassword: row.must_change_password,
    theme: row.theme,
    preferences: row.preferences,
    createdAt: row.created_at.toISOString(),
  }
}

export async function getAccountCounts(db: DbQueryable): Promise<AccountCounts> {
  const [counterRes, activeRes] = await Promise.all([
    db.query<{ lifetime_created: number }>('SELECT lifetime_created FROM account_counters WHERE id = 1'),
    db.query<{ active: number }>('SELECT COUNT(*)::int AS active FROM users WHERE is_active = TRUE'),
  ])
  return {
    active: activeRes.rows[0]?.active ?? 0,
    maxActive: MAX_ACTIVE_ACCOUNTS,
    lifetime: counterRes.rows[0]?.lifetime_created ?? 0,
    maxLifetime: MAX_LIFETIME_ACCOUNTS,
  }
}

export async function createUser(
  pool: Pool,
  input: { email: string; displayName: string; tempPassword?: string },
): Promise<{ user: UserSummary; tempPassword: string; counts: AccountCounts }> {
  const email = input.email.trim().toLowerCase()
  const displayName = input.displayName.trim()
  if (!email || !displayName) {
    throw new AccountError('VALIDATION_ERROR', 400, 'Email and display name are required.')
  }

  const tempPassword = input.tempPassword || generateTempPassword()
  const passwordHash = await hashPassword(tempPassword)

  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('briefly_user_accounts'))")
    const counter = await client.query<{ lifetime_created: number }>(
      'SELECT lifetime_created FROM account_counters WHERE id = 1 FOR UPDATE',
    )
    const activeRes = await client.query<{ active: number }>(
      'SELECT COUNT(*)::int AS active FROM users WHERE is_active = TRUE',
    )
    const existing = await client.query<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(email) = $1',
      [email],
    )
    if (existing.rowCount && existing.rowCount > 0) {
      throw new AccountError('EMAIL_EXISTS', 409, `Account ${email} already exists.`)
    }

    const active = activeRes.rows[0]?.active ?? 0
    const lifetime = counter.rows[0]?.lifetime_created ?? 0
    if (active >= MAX_ACTIVE_ACCOUNTS) {
      throw new AccountError(
        'MAX_ACTIVE_ACCOUNTS_REACHED',
        409,
        `Active account limit reached (${active}/${MAX_ACTIVE_ACCOUNTS}). Deactivate an account first.`,
      )
    }
    if (lifetime >= MAX_LIFETIME_ACCOUNTS) {
      throw new AccountError(
        'MAX_LIFETIME_ACCOUNTS_REACHED',
        409,
        `Lifetime account limit reached (${lifetime}/${MAX_LIFETIME_ACCOUNTS}).`,
      )
    }

    const inserted = await client.query<UserDbRow>(
      `INSERT INTO users (email, display_name, password_hash, must_change_password)
       VALUES ($1, $2, $3, TRUE)
       RETURNING id, email, display_name, password_hash, is_active, must_change_password,
                 failed_login_attempts, locked_until, preferences, theme, created_at`,
      [email, displayName, passwordHash],
    )
    await client.query('UPDATE account_counters SET lifetime_created = lifetime_created + 1 WHERE id = 1')

    const counts = await getAccountCounts(client)
    return { user: toUserSummary(inserted.rows[0]), tempPassword, counts }
  })
}

export async function listUsers(
  pool: Pool,
): Promise<{ users: UserSummary[]; counts: AccountCounts }> {
  const [usersRes, counts] = await Promise.all([
    pool.query<UserDbRow>(
      `SELECT id, email, display_name, password_hash, is_active, must_change_password,
              failed_login_attempts, locked_until, preferences, theme, created_at
       FROM users
       ORDER BY created_at ASC`,
    ),
    getAccountCounts(pool),
  ])
  return { users: usersRes.rows.map(toUserSummary), counts }
}

export async function deactivateUser(
  pool: Pool,
  rawEmail: string,
): Promise<{ user: UserSummary; counts: AccountCounts }> {
  const email = rawEmail.trim().toLowerCase()
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('briefly_user_accounts'))")
    const updated = await client.query<UserDbRow>(
      `UPDATE users
       SET is_active = FALSE, updated_at = NOW()
       WHERE LOWER(email) = $1
       RETURNING id, email, display_name, password_hash, is_active, must_change_password,
                 failed_login_attempts, locked_until, preferences, theme, created_at`,
      [email],
    )
    if (!updated.rowCount) {
      throw new AccountError('USER_NOT_FOUND', 404, `Account ${email} was not found.`)
    }
    await client.query('DELETE FROM sessions WHERE user_id = $1', [updated.rows[0].id])
    const counts = await getAccountCounts(client)
    return { user: toUserSummary(updated.rows[0]), counts }
  })
}

export async function reactivateUser(
  pool: Pool,
  rawEmail: string,
): Promise<{ user: UserSummary; counts: AccountCounts }> {
  const email = rawEmail.trim().toLowerCase()
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('briefly_user_accounts'))")
    await client.query('SELECT lifetime_created FROM account_counters WHERE id = 1 FOR UPDATE')
    const found = await client.query<UserDbRow>(
      `SELECT id, email, display_name, password_hash, is_active, must_change_password,
              failed_login_attempts, locked_until, preferences, theme, created_at
       FROM users WHERE LOWER(email) = $1 FOR UPDATE`,
      [email],
    )
    if (!found.rowCount) {
      throw new AccountError('USER_NOT_FOUND', 404, `Account ${email} was not found.`)
    }
    if (found.rows[0].is_active) {
      return { user: toUserSummary(found.rows[0]), counts: await getAccountCounts(client) }
    }

    const activeRes = await client.query<{ active: number }>(
      'SELECT COUNT(*)::int AS active FROM users WHERE is_active = TRUE',
    )
    const active = activeRes.rows[0]?.active ?? 0
    if (active >= MAX_ACTIVE_ACCOUNTS) {
      throw new AccountError(
        'MAX_ACTIVE_ACCOUNTS_REACHED',
        409,
        `Active account limit reached (${active}/${MAX_ACTIVE_ACCOUNTS}). Deactivate an account first.`,
      )
    }

    const updated = await client.query<UserDbRow>(
      `UPDATE users
       SET is_active = TRUE, failed_login_attempts = 0, locked_until = NULL, updated_at = NOW()
       WHERE id = $1
       RETURNING id, email, display_name, password_hash, is_active, must_change_password,
                 failed_login_attempts, locked_until, preferences, theme, created_at`,
      [found.rows[0].id],
    )
    const counts = await getAccountCounts(client)
    return { user: toUserSummary(updated.rows[0]), counts }
  })
}

export async function resetUserPassword(
  pool: Pool,
  rawEmail: string,
  customTempPassword?: string,
): Promise<{ user: UserSummary; tempPassword: string; counts: AccountCounts }> {
  const email = rawEmail.trim().toLowerCase()
  const tempPassword = customTempPassword || generateTempPassword()
  const passwordHash = await hashPassword(tempPassword)

  return withTransaction(pool, async (client) => {
    const updated = await client.query<UserDbRow>(
      `UPDATE users
       SET password_hash = $2,
           must_change_password = TRUE,
           failed_login_attempts = 0,
           locked_until = NULL,
           updated_at = NOW()
       WHERE LOWER(email) = $1
       RETURNING id, email, display_name, password_hash, is_active, must_change_password,
                 failed_login_attempts, locked_until, preferences, theme, created_at`,
      [email, passwordHash],
    )
    if (!updated.rowCount) {
      throw new AccountError('USER_NOT_FOUND', 404, `Account ${email} was not found.`)
    }
    await client.query('DELETE FROM sessions WHERE user_id = $1', [updated.rows[0].id])
    const counts = await getAccountCounts(client)
    return { user: toUserSummary(updated.rows[0]), tempPassword, counts }
  })
}

function formatLockWaitMessage(lockedUntil: Date): string {
  const remainingMs = Math.max(1000, lockedUntil.getTime() - Date.now())
  const mins = Math.ceil(remainingMs / 60_000)
  return `Your account is temporarily locked. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`
}

export async function authenticateLogin(
  pool: Pool,
  rawEmail: string,
  password: string,
): Promise<{ user: UserSummary; rawSessionToken: string }> {
  const email = rawEmail.trim().toLowerCase()
  const res = await pool.query<UserDbRow>(
    `SELECT id, email, display_name, password_hash, is_active, must_change_password,
            failed_login_attempts, locked_until, preferences, theme, created_at
     FROM users
     WHERE LOWER(email) = $1`,
    [email],
  )
  const user = res.rows[0]
  if (!user) {
    throw new AccountError('INVALID_CREDENTIALS', 401, 'That email or password does not look right.')
  }
  if (!user.is_active) {
    throw new AccountError(
      'ACCOUNT_DEACTIVATED',
      403,
      'This account has been deactivated. Ask your admin.',
    )
  }
  if (user.locked_until && user.locked_until.getTime() > Date.now()) {
    throw new AccountError('ACCOUNT_LOCKED', 423, formatLockWaitMessage(user.locked_until))
  }

  const valid = await verifyPassword(user.password_hash, password)
  if (!valid) {
    const nextAttempts = user.failed_login_attempts + 1
    if (nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS) {
      const lockUntil = new Date(Date.now() + LOCKOUT_MINUTES * 60_000)
      await pool.query(
        'UPDATE users SET failed_login_attempts = $2, locked_until = $3, updated_at = NOW() WHERE id = $1',
        [user.id, nextAttempts, lockUntil],
      )
      throw new AccountError(
        'ACCOUNT_LOCKED',
        423,
        `Too many failed attempts. Try again in ${LOCKOUT_MINUTES} minutes.`,
      )
    }
    await pool.query(
      'UPDATE users SET failed_login_attempts = $2, locked_until = NULL, updated_at = NOW() WHERE id = $1',
      [user.id, nextAttempts],
    )
    throw new AccountError('INVALID_CREDENTIALS', 401, 'That email or password does not look right.')
  }

  const rawSessionToken = generateRandomToken(32)
  const tokenHash = sha256Hex(rawSessionToken)

  await withTransaction(pool, async (client) => {
    await client.query(
      'UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = $1',
      [user.id],
    )
    await client.query(
      `INSERT INTO sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, NOW() + ($3 || ' days')::interval)`,
      [user.id, tokenHash, String(SESSION_DAYS)],
    )
  })

  return { user: toUserSummary(user), rawSessionToken }
}

export async function getUserBySessionToken(
  pool: Pool,
  rawToken: string,
): Promise<UserSummary | null> {
  if (!rawToken) return null
  const tokenHash = sha256Hex(rawToken)
  const res = await pool.query<UserDbRow>(
    `SELECT u.id, u.email, u.display_name, u.password_hash, u.is_active, u.must_change_password,
            u.failed_login_attempts, u.locked_until, u.preferences, u.theme, u.created_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
    [tokenHash],
  )
  const row = res.rows[0]
  if (!row) return null
  if (!row.is_active) {
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [row.id])
    return null
  }
  return toUserSummary(row)
}

export async function deleteSessionByToken(pool: Pool, rawToken: string): Promise<void> {
  if (!rawToken) return
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256Hex(rawToken)])
}

export async function changeUserPassword(
  pool: Pool,
  userId: string,
  currentPassword: string,
  newPassword: string,
  keepSessionToken?: string,
): Promise<void> {
  const res = await pool.query<{ password_hash: string }>(
    'SELECT password_hash FROM users WHERE id = $1 AND is_active = TRUE',
    [userId],
  )
  const row = res.rows[0]
  if (!row) {
    throw new AccountError('UNAUTHORIZED', 401, 'Session is no longer valid.')
  }
  const ok = await verifyPassword(row.password_hash, currentPassword)
  if (!ok) {
    throw new AccountError('INVALID_CURRENT_PASSWORD', 401, 'Current password is incorrect.')
  }
  const newHash = await hashPassword(newPassword)
  await withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE users
       SET password_hash = $2, must_change_password = FALSE, updated_at = NOW()
       WHERE id = $1`,
      [userId, newHash],
    )
    if (keepSessionToken) {
      await client.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [
        userId,
        sha256Hex(keepSessionToken),
      ])
    } else {
      await client.query('DELETE FROM sessions WHERE user_id = $1', [userId])
    }
  })
}

export async function getDailyQuotaStatus(
  pool: Pool,
  userId: string,
  limit: number,
): Promise<{ used: number; limit: number }> {
  const res = await pool.query<{ generation_count: number }>(
    `SELECT generation_count FROM daily_usage
     WHERE user_id = $1 AND usage_date = (NOW() AT TIME ZONE 'UTC')::date`,
    [userId],
  )
  return { used: res.rows[0]?.generation_count ?? 0, limit }
}
