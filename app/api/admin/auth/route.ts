import { NextRequest, NextResponse } from 'next/server'
import {
  ADMIN_SESSION_COOKIE,
  createAdminSession,
  verifyAdminPin,
  verifyAdminSession,
} from '@/lib/admin-auth'
import { checkRateLimit } from '@/lib/rate-limit'

export const runtime = 'nodejs'
const responseHeaders = { 'Cache-Control': 'private, no-store' }

const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict' as const,
  path: '/',
}

export async function GET(request: NextRequest) {
  try {
    return NextResponse.json(
      { authenticated: verifyAdminSession(request.cookies.get(ADMIN_SESSION_COOKIE)?.value) },
      { headers: responseHeaders },
    )
  } catch (error) {
    console.error('FIZA admin authentication is not configured:', error)
    return NextResponse.json(
      { error: 'Admin authentication is not configured.' },
      { status: 503, headers: responseHeaders },
    )
  }
}

export async function POST(request: NextRequest) {
  const rateLimit = checkRateLimit(request, 'admin-auth', 5, 15 * 60_000)
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many authentication attempts. Please try again later.' },
      {
        status: 429,
        headers: { ...responseHeaders, 'Retry-After': String(rateLimit.retryAfterSeconds) },
      },
    )
  }

  const body = (await request.json().catch(() => null)) as { pin?: unknown } | null
  try {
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
  } catch (error) {
    console.error('FIZA admin authentication is not configured:', error)
    return NextResponse.json(
      { error: 'Admin authentication is not configured.' },
      { status: 503, headers: responseHeaders },
    )
  }
}

export async function DELETE() {
  const response = NextResponse.json({ authenticated: false }, { headers: responseHeaders })
  response.cookies.set(ADMIN_SESSION_COOKIE, '', { ...cookieOptions, maxAge: 0 })
  return response
}
