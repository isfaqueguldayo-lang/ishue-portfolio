import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const ADMIN_SESSION_COOKIE = 'fiza_admin_session'
const SESSION_DURATION_SECONDS = 60 * 60 * 12

function getSessionSecret() {
  const secret = process.env.FIZA_ADMIN_SESSION_SECRET
  if (!secret || secret.length < 32) {
    throw new Error('FIZA_ADMIN_SESSION_SECRET must be configured with at least 32 characters.')
  }
  return secret
}

function sign(payload: string) {
  return createHmac('sha256', getSessionSecret()).update(payload).digest('base64url')
}

export function verifyAdminPin(pin: string) {
  const expected = process.env.FIZA_ADMIN_PIN
  if (!expected?.trim()) throw new Error('FIZA_ADMIN_PIN is not configured.')
  const suppliedDigest = createHmac('sha256', 'fiza-admin-pin').update(pin).digest()
  const expectedDigest = createHmac('sha256', 'fiza-admin-pin').update(expected).digest()
  return timingSafeEqual(suppliedDigest, expectedDigest)
}

export function createAdminSession() {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_DURATION_SECONDS
  const payload = `${expiresAt}.${randomBytes(24).toString('base64url')}`
  return { token: `${payload}.${sign(payload)}`, maxAge: SESSION_DURATION_SECONDS }
}

export function verifyAdminSession(token: string | undefined) {
  if (!token) return false
  const [expiresAt, nonce, signature, ...rest] = token.split('.')
  if (!expiresAt || !nonce || !signature || rest.length > 0) return false

  const payload = `${expiresAt}.${nonce}`
  const expectedSignature = Buffer.from(sign(payload))
  const providedSignature = Buffer.from(signature)
  if (
    expectedSignature.length !== providedSignature.length ||
    !timingSafeEqual(expectedSignature, providedSignature)
  ) {
    return false
  }

  const expiry = Number(expiresAt)
  return Number.isSafeInteger(expiry) && expiry > Math.floor(Date.now() / 1000)
}
