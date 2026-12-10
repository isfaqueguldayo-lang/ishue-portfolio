import { NextRequest, NextResponse } from 'next/server'
import { ADMIN_SESSION_COOKIE, verifyAdminSession } from '@/lib/admin-auth'
import { ensureAdminTables, getSql } from '@/lib/db'

export const runtime = 'nodejs'
const responseHeaders = { 'Cache-Control': 'private, no-store' }

export async function GET(request: NextRequest) {
  if (!verifyAdminSession(request.cookies.get(ADMIN_SESSION_COOKIE)?.value)) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401, headers: responseHeaders })
  }

  try {
    await ensureAdminTables()
    const tasks = await getSql()`
      SELECT id::text AS id, title, type, status, created_at
      FROM fiza_admin_tasks
      ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC, id DESC
      LIMIT 12
    `
    return NextResponse.json({ tasks }, { headers: responseHeaders })
  } catch (error) {
    console.error('FIZA admin task load failed:', error)
    return NextResponse.json(
      { error: 'Could not load tasks and notes.' },
      { status: 500, headers: responseHeaders },
    )
  }
}
