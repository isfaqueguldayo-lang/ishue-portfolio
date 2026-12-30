import { MAX_TTS_LENGTH } from '@/lib/tts-config'
import { checkRateLimit } from '@/lib/rate-limit'

const PRIMARY_VOICE_ID = 'cgSgspJ2msm6clMCkdW9'
const FALLBACK_VOICE_ID = 'EXAVITQu4vr4xnSDxMaL'
const MODEL_ID = 'eleven_multilingual_v2'
const VOICE_SETTINGS = {
  stability: 0.72,
  similarity_boost: 0.8,
  style: 0.0,
  use_speaker_boost: true,
  speed: 1.0,
}
const VOICE_SETTINGS_WITHOUT_SPEED = {
  stability: VOICE_SETTINGS.stability,
  similarity_boost: VOICE_SETTINGS.similarity_boost,
  style: VOICE_SETTINGS.style,
  use_speaker_boost: VOICE_SETTINGS.use_speaker_boost,
}

function cleanTtsText(text: string) {
  return text
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0E\uFE0F\u200D\u20E3]/gu, '')
    .replace(/[*_#`~]+/g, ' ')
    .replace(/([.!?,;:])\1+/g, '$1')
    .replace(/\s+([,.!?;:])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function isUnsupportedSpeed(details: string) {
  return /(?:speed.{0,48}(?:unsupported|unknown|invalid|unexpected|not allowed)|(?:unsupported|unknown|invalid|unexpected).{0,48}speed)/i.test(details)
}

function isInvalidVoice(status: number, details: string) {
  return status === 404 ||
    /voice(?:_id)?[\s\S]{0,60}(?:invalid|not found|does not exist|unavailable)|(?:invalid|not found|does not exist)[\s\S]{0,60}voice(?:_id)?/i.test(details)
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
  const rawText = typeof body?.text === 'string' ? body.text.trim() : ''
  if (!rawText) {
    return Response.json({ error: 'Text is required.' }, { status: 400 })
  }
  if (rawText.length > MAX_TTS_LENGTH) {
    return Response.json(
      { error: `Text must be ${MAX_TTS_LENGTH} characters or fewer.` },
      { status: 400 },
    )
  }
  const text = cleanTtsText(rawText)
  if (!text) return Response.json({ error: 'Text contains no speakable content.' }, { status: 400 })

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
    const fetchVoice = (voiceId: string, voiceSettings: typeof VOICE_SETTINGS | typeof VOICE_SETTINGS_WITHOUT_SPEED) =>
      fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({ text, model_id: MODEL_ID, voice_settings: voiceSettings }),
        signal: upstreamController.signal,
      })

    const streamAudio = (upstream: Response) => {
      if (!upstream.ok || !upstream.body) return null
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

    const voiceIds = [PRIMARY_VOICE_ID]
    for (let voiceIndex = 0; voiceIndex < voiceIds.length; voiceIndex += 1) {
      const voiceId = voiceIds[voiceIndex]
      let upstream: Response
      let details = ''
      try {
        upstream = await fetchVoice(voiceId, VOICE_SETTINGS)
      } catch (error) {
        console.error(`ElevenLabs voice ${voiceId} request failed:`, error)
        break
      }

      if (!upstream.ok) {
        details = await upstream.text().catch(() => '')
        if (upstream.status === 400 && isUnsupportedSpeed(details)) {
          try {
            upstream = await fetchVoice(voiceId, VOICE_SETTINGS_WITHOUT_SPEED)
            details = upstream.ok ? '' : await upstream.text().catch(() => '')
          } catch (error) {
            console.error(`ElevenLabs voice ${voiceId} request without speed failed:`, error)
            break
          }
        }
      }

      const audioResponse = streamAudio(upstream)
      if (audioResponse) return audioResponse

      console.error(`ElevenLabs voice ${voiceId} failed with status ${upstream.status}.`)
      console.error('ElevenLabs response details:', details)
      if ([401, 402, 403, 429].includes(upstream.status)) {
        nonRetryableStatus = upstream.status
        break
      }
      if (voiceIndex === 0 && isInvalidVoice(upstream.status, details)) {
        voiceIds.push(FALLBACK_VOICE_ID)
        continue
      }
      break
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
