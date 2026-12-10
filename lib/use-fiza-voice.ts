'use client'

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { MAX_TTS_LENGTH } from '@/lib/tts-config'

// A zero-length WAV used to unlock audio playback during a user gesture (needed on iOS Safari).
const SILENT_AUDIO = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA='

const noopSubscribe = () => () => {}

export function toSpeakableText(text: string) {
  return text
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label: string) => (/^(https?:|mailto:|www\.)/i.test(label) ? '' : label))
    .replace(/(https?:\/\/|www\.)\S+/gi, '')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    .replace(/[*_~`#>|]/g, '')
    .replace(/\(\s*\)/g, '')
    .split('\n')
    .map((line) => line.trim().replace(/\s*:$/, ''))
    .filter(Boolean)
    .map((line) => (/[.!?:;,۔؟]$/.test(line) ? line : `${line}.`))
    .join(' ')
    .replace(/\s+([.,!?:;])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function useFizaSpeech() {
  const supported = useSyncExternalStore(
    noopSubscribe,
    () => typeof Audio !== 'undefined',
    () => false,
  )
  const [isSpeaking, setIsSpeaking] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const objectUrlRef = useRef<string | null>(null)
  const requestRef = useRef<AbortController | null>(null)
  const unlockedRef = useRef(false)

  const getAudio = useCallback(() => {
    if (!audioRef.current) {
      const audio = new Audio()
      audio.preload = 'auto'
      const isReply = () => audio.src.startsWith('blob:')
      const finish = () => {
        if (!isReply()) return
        setIsSpeaking(false)
        setActiveId(null)
      }
      audio.addEventListener('playing', () => {
        if (isReply()) setIsSpeaking(true)
      })
      audio.addEventListener('pause', () => {
        if (isReply()) setIsSpeaking(false)
      })
      audio.addEventListener('ended', finish)
      audio.addEventListener('error', finish)
      audioRef.current = audio
    }
    return audioRef.current
  }, [])

  const releaseAudio = useCallback(() => {
    requestRef.current?.abort()
    requestRef.current = null
    const audio = audioRef.current
    if (audio) {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current)
      objectUrlRef.current = null
    }
  }, [])

  useEffect(() => releaseAudio, [releaseAudio])

  const stop = useCallback(() => {
    releaseAudio()
    setIsSpeaking(false)
    setActiveId(null)
  }, [releaseAudio])

  const unlock = useCallback(() => {
    if (!supported || unlockedRef.current) return
    unlockedRef.current = true
    const audio = getAudio()
    audio.src = SILENT_AUDIO
    audio.play().catch(() => {
      unlockedRef.current = false
    })
  }, [getAudio, supported])

  const speak = useCallback(
    async (text: string, id: string | null = null) => {
      if (!supported) return
      releaseAudio()
      setIsSpeaking(false)

      const speakable = toSpeakableText(text).slice(0, MAX_TTS_LENGTH)
      if (!speakable) {
        setActiveId(null)
        return
      }
      setActiveId(id)

      const controller = new AbortController()
      requestRef.current = controller

      try {
        const response = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: speakable }),
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`TTS request failed with ${response.status}`)

        const blob = await response.blob()
        if (controller.signal.aborted) return

        const url = URL.createObjectURL(blob)
        objectUrlRef.current = url
        const audio = getAudio()
        audio.src = url
        await audio.play()
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error('FIZA voice playback failed:', error)
          setIsSpeaking(false)
          setActiveId(null)
        }
      } finally {
        if (requestRef.current === controller) requestRef.current = null
      }
    },
    [getAudio, releaseAudio, supported],
  )

  return { supported, isSpeaking, activeId, speak, stop, unlock }
}

type RecognitionResultEvent = {
  resultIndex: number
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>
}

type Recognition = {
  lang: string
  interimResults: boolean
  continuous: boolean
  maxAlternatives: number
  onresult: ((event: RecognitionResultEvent) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}

type RecognitionConstructor = new () => Recognition

function getRecognitionConstructor(): RecognitionConstructor | null {
  const speechWindow = window as unknown as {
    SpeechRecognition?: RecognitionConstructor
    webkitSpeechRecognition?: RecognitionConstructor
  }
  return speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition ?? null
}

export function useSpeechInput({
  onInterim,
  onFinal,
  onError,
  continuous = false,
  silenceDelayMs = 1500,
}: {
  onInterim: (text: string) => void
  onFinal: (text: string) => void
  onError: (message: string) => void
  continuous?: boolean
  silenceDelayMs?: number
}) {
  const supported = useSyncExternalStore(
    noopSubscribe,
    () => getRecognitionConstructor() !== null,
    () => false,
  )
  const [isListening, setIsListening] = useState(false)
  const recognitionRef = useRef<Recognition | null>(null)
  const handlersRef = useRef({ onInterim, onFinal, onError })
  const optionsRef = useRef({ continuous, silenceDelayMs })
  const shouldListenRef = useRef(false)
  const pausedRef = useRef(false)
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    handlersRef.current = { onInterim, onFinal, onError }
  })
  optionsRef.current = { continuous, silenceDelayMs }

  useEffect(
    () => () => {
      if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current)
      if (restartTimerRef.current) clearTimeout(restartTimerRef.current)
      const recognition = recognitionRef.current
      if (!recognition) return
      recognition.onend = null
      recognition.onresult = null
      recognition.abort()
    },
    [],
  )

  const stop = useCallback((options: { discard?: boolean } = {}) => {
    shouldListenRef.current = false
    pausedRef.current = false
    if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current)
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current)
    const recognition = recognitionRef.current
    if (!recognition) return

    if (options.discard) {
      recognition.onend = null
      recognition.onresult = null
      recognition.onerror = null
      recognitionRef.current = null
      setIsListening(false)
      recognition.abort()
      return
    }

    recognition.stop()
  }, [])

  const start = useCallback((forceContinuous?: boolean) => {
    const Constructor = getRecognitionConstructor()
    if (!Constructor || recognitionRef.current) return

    shouldListenRef.current = true
    pausedRef.current = false
    const shouldListenContinuously = forceContinuous ?? optionsRef.current.continuous
    const silenceDelay = optionsRef.current.silenceDelayMs
    const recognition = new Constructor()
    recognition.lang = navigator.language || 'en-US'
    recognition.interimResults = true
    recognition.continuous = shouldListenContinuously
    recognition.maxAlternatives = 1

    let transcript = ''
    let interimTranscript = ''
    const clearSilenceTimer = () => {
      if (silenceTimerRef.current) {
        clearTimeout(silenceTimerRef.current)
        silenceTimerRef.current = null
      }
    }
    const finishUtterance = () => {
      clearSilenceTimer()
      const finalText = `${transcript} ${interimTranscript}`.trim()
      transcript = ''
      interimTranscript = ''
      handlersRef.current.onInterim('')
      if (finalText) handlersRef.current.onFinal(finalText)
    }

    recognition.onresult = (event) => {
      let interim = ''
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]
        if (result.isFinal) transcript += result[0].transcript
        else interim += result[0].transcript
      }
      interimTranscript = interim
      handlersRef.current.onInterim(`${transcript} ${interim}`.trim())
      if (shouldListenContinuously && (transcript.trim() || interim.trim())) {
        clearSilenceTimer()
        silenceTimerRef.current = setTimeout(finishUtterance, silenceDelay)
      }
    }
    recognition.onerror = (event) => {
      if (event.error === 'no-speech' || event.error === 'aborted') return
      shouldListenRef.current = false
      handlersRef.current.onError(
        event.error === 'not-allowed' || event.error === 'service-not-allowed'
          ? 'Microphone access was blocked. Please allow it in your browser settings.'
          : 'Sorry, I could not hear that. Please try again.',
      )
    }
    recognition.onend = () => {
      recognitionRef.current = null
      setIsListening(false)
      finishUtterance()
      if (shouldListenContinuously && shouldListenRef.current && !pausedRef.current) {
        restartTimerRef.current = setTimeout(() => {
          restartTimerRef.current = null
          if (shouldListenRef.current && !pausedRef.current) start(shouldListenContinuously)
        }, 250)
      }
    }

    recognitionRef.current = recognition
    try {
      recognition.start()
      setIsListening(true)
    } catch {
      recognitionRef.current = null
      shouldListenRef.current = false
      setIsListening(false)
      handlersRef.current.onError('Could not start microphone capture. Please try again.')
    }
  }, [])

  const pause = useCallback(() => {
    pausedRef.current = true
    if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current)
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current)
    const recognition = recognitionRef.current
    if (!recognition) return
    recognition.onend = null
    recognition.onresult = null
    recognition.onerror = null
    recognitionRef.current = null
    setIsListening(false)
    recognition.abort()
  }, [])

  const resume = useCallback(() => {
    if (!shouldListenRef.current || !pausedRef.current) return
    pausedRef.current = false
    start(true)
  }, [start])

  return { supported, isListening, start, stop, pause, resume }
}
