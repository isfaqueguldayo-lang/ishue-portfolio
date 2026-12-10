import { MAX_TTS_LENGTH } from '@/lib/tts-config'

const VOICE_IDS = ['cgSgspJ2msm6clMCkdW9', 'EXAVITQu4vr4xnSDxMaL', '21m00Tcm4TlvDq8ikWAM']
const MODEL_ID = 'eleven_multilingual_v2'
const VOICE_SETTINGS = {
  stability: 0.35,
  similarity_boost: 0.8,
  style: 0.45,
  use_speaker_boost: true,
}

export async function POST(request: Request) {
  const apiKey = process.env.ELEVENLABS_API_KEY
  if (!apiKey) {
    console.error('FIZA TTS is not configured: ELEVENLABS_API_KEY is missing.')
    return Response.json({ error: 'Voice is not configured. Please add ELEVENLABS_API_KEY.' }, { status: 500 })
  }

  const body = (await request.json().catch(() => null)) as { text?: unknown } | null
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  if (!text) {
    return Response.json({ error: 'Text is required.' }, { status: 400 })
  }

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
          text: text.slice(0, MAX_TTS_LENGTH),
          model_id: MODEL_ID,
          voice_settings: VOICE_SETTINGS,
        }),
        signal: request.signal,
      })
    } catch (error) {
      console.error(`ElevenLabs voice ${voiceId} request failed:`, error)
      if (request.signal.aborted) break
      continue
    }

    if (upstream.ok && upstream.body) {
      return new Response(upstream.body, {
        headers: {
          'Content-Type': 'audio/mpeg',
          'Cache-Control': 'no-store',
        },
      })
    }

    const details = await upstream.text().catch(() => '')
    console.error(`ElevenLabs voice ${voiceId} failed with status ${upstream.status}:`, details)
  }

  return Response.json({ error: 'Voice is unavailable right now.' }, { status: 502 })
}
