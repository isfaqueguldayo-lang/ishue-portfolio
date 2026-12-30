'use client'

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type CSSProperties,
} from 'react'
import {
  AudioLines,
  BellRing,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  CircleStop,
  Grip,
  LockKeyhole,
  Mic,
  Pause,
  Play,
  Radio,
  RotateCcw,
  Send,
  ShieldCheck,
  Timer,
  Trash2,
  Volume2,
} from 'lucide-react'

type Message = { id?: string; role: 'user' | 'assistant'; content: string; created_at?: string }
type VoiceRecording = { blob: Blob; mimeType: string; signature?: VoiceSignature }
type VoiceSignature = { averagePitchHz: number; spectralCentroidHz: number }
type Memory = { id: string; fact: string; category: string; created_at: string }
type AdminTask = {
  id: string
  title: string
  type: 'task' | 'note'
  status: 'pending' | 'done'
  created_at: string
  due_at: string | null
}

type JournalEntry = {
  id: string
  entry_date: string
  summary: string
  mood: string
  highlights: string
  created_at: string
}
type FocusTimerState = {
  remainingSeconds: number
  totalSeconds: number
  isRunning: boolean
  label: string
  endsAt: number | null
}
type FizaMood = 'calm' | 'caring' | 'playful' | 'focused' | 'late_night'

type HudPanelId = 'status' | 'telemetry' | 'chat' | 'memory' | 'journal' | 'tasks' | 'timer'
type HudPosition = { x: number; y: number }
type HudPositions = Record<HudPanelId, HudPosition>
type HudCardStyle = CSSProperties & { '--hud-x': string; '--hud-y': string }
type ActiveHudDrag = {
  id: HudPanelId
  pointerId: number
  startX: number
  startY: number
  origin: HudPosition
  baseLeft: number
  baseTop: number
  handle: HTMLButtonElement
}

const HUD_LAYOUT_STORAGE_KEY = 'fiza-admin-hud-layout-v1'
const VOICE_PROFILE_STORAGE_KEY = 'fiza-admin-voice-profile-v1'
const VOICE_LOCK_STORAGE_KEY = 'fiza-admin-voice-lock-v1'
const REMINDED_TASKS_STORAGE_KEY = 'fiza-admin-reminded-tasks-v1'
const DEFAULT_HUD_POSITIONS: HudPositions = {
  status: { x: 0, y: 0 },
  telemetry: { x: 0, y: 0 },
  chat: { x: 0, y: 0 },
  memory: { x: 0, y: 0 },
  journal: { x: 0, y: 0 },
  tasks: { x: 0, y: 0 },
  timer: { x: 0, y: 0 },
}

const VOICE_SILENCE_MS = 1200
const MAX_RECORDING_MS = 25_000
const NOISE_CALIBRATION_MS = 900
const VOICE_CONFIRM_MS = 600
const VOICE_SPIKE_GRACE_MS = 250
const BARGE_IN_CONFIRM_MS = VOICE_CONFIRM_MS
const VOICE_ENROLLMENT_MS = 3000

function isVoiceSignature(value: unknown): value is VoiceSignature {
  if (!value || typeof value !== 'object') return false
  const signature = value as Partial<VoiceSignature>
  return typeof signature.averagePitchHz === 'number' &&
    Number.isFinite(signature.averagePitchHz) &&
    signature.averagePitchHz >= 60 &&
    signature.averagePitchHz <= 500 &&
    typeof signature.spectralCentroidHz === 'number' &&
    Number.isFinite(signature.spectralCentroidHz) &&
    signature.spectralCentroidHz >= 80 &&
    signature.spectralCentroidHz <= 12_000
}

function analyzeVoiceFrame(samples: Uint8Array, sampleRate: number): VoiceSignature | null {
  const analysisLength = 256
  if (samples.length < analysisLength) return null
  const effectiveSampleRate = sampleRate * analysisLength / samples.length
  const frame = new Float32Array(analysisLength)
  let mean = 0
  for (let index = 0; index < analysisLength; index += 1) {
    const sample = ((samples[Math.floor(index * samples.length / analysisLength)] ?? 128) - 128) / 128
    frame[index] = sample
    mean += sample / analysisLength
  }

  let energy = 0
  for (const sample of frame) energy += (sample - mean) ** 2
  if (Math.sqrt(energy / analysisLength) < 0.008) return null

  const minLag = Math.max(2, Math.floor(effectiveSampleRate / 350))
  const maxLag = Math.min(analysisLength - 2, Math.ceil(effectiveSampleRate / 80))
  let bestLag = 0
  let bestCorrelation = 0
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let correlation = 0
    let leftEnergy = 0
    let rightEnergy = 0
    for (let index = 0; index < analysisLength - lag; index += 1) {
      const left = frame[index] - mean
      const right = frame[index + lag] - mean
      correlation += left * right
      leftEnergy += left * left
      rightEnergy += right * right
    }
    const normalizedCorrelation = correlation / Math.sqrt(leftEnergy * rightEnergy || 1)
    if (normalizedCorrelation > bestCorrelation) {
      bestCorrelation = normalizedCorrelation
      bestLag = lag
    }
  }
  if (!bestLag || bestCorrelation < 0.3) return null

  let weightedMagnitude = 0
  let magnitudeSum = 0
  for (let bin = 1; bin < analysisLength / 2; bin += 1) {
    let real = 0
    let imaginary = 0
    for (let index = 0; index < analysisLength; index += 1) {
      const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (analysisLength - 1))
      const value = (frame[index] - mean) * window
      const angle = (2 * Math.PI * bin * index) / analysisLength
      real += value * Math.cos(angle)
      imaginary -= value * Math.sin(angle)
    }
    const magnitude = Math.hypot(real, imaginary)
    weightedMagnitude += (bin * effectiveSampleRate / analysisLength) * magnitude
    magnitudeSum += magnitude
  }
  if (!magnitudeSum) return null
  return {
    averagePitchHz: effectiveSampleRate / bestLag,
    spectralCentroidHz: weightedMagnitude / magnitudeSum,
  }
}

async function captureVoiceSignature(stream: MediaStream): Promise<VoiceSignature> {
  const audioContext = new window.AudioContext()
  let source: MediaStreamAudioSourceNode | null = null
  let analyser: AnalyserNode | null = null
  let silenceGain: GainNode | null = null
  try {
    if (audioContext.state === 'suspended') await audioContext.resume()
    source = audioContext.createMediaStreamSource(stream)
    analyser = audioContext.createAnalyser()
    silenceGain = audioContext.createGain()
    analyser.fftSize = 2048
    analyser.smoothingTimeConstant = 0
    silenceGain.gain.value = 0
    source.connect(analyser)
    analyser.connect(silenceGain)
    silenceGain.connect(audioContext.destination)
    const sampleAnalyser = analyser
    const samples = new Uint8Array(sampleAnalyser.fftSize)
    const pitches: number[] = []
    const centroids: number[] = []
    const endAt = performance.now() + VOICE_ENROLLMENT_MS
    let lastSampleAt = 0
    while (performance.now() < endAt) {
      const now = performance.now()
      if (now - lastSampleAt >= 100) {
        sampleAnalyser.getByteTimeDomainData(samples)
        const signature = analyzeVoiceFrame(samples, audioContext.sampleRate)
        if (signature) {
          pitches.push(signature.averagePitchHz)
          centroids.push(signature.spectralCentroidHz)
        }
        lastSampleAt = now
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 30))
    }
    if (pitches.length < 3 || centroids.length < 3) {
      throw new Error('The sample did not contain enough clear speech. Try again in a quiet room.')
    }
    return {
      averagePitchHz: pitches.reduce((sum, pitch) => sum + pitch, 0) / pitches.length,
      spectralCentroidHz: centroids.reduce((sum, centroid) => sum + centroid, 0) / centroids.length,
    }
  } finally {
    source?.disconnect()
    analyser?.disconnect()
    silenceGain?.disconnect()
    if (audioContext.state !== 'closed') await audioContext.close()
  }
}

function voiceSignaturesMatch(profile: VoiceSignature, sample: VoiceSignature) {
  const pitchDistance = Math.abs(Math.log(sample.averagePitchHz / profile.averagePitchHz))
  const centroidDistance = Math.abs(Math.log(sample.spectralCentroidHz / profile.spectralCentroidHz))
  return pitchDistance <= Math.log(1.55) || centroidDistance <= Math.log(1.8)
}

function formatTimerTime(seconds: number) {
  const minutes = Math.floor(Math.max(0, seconds) / 60)
  const remainingSeconds = Math.max(0, seconds) % 60
  return `${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`
}

function formatPakistanReminderTime(value: string) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return new Intl.DateTimeFormat('en-PK', {
    timeZone: 'Asia/Karachi',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}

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
  const [hologramViewport, setHologramViewport] = useState<'desktop' | 'mobile' | null>(null)
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false)
  const [hudPositions, setHudPositions] = useState<HudPositions>(DEFAULT_HUD_POSITIONS)
  const [hudPositionsLoaded, setHudPositionsLoaded] = useState(false)
  const [hudFocusMode, setHudFocusMode] = useState(false)
  const [idleReceded, setIdleReceded] = useState(false)
  const [activeHudPanel, setActiveHudPanel] = useState<HudPanelId | null>(null)
  const [isTyping, setIsTyping] = useState(false)
  const [authenticated, setAuthenticated] = useState(false)
  const [checkingAuth, setCheckingAuth] = useState(true)
  const [pin, setPin] = useState('')
  const [authError, setAuthError] = useState('')
  const [messages, setMessages] = useState<Message[]>([])
  const [memories, setMemories] = useState<Memory[]>([])
  const [tasks, setTasks] = useState<AdminTask[]>([])
  const [journalEntries, setJournalEntries] = useState<JournalEntry[]>([])
  const [reminderGreeting, setReminderGreeting] = useState('')
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | 'unsupported'>('default')
  const [input, setInput] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [drawerTab, setDrawerTab] = useState<'chat' | 'memory' | 'journal'>('chat')
  const [isLoadingHistory, setIsLoadingHistory] = useState(false)
  const [deletingMemoryId, setDeletingMemoryId] = useState('')
  const [deletingJournalId, setDeletingJournalId] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [isSpeaking, setIsSpeaking] = useState(false)
  const [voiceError, setVoiceError] = useState('')
  const [isListening, setIsListening] = useState(false)
  const [liveMicEnabled, setLiveMicEnabled] = useState(false)
  const [wakeWordEnabled, setWakeWordEnabled] = useState(true)
  const [voiceProfile, setVoiceProfile] = useState<VoiceSignature | null>(null)
  const [voiceLockEnabled, setVoiceLockEnabled] = useState(false)
  const [isRegisteringVoice, setIsRegisteringVoice] = useState(false)
  const [mood, setMood] = useState<FizaMood>('calm')
  const [focusTimer, setFocusTimer] = useState<FocusTimerState>({
    remainingSeconds: 25 * 60,
    totalSeconds: 25 * 60,
    isRunning: false,
    label: 'Focus',
    endsAt: null,
  })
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
  const voiceEnrollmentStreamRef = useRef<MediaStream | null>(null)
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
  const desktopHologramRef = useRef<HTMLVideoElement>(null)
  const mobileHologramRef = useRef<HTMLVideoElement>(null)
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
  const voiceOutputActiveRef = useRef(false)
  const voiceAttemptRef = useRef(0)
  const speakingRef = useRef(false)
  const voiceLockEnabledRef = useRef(false)
  const hudPositionsRef = useRef(hudPositions)
  const activeHudDragRef = useRef<ActiveHudDrag | null>(null)
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const locationRef = useRef<{ latitude: number; longitude: number } | null>(null)
  const remindedTaskIdsRef = useRef<Set<string>>(new Set())

  const getHudCardStyle = useCallback((id: HudPanelId): HudCardStyle => ({
    '--hud-x': `${hudPositions[id].x}px`,
    '--hud-y': `${hudPositions[id].y}px`,
  }), [hudPositions])

  useEffect(() => {
    const mobileQuery = window.matchMedia('(max-width: 767px)')
    const updateViewport = () => setHologramViewport(mobileQuery.matches ? 'mobile' : 'desktop')
    updateViewport()
    mobileQuery.addEventListener('change', updateViewport)
    return () => mobileQuery.removeEventListener('change', updateViewport)
  }, [])

  useEffect(() => {
    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    const updateMotionPreference = () => setPrefersReducedMotion(motionQuery.matches)
    updateMotionPreference()
    motionQuery.addEventListener('change', updateMotionPreference)
    return () => motionQuery.removeEventListener('change', updateMotionPreference)
  }, [])

  useEffect(() => {
    try {
      const savedProfile = window.localStorage.getItem(VOICE_PROFILE_STORAGE_KEY)
      const parsedProfile: unknown = savedProfile ? JSON.parse(savedProfile) : null
      if (isVoiceSignature(parsedProfile)) {
        setVoiceProfile(parsedProfile)
        setVoiceLockEnabled(window.localStorage.getItem(VOICE_LOCK_STORAGE_KEY) === 'true')
      } else if (savedProfile) {
        throw new Error('The saved voice profile has an invalid format.')
      }
    } catch (error) {
      console.warn('FIZA could not restore the local voice profile:', error)
      setVoiceProfile(null)
      setVoiceLockEnabled(false)
    }
  }, [])

  useEffect(() => () => {
    voiceEnrollmentStreamRef.current?.getTracks().forEach((track) => track.stop())
  }, [])

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    void navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
      console.error('FIZA could not register its service worker:', error)
    })
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setNotificationPermission('unsupported')
      return
    }
    setNotificationPermission(Notification.permission)
    try {
      const saved = window.localStorage.getItem(REMINDED_TASKS_STORAGE_KEY)
      const ids: unknown = saved ? JSON.parse(saved) : []
      if (Array.isArray(ids)) {
        remindedTaskIdsRef.current = new Set(ids.filter((id): id is string => typeof id === 'string'))
      }
    } catch (error) {
      console.warn('FIZA could not restore notification history:', error)
    }
  }, [])

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(HUD_LAYOUT_STORAGE_KEY)
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<Record<HudPanelId, Partial<HudPosition>>>
        const restored = { ...DEFAULT_HUD_POSITIONS }
        for (const id of Object.keys(DEFAULT_HUD_POSITIONS) as HudPanelId[]) {
          const position = parsed[id]
          if (typeof position?.x === 'number' && Number.isFinite(position.x) &&
              typeof position.y === 'number' && Number.isFinite(position.y)) {
            restored[id] = {
              x: Math.max(-window.innerWidth, Math.min(window.innerWidth, position.x)),
              y: Math.max(-window.innerHeight, Math.min(window.innerHeight, position.y)),
            }
          }
        }
        hudPositionsRef.current = restored
        setHudPositions(restored)
      }
    } catch (error) {
      console.warn('FIZA could not restore the saved HUD layout:', error)
    } finally {
      setHudPositionsLoaded(true)
    }
  }, [])

  useEffect(() => {
    hudPositionsRef.current = hudPositions
    if (!hudPositionsLoaded) return
    try {
      window.localStorage.setItem(HUD_LAYOUT_STORAGE_KEY, JSON.stringify(hudPositions))
    } catch (error) {
      console.warn('FIZA could not save the HUD layout:', error)
    }
  }, [hudPositions, hudPositionsLoaded])

  useEffect(() => {
    if (!authenticated || !navigator.geolocation || !navigator.permissions) return
    let active = true
    void navigator.permissions.query({ name: 'geolocation' }).then((permission) => {
      if (!active || permission.state !== 'granted') return
      navigator.geolocation.getCurrentPosition(
        ({ coords }) => {
          if (!active) return
          locationRef.current = { latitude: coords.latitude, longitude: coords.longitude }
        },
        (error) => {
          if (error.code !== error.PERMISSION_DENIED) {
            console.info('FIZA could not read the current location:', error.message)
          }
        },
        { maximumAge: 15 * 60_000, timeout: 5000 },
      )
    }).catch((error: unknown) => {
      console.info('FIZA could not check location permission:', error)
    })
    return () => {
      active = false
    }
  }, [authenticated])

  useEffect(() => {
    if (!authenticated) return
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    let lastPointerMove = 0
    const scheduleIdleRecede = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = null
      if (hudFocusMode || isTyping || activeHudPanel || isSending || isSpeaking || isListening) return
      idleTimer = setTimeout(() => setIdleReceded(true), 7000)
    }
    const handleActivity = (event: Event) => {
      if (event.type === 'pointermove') {
        const now = performance.now()
        if (now - lastPointerMove < 250) return
        lastPointerMove = now
      }
      const target = event.target
      const isFocusButton = target instanceof Element && target.closest('[data-hud-toggle]')
      if (hudFocusMode) {
        if (event.type === 'pointermove' || isFocusButton) return
        setHudFocusMode(false)
      }
      setIdleReceded(false)
      scheduleIdleRecede()
    }

    window.addEventListener('pointerdown', handleActivity)
    window.addEventListener('pointermove', handleActivity, { passive: true })
    window.addEventListener('touchstart', handleActivity, { passive: true })
    window.addEventListener('keydown', handleActivity)
    scheduleIdleRecede()
    return () => {
      if (idleTimer) clearTimeout(idleTimer)
      window.removeEventListener('pointerdown', handleActivity)
      window.removeEventListener('pointermove', handleActivity)
      window.removeEventListener('touchstart', handleActivity)
      window.removeEventListener('keydown', handleActivity)
    }
  }, [authenticated, hudFocusMode, isTyping, activeHudPanel, isSending, isSpeaking, isListening])

  useEffect(() => () => {
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current)
  }, [])

  const clampHudCards = useCallback(() => {
    const next = { ...hudPositionsRef.current }
    let changed = false
    for (const id of Object.keys(DEFAULT_HUD_POSITIONS) as HudPanelId[]) {
      const panel = document.querySelector<HTMLElement>(`[data-hud-card="${id}"]`)
      if (!panel) continue
      const rect = panel.getBoundingClientRect()
      const position = next[id]
      const baseLeft = rect.left - position.x
      const baseTop = rect.top - position.y
      const minX = -baseLeft
      const maxX = window.innerWidth - rect.width - baseLeft
      const minY = -baseTop
      const maxY = window.innerHeight - rect.height - baseTop
      const x = maxX < minX ? (minX + maxX) / 2 : Math.max(minX, Math.min(maxX, position.x))
      const y = maxY < minY ? (minY + maxY) / 2 : Math.max(minY, Math.min(maxY, position.y))
      if (x !== position.x || y !== position.y) {
        next[id] = { x, y }
        changed = true
      }
    }
    if (changed) {
      hudPositionsRef.current = next
      setHudPositions(next)
    }
  }, [])

  useEffect(() => {
    window.addEventListener('resize', clampHudCards)
    return () => window.removeEventListener('resize', clampHudCards)
  }, [clampHudCards])

  useEffect(() => {
    if (!authenticated || !hudPositionsLoaded) return
    const frame = window.requestAnimationFrame(clampHudCards)
    return () => window.cancelAnimationFrame(frame)
  }, [authenticated, clampHudCards, drawerOpen, drawerTab, hudPositionsLoaded])

  function startHudDrag(id: HudPanelId, event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const panel = event.currentTarget.closest('[data-hud-card]')
    if (!(panel instanceof HTMLElement)) return
    event.preventDefault()
    event.stopPropagation()
    const rect = panel.getBoundingClientRect()
    const origin = hudPositionsRef.current[id]
    activeHudDragRef.current = {
      id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin,
      baseLeft: rect.left - origin.x,
      baseTop: rect.top - origin.y,
      handle: event.currentTarget,
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch (error) {
      console.warn('FIZA could not capture the HUD drag pointer:', error)
    }
    setActiveHudPanel(id)
    setIdleReceded(false)
  }

  function moveHudDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = activeHudDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const panel = drag.handle.closest('[data-hud-card]')
    if (!(panel instanceof HTMLElement)) return
    const rect = panel.getBoundingClientRect()
    const minX = -drag.baseLeft
    const maxX = window.innerWidth - rect.width - drag.baseLeft
    const minY = -drag.baseTop
    const maxY = window.innerHeight - rect.height - drag.baseTop
    const requestedX = drag.origin.x + event.clientX - drag.startX
    const requestedY = drag.origin.y + event.clientY - drag.startY
    const position = {
      x: maxX < minX ? (minX + maxX) / 2 : Math.max(minX, Math.min(maxX, requestedX)),
      y: maxY < minY ? (minY + maxY) / 2 : Math.max(minY, Math.min(maxY, requestedY)),
    }
    const next = { ...hudPositionsRef.current, [drag.id]: position }
    hudPositionsRef.current = next
    setHudPositions(next)
  }

  function endHudDrag(event: ReactPointerEvent<HTMLElement>) {
    const drag = activeHudDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    activeHudDragRef.current = null
    try {
      if (drag.handle.hasPointerCapture(event.pointerId)) drag.handle.releasePointerCapture(event.pointerId)
    } catch (error) {
      console.warn('FIZA could not release the HUD drag pointer:', error)
    }
    setActiveHudPanel(null)
    window.requestAnimationFrame(clampHudCards)
  }

  function updateChatInput(value: string) {
    setInput(value)
    setIsTyping(true)
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current)
    typingTimeoutRef.current = setTimeout(() => setIsTyping(false), 1800)
  }

  const hudHidden = hudFocusMode || idleReceded
  function toggleHudFocus() {
    const shouldHide = !hudHidden
    setHudFocusMode(shouldHide)
    setIdleReceded(false)
  }

  function resetHudLayout() {
    const reset = { ...DEFAULT_HUD_POSITIONS }
    hudPositionsRef.current = reset
    setHudPositions(reset)
  }

  useEffect(() => {
    const activeVideo = hologramViewport === 'mobile'
      ? mobileHologramRef.current
      : hologramViewport === 'desktop'
        ? desktopHologramRef.current
        : null
    const inactiveVideo = hologramViewport === 'mobile'
      ? desktopHologramRef.current
      : mobileHologramRef.current
    if (inactiveVideo) {
      inactiveVideo.pause()
      inactiveVideo.removeAttribute('src')
      inactiveVideo.load()
    }
    if (!activeVideo) return
    if (prefersReducedMotion) {
      activeVideo.pause()
      return
    }
    void activeVideo.play().catch((error: unknown) => {
      console.info('FIZA hologram playback could not start:', error)
    })
  }, [hologramViewport, prefersReducedMotion])

  useEffect(() => {
    liveMicEnabledRef.current = liveMicEnabled
  }, [liveMicEnabled])
  useEffect(() => {
    voiceLockEnabledRef.current = voiceLockEnabled
  }, [voiceLockEnabled])
  useEffect(() => {
    speakingRef.current = isSpeaking
  }, [isSpeaking])

  const refreshWorkspaceData = useCallback(async () => {
    const [memoryResponse, taskResponse, journalResponse] = await Promise.all([
      fetch('/api/admin/memories'),
      fetch('/api/admin/tasks'),
      fetch('/api/admin/journal'),
    ])
    const [memoryResult, taskResult, journalResult] = (await Promise.all([
      memoryResponse.json(),
      taskResponse.json(),
      journalResponse.json(),
    ])) as [
      { memories?: Memory[]; error?: string },
      { tasks?: AdminTask[]; reminderGreeting?: string; error?: string },
      { entries?: JournalEntry[]; error?: string },
    ]
    if (memoryResponse.status === 401 || taskResponse.status === 401 || journalResponse.status === 401) {
      setAuthenticated(false)
      throw new Error('Your admin session has expired.')
    }
    if (!memoryResponse.ok) throw new Error(memoryResult.error || 'Could not load saved memories.')
    if (!taskResponse.ok) throw new Error(taskResult.error || 'Could not load tasks and notes.')
    if (!journalResponse.ok) throw new Error(journalResult.error || 'Could not load journal entries.')
    setMemories(memoryResult.memories ?? [])
    setTasks(taskResult.tasks ?? [])
    setReminderGreeting(taskResult.reminderGreeting ?? '')
    setJournalEntries(journalResult.entries ?? [])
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

  const playSoftChime = useCallback(() => {
    try {
      const context = prepareAudioOutput()
      if (!context) return
      const play = () => {
        const now = context.currentTime
        for (const [index, frequency] of [659.25, 880].entries()) {
          const oscillator = context.createOscillator()
          const gain = context.createGain()
          const startAt = now + index * 0.13
          oscillator.type = 'sine'
          oscillator.frequency.value = frequency
          gain.gain.setValueAtTime(0.0001, startAt)
          gain.gain.exponentialRampToValueAtTime(0.045, startAt + 0.035)
          gain.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.34)
          oscillator.connect(gain)
          gain.connect(context.destination)
          oscillator.start(startAt)
          oscillator.stop(startAt + 0.36)
        }
      }
      if (context.state === 'suspended') {
        void context.resume().then(play).catch((error: unknown) => {
          console.info('FIZA could not play the reminder chime:', error)
        })
      } else {
        play()
      }
    } catch (error) {
      console.info('FIZA could not prepare the reminder chime:', error)
    }
  }, [prepareAudioOutput])

  const checkTaskReminders = useCallback(async () => {
    if (!authenticated) return
    try {
      const response = await fetch('/api/admin/tasks')
      const result = (await response.json()) as { tasks?: AdminTask[]; error?: string }
      if (response.status === 401) {
        setAuthenticated(false)
        return
      }
      if (!response.ok) throw new Error(result.error || 'Could not check task reminders.')
      const currentTasks = result.tasks ?? []
      setTasks(currentTasks)
      if (!('Notification' in window) || Notification.permission !== 'granted') return

      const dueTasks = currentTasks.filter((task) =>
        task.status === 'pending' &&
        task.due_at &&
        Number.isFinite(new Date(task.due_at).getTime()) &&
        new Date(task.due_at).getTime() <= Date.now() &&
        !remindedTaskIdsRef.current.has(task.id),
      )
      if (dueTasks.length === 0) return
      const seen = new Set(remindedTaskIdsRef.current)
      for (const task of dueTasks) {
        new Notification('FIZA reminder', {
          body: task.title,
          tag: `fiza-task-${task.id}`,
        })
        seen.add(task.id)
      }
      remindedTaskIdsRef.current = seen
      window.localStorage.setItem(REMINDED_TASKS_STORAGE_KEY, JSON.stringify([...seen]))
      playSoftChime()
    } catch (error) {
      console.error('FIZA could not check task reminders:', error)
    }
  }, [authenticated, playSoftChime])

  useEffect(() => {
    if (!authenticated) return
    void checkTaskReminders()
    const interval = window.setInterval(() => void checkTaskReminders(), 30_000)
    return () => window.clearInterval(interval)
  }, [authenticated, checkTaskReminders])

  async function enableAlerts() {
    if (!('Notification' in window)) {
      setNotificationPermission('unsupported')
      return
    }
    try {
      const permission = await Notification.requestPermission()
      setNotificationPermission(permission)
      if (permission === 'granted') {
        unlockAudioContext()
        void checkTaskReminders()
      }
    } catch (error) {
      console.error('FIZA could not request notification permission:', error)
      setVoiceError('Could not enable browser notifications.')
    }
  }

  const applyTimerAction = useCallback((
    action: 'start' | 'pause' | 'reset',
    minutes?: number,
    label?: string,
  ) => {
    setFocusTimer((current) => {
      if (action === 'reset') {
        const totalSeconds = current.totalSeconds || 25 * 60
        return { remainingSeconds: totalSeconds, totalSeconds, isRunning: false, label: current.label, endsAt: null }
      }
      if (action === 'pause') {
        const remainingSeconds = current.endsAt
          ? Math.max(0, Math.ceil((current.endsAt - Date.now()) / 1000))
          : current.remainingSeconds
        return { ...current, remainingSeconds, isRunning: false, endsAt: null }
      }
      const totalSeconds = Math.max(1, Math.min(180, minutes ?? 25)) * 60
      return {
        remainingSeconds: totalSeconds,
        totalSeconds,
        isRunning: true,
        label: label?.trim().slice(0, 48) || 'Focus',
        endsAt: Date.now() + totalSeconds * 1000,
      }
    })
  }, [])

  useEffect(() => {
    const endsAt = focusTimer.endsAt
    if (!endsAt) return
    let finished = false
    const updateCountdown = () => {
      const remainingSeconds = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000))
      setFocusTimer((current) => current.endsAt === endsAt
        ? { ...current, remainingSeconds, isRunning: remainingSeconds > 0, endsAt: remainingSeconds > 0 ? endsAt : null }
        : current)
      if (remainingSeconds !== 0 || finished) return
      finished = true
      playSoftChime()
      if (
        !voiceOutputActiveRef.current &&
        !isSendingRef.current &&
        'speechSynthesis' in window &&
        !window.speechSynthesis.speaking
      ) {
        const reminder = new SpeechSynthesisUtterance('Your focus session is complete. Take a short break, Ishfaq.')
        reminder.lang = 'en-PK'
        reminder.rate = 0.94
        window.speechSynthesis.speak(reminder)
      }
    }
    updateCountdown()
    const interval = window.setInterval(updateCountdown, 500)
    return () => window.clearInterval(interval)
  }, [focusTimer.endsAt, playSoftChime])

  useEffect(() => {
    if (!authenticated && focusTimer.isRunning) applyTimerAction('pause')
  }, [authenticated, applyTimerAction, focusTimer.isRunning])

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
    let recordingStartedAt = 0
    let voiceAboveFloorMs = 0
    let lastVoiceSampleAt = 0
    let voiceConfirmed = false
    let signaturePitchTotal = 0
    let signatureCentroidTotal = 0
    let signatureFrameCount = 0
    let lastSignatureSampleAt = 0
    let bargeInStartedAt = 0
    let recorderStopRequested = false
    let recorderFailed = false
    let noiseFloor = 0.006
    let noiseCalibrationComplete = false
    const noiseSamples: number[] = []
    const calibrationStartedAt = performance.now()

    const updateListeningState = (listening: boolean) => {
      if (listeningStateRef.current === listening) return
      listeningStateRef.current = listening
      setIsListening(listening)
    }

    const stopRecording = (submit: boolean) => {
      const recorder = mediaRecorderRef.current
      if (!recorder || recorder.state !== 'recording') {
        if (!submit && !recorderStopRequested) voiceCapturePendingRef.current = false
        return
      }
      submitRecordingOnStopRef.current = submit
      voiceCapturePendingRef.current = true
      recorderStopRequested = true
      try {
        recorder.stop()
      } catch (error) {
        recorderStopRequested = false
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
      lastVoiceSampleAt = lastVoiceAt
      voiceAboveFloorMs = 0
      voiceConfirmed = false
      signaturePitchTotal = 0
      signatureCentroidTotal = 0
      signatureFrameCount = 0
      lastSignatureSampleAt = 0
      try {
        recorder.start()
        recordingStartedAt = performance.now()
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
        analyser.fftSize = 2048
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
          const signature = signatureFrameCount > 0
            ? {
                averagePitchHz: signaturePitchTotal / signatureFrameCount,
                spectralCentroidHz: signatureCentroidTotal / signatureFrameCount,
              }
            : undefined
          recordedChunksRef.current = []
          signaturePitchTotal = 0
          signatureCentroidTotal = 0
          signatureFrameCount = 0
          recorderStopRequested = false
          submitRecordingOnStopRef.current = false
          recordingStartedAt = 0
          voiceCapturePendingRef.current = false
          if (!shouldSubmit || chunks.length === 0) return

          const blob = new Blob(chunks, { type: recorder.mimeType || chunks[0].type })
          if (!blob.size) return
          const normalizedMimeType = (blob.type || recorder.mimeType || chunks[0].type)
            .split(';', 1)[0]
            .trim()
            .toLowerCase()
          sendAudioRef.current({ blob, mimeType: normalizedMimeType, signature })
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
          if (!noiseCalibrationComplete) {
            if (level < 0.1) noiseSamples.push(level)
            if (now - calibrationStartedAt >= NOISE_CALIBRATION_MS) {
              if (noiseSamples.length > 0) {
                noiseSamples.sort((first, second) => first - second)
                noiseFloor = noiseSamples[Math.floor(noiseSamples.length * 0.2)]
              }
              noiseFloor = Math.min(0.04, Math.max(0.003, noiseFloor))
              noiseCalibrationComplete = true
            }
          }

          const voiceStartThreshold = Math.max(0.018, noiseFloor * 3.2)
          const voiceContinueThreshold = Math.max(0.01, noiseFloor * 1.9)
          const bargeInThreshold = Math.max(0.055, noiseFloor * 4)
          if (voiceLockEnabledRef.current &&
              recorder?.state === 'recording' &&
              level >= voiceContinueThreshold &&
              now - lastSignatureSampleAt >= 100) {
            const signature = analyzeVoiceFrame(samples, audioContext.sampleRate)
            if (signature) {
              signaturePitchTotal += signature.averagePitchHz
              signatureCentroidTotal += signature.spectralCentroidHz
              signatureFrameCount += 1
            }
            lastSignatureSampleAt = now
          }

          if (assistantOutputActive) {
            updateListeningState(false)
            if (level >= bargeInThreshold) {
              if (!bargeInStartedAt) {
                bargeInStartedAt = now
                beginRecording()
              }
              if (now - bargeInStartedAt >= BARGE_IN_CONFIRM_MS) {
                bargeInStartedAt = 0
                voiceConfirmed = true
                voiceAboveFloorMs = VOICE_CONFIRM_MS
                interruptAssistantRef.current()
                updateListeningState(true)
              }
            } else {
              if (bargeInStartedAt) stopRecording(false)
              bargeInStartedAt = 0
            }
          } else if (isSendingRef.current || voiceCapturePendingRef.current) {
            bargeInStartedAt = 0
            updateListeningState(false)
            if (mediaRecorderRef.current?.state === 'recording') stopRecording(false)
          } else {
            bargeInStartedAt = 0
            updateListeningState(true)

            if (noiseCalibrationComplete && recorder?.state !== 'recording' && level < voiceStartThreshold) {
              noiseFloor = Math.min(0.04, Math.max(0.003, noiseFloor * 0.98 + level * 0.02))
            }

            if (recorder?.state === 'recording') {
              if (now - recordingStartedAt >= MAX_RECORDING_MS) {
                stopRecording(voiceConfirmed)
              } else if (level >= voiceContinueThreshold) {
                voiceAboveFloorMs += Math.min(50, Math.max(0, now - lastVoiceSampleAt))
                lastVoiceSampleAt = now
                lastVoiceAt = now
                if (!voiceConfirmed && voiceAboveFloorMs >= VOICE_CONFIRM_MS) voiceConfirmed = true
              } else if (!voiceConfirmed && now - lastVoiceAt >= VOICE_SPIKE_GRACE_MS) {
                stopRecording(false)
                lastVoiceSampleAt = now
              } else if (voiceConfirmed && now - lastVoiceAt >= VOICE_SILENCE_MS) {
                stopRecording(true)
              } else {
                lastVoiceSampleAt = now
              }
            } else if (noiseCalibrationComplete && level >= voiceStartThreshold) {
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
    const canvas = canvasRef.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context) return

    let animationFrame = 0
    let width = 0
    let height = 0
    const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)')
    const waveform = new Uint8Array(256)
    waveform.fill(128)
    const updateHologramEnergy = (energy: number) => {
      for (const video of [desktopHologramRef.current, mobileHologramRef.current]) {
        if (!video) continue
        video.style.setProperty('--hologram-brightness', (0.94 + energy * 0.34).toFixed(2))
        video.style.setProperty('--hologram-glow', `${(4 + energy * 18).toFixed(1)}px`)
      }
    }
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
      context.clearRect(0, 0, width, height)
      const analyser = analyserRef.current
      if (analyser) analyser.getByteTimeDomainData(waveform)
      let sumSquares = 0
      for (const sample of waveform) {
        const normalized = (sample - 128) / 128
        sumSquares += normalized * normalized
      }
      const energy = speakingRef.current && analyser
        ? Math.min(1, Math.sqrt(sumSquares / waveform.length) * 3.5)
        : 0
      updateHologramEnergy(energy)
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
      if (!motionPreference.matches) animationFrame = requestAnimationFrame(draw)
    }
    draw()

    const onMotionPreferenceChange = () => {
      cancelAnimationFrame(animationFrame)
      draw()
    }
    motionPreference.addEventListener('change', onMotionPreferenceChange)
    return () => {
      cancelAnimationFrame(animationFrame)
      motionPreference.removeEventListener('change', onMotionPreferenceChange)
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
      audio.playbackRate = 1.0
      audio.preservesPitch = true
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
    const bufferedText = sentenceBufferRef.current
    if (!flush && bufferedText.trim().length < 180) return
    if (flush && bufferedText.trim().length <= 180) {
      if (bufferedText.trim()) sentenceQueueRef.current.push(bufferedText.trim())
      sentenceBufferRef.current = ''
    } else {
      const boundary = /[.!?؟۔](?:["'”’)\]]*)(?:\s+|$)/gu
      let groupStart = 0
      let sentenceStart = 0
      let groupLength = 0
      for (const match of sentenceBufferRef.current.matchAll(boundary)) {
        const end = (match.index ?? 0) + match[0].length
        const sentence = sentenceBufferRef.current.slice(sentenceStart, end).trim()
        sentenceStart = end
        if (!sentence) continue
        groupLength += sentence.length + (groupLength > 0 ? 1 : 0)
        if (groupLength >= 40) {
          const chunk = sentenceBufferRef.current.slice(groupStart, end).trim()
          if (chunk) sentenceQueueRef.current.push(chunk)
          groupStart = end
          groupLength = 0
        }
      }
      if (flush) {
        const remainder = sentenceBufferRef.current.slice(groupStart).trim()
        if (remainder) sentenceQueueRef.current.push(remainder)
        sentenceBufferRef.current = ''
      } else {
        sentenceBufferRef.current = sentenceBufferRef.current.slice(groupStart)
      }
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
    const shouldListen = authenticated && liveMicEnabledRef.current
    listeningStateRef.current = shouldListen
    setIsListening(shouldListen)
  }, [authenticated, cleanupActiveAudio])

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

  function toggleLiveMic() {
    const enabled = !liveMicEnabledRef.current
    liveMicEnabledRef.current = enabled
    setLiveMicEnabled(enabled)
    if (enabled) setWakeWordEnabled(true)
    setVoiceError('')
    if (!enabled) {
      stopVoiceRecordingRef.current(true)
      listeningStateRef.current = false
      setIsListening(false)
    }
  }

  function toggleWakeWord() {
    if (!liveMicEnabled) return
    setWakeWordEnabled((enabled) => !enabled)
  }

  function toggleVoiceLock() {
    if (!voiceProfile) return
    const enabled = !voiceLockEnabled
    try {
      window.localStorage.setItem(VOICE_LOCK_STORAGE_KEY, String(enabled))
      setVoiceLockEnabled(enabled)
    } catch (error) {
      console.error('FIZA could not save the voice-lock setting:', error)
      setVoiceError('Could not save the voice-lock setting on this device.')
    }
  }

  function clearVoiceProfile() {
    try {
      window.localStorage.removeItem(VOICE_PROFILE_STORAGE_KEY)
      window.localStorage.removeItem(VOICE_LOCK_STORAGE_KEY)
      setVoiceProfile(null)
      setVoiceLockEnabled(false)
    } catch (error) {
      console.error('FIZA could not remove the local voice profile:', error)
      setVoiceError('Could not remove the voice profile from this device.')
    }
  }

  async function registerMyVoice() {
    if (liveMicEnabled || isRegisteringVoice) return
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceError('Voice enrollment is not supported in this browser.')
      return
    }

    setIsRegisteringVoice(true)
    setVoiceError('')
    let stream: MediaStream | null = null
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      voiceEnrollmentStreamRef.current = stream
      const signature = await captureVoiceSignature(stream)
      window.localStorage.setItem(VOICE_PROFILE_STORAGE_KEY, JSON.stringify(signature))
      window.localStorage.setItem(VOICE_LOCK_STORAGE_KEY, 'true')
      setVoiceProfile(signature)
      setVoiceLockEnabled(true)
    } catch (error) {
      console.error('FIZA voice enrollment failed:', error)
      setVoiceError(error instanceof Error ? error.message : 'Could not register your voice.')
    } finally {
      stream?.getTracks().forEach((track) => track.stop())
      if (voiceEnrollmentStreamRef.current === stream) voiceEnrollmentStreamRef.current = null
      setIsRegisteringVoice(false)
    }
  }

  async function lockWorkspace() {
    interruptAssistant()
    stopVoiceRecordingRef.current(false)
    liveMicEnabledRef.current = false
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
      setJournalEntries([])
      setReminderGreeting('')
      applyTimerAction('pause')
      window.location.assign('/')
    } catch (error) {
      setVoiceError(error instanceof Error ? error.message : 'Could not lock the admin session.')
    }
  }

  const sendMessage = useCallback(async (text: string, recording?: VoiceRecording) => {
    const content = text.trim()
    if ((!content && !recording) || !authenticated) return
    if (isSendingRef.current || voiceOutputActiveRef.current || activeAudioRef.current) {
      interruptAssistantRef.current()
    }
    const requestId = ++chatRequestIdRef.current
    voiceAttemptRef.current += 1
    const userPlaceholderId = `pending-user-${requestId}`
    const assistantPlaceholderId = `stream-assistant-${requestId}`
    const abortController = new AbortController()
    streamAbortRef.current = abortController
    sentenceQueueRef.current = []
    sentenceBufferRef.current = ''
    audioQueueDoneRef.current = false
    audioPlaybackDisabledRef.current = !recording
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
        location?: { latitude: number; longitude: number }
        wakeWordEnabled?: boolean
      } = { content }
      if (locationRef.current) requestBody.location = locationRef.current
      if (recording) {
        if (voiceLockEnabled) {
          if (!voiceProfile) {
            setMessages((current) => current.filter((message) => message.id !== userPlaceholderId))
            setVoiceError('Register your voice before enabling Voice Lock.')
            return
          }
          if (!recording.signature) {
            setMessages((current) => current.filter((message) => message.id !== userPlaceholderId))
            setVoiceError('Could not analyze this voice clip. Try again or turn off Voice Lock.')
            return
          }
          if (chatRequestIdRef.current !== requestId) return
          if (!voiceSignaturesMatch(voiceProfile, recording.signature)) {
            setMessages((current) => current.filter((message) => message.id !== userPlaceholderId))
            return
          }
        }
        requestBody.audio = {
          data: await blobToBase64(recording.blob),
          mimeType: recording.mimeType,
        }
        requestBody.wakeWordEnabled = wakeWordEnabled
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
      if (response.headers.get('content-type')?.includes('application/json')) {
        const result = (await response.json()) as { ignored?: boolean; error?: string }
        if (result.ignored === true) {
          setMessages((current) => current.filter((message) => message.id !== userPlaceholderId))
          return
        }
        throw new Error(result.error || 'FIZA returned an unexpected response.')
      }
      if (!response.body) throw new Error('FIZA returned an empty response stream.')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      let receivedDone = false
      let workspaceRefreshStarted = false
      const refreshWorkspace = () => {
        if (workspaceRefreshStarted) return
        workspaceRefreshStarted = true
        void refreshWorkspaceData().catch((error: unknown) => {
          setVoiceError(error instanceof Error ? error.message : 'Could not refresh FIZA workspace data.')
        })
      }

      const handleEvent = (line: string) => {
        if (!line.trim()) return
        const event = JSON.parse(line) as
          | { type: 'user'; message: Message }
          | { type: 'token'; text: string }
          | { type: 'workspace' }
          | { type: 'mood'; mood: FizaMood }
          | { type: 'timer'; action: 'start' | 'pause' | 'reset'; minutes?: number; label?: string }
          | { type: 'done'; message: Message; mood: FizaMood }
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
          if (recording) queueAssistantText(event.text)
        } else if (event.type === 'workspace') {
          refreshWorkspace()
        } else if (event.type === 'mood') {
          setMood(event.mood)
        } else if (event.type === 'timer') {
          applyTimerAction(event.action, event.minutes, event.label)
        } else if (event.type === 'done') {
          receivedDone = true
          setMood(event.mood)
          setMessages((current) => {
            const exists = current.some((message) => message.id === assistantPlaceholderId)
            return exists
              ? current.map((message) => message.id === assistantPlaceholderId ? event.message : message)
              : [...current, event.message]
          })
          if (recording) {
            audioQueueDoneRef.current = true
            queueAssistantText('', true)
          }
          refreshWorkspace()
        } else {
          receivedDone = true
          setVoiceError(event.error)
          if (recording) {
            audioQueueDoneRef.current = true
            queueAssistantText('', true)
          }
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
          if (recording) {
            audioQueueDoneRef.current = true
            queueAssistantText('', true)
          }
        }
      }
    } finally {
      if (chatRequestIdRef.current === requestId) {
        if (streamAbortRef.current === abortController) streamAbortRef.current = null
        isSendingRef.current = false
        setIsSending(false)
      }
    }
  }, [applyTimerAction, authenticated, refreshWorkspaceData, voiceLockEnabled, voiceProfile, wakeWordEnabled])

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

  async function deleteJournalEntry(entryId: string) {
    setDeletingJournalId(entryId)
    try {
      const response = await fetch('/api/admin/journal', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: entryId }),
      })
      const result = (await response.json()) as { error?: string }
      if (response.status === 401) {
        setAuthenticated(false)
        throw new Error(result.error || 'Your admin session has expired.')
      }
      if (!response.ok) throw new Error(result.error || 'Could not delete the journal entry.')
      setJournalEntries((current) => current.filter((entry) => entry.id !== entryId))
    } catch (error) {
      setVoiceError(error instanceof Error ? error.message : 'Could not delete the journal entry.')
    } finally {
      setDeletingJournalId('')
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
      className={`admin-shell ${hudHidden ? 'is-hud-receded' : ''}`}
      data-mood={mood}
      onPointerMoveCapture={moveHudDrag}
      onPointerUpCapture={endHudDrag}
      onPointerCancelCapture={endHudDrag}
      onClickCapture={unlockAudioContext}
    >
      <video
        ref={desktopHologramRef}
        className={`admin-hologram-video admin-hologram-desktop hidden md:block ${isSpeaking ? 'is-speaking' : ''}`}
        src={hologramViewport === 'desktop' ? '/fiza-eyes-desktop.mp4' : undefined}
        autoPlay={hologramViewport === 'desktop' && !prefersReducedMotion}
        loop
        muted
        playsInline
        preload="none"
      />
      <video
        ref={mobileHologramRef}
        className={`admin-hologram-video admin-hologram-mobile block md:hidden ${isSpeaking ? 'is-speaking' : ''}`}
        src={hologramViewport === 'mobile' ? '/fiza-orb-mobile.mp4' : undefined}
        autoPlay={hologramViewport === 'mobile' && !prefersReducedMotion}
        loop
        muted
        playsInline
        preload="none"
      />
      <div className="admin-hud-controls">
        {!hudHidden && (
          <button className="admin-hud-reset" type="button" onClick={resetHudLayout}>
            RESET LAYOUT
          </button>
        )}
        <button
          className={`admin-hud-toggle ${hudHidden ? 'is-off' : ''}`}
          type="button"
          data-hud-toggle
          onClick={toggleHudFocus}
          aria-pressed={!hudHidden}
          aria-label={hudHidden ? 'Show the FIZA HUD panels' : 'Hide panels and focus on the hologram'}
        >
          HUD: {hudHidden ? 'OFF' : 'ON'}
        </button>
      </div>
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
        <aside
          className={`admin-panel admin-status-panel backdrop-blur-md ${activeHudPanel === 'status' ? 'is-dragging' : ''}`}
          data-hud-card="status"
          style={getHudCardStyle('status')}
        >
          <div className="admin-panel-heading">
            <span>ASSISTANT STATUS</span>
            <button className="admin-drag-handle" type="button" onPointerDown={(event) => startHudDrag('status', event)} aria-label="Drag status panel" title="Drag status panel">
              <Grip size={14} />
            </button>
            <Radio size={16} />
          </div>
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
          <details className="admin-voice-settings">
            <summary>VOICE SETTINGS</summary>
            <div className="admin-voice-settings-panel">
              <button
                className={`admin-voice-setting-button ${wakeWordEnabled ? 'is-on' : ''}`}
                type="button"
                onClick={toggleWakeWord}
                disabled={!liveMicEnabled}
                aria-pressed={wakeWordEnabled}
                title={liveMicEnabled ? 'Ignore speech not addressed to FIZA' : 'Turn on Live Mic to change this setting'}
              >
                WAKE WORD: {wakeWordEnabled ? 'ON' : 'OFF'}
              </button>
              <button
                className={`admin-voice-setting-button ${voiceLockEnabled ? 'is-on' : ''}`}
                type="button"
                onClick={toggleVoiceLock}
                disabled={!voiceProfile}
                aria-pressed={voiceLockEnabled}
                title={voiceProfile ? 'Compare incoming speech with your local voice profile' : 'Register your voice first'}
              >
                VOICE LOCK: {voiceLockEnabled ? 'ON' : 'OFF'}
              </button>
              <button
                className="admin-voice-setting-button"
                type="button"
                onClick={() => void registerMyVoice()}
                disabled={liveMicEnabled || isRegisteringVoice}
                title={liveMicEnabled ? 'Turn off Live Mic before registering your voice' : 'Record a three-second local voice sample'}
              >
                {isRegisteringVoice ? 'RECORDING 3-SECOND SAMPLE...' : 'REGISTER MY VOICE'}
              </button>
              {voiceProfile && (
                <button className="admin-voice-setting-remove" type="button" onClick={clearVoiceProfile}>
                  REMOVE LOCAL PROFILE
                </button>
              )}
              <p>Approximate pitch/spectrum match only; profile stays on this device and is not secure identity verification.</p>
            </div>
          </details>
          <div className="admin-panel-foot"><span>CORE TEMP</span><span>36.8°C</span></div>
        </aside>

        <section className={`admin-avatar-stage ${isSpeaking ? 'is-speaking' : ''}`} aria-label="FIZA hologram">
          <div className="admin-voice-glow" aria-hidden="true" />
          <div className="admin-video-caption"><span className="admin-live-dot" /> FIZA // {voiceStatus}</div>
          <canvas ref={canvasRef} className="admin-waveform" aria-label={isSpeaking ? 'FIZA voice waveform' : 'Voice waveform standby'} />
        </section>

        <aside
          className={`admin-panel admin-radar-panel backdrop-blur-md ${activeHudPanel === 'telemetry' ? 'is-dragging' : ''}`}
          data-hud-card="telemetry"
          style={getHudCardStyle('telemetry')}
        >
          <div className="admin-panel-heading">
            <span>LIVE TELEMETRY</span>
            <button className="admin-drag-handle" type="button" onPointerDown={(event) => startHudDrag('telemetry', event)} aria-label="Drag telemetry panel" title="Drag telemetry panel">
              <Grip size={14} />
            </button>
            <span className="admin-live-dot" />
          </div>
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
          <div
            className={`admin-task-widget ${activeHudPanel === 'tasks' ? 'is-dragging' : ''}`}
            data-hud-card="tasks"
            style={getHudCardStyle('tasks')}
          >
            <div className="admin-task-heading">
              <span>TASKS &amp; NOTES</span>
              <button className="admin-drag-handle" type="button" onPointerDown={(event) => startHudDrag('tasks', event)} aria-label="Drag tasks panel" title="Drag tasks panel">
                <Grip size={13} />
              </button>
              <strong>{tasks.filter((task) => task.status === 'pending').length} OPEN</strong>
            </div>
            <button
              className="admin-alert-button"
              type="button"
              onClick={() => void enableAlerts()}
              disabled={
                notificationPermission === 'granted' ||
                notificationPermission === 'denied' ||
                notificationPermission === 'unsupported'
              }
              aria-label={notificationPermission === 'granted' ? 'Task alerts enabled' : 'Enable task alerts'}
            >
              <BellRing size={12} />
              {notificationPermission === 'granted'
                ? 'ALERTS ON'
                : notificationPermission === 'denied'
                  ? 'ALERTS BLOCKED'
                  : notificationPermission === 'unsupported'
                    ? 'ALERTS UNSUPPORTED'
                    : 'ENABLE ALERTS'}
            </button>
            {tasks.length === 0 ? (
              <p className="admin-task-empty">No saved tasks or notes.</p>
            ) : (
              <ul>
                {tasks.slice(0, 4).map((task) => (
                  <li key={task.id} className={task.status === 'done' ? 'is-done' : ''}>
                    <span className="admin-task-state">{task.status === 'done' ? <Check size={11} /> : <i />}</span>
                    <span>
                      <small>{task.type.toUpperCase()}{task.due_at ? ` · ${formatPakistanReminderTime(task.due_at)}` : ''}</small>
                      <strong>{task.title}</strong>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <p className="admin-panel-foot"><span>GLOBAL MEMORY</span><span>DATABASE LINKED</span></p>
        </aside>
      </section>

      <aside
        className={`admin-focus-timer ${activeHudPanel === 'timer' ? 'is-dragging' : ''}`}
        data-hud-card="timer"
        style={getHudCardStyle('timer')}
        aria-label="Focus timer"
      >
        <div className="admin-focus-timer-heading">
          <span><Timer size={12} /> FOCUS TIMER</span>
          <button className="admin-drag-handle" type="button" onPointerDown={(event) => startHudDrag('timer', event)} aria-label="Drag focus timer" title="Drag focus timer">
            <Grip size={12} />
          </button>
        </div>
        <div className="admin-timer-ring" role="timer" aria-label={`${focusTimer.label}: ${formatTimerTime(focusTimer.remainingSeconds)} remaining`}>
          <svg viewBox="0 0 100 100" aria-hidden="true">
            <circle className="admin-timer-ring-track" cx="50" cy="50" r="42" />
            <circle
              className="admin-timer-ring-progress"
              cx="50"
              cy="50"
              r="42"
              style={{ strokeDashoffset: `${263.89 * (1 - focusTimer.remainingSeconds / Math.max(1, focusTimer.totalSeconds))}` }}
            />
          </svg>
          <div className="admin-timer-readout">
            <strong>{formatTimerTime(focusTimer.remainingSeconds)}</strong>
            <span>{focusTimer.label}</span>
          </div>
        </div>
        <div className="admin-timer-actions">
          <button
            type="button"
            onClick={() => {
              if (focusTimer.isRunning) {
                applyTimerAction('pause')
              } else {
                setFocusTimer((current) => {
                  const remainingSeconds = current.remainingSeconds || current.totalSeconds
                  return {
                    ...current,
                    remainingSeconds,
                    isRunning: true,
                    endsAt: Date.now() + remainingSeconds * 1000,
                  }
                })
              }
            }}
            aria-label={focusTimer.isRunning ? 'Pause focus timer' : 'Start or resume focus timer'}
            title={focusTimer.isRunning ? 'Pause' : 'Start or resume'}
          >
            {focusTimer.isRunning ? <Pause size={13} /> : <Play size={13} />}
          </button>
          <button type="button" onClick={() => applyTimerAction('reset')} aria-label="Reset focus timer" title="Reset">
            <RotateCcw size={13} />
          </button>
        </div>
      </aside>

      <div
        className={`admin-chat-drawer ${drawerOpen ? 'is-open' : ''} ${activeHudPanel === 'chat' ? 'is-dragging' : ''}`}
        data-hud-card="chat"
        style={getHudCardStyle('chat')}
      >
        <button className="admin-drawer-toggle" onClick={() => setDrawerOpen((open) => !open)} aria-expanded={drawerOpen}>
          <span><AudioLines size={16} /> PRIVATE CHANNEL <i className="admin-live-dot" /></span>
          {drawerOpen ? <ChevronDown size={17} /> : <ChevronUp size={17} />}
        </button>
        <button className="admin-drag-handle admin-chat-drag-handle" type="button" onPointerDown={(event) => startHudDrag('chat', event)} aria-label="Drag private channel" title="Drag private channel">
          <Grip size={14} />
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
              <button
                type="button"
                role="tab"
                aria-selected={drawerTab === 'journal'}
                className={drawerTab === 'journal' ? 'is-active' : ''}
                onClick={() => setDrawerTab('journal')}
              >
                JOURNAL <span>{journalEntries.length}</span>
              </button>
            </div>
            {drawerTab === 'chat' ? (
              <>
                <div className="admin-messages" ref={messagesRef} aria-live="polite">
                  {isLoadingHistory && <p className="admin-muted">Syncing saved conversations...</p>}
                  {!isLoadingHistory && reminderGreeting && (
                    <div className="admin-message assistant"><span>FIZA</span><p>{reminderGreeting}</p></div>
                  )}
                  {!isLoadingHistory && messages.length === 0 && !reminderGreeting && (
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
                    onChange={(event) => updateChatInput(event.target.value)}
                    onKeyDown={handleInputKeyDown}
                    maxLength={4000}
                    rows={1}
                    placeholder={isListening ? 'Listening...' : 'Message FIZA...'}
                    aria-label="Message FIZA"
                  />
                  <button className="admin-send-button" type="submit" disabled={!input.trim()} aria-label="Send message">
                    <Send size={16} />
                  </button>
                </form>
              </>
            ) : drawerTab === 'memory' ? (
              <div
                className={`admin-memory-list ${activeHudPanel === 'memory' ? 'is-dragging' : ''}`}
                data-hud-card="memory"
                style={getHudCardStyle('memory')}
                role="tabpanel"
              >
                <div className="admin-memory-heading">
                  <span>LONG-TERM MEMORY</span>
                  <button className="admin-drag-handle" type="button" onPointerDown={(event) => startHudDrag('memory', event)} aria-label="Drag memory panel" title="Drag memory panel">
                    <Grip size={14} />
                  </button>
                </div>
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
            ) : (
              <div
                className={`admin-memory-list admin-journal-list ${activeHudPanel === 'journal' ? 'is-dragging' : ''}`}
                data-hud-card="journal"
                style={getHudCardStyle('journal')}
                role="tabpanel"
              >
                <div className="admin-memory-heading">
                  <span><BookOpen size={12} /> PRIVATE JOURNAL</span>
                  <button className="admin-drag-handle" type="button" onPointerDown={(event) => startHudDrag('journal', event)} aria-label="Drag journal panel" title="Drag journal panel">
                    <Grip size={14} />
                  </button>
                </div>
                {isLoadingHistory && <p className="admin-muted">Syncing journal...</p>}
                {!isLoadingHistory && journalEntries.length === 0 && (
                  <p className="admin-empty-note">Your private daily journal will appear here.</p>
                )}
                {journalEntries.map((entry) => (
                  <article key={entry.id} className="admin-memory-item admin-journal-entry">
                    <div>
                      <span>{entry.entry_date} · {entry.mood}</span>
                      <p>{entry.summary}</p>
                      {entry.highlights && <small>{entry.highlights}</small>}
                    </div>
                    <button
                      type="button"
                      disabled={deletingJournalId === entry.id}
                      onClick={() => void deleteJournalEntry(entry.id)}
                      aria-label={`Delete journal entry from ${entry.entry_date}`}
                      title="Delete journal entry"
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
