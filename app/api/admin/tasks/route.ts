import { NextRequest, NextResponse } from 'next/server'
import { ADMIN_SESSION_COOKIE, verifyAdminSession } from '@/lib/admin-auth'
import { ensureAdminTables, getSql } from '@/lib/db'

export const runtime = 'nodejs'
const responseHeaders = { 'Cache-Control': 'private, no-store' }

function getPakistanDateKey(date: Date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

function getReminderGreeting(tasks: Array<{ title?: unknown; due_at?: unknown; status?: unknown }>) {
  const now = new Date()
  const today = getPakistanDateKey(now)
  const dueTasks = tasks.flatMap((task) => {
    if (
      task.status !== 'pending' ||
      typeof task.title !== 'string' ||
      (typeof task.due_at !== 'string' && !(task.due_at instanceof Date))
    ) return []
    const dueAt = new Date(task.due_at)
    if (!Number.isFinite(dueAt.getTime()) || (dueAt.getTime() > now.getTime() && getPakistanDateKey(dueAt) !== today)) {
      return []
    }
    return [{ title: task.title, dueAt }]
  })
  const overdue = dueTasks.filter((task) => task.dueAt.getTime() <= now.getTime())
  const upcoming = dueTasks.filter((task) => task.dueAt.getTime() > now.getTime())
  const titles = (items: typeof dueTasks) => items.slice(0, 2).map((task) => task.title).join(' aur ')

  if (overdue.length && upcoming.length) {
    return `Assalam-o-alaikum Ishfaq, ${titles(overdue)} pending hai${overdue.length > 1 ? 'n' : ''}, aur aaj ${titles(upcoming)} ka reminder bhi hai.`
  }
  if (overdue.length) {
    return `Assalam-o-alaikum Ishfaq, ek gentle reminder: ${titles(overdue)} abhi pending hai${overdue.length > 1 ? 'n' : ''}.`
  }
  if (upcoming.length) {
    return `Assalam-o-alaikum Ishfaq, aaj ${titles(upcoming)} ka reminder hai.`
  }
  return ''
}

export async function GET(request: NextRequest) {
  if (!verifyAdminSession(request.cookies.get(ADMIN_SESSION_COOKIE)?.value)) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401, headers: responseHeaders })
  }

  try {
    await ensureAdminTables()
    const tasks = await getSql()`
      SELECT id::text AS id, title, type, status, created_at, due_at
      FROM fiza_admin_tasks
      ORDER BY
        CASE
          WHEN status = 'pending' AND due_at <= NOW() THEN 0
          WHEN status = 'pending' AND due_at IS NOT NULL THEN 1
          WHEN status = 'pending' THEN 2
          ELSE 3
        END,
        due_at ASC NULLS LAST,
        created_at DESC,
        id DESC
      LIMIT 100
    `
    return NextResponse.json({ tasks, reminderGreeting: getReminderGreeting(tasks) }, { headers: responseHeaders })
  } catch (error) {
    console.error('FIZA admin task load failed:', error)
    return NextResponse.json(
      { error: 'Could not load tasks and notes.' },
      { status: 500, headers: responseHeaders },
    )
  }
}
