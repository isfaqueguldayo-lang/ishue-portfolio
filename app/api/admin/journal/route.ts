import { NextRequest, NextResponse } from 'next/server'
import { ADMIN_SESSION_COOKIE, verifyAdminSession } from '@/lib/admin-auth'
import { ensureAdminTables, getSql } from '@/lib/db'

export const runtime = 'nodejs'
const responseHeaders = { 'Cache-Control': 'private, no-store' }

function isAuthenticated(request: NextRequest) {
  return verifyAdminSession(request.cookies.get(ADMIN_SESSION_COOKIE)?.value)
}

export async function GET(request: NextRequest) {
  if (!isAuthenticated(request)) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401, headers: responseHeaders })
  }

  try {
    await ensureAdminTables()
    const entries = await getSql()`
      SELECT id::text AS id, entry_date, summary, mood, highlights, created_at
      FROM fiza_admin_journal
      ORDER BY entry_date DESC, id DESC
      LIMIT 60
    `
    return NextResponse.json({ entries }, { headers: responseHeaders })
  } catch (error) {
    console.error('FIZA journal load failed:', error)
    return NextResponse.json(
      { error: 'Could not load journal entries.' },
      { status: 500, headers: responseHeaders },
    )
  }
}

export async function DELETE(request: NextRequest) {
  if (!isAuthenticated(request)) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401, headers: responseHeaders })
  }

  const body = (await request.json().catch(() => null)) as { id?: unknown } | null
  const id = typeof body?.id === 'string' ? body.id : String(body?.id ?? '')
  if (!/^\d+$/.test(id)) {
    return NextResponse.json({ error: 'A valid journal entry ID is required.' }, { status: 400, headers: responseHeaders })
  }

  try {
    await ensureAdminTables()
    const [deleted] = await getSql()`
      DELETE FROM fiza_admin_journal
      WHERE id = ${id}::bigint
      RETURNING id::text AS id
    `
    if (!deleted) {
      return NextResponse.json({ error: 'That journal entry no longer exists.' }, { status: 404, headers: responseHeaders })
    }
    return NextResponse.json({ deleted: true }, { headers: responseHeaders })
  } catch (error) {
    console.error('FIZA journal delete failed:', error)
    return NextResponse.json(
      { error: 'Could not delete the journal entry.' },
      { status: 500, headers: responseHeaders },
    )
  }
}
