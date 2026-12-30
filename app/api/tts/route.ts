import { MAX_TTS_LENGTH } from '@/lib/tts-config'
import { checkRateLimit } from '@/lib/rate-limit'

const VOICE_IDS = ['cgSgspJ2msm6clMCkdW9', 'EXAVITQu4vr4xnSDxMaL', '21m00Tcm4TlvDq8ikWAM']
const MODEL_ID = 'eleven_multilingual_v2'
const VOICE_SETTINGS = {
  stability: 0.35,
  similarity_boost: 0.8,
  style: 0.45,
  use_speaker_boost: true,
}

export async function POST(request: Request) {
  const rateLimit = checkRateLimit(request, 'tts', 20, 60_000)
  if (!rateLimit.allowed) {
    return Response.json(
      { error: 'Too many voice requests. Please wait before trying again.' },
      { status: 429, headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) } },
    )
  }

  const body = (await request.json().catch(() => null)) as { text?: unknown } | null
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  if (!text) {
    return Response.json({ error: 'Text is required.' }, { status: 400 })
  }
  if (text.length > MAX_TTS_LENGTH) {
    return Response.json(
      { error: `Text must be ${MAX_TTS_LENGTH} characters or fewer.` },
      { status: 400 },
    )
  }

  const apiKey = process.env.ELEVENLABS_API_KEY
  if (!apiKey) {
    console.error('FIZA TTS is not configured: ELEVENLABS_API_KEY is missing.')
    return Response.json({ error: 'Voice is not configured. Please add ELEVENLABS_API_KEY.' }, { status: 500 })
  }

  const upstreamController = new AbortController()
  let timedOut = false
  const abortFromRequest = () => upstreamController.abort(request.signal.reason)
  if (request.signal.aborted) abortFromRequest()
  else request.signal.addEventListener('abort', abortFromRequest, { once: true })
  const timeout = setTimeout(() => {
    timedOut = true
    upstreamController.abort(new Error('ElevenLabs request timed out.'))
  }, 15_000)
  const cleanup = () => {
    clearTimeout(timeout)
    request.signal.removeEventListener('abort', abortFromRequest)
  }
  let handedOff = false
  let nonRetryableStatus: number | null = null

  try {
    for (const voiceId of VOICE_IDS) {
      let upstream: Response
      try {
        upstream = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
          method: 'POST',
          headers: {
            'xi-api-key': apiKey,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
          },
          body: JSON.stringify({
            text,
            model_id: MODEL_ID,
            voice_settings: VOICE_SETTINGS,
          }),
          signal: upstreamController.signal,
        })
      } catch (error) {
        console.error(`ElevenLabs voice ${voiceId} request failed:`, error)
        if (request.signal.aborted || timedOut) break
        continue
      }

      if (upstream.ok && upstream.body) {
        const reader = upstream.body.getReader()
        const responseBody = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read()
              if (done) {
                cleanup()
                controller.close()
              } else {
                controller.enqueue(value)
              }
            } catch (error) {
              cleanup()
              controller.error(error)
            }
          },
          async cancel(reason) {
            upstreamController.abort(reason)
            try {
              await reader.cancel(reason)
            } finally {
              cleanup()
            }
          },
        })
        handedOff = true
        return new Response(responseBody, {
          headers: {
            'Content-Type': 'audio/mpeg',
            'Cache-Control': 'no-store',
          },
        })
      }

      console.error(`ElevenLabs voice ${voiceId} failed with status ${upstream.status}.`)
      if ([401, 402, 403, 429].includes(upstream.status)) {
        nonRetryableStatus = upstream.status
        try {
          await upstream.body?.cancel()
        } catch (error) {
          console.error('Could not close the rejected ElevenLabs response:', error)
        }
        break
      }
      const details = await upstream.text().catch(() => '')
      console.error(`ElevenLabs response details:`, details)
    }

    if (timedOut) {
      return Response.json({ error: 'Voice synthesis timed out. Please try again.' }, { status: 504 })
    }
    if (nonRetryableStatus !== null) {
      return Response.json(
        { error: 'The voice provider is temporarily unable to fulfill this request.' },
        { status: nonRetryableStatus === 429 ? 503 : 502 },
      )
    }
    return Response.json({ error: 'Voice is unavailable right now.' }, { status: 502 })
  } finally {
    if (!handedOff) cleanup()
  }
}
