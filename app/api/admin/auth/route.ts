import { NextRequest, NextResponse } from 'next/server'
import {
  ADMIN_SESSION_COOKIE,
  createAdminSession,
  verifyAdminPin,
  verifyAdminSession,
} from '@/lib/admin-auth'

export const runtime = 'nodejs'
const responseHeaders = { 'Cache-Control': 'private, no-store' }

const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict' as const,
  path: '/',
}

export async function GET(request: NextRequest) {
  return NextResponse.json(
    { authenticated: verifyAdminSession(request.cookies.get(ADMIN_SESSION_COOKIE)?.value) },
    { headers: responseHeaders },
  )
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as { pin?: unknown } | null
  if (typeof body?.pin !== 'string' || body.pin.length > 256 || !verifyAdminPin(body.pin)) {
    return NextResponse.json(
      { error: 'Incorrect PIN. Please try again.' },
      { status: 401, headers: responseHeaders },
    )
  }

  const session = createAdminSession()
  const response = NextResponse.json({ authenticated: true }, { headers: responseHeaders })
  response.cookies.set(ADMIN_SESSION_COOKIE, session.token, {
    ...cookieOptions,
    maxAge: session.maxAge,
  })
  return response
}

export async function DELETE() {
  const response = NextResponse.json({ authenticated: false }, { headers: responseHeaders })
  response.cookies.set(ADMIN_SESSION_COOKIE, '', { ...cookieOptions, maxAge: 0 })
  return response
}
