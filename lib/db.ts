import { neon } from '@neondatabase/serverless'

let initialization: Promise<void> | undefined

function getSql() {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is not configured.')
  return neon(databaseUrl)
}

export async function ensureAdminTables() {
  if (!initialization) {
    const sql = getSql()
    initialization = Promise.all([
      sql`
        CREATE TABLE IF NOT EXISTS fiza_admin_messages (
          id BIGSERIAL PRIMARY KEY,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          content TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `,
      sql`
        CREATE TABLE IF NOT EXISTS fiza_admin_memories (
          id BIGSERIAL PRIMARY KEY,
          fact TEXT NOT NULL,
          category TEXT NOT NULL DEFAULT 'general',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `,
      sql`
        CREATE TABLE IF NOT EXISTS fiza_admin_tasks (
          id BIGSERIAL PRIMARY KEY,
          title TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('task', 'note')),
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `,
    ])
      .then(() => undefined)
      .catch((error: unknown) => {
        initialization = undefined
        throw error
      })
  }
  await initialization
}

export { getSql }
