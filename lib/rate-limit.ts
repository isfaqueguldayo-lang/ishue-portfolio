type RateLimitBucket = {
  count: number
  resetAt: number
}

const buckets = new Map<string, RateLimitBucket>()
let lastPrunedAt = 0

function getClientKey(request: Request) {
  return (
    request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim() ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    request.headers.get('x-real-ip')?.trim() ||
    'unknown'
  )
}

export function checkRateLimit(
  request: Request,
  name: string,
  limit: number,
  windowMs: number,
) {
  const now = Date.now()
  if (now - lastPrunedAt > 60_000) {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key)
    }
    lastPrunedAt = now
  }

  const key = `${name}:${getClientKey(request)}`
  let bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= now) {
    if (buckets.size >= 10_000) {
      const oldestKey = buckets.keys().next().value
      if (oldestKey !== undefined) buckets.delete(oldestKey)
    }
    bucket = { count: 0, resetAt: now + windowMs }
    buckets.set(key, bucket)
  }

  const allowed = bucket.count < limit
  if (allowed) bucket.count += 1
  return {
    allowed,
    retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
  }
}
