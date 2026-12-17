import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg'

export interface DbQueryable {
  query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>>
}

function normalizeSslConnectionString(connectionString: string): string {
  try {
    const parsed = new URL(connectionString)
    const mode = parsed.searchParams.get('sslmode')?.toLowerCase()
    if (mode === 'require' || mode === 'prefer' || mode === 'verify-ca') {
      // pg-connection-string treats sslmode=require as verify-full, overriding ssl.rejectUnauthorized=false
      parsed.searchParams.delete('sslmode')
    }
    return parsed.toString()
  } catch {
    return connectionString
  }
}

export function createPool(
  connectionString: string,
  useSsl: boolean,
  serverless = Boolean(process.env.VERCEL),
): Pool {
  const isLocalHost =
    connectionString.includes('127.0.0.1') ||
    connectionString.includes('localhost') ||
    connectionString.includes('/tmp')
  const isPooler =
    serverless ||
    connectionString.includes('pooler.supabase.com') ||
    /:6543(\/|\?|$)/.test(connectionString)
  const enableSsl =
    !isLocalHost &&
    (useSsl || /\bsslmode=(?:require|prefer|verify-ca)\b/i.test(connectionString))

  return new Pool({
    connectionString: enableSsl ? normalizeSslConnectionString(connectionString) : connectionString,
    max: serverless ? 1 : isPooler ? 2 : 10,
    idleTimeoutMillis: isPooler ? 10_000 : 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: enableSsl ? { rejectUnauthorized: false } : undefined,
  })
}

export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}
