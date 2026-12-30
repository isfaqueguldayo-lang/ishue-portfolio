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
          category TEXT NOT NULL DEFAULT 'general'
            CHECK (category IN ('personal', 'project', 'preference', 'general')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `,
      sql`
        CREATE TABLE IF NOT EXISTS fiza_admin_tasks (
          id BIGSERIAL PRIMARY KEY,
          title TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('task', 'note')),
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
          due_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `,
      sql`
        CREATE TABLE IF NOT EXISTS fiza_admin_journal (
          id BIGSERIAL PRIMARY KEY,
          entry_date DATE NOT NULL UNIQUE,
          summary TEXT NOT NULL,
          mood TEXT NOT NULL,
          highlights TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `,
    ])
      .then(async () => {
        await sql`
          ALTER TABLE fiza_admin_tasks
          ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ
        `
        await sql`
          CREATE INDEX IF NOT EXISTS fiza_admin_memories_created_idx
          ON fiza_admin_memories (created_at DESC, id DESC)
        `
        await sql`
          CREATE INDEX IF NOT EXISTS fiza_admin_tasks_due_idx
          ON fiza_admin_tasks (due_at)
          WHERE status = 'pending' AND due_at IS NOT NULL
        `
        await sql`
          CREATE INDEX IF NOT EXISTS fiza_admin_journal_date_idx
          ON fiza_admin_journal (entry_date DESC, id DESC)
        `
      })
      .catch((error: unknown) => {
        initialization = undefined
        throw error
      })
  }
  await initialization
}

export { getSql }
