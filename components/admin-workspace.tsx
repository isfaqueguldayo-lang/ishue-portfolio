'use client'

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import {
  AudioLines,
  Check,
  ChevronDown,
  ChevronUp,
  CircleStop,
  LockKeyhole,
  Mic,
  Radio,
  Send,
  ShieldCheck,
  Trash2,
  Volume2,
} from 'lucide-react'

type Message = { id?: string; role: 'user' | 'assistant'; content: string; created_at?: string }
type VoiceRecording = { blob: Blob; mimeType: string }
type Memory = { id: string; fact: string; category: string; created_at: string }
type AdminTask = {
  id: string
  title: string
  type: 'task' | 'note'
  status: 'pending' | 'done'
  created_at: string
}

const VOICE_START_THRESHOLD = 0.025
const VOICE_CONTINUE_THRESHOLD = 0.012
const VOICE_SILENCE_MS = 1200
const BARGE_IN_START_THRESHOLD = 0.09
const BARGE_IN_CONFIRM_MS = 220

function blobToBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Could not encode the voice recording.'))
        return
      }
      const separator = reader.result.indexOf(',')
      if (separator < 0) {
        reject(new Error('Could not encode the voice recording.'))
        return
      }
      resolve(reader.result.slice(separator + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the voice recording.'))
    reader.readAsDataURL(blob)
  })
}

export function AdminWorkspace() {
  const [authenticated, setAuthenticated] = useState(false)
  const [checkingAuth, setCheckingAuth] = useState(true)
  const [pin, setPin] = useState('')
  const [authError, setAuthError] = useState('')
  const [messages, setMessages] = useState<Message[]>([])
  const [memories, setMemories] = useState<Memory[]>([])
  const [tasks, setTasks] = useState<AdminTask[]>([])
  const [input, setInput] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [drawerTab, setDrawerTab] = useState<'chat' | 'memory'>('chat')
  const [isLoadingHistory, setIsLoadingHistory] = useState(false)
  const [deletingMemoryId, setDeletingMemoryId] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [isSpeaking, setIsSpeaking] = useState(false)
  const [voiceError, setVoiceError] = useState('')
  const [isListening, setIsListening] = useState(false)
  const [liveMicEnabled, setLiveMicEnabled] = useState(false)
  const isSendingRef = useRef(false)
  const listeningStateRef = useRef(false)
  const voiceCapturePendingRef = useRef(false)
  const recordedChunksRef = useRef<Blob[]>([])
  const submitRecordingOnStopRef = useRef(false)
  const microphoneStreamRef = useRef<MediaStream | null>(null)
  const microphoneSourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const voiceActivityAnalyserRef = useRef<AnalyserNode | null>(null)
  const microphoneSilenceGainRef = useRef<GainNode | null>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const stopVoiceRecordingRef = useRef<(submit: boolean) => void>(() => {})
  const sendAudioRef = useRef<(recording: VoiceRecording) => void>(() => {})
  const interruptAssistantRef = useRef<() => void>(() => {})
  const queuePumpRef = useRef<() => void>(() => {})
  const sentenceQueueRef = useRef<string[]>([])
  const sentenceBufferRef = useRef('')
  const audioQueueRunningRef = useRef(false)
  const audioQueueDoneRef = useRef(false)
  const audioPlaybackDisabledRef = useRef(false)
  const audioResolveRef = useRef<(() => void) | null>(null)
  const messagesRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const activeAudioRef = useRef<HTMLAudioElement | null>(null)
  const activeAudioSourceRef = useRef<MediaElementAudioSourceNode | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const objectUrlRef = useRef<string | null>(null)
  const ttsAbortRef = useRef<AbortController | null>(null)
  const streamAbortRef = useRef<AbortController | null>(null)
  const chatRequestIdRef = useRef(0)
  const liveMicEnabledRef = useRef(false)
  const liveMicInitializedRef = useRef(false)
  const voiceOutputActiveRef = useRef(false)
  const voiceAttemptRef = useRef(0)
  const speakingRef = useRef(false)

  useEffect(() => {
    liveMicEnabledRef.current = liveMicEnabled
  }, [liveMicEnabled])
  useEffect(() => {
    speakingRef.current = isSpeaking
  }, [isSpeaking])

  const refreshWorkspaceData = useCallback(async () => {
    const [memoryResponse, taskResponse] = await Promise.all([
      fetch('/api/admin/memories'),
      fetch('/api/admin/tasks'),
    ])
    const [memoryResult, taskResult] = (await Promise.all([
      memoryResponse.json(),
      taskResponse.json(),
    ])) as [
      { memories?: Memory[]; error?: string },
      { tasks?: AdminTask[]; error?: string },
    ]
    if (memoryResponse.status === 401 || taskResponse.status === 401) {
      setAuthenticated(false)
      throw new Error('Your admin session has expired.')
    }
    if (!memoryResponse.ok) throw new Error(memoryResult.error || 'Could not load saved memories.')
    if (!taskResponse.ok) throw new Error(taskResult.error || 'Could not load tasks and notes.')
    setMemories(memoryResult.memories ?? [])
    setTasks(taskResult.tasks ?? [])
  }, [])

  const prepareAudioOutput = useCallback(() => {
    if (!audioContextRef.current && typeof window.AudioContext === 'function') {
      const audioContext = new window.AudioContext()
      try {
        const analyser = audioContext.createAnalyser()
        analyser.fftSize = 256
        analyser.connect(audioContext.destination)
        audioContextRef.current = audioContext
        analyserRef.current = analyser
      } catch (error) {
        void audioContext.close()
        throw error
      }
    }
    return audioContextRef.current
  }, [])

  const unlockAudioContext = useCallback(() => {
    try {
      prepareAudioOutput()
      const audioContext = audioContextRef.current
      if (audioContext?.state === 'suspended') {
        void audioContext.resume().catch((error: unknown) => {
          console.error('Could not unlock FIZA audio:', error)
          setVoiceError('Could not unlock audio playback. Try interacting with the page again.')
        })
      }
    } catch (error) {
      console.error('Could not initialize FIZA audio:', error)
      setVoiceError(error instanceof Error ? error.message : 'Could not initialize FIZA audio.')
    }
  }, [prepareAudioOutput])

  useEffect(() => {
    if (!authenticated || !liveMicEnabled) {
      stopVoiceRecordingRef.current(false)
      listeningStateRef.current = false
      setIsListening(false)
      return
    }

    let disposed = false
    let animationFrame = 0
    let stream: MediaStream | null = null
    let source: MediaStreamAudioSourceNode | null = null
    let analyser: AnalyserNode | null = null
    let silenceGain: GainNode | null = null
    let lastVoiceAt = 0
    let bargeInStartedAt = 0
    let bargeInConfirmed = false
    let recorderFailed = false

    const updateListeningState = (listening: boolean) => {
      if (listeningStateRef.current === listening) return
      listeningStateRef.current = listening
      setIsListening(listening)
    }

    const stopRecording = (submit: boolean) => {
      const recorder = mediaRecorderRef.current
      if (!recorder || recorder.state !== 'recording') {
        if (!submit) voiceCapturePendingRef.current = false
        return
      }
      submitRecordingOnStopRef.current = submit
      voiceCapturePendingRef.current = submit
      try {
        recorder.stop()
      } catch (error) {
        recorderFailed = true
        voiceCapturePendingRef.current = false
        submitRecordingOnStopRef.current = false
        console.error('Could not stop FIZA voice recording:', error)
        liveMicEnabledRef.current = false
        setLiveMicEnabled(false)
        updateListeningState(false)
        setVoiceError('Could not finish the voice recording.')
      }
    }
    stopVoiceRecordingRef.current = stopRecording

    const beginRecording = () => {
      const recorder = mediaRecorderRef.current
      if (!recorder || recorder.state !== 'inactive' || voiceCapturePendingRef.current) return
      recordedChunksRef.current = []
      submitRecordingOnStopRef.current = false
      lastVoiceAt = performance.now()
      try {
        recorder.start()
      } catch (error) {
        recorderFailed = true
        console.error('Could not start FIZA voice recording:', error)
        liveMicEnabledRef.current = false
        setLiveMicEnabled(false)
        updateListeningState(false)
        setVoiceError('Could not start the voice recording.')
      }
    }

    const startCapture = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
          throw new Error('Live microphone recording is not supported in this browser.')
        }

        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
        if (disposed) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }

        prepareAudioOutput()
        const audioContext = audioContextRef.current
        if (!audioContext) throw new Error('Web Audio is not available in this browser.')
        if (audioContext.state === 'suspended') await audioContext.resume()
        if (disposed) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }

        source = audioContext.createMediaStreamSource(stream)
        analyser = audioContext.createAnalyser()
        silenceGain = audioContext.createGain()
        analyser.fftSize = 512
        analyser.smoothingTimeConstant = 0
        silenceGain.gain.value = 0
        source.connect(analyser)
        analyser.connect(silenceGain)
        silenceGain.connect(audioContext.destination)
        microphoneStreamRef.current = stream
        microphoneSourceRef.current = source
        voiceActivityAnalyserRef.current = analyser
        microphoneSilenceGainRef.current = silenceGain

        const mimeType = [
          'audio/webm;codecs=opus',
          'audio/ogg;codecs=opus',
          'audio/mp4',
        ].find((candidate) => MediaRecorder.isTypeSupported(candidate))
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
        mediaRecorderRef.current = recorder
        recorder.addEventListener('dataavailable', (event) => {
          if (event.data.size > 0) recordedChunksRef.current.push(event.data)
        })
        recorder.addEventListener('stop', () => {
          const chunks = recordedChunksRef.current
          const shouldSubmit = submitRecordingOnStopRef.current
          recordedChunksRef.current = []
          submitRecordingOnStopRef.current = false
          if (mediaRecorderRef.current === recorder) mediaRecorderRef.current = null
          voiceCapturePendingRef.current = false
          if (!shouldSubmit || chunks.length === 0) return

          const blob = new Blob(chunks, { type: recorder.mimeType || chunks[0].type })
          if (!blob.size) return
          const normalizedMimeType = (blob.type || recorder.mimeType || chunks[0].type)
            .split(';', 1)[0]
            .trim()
            .toLowerCase()
          sendAudioRef.current({ blob, mimeType: normalizedMimeType })
        })
        recorder.addEventListener('error', () => {
          recorderFailed = true
          submitRecordingOnStopRef.current = false
          voiceCapturePendingRef.current = false
          stopRecording(false)
          liveMicEnabledRef.current = false
          setLiveMicEnabled(false)
          updateListeningState(false)
          setVoiceError('The microphone recording failed. Try again.')
        })
        updateListeningState(true)

        const samples = new Uint8Array(analyser.fftSize)
        const detectVoice = () => {
          if (disposed || recorderFailed || !analyser) return

          analyser.getByteTimeDomainData(samples)
          let sumSquares = 0
          for (const sample of samples) {
            const normalized = (sample - 128) / 128
            sumSquares += normalized * normalized
          }
          const level = Math.sqrt(sumSquares / samples.length)
          const now = performance.now()
          const recorder = mediaRecorderRef.current
          const assistantOutputActive = speakingRef.current || voiceOutputActiveRef.current

          if (assistantOutputActive) {
            updateListeningState(false)
            if (mediaRecorderRef.current?.state === 'recording') stopRecording(false)
            if (level >= BARGE_IN_START_THRESHOLD) {
              if (!bargeInStartedAt) {
                bargeInStartedAt = now
                beginRecording()
              }
              if (now - bargeInStartedAt >= BARGE_IN_CONFIRM_MS) {
                bargeInStartedAt = 0
                interruptAssistantRef.current()
                bargeInConfirmed = true
                updateListeningState(true)
              }
            } else {
              if (bargeInStartedAt && !bargeInConfirmed) stopRecording(false)
              bargeInStartedAt = 0
            }
          } else if (isSendingRef.current || voiceCapturePendingRef.current) {
            bargeInStartedAt = 0
            bargeInConfirmed = false
            updateListeningState(false)
            if (mediaRecorderRef.current?.state === 'recording') stopRecording(false)
          } else {
            bargeInStartedAt = 0
            bargeInConfirmed = false
            updateListeningState(true)

            if (recorder?.state === 'recording') {
              if (level >= VOICE_CONTINUE_THRESHOLD) lastVoiceAt = now
              else if (now - lastVoiceAt >= VOICE_SILENCE_MS) stopRecording(true)
            } else if (level >= VOICE_START_THRESHOLD) {
              beginRecording()
            }
          }

          animationFrame = requestAnimationFrame(detectVoice)
        }
        animationFrame = requestAnimationFrame(detectVoice)
      } catch (error) {
        if (disposed) return
        console.error('FIZA microphone setup failed:', error)
        liveMicEnabledRef.current = false
        setLiveMicEnabled(false)
        updateListeningState(false)
        setVoiceError(error instanceof Error ? error.message : 'Could not start the microphone.')
      }
    }

    void startCapture()

    return () => {
      disposed = true
      cancelAnimationFrame(animationFrame)
      stopRecording(false)
      if (stopVoiceRecordingRef.current === stopRecording) stopVoiceRecordingRef.current = () => {}
      source?.disconnect()
      analyser?.disconnect()
      silenceGain?.disconnect()
      stream?.getTracks().forEach((track) => track.stop())
      if (microphoneStreamRef.current === stream) microphoneStreamRef.current = null
      if (microphoneSourceRef.current === source) microphoneSourceRef.current = null
      if (voiceActivityAnalyserRef.current === analyser) voiceActivityAnalyserRef.current = null
      if (microphoneSilenceGainRef.current === silenceGain) microphoneSilenceGainRef.current = null
      listeningStateRef.current = false
    }
  }, [authenticated, liveMicEnabled, prepareAudioOutput])

  useEffect(() => {
    let active = true
    fetch('/api/admin/auth')
      .then(async (response) => {
        if (!response.ok) throw new Error('Could not verify admin session.')
        const result = (await response.json()) as { authenticated?: boolean }
        if (active) setAuthenticated(Boolean(result.authenticated))
      })
      .catch(() => {
        if (active) setAuthError('Could not verify the session. Refresh and try again.')
      })
      .finally(() => {
        if (active) setCheckingAuth(false)
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!authenticated) return
    let active = true
    setIsLoadingHistory(true)
    Promise.all([
      fetch('/api/admin/chat').then(async (response) => {
        const result = (await response.json()) as { messages?: Message[]; error?: string }
        if (response.status === 401) {
          if (active) setAuthenticated(false)
          throw new Error(result.error || 'Your admin session has expired.')
        }
        if (!response.ok) throw new Error(result.error || 'Could not load saved conversations.')
        if (active) setMessages(result.messages ?? [])
      }),
      refreshWorkspaceData(),
    ])
      .catch((error: unknown) => {
        if (active) setVoiceError(error instanceof Error ? error.message : 'Could not load saved conversations.')
      })
      .finally(() => {
        if (active) setIsLoadingHistory(false)
      })
    return () => {
      active = false
    }
  }, [authenticated, refreshWorkspaceData])

  useEffect(() => {
    messagesRef.current?.scrollTo({ top: messagesRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !authenticated) return

    if (isSpeaking) {
      video.style.removeProperty('transition')
      video.style.removeProperty('opacity')
      video.loop = true
      video.playbackRate = 1
      void video.play().catch((error: unknown) => {
        console.error('Could not resume FIZA avatar video:', error)
      })
      return
    }

    video.loop = false
    video.playbackRate = 0.6
    video.style.setProperty('transition', 'none')
    video.style.opacity = '0'
    const holdListeningFrame = () => {
      video.pause()
      if (video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0) {
        const neutralFrame = Math.min(0.2, Math.max(0, video.duration - 0.05))
        if (Math.abs(video.currentTime - neutralFrame) > 0.03) video.currentTime = neutralFrame
      }
    }
    if (video.readyState >= 1) holdListeningFrame()
    else video.addEventListener('loadedmetadata', holdListeningFrame, { once: true })
    const fadeInFrame = requestAnimationFrame(() => {
      video.style.removeProperty('transition')
      video.style.removeProperty('opacity')
    })
    return () => {
      cancelAnimationFrame(fadeInFrame)
      video.removeEventListener('loadedmetadata', holdListeningFrame)
    }
  }, [authenticated, isSpeaking])

  useEffect(() => {
    const canvas = canvasRef.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context) return

    let animationFrame = 0
    let width = 0
    let height = 0
    const waveform = new Uint8Array(256)
    waveform.fill(128)
    const resize = () => {
      const bounds = canvas.getBoundingClientRect()
      const scale = window.devicePixelRatio || 1
      width = bounds.width
      height = bounds.height
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      context.setTransform(scale, 0, 0, scale, 0, 0)
    }

    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)

    const draw = () => {
      animationFrame = requestAnimationFrame(draw)
      context.clearRect(0, 0, width, height)
      const analyser = analyserRef.current
      if (analyser) analyser.getByteTimeDomainData(waveform)
      context.beginPath()
      for (let x = 0; x < width; x += 2) {
        const sample = waveform[Math.floor((x / Math.max(width, 1)) * waveform.length)] ?? 128
        const amplitude = speakingRef.current && analyser ? (sample - 128) / 128 : 0
        const y = height / 2 + amplitude * height * 0.43
        if (x === 0) context.moveTo(x, y)
        else context.lineTo(x, y)
      }
      context.strokeStyle = '#22d3ee'
      context.lineWidth = 2
      context.shadowBlur = 14
      context.shadowColor = '#22d3ee'
      context.stroke()
    }
    draw()

    return () => {
      cancelAnimationFrame(animationFrame)
      observer.disconnect()
    }
  }, [authenticated])

  const cleanupActiveAudio = useCallback(() => {
    ttsAbortRef.current?.abort()
    ttsAbortRef.current = null
    const resolvePlayback = audioResolveRef.current
    audioResolveRef.current = null
    const audio = activeAudioRef.current
    if (audio) {
      audio.onended = null
      audio.onerror = null
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
    activeAudioRef.current = null
    activeAudioSourceRef.current?.disconnect()
    activeAudioSourceRef.current = null
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current)
      objectUrlRef.current = null
    }
    resolvePlayback?.()
  }, [])

  const finishVoiceOutput = useCallback((attempt: number) => {
    if (voiceAttemptRef.current !== attempt) return
    voiceOutputActiveRef.current = false
    speakingRef.current = false
    setIsSpeaking(false)
  }, [])

  const playSentence = useCallback(async (sentence: string, attempt: number) => {
    if (!sentence.trim() || voiceAttemptRef.current !== attempt) return
    cleanupActiveAudio()
    const ttsController = new AbortController()
    ttsAbortRef.current = ttsController

    try {
      const response = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: sentence.trim() }),
        signal: ttsController.signal,
      })
      if (!response.ok) {
        const result = (await response.json().catch(() => null)) as { error?: string } | null
        throw new Error(result?.error || 'FIZA voice is unavailable.')
      }
      const blob = await response.blob()
      if (voiceAttemptRef.current !== attempt) return

      const audio = new Audio()
      activeAudioRef.current = audio
      const audioContext = prepareAudioOutput()
      if (audioContext) {
        if (audioContext.state === 'suspended') await audioContext.resume()
        if (voiceAttemptRef.current !== attempt) return
        const analyser = analyserRef.current
        if (analyser) {
          const source = audioContext.createMediaElementSource(audio)
          source.connect(analyser)
          activeAudioSourceRef.current = source
        }
      }

      const objectUrl = URL.createObjectURL(blob)
      objectUrlRef.current = objectUrl
      await new Promise<void>((resolve, reject) => {
        audioResolveRef.current = resolve
        const finish = (error?: Error) => {
          if (audioResolveRef.current === resolve) audioResolveRef.current = null
          if (activeAudioRef.current === audio) cleanupActiveAudio()
          if (voiceAttemptRef.current === attempt) {
            speakingRef.current = false
            setIsSpeaking(false)
          }
          if (error) reject(error)
          else resolve()
        }
        audio.onended = () => finish()
        audio.onerror = () => finish(new Error('FIZA audio could not be played.'))
        audio.src = objectUrl
        audio.play().then(() => {
          if (voiceAttemptRef.current === attempt) {
            voiceOutputActiveRef.current = true
            speakingRef.current = true
            setIsSpeaking(true)
            listeningStateRef.current = false
            setIsListening(false)
          }
        }).catch((error: unknown) => {
          finish(error instanceof Error ? error : new Error('FIZA audio could not be played.'))
        })
      })
    } catch (error) {
      if (voiceAttemptRef.current === attempt && !(error instanceof DOMException && error.name === 'AbortError')) {
        cleanupActiveAudio()
        throw error
      }
    }
  }, [cleanupActiveAudio, prepareAudioOutput])

  const pumpAudioQueue = useCallback(async () => {
    if (audioQueueRunningRef.current || audioPlaybackDisabledRef.current) return
    audioQueueRunningRef.current = true
    const attempt = voiceAttemptRef.current
    try {
      while (sentenceQueueRef.current.length > 0 && voiceAttemptRef.current === attempt) {
        const sentence = sentenceQueueRef.current.shift()
        if (!sentence) continue
        await playSentence(sentence, attempt)
      }
    } catch (error) {
      if (voiceAttemptRef.current === attempt) {
        console.error('FIZA sentence playback failed:', error)
        audioPlaybackDisabledRef.current = true
        sentenceQueueRef.current = []
        sentenceBufferRef.current = ''
        setVoiceError(error instanceof Error ? error.message : 'FIZA voice playback failed.')
        cleanupActiveAudio()
        finishVoiceOutput(attempt)
      }
    } finally {
      audioQueueRunningRef.current = false
      if (voiceAttemptRef.current === attempt) {
        if (
          audioQueueDoneRef.current &&
          sentenceQueueRef.current.length === 0 &&
          !sentenceBufferRef.current.trim()
        ) {
          finishVoiceOutput(attempt)
        }
      } else if (sentenceQueueRef.current.length > 0) {
        queuePumpRef.current()
      }
    }
  }, [cleanupActiveAudio, finishVoiceOutput, playSentence])

  useEffect(() => {
    queuePumpRef.current = () => {
      void pumpAudioQueue()
    }
  }, [pumpAudioQueue])

  useEffect(() => {
    if (!isSpeaking && !isSending) return
    const handleInterruptShortcut = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') interruptAssistantRef.current()
    }
    window.addEventListener('keydown', handleInterruptShortcut)
    return () => window.removeEventListener('keydown', handleInterruptShortcut)
  }, [isSpeaking, isSending])

  function queueAssistantText(text: string, flush = false) {
    sentenceBufferRef.current += text
    const boundary = /[.!?؟۔](?:["'”’)\]]*)(?:\s+|$)/gu
    let consumed = 0
    for (const match of sentenceBufferRef.current.matchAll(boundary)) {
      const end = (match.index ?? 0) + match[0].length
      const sentence = sentenceBufferRef.current.slice(consumed, end).trim()
      if (sentence) sentenceQueueRef.current.push(sentence)
      consumed = end
    }
    if (consumed > 0) sentenceBufferRef.current = sentenceBufferRef.current.slice(consumed)
    if (flush && sentenceBufferRef.current.trim()) {
      sentenceQueueRef.current.push(sentenceBufferRef.current.trim())
      sentenceBufferRef.current = ''
    }
    if (sentenceQueueRef.current.length > 0) {
      voiceOutputActiveRef.current = true
      listeningStateRef.current = false
      setIsListening(false)
      queuePumpRef.current()
    }
  }

  const interruptAssistant = useCallback(() => {
    chatRequestIdRef.current += 1
    streamAbortRef.current?.abort()
    streamAbortRef.current = null
    voiceAttemptRef.current += 1
    sentenceQueueRef.current = []
    sentenceBufferRef.current = ''
    audioQueueDoneRef.current = true
    audioPlaybackDisabledRef.current = false
    voiceOutputActiveRef.current = false
    speakingRef.current = false
    cleanupActiveAudio()
    isSendingRef.current = false
    setIsSending(false)
    setIsSpeaking(false)
    listeningStateRef.current = false
    setIsListening(false)
  }, [cleanupActiveAudio])

  useEffect(() => {
    interruptAssistantRef.current = interruptAssistant
  }, [interruptAssistant])

  useEffect(
    () => () => {
      streamAbortRef.current?.abort()
      voiceAttemptRef.current += 1
      cleanupActiveAudio()
      void audioContextRef.current?.close()
    },
    [cleanupActiveAudio],
  )

  async function handleUnlock(event: FormEvent) {
    event.preventDefault()
    setAuthError('')
    try {
      const response = await fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin }),
      })
      const result = (await response.json()) as { error?: string }
      if (!response.ok) throw new Error(result.error || 'Authentication failed.')
      setPin('')
      setAuthenticated(true)
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Authentication failed.')
    }
  }

  function activateLiveMic() {
    liveMicInitializedRef.current = true
    liveMicEnabledRef.current = true
    setLiveMicEnabled(true)
  }

  function handleFirstInteraction(event: PointerEvent<HTMLElement>) {
    if (!authenticated) return
    unlockAudioContext()
    if (liveMicInitializedRef.current) return
    const target = event.target
    if (target instanceof HTMLElement && target.closest('[data-live-control]')) return
    activateLiveMic()
  }

  function toggleLiveMic() {
    const enabled = !liveMicEnabledRef.current
    liveMicInitializedRef.current = true
    liveMicEnabledRef.current = enabled
    setLiveMicEnabled(enabled)
    setVoiceError('')
    if (!enabled) {
      stopVoiceRecordingRef.current(true)
      listeningStateRef.current = false
      setIsListening(false)
    }
  }

  async function lockWorkspace() {
    interruptAssistant()
    stopVoiceRecordingRef.current(false)
    liveMicEnabledRef.current = false
    liveMicInitializedRef.current = true
    setLiveMicEnabled(false)
    listeningStateRef.current = false
    setIsListening(false)
    setIsSpeaking(false)
    try {
      const response = await fetch('/api/admin/auth', { method: 'DELETE' })
      if (!response.ok) throw new Error('The server could not revoke this session.')
      setAuthenticated(false)
      setMessages([])
      setMemories([])
      setTasks([])
      window.location.assign('/')
    } catch (error) {
      setVoiceError(error instanceof Error ? error.message : 'Could not lock the admin session.')
    }
  }

  const sendMessage = useCallback(async (text: string, recording?: VoiceRecording) => {
    const content = text.trim()
    if ((!content && !recording) || !authenticated) return
    if (isSendingRef.current) return
    if (voiceOutputActiveRef.current || activeAudioRef.current) interruptAssistantRef.current()
    const requestId = ++chatRequestIdRef.current
    voiceAttemptRef.current += 1
    const userPlaceholderId = `pending-user-${requestId}`
    const assistantPlaceholderId = `stream-assistant-${requestId}`
    const abortController = new AbortController()
    streamAbortRef.current = abortController
    sentenceQueueRef.current = []
    sentenceBufferRef.current = ''
    audioQueueDoneRef.current = false
    audioPlaybackDisabledRef.current = false
    isSendingRef.current = true
    setVoiceError('')
    setInput('')
    setMessages((current) => [
      ...current,
      { id: userPlaceholderId, role: 'user', content: recording ? 'Transcribing voice input...' : content },
    ])
    setIsSending(true)
    try {
      const requestBody: {
        content: string
        audio?: { data: string; mimeType: string }
      } = { content }
      if (recording) {
        requestBody.audio = {
          data: await blobToBase64(recording.blob),
          mimeType: recording.mimeType,
        }
      }
      if (chatRequestIdRef.current !== requestId) return

      const response = await fetch('/api/admin/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: abortController.signal,
      })
      if (response.status === 401) {
        setAuthenticated(false)
        liveMicEnabledRef.current = false
        setLiveMicEnabled(false)
        stopVoiceRecordingRef.current(false)
        listeningStateRef.current = false
        setIsListening(false)
      }
      if (!response.ok) {
        const result = (await response.json().catch(() => null)) as { error?: string } | null
        throw new Error(result?.error || 'FIZA could not respond.')
      }
      if (!response.body) throw new Error('FIZA returned an empty response stream.')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      let receivedDone = false

      const handleEvent = (line: string) => {
        if (!line.trim()) return
        const event = JSON.parse(line) as
          | { type: 'user'; message: Message }
          | { type: 'token'; text: string }
          | { type: 'done'; message: Message }
          | { type: 'error'; error: string }
        if (event.type === 'user') {
          setMessages((current) => current.map((message) =>
            message.id === userPlaceholderId ? event.message : message,
          ))
        } else if (event.type === 'token') {
          setMessages((current) => {
            const existing = current.find((message) => message.id === assistantPlaceholderId)
            if (existing) {
              return current.map((message) =>
                message.id === assistantPlaceholderId
                  ? { ...message, content: message.content + event.text }
                  : message,
              )
            }
            return [...current, { id: assistantPlaceholderId, role: 'assistant', content: event.text }]
          })
          queueAssistantText(event.text)
        } else if (event.type === 'done') {
          receivedDone = true
          setMessages((current) => {
            const exists = current.some((message) => message.id === assistantPlaceholderId)
            return exists
              ? current.map((message) => message.id === assistantPlaceholderId ? event.message : message)
              : [...current, event.message]
          })
          audioQueueDoneRef.current = true
          queueAssistantText('', true)
          void refreshWorkspaceData().catch((error: unknown) => {
            setVoiceError(error instanceof Error ? error.message : 'Could not refresh FIZA workspace data.')
          })
        } else {
          receivedDone = true
          setVoiceError(event.error)
          audioQueueDoneRef.current = true
          queueAssistantText('', true)
        }
      }

      while (true) {
        const { value, done } = await reader.read()
        pending += decoder.decode(value, { stream: !done })
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          if (chatRequestIdRef.current !== requestId) return
          handleEvent(line)
        }
        if (done) break
      }
      if (pending.trim() && chatRequestIdRef.current === requestId) handleEvent(pending)
      if (!receivedDone && chatRequestIdRef.current === requestId) {
        throw new Error('FIZA ended the response stream before saving the reply.')
      }
    } catch (error) {
      if (chatRequestIdRef.current === requestId) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          setVoiceError(error instanceof Error ? error.message : 'FIZA could not respond right now.')
          audioQueueDoneRef.current = true
          queueAssistantText('', true)
        }
      }
    } finally {
      if (chatRequestIdRef.current === requestId) {
        if (streamAbortRef.current === abortController) streamAbortRef.current = null
        isSendingRef.current = false
        setIsSending(false)
      }
    }
  }, [authenticated, refreshWorkspaceData])

  useEffect(() => {
    sendAudioRef.current = (recording) => void sendMessage('', recording)
  }, [sendMessage])

  function replayReply(text: string) {
    if (!text.trim() || isSendingRef.current) return
    interruptAssistantRef.current()
    audioQueueDoneRef.current = true
    audioPlaybackDisabledRef.current = false
    queueAssistantText(text, true)
  }

  async function deleteMemory(memoryId: string) {
    setDeletingMemoryId(memoryId)
    try {
      const response = await fetch('/api/admin/memories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: memoryId }),
      })
      const result = (await response.json()) as { error?: string }
      if (response.status === 401) {
        setAuthenticated(false)
        throw new Error(result.error || 'Your admin session has expired.')
      }
      if (!response.ok) throw new Error(result.error || 'Could not delete the saved memory.')
      setMemories((current) => current.filter((memory) => memory.id !== memoryId))
    } catch (error) {
      setVoiceError(error instanceof Error ? error.message : 'Could not delete the saved memory.')
    } finally {
      setDeletingMemoryId('')
    }
  }

  function submitMessage(event: FormEvent) {
    event.preventDefault()
    void sendMessage(input)
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendMessage(input)
    }
  }

  const voiceStatus = isSpeaking ? 'SPEAKING' : isListening ? 'LISTENING' : 'STANDBY'

  if (checkingAuth) {
    return (
      <main className="admin-shell admin-auth-state" aria-live="polite">
        <div className="admin-auth-card">Establishing secure uplink...</div>
      </main>
    )
  }

  if (!authenticated) {
    return (
      <main className="admin-shell admin-auth-state">
        <form className="admin-auth-card" onSubmit={handleUnlock}>
          <div className="admin-brand-mark"><LockKeyhole size={21} /></div>
          <p className="admin-kicker">RESTRICTED ACCESS // FIZA-01</p>
          <h1>Command Center</h1>
          <p className="admin-muted">Enter the private access PIN to establish a secure session.</p>
          <label className="admin-label" htmlFor="admin-pin">ADMIN ACCESS PIN</label>
          <input
            id="admin-pin"
            className="admin-pin-input"
            type="password"
            inputMode="numeric"
            autoComplete="current-password"
            value={pin}
            onChange={(event) => setPin(event.target.value)}
            maxLength={256}
            autoFocus
          />
          {authError && <p className="admin-error" role="alert">{authError}</p>}
          <button className="admin-primary-button" type="submit" disabled={!pin}>
            <ShieldCheck size={17} /> AUTHENTICATE
          </button>
          <a className="admin-return-link" href="/">Return to portfolio</a>
        </form>
      </main>
    )
  }

  return (
    <main
      className="admin-shell"
      onPointerDownCapture={handleFirstInteraction}
      onClickCapture={unlockAudioContext}
    >
      <video
        ref={videoRef}
        className={`admin-avatar-video ${isSpeaking ? 'is-speaking' : 'is-listening'}`}
        src="/fiza-avatar.mp4"
        autoPlay
        loop={isSpeaking}
        muted
        playsInline
        preload="auto"
        onCanPlay={() => {
          const video = videoRef.current
          if (isSpeaking && video?.paused) void video.play().catch(() => undefined)
        }}
      />
      <div className="admin-vignette" aria-hidden="true" />
      <div className="admin-grid-overlay" aria-hidden="true" />
      <header className="admin-topbar">
        <a className="admin-wordmark" href="/" aria-label="FIZA Admin Command Center">
          <span className="admin-brand-mark"><AudioLines size={20} /></span>
          <span><strong>FIZA</strong><small>COMMAND CENTER</small></span>
        </a>
        <div className="admin-top-status"><span className="admin-live-dot" /> SECURE UPLINK <span className="admin-divider">/</span> SESSION ACTIVE</div>
        <div className="admin-header-actions">
          {(isSpeaking || isSending) && (
            <button
              className="admin-interrupt-button"
              data-live-control
              type="button"
              onClick={() => interruptAssistantRef.current()}
              title="Interrupt FIZA (Escape)"
            >
              <CircleStop size={15} /> <span>INTERRUPT</span>
            </button>
          )}
          <button
            className={`admin-live-mic-button ${liveMicEnabled ? 'is-on' : ''}`}
            data-live-control
            type="button"
            onClick={toggleLiveMic}
            aria-pressed={liveMicEnabled}
            title="Toggle continuous voice conversation"
          >
            <Mic size={15} />
            <span>LIVE MIC: {liveMicEnabled ? 'ON' : 'OFF'}</span>
          </button>
          <button className="admin-lock-button" data-live-control onClick={() => void lockWorkspace()}>
            <LockKeyhole size={15} /> <span>LOCK / EXIT</span>
          </button>
        </div>
      </header>

      <section className="admin-dashboard" aria-label="FIZA command center dashboard">
        <aside className="admin-panel admin-status-panel backdrop-blur-md">
          <div className="admin-panel-heading"><span>ASSISTANT STATUS</span><Radio size={16} /></div>
          <div className="admin-identity">
            <span className="admin-avatar-orb"><AudioLines size={24} /></span>
            <div><h2>FIZA</h2><p>AI ASSISTANT</p></div>
          </div>
          <div className="admin-status-line"><span className="admin-live-dot" /> SYSTEM: ACTIVE</div>
          <div className="admin-metric-label"><span>NEURAL LINK</span><span>98%</span></div>
          <div className="admin-meter"><i style={{ width: '98%' }} /></div>
          <div className="admin-metric-label"><span>MEMORY SYNC</span><span>ONLINE</span></div>
          <div className="admin-meter"><i style={{ width: '86%' }} /></div>
          <div className="admin-metric-label"><span>VOICE CHANNEL</span><span>{voiceStatus}</span></div>
          <div className="admin-meter"><i className={isSpeaking ? 'is-speaking' : ''} style={{ width: isSpeaking ? '92%' : isListening ? '68%' : '24%' }} /></div>
          <div className="admin-panel-foot"><span>CORE TEMP</span><span>36.8°C</span></div>
        </aside>

        <section className={`admin-avatar-stage ${isSpeaking ? 'is-speaking' : ''}`} aria-label="FIZA avatar">
          <div className="admin-voice-glow" aria-hidden="true" />
          <div className="admin-video-caption"><span className="admin-live-dot" /> FIZA // {voiceStatus}</div>
          <canvas ref={canvasRef} className="admin-waveform" aria-label={isSpeaking ? 'FIZA voice waveform' : 'Voice waveform standby'} />
        </section>

        <aside className="admin-panel admin-radar-panel backdrop-blur-md">
          <div className="admin-panel-heading"><span>LIVE TELEMETRY</span><span className="admin-live-dot" /></div>
          <div className="admin-radar" aria-label="System radar visualization">
            <div className="admin-radar-sweep" />
            <span className="admin-radar-point point-one" />
            <span className="admin-radar-point point-two" />
            <span className="admin-radar-point point-three" />
            <span className="admin-radar-crosshair">+</span>
          </div>
          <div className="admin-telemetry-row"><span>UPTIME</span><strong>99.9%</strong></div>
          <div className="admin-telemetry-row"><span>LATENCY</span><strong>24 <small>MS</small></strong></div>
          <div className="admin-telemetry-row"><span>CONNECTION</span><strong className="admin-cyan-text">ENCRYPTED</strong></div>
          <div className="admin-signal-bars" aria-label="Signal strength">
            {Array.from({ length: 18 }, (_, index) => <i key={index} style={{ height: `${18 + ((index * 37) % 70)}%` }} />)}
          </div>
          <div className="admin-task-widget">
            <div className="admin-task-heading"><span>TASKS &amp; NOTES</span><strong>{tasks.filter((task) => task.status === 'pending').length} OPEN</strong></div>
            {tasks.length === 0 ? (
              <p className="admin-task-empty">No saved tasks or notes.</p>
            ) : (
              <ul>
                {tasks.slice(0, 4).map((task) => (
                  <li key={task.id} className={task.status === 'done' ? 'is-done' : ''}>
                    <span className="admin-task-state">{task.status === 'done' ? <Check size={11} /> : <i />}</span>
                    <span><small>{task.type.toUpperCase()}</small><strong>{task.title}</strong></span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <p className="admin-panel-foot"><span>GLOBAL MEMORY</span><span>DATABASE LINKED</span></p>
        </aside>
      </section>

      <div className={`admin-chat-drawer ${drawerOpen ? 'is-open' : ''}`}>
        <button className="admin-drawer-toggle" onClick={() => setDrawerOpen((open) => !open)} aria-expanded={drawerOpen}>
          <span><AudioLines size={16} /> PRIVATE CHANNEL <i className="admin-live-dot" /></span>
          {drawerOpen ? <ChevronDown size={17} /> : <ChevronUp size={17} />}
        </button>
        {drawerOpen && (
          <section className="admin-drawer-content" aria-label="Private chat with FIZA">
            <div className="admin-drawer-tabs" role="tablist" aria-label="Private channel views">
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'chat'}
                className={drawerTab === 'chat' ? 'is-active' : ''}
                onClick={() => setDrawerTab('chat')}
              >
                CHAT
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'memory'}
                className={drawerTab === 'memory' ? 'is-active' : ''}
                onClick={() => setDrawerTab('memory')}
              >
                MEMORY <span>{memories.length}</span>
              </button>
            </div>
            {drawerTab === 'chat' ? (
              <>
                <div className="admin-messages" ref={messagesRef} aria-live="polite">
                  {isLoadingHistory && <p className="admin-muted">Syncing saved conversations...</p>}
                  {!isLoadingHistory && messages.length === 0 && (
                    <p className="admin-empty-note">Secure channel ready. Your conversations are saved across devices.</p>
                  )}
                  {messages.map((message, index) => (
                    <div key={message.id ?? `${message.role}-${index}`} className={`admin-message ${message.role}`}>
                      <span>{message.role === 'user' ? 'ISHFAQ' : 'FIZA'}</span>
                      <p>{message.content}</p>
                      {message.role === 'assistant' && message.content && !isSending && (
                        <button className="admin-speak-button" onClick={() => replayReply(message.content)} aria-label="Play FIZA reply aloud">
                          <Volume2 size={14} /> PLAY VOICE
                        </button>
                      )}
                    </div>
                  ))}
                  {isSending && <p className="admin-thinking"><i /> FIZA IS THINKING...</p>}
                </div>
                <form className="admin-chat-form" onSubmit={submitMessage}>
                  <textarea
                    value={input}
                    onChange={(event) => setInput(event.target.value)}
                    onKeyDown={handleInputKeyDown}
                    maxLength={4000}
                    rows={1}
                    placeholder={isListening ? 'Listening...' : 'Message FIZA...'}
                    aria-label="Message FIZA"
                  />
                  <button className="admin-send-button" type="submit" disabled={isSending || !input.trim()} aria-label="Send message">
                    <Send size={16} />
                  </button>
                </form>
              </>
            ) : (
              <div className="admin-memory-list" role="tabpanel">
                <p className="admin-memory-intro">FIZA saves stable context to personalize future conversations.</p>
                {isLoadingHistory && <p className="admin-muted">Syncing saved memories...</p>}
                {!isLoadingHistory && memories.length === 0 && (
                  <p className="admin-empty-note">No long-term memories saved yet.</p>
                )}
                {memories.map((memory) => (
                  <article key={memory.id} className="admin-memory-item">
                    <div><span>{memory.category.toUpperCase()}</span><p>{memory.fact}</p></div>
                    <button
                      type="button"
                      disabled={deletingMemoryId === memory.id}
                      onClick={() => void deleteMemory(memory.id)}
                      aria-label={`Delete memory: ${memory.fact}`}
                      title="Delete memory"
                    >
                      <Trash2 size={14} />
                    </button>
                  </article>
                ))}
              </div>
            )}
            {voiceError && <p className="admin-error admin-chat-error" role="alert">{voiceError}</p>}
          </section>
        )}
      </div>
      <footer className="admin-footer"><span>FIZA OS // BUILD 01.24</span><span>ALL SYSTEMS OPERATIONAL</span></footer>
    </main>
  )
}
