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
    const memories = await getSql()`
      SELECT id::text AS id, fact, category, created_at
      FROM fiza_admin_memories
      ORDER BY created_at DESC, id DESC
      LIMIT 100
    `
    return NextResponse.json({ memories }, { headers: responseHeaders })
  } catch (error) {
    console.error('FIZA admin memory load failed:', error)
    return NextResponse.json(
      { error: 'Could not load saved memories.' },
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
    return NextResponse.json({ error: 'A valid memory ID is required.' }, { status: 400, headers: responseHeaders })
  }

  try {
    await ensureAdminTables()
    const [deleted] = await getSql()`
      DELETE FROM fiza_admin_memories
      WHERE id = ${id}::bigint
      RETURNING id::text AS id
    `
    if (!deleted) {
      return NextResponse.json({ error: 'That memory no longer exists.' }, { status: 404, headers: responseHeaders })
    }
    return NextResponse.json({ deleted: true }, { headers: responseHeaders })
  } catch (error) {
    console.error('FIZA admin memory delete failed:', error)
    return NextResponse.json(
      { error: 'Could not delete the saved memory.' },
      { status: 500, headers: responseHeaders },
    )
  }
}
