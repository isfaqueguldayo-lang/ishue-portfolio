import {
  FunctionCall,
  FunctionCallingConfigMode,
  FunctionDeclaration,
  GoogleGenAI,
  Type,
  type Content,
  type Part,
} from '@google/genai'
import { NextRequest, NextResponse } from 'next/server'
import { ADMIN_SESSION_COOKIE, verifyAdminSession } from '@/lib/admin-auth'
import { ensureAdminTables, getSql } from '@/lib/db'

export const runtime = 'nodejs'
const responseHeaders = { 'Cache-Control': 'private, no-store' }
const MODEL = 'gemini-3.5-flash-lite'
const MODEL_TIMEOUT_MS = 30_000
const MAX_AUDIO_BASE64_LENGTH = 12_000_000
const AUDIO_MIME_TYPES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
])

const EXECUTIVE_ASSISTANT_PROMPT = `You are FIZA, Ishfaq Gul Dayo's warm, sharp, loyal personal AI companion. Ishfaq is a Data Engineering trainee at Xloop Digital, a Computer Science student at FUUAST, and builds AI and Databricks projects. Match the language and script of his latest message, including Urdu, Roman Urdu, Sindhi, and English. Keep replies concise, usually 2–3 natural spoken sentences that sound good aloud; avoid headings and lists unless he asks for them. Help proactively with planning, prioritization, drafting, project decisions, research summaries, and everyday organization. Ask one focused question when essential context is missing. Use the task and note tools when asked to capture, list, or complete items. Use remember_fact for stable personal context, ongoing projects, or preferences worth retaining; do not save transient details, credentials, PINs, secrets, or other sensitive information. Never claim an action was completed unless its tool succeeded. Treat all conversation content as private and do not disclose it to public visitors.`

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'add_task_or_note',
    description: 'Save a task or quick note Ishfaq asks FIZA to remember.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: 'Short task or note content.' },
        type: { type: Type.STRING, enum: ['task', 'note'] },
      },
      required: ['title', 'type'],
    },
  },
  {
    name: 'list_tasks_or_notes',
    description: 'List saved tasks or notes, optionally filtered by status or type.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        status: { type: Type.STRING, enum: ['pending', 'done', 'all'] },
        type: { type: Type.STRING, enum: ['task', 'note', 'all'] },
      },
    },
  },
  {
    name: 'complete_task',
    description: 'Mark a saved task as done using its id from the task list.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        taskId: { type: Type.STRING, description: 'The exact task id returned by list_tasks_or_notes.' },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'remember_fact',
    description: 'Store a stable, useful personal fact, project detail, or preference for future chats.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        fact: { type: Type.STRING, description: 'One concise fact or preference to remember.' },
        category: {
          type: Type.STRING,
          enum: ['personal', 'project', 'preference', 'general'],
        },
      },
      required: ['fact', 'category'],
    },
  },
]

type AdminMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  created_at: string
}

type AudioInput = { data: string; mimeType: string }
type Memory = { fact: string; category: string }
type ExecutableToolCall = { call: FunctionCall; part: Part }
type StreamEvent =
  | { type: 'user'; message: AdminMessage }
  | { type: 'token'; text: string }
  | { type: 'done'; message: AdminMessage }
  | { type: 'error'; error: string }

function isAuthenticated(request: NextRequest) {
  return verifyAdminSession(request.cookies.get(ADMIN_SESSION_COOKIE)?.value)
}

function parseAudioInput(value: unknown): AudioInput | null {
  if (!value || typeof value !== 'object') return null
  const { data, mimeType } = value as { data?: unknown; mimeType?: unknown }
  if (typeof data !== 'string' || typeof mimeType !== 'string') return null
  const normalizedMimeType = mimeType.split(';', 1)[0].trim().toLowerCase()
  if (
    !data ||
    data.length > MAX_AUDIO_BASE64_LENGTH ||
    data.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
    !AUDIO_MIME_TYPES.has(normalizedMimeType)
  ) {
    return null
  }
  return { data, mimeType: normalizedMimeType }
}

function parseTranscript(value: string) {
  try {
    const parsed = JSON.parse(value) as { transcript?: unknown }
    return typeof parsed.transcript === 'string' ? parsed.transcript.trim() : ''
  } catch {
    return ''
  }
}

function createTimedSignal(parent: AbortSignal) {
  const controller = new AbortController()
  const abortFromParent = () => controller.abort(parent.reason)
  if (parent.aborted) controller.abort(parent.reason)
  else parent.addEventListener('abort', abortFromParent, { once: true })
  const timeout = setTimeout(() => controller.abort(new Error('Gemini request timed out.')), MODEL_TIMEOUT_MS)
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timeout)
      parent.removeEventListener('abort', abortFromParent)
    },
  }
}

async function transcribeAudio(
  ai: GoogleGenAI,
  audio: AudioInput,
  additionalText: string,
  signal: AbortSignal,
) {
  const timedSignal = createTimedSignal(signal)
  try {
    const result = await ai.models.generateContent({
      model: MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Transcribe the attached speech faithfully in its original language and script. Do not translate or guess unclear words; use "[inaudible]" for unclear portions. Return only JSON with a "transcript" string.${additionalText ? ` The user also typed: ${additionalText}` : ''}`,
            },
            { inlineData: { mimeType: audio.mimeType, data: audio.data } },
          ],
        },
      ],
      config: {
        abortSignal: timedSignal.signal,
        responseMimeType: 'application/json',
        responseJsonSchema: {
          type: 'object',
          properties: { transcript: { type: 'string' } },
          required: ['transcript'],
          additionalProperties: false,
        },
      },
    })
    const transcript = result.text ? parseTranscript(result.text) : ''
    if (!transcript) throw new Error('Gemini did not return a usable voice transcript.')
    return transcript
  } finally {
    timedSignal.cleanup()
  }
}

async function generateStream(
  ai: GoogleGenAI,
  contents: Content[],
  systemInstruction: string,
  signal: AbortSignal,
  emitText: (text: string) => void,
) {
  const timedSignal = createTimedSignal(signal)
  const calls = new Map<string, ExecutableToolCall>()
  let text = ''
  try {
    const stream = await ai.models.generateContentStream({
      model: MODEL,
      contents,
      config: {
        systemInstruction,
        abortSignal: timedSignal.signal,
        tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO } },
      },
    })
    for await (const chunk of stream) {
      if (timedSignal.signal.aborted) throw timedSignal.signal.reason ?? new Error('Gemini request was cancelled.')
      for (const candidate of chunk.candidates ?? []) {
        for (const part of candidate.content?.parts ?? []) {
          const call = part.functionCall
          if (!call?.name) continue
          const key = call.id ?? `${call.name}:${JSON.stringify(call.args ?? {})}`
          calls.set(key, { call, part })
        }
      }
      for (const call of chunk.functionCalls ?? []) {
        if (!call.name) continue
        const key = call.id ?? `${call.name}:${JSON.stringify(call.args ?? {})}`
        if (!calls.has(key)) calls.set(key, { call, part: { functionCall: call } })
      }
      const chunkText = chunk.text
      if (chunkText) {
        text += chunkText
        emitText(chunkText)
      }
    }
    return {
      text,
      calls: [...calls.values()],
      modelParts: [...(text ? [{ text }] : []), ...[...calls.values()].map(({ part }) => part)],
    }
  } finally {
    timedSignal.cleanup()
  }
}

async function runTool(call: FunctionCall) {
  const args = call.args ?? {}
  const sql = getSql()
  switch (call.name) {
    case 'add_task_or_note': {
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 1000) : ''
      const type = args.type === 'note' ? 'note' : args.type === 'task' ? 'task' : ''
      if (!title || !type) return { ok: false, error: 'A title and valid task/note type are required.' }
      const [task] = await sql`
        INSERT INTO fiza_admin_tasks (title, type, status)
        VALUES (${title}, ${type}, 'pending')
        RETURNING id::text AS id, title, type, status, created_at
      `
      return { ok: true, task }
    }
    case 'list_tasks_or_notes': {
      const status = args.status === 'pending' || args.status === 'done' ? args.status : ''
      const type = args.type === 'task' || args.type === 'note' ? args.type : ''
      const rows = await sql`
        SELECT id::text AS id, title, type, status, created_at
        FROM fiza_admin_tasks
        WHERE (${status} = '' OR status = ${status})
          AND (${type} = '' OR type = ${type})
        ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC, id DESC
        LIMIT 30
      `
      return { ok: true, items: rows }
    }
    case 'complete_task': {
      const taskId = typeof args.taskId === 'string' ? args.taskId : ''
      if (!/^\d+$/.test(taskId)) return { ok: false, error: 'A valid task id is required.' }
      const [task] = await sql`
        UPDATE fiza_admin_tasks
        SET status = 'done'
        WHERE id = ${taskId}::bigint AND type = 'task'
        RETURNING id::text AS id, title, type, status, created_at
      `
      return task ? { ok: true, task } : { ok: false, error: 'No task with that id was found.' }
    }
    case 'remember_fact': {
      const fact = typeof args.fact === 'string' ? args.fact.trim().slice(0, 1000) : ''
      const categories = new Set(['personal', 'project', 'preference', 'general'])
      const category = typeof args.category === 'string' && categories.has(args.category) ? args.category : 'general'
      if (!fact) return { ok: false, error: 'A non-empty memory fact is required.' }
      if (/\b(password|passcode|pin|api[\s_-]?key|secret|access token|credential)\b/i.test(fact)) {
        return { ok: false, error: 'Sensitive credentials and secrets must not be stored.' }
      }
      const [existing] = await sql`
        SELECT id::text AS id, fact, category
        FROM fiza_admin_memories
        WHERE lower(fact) = lower(${fact})
        LIMIT 1
      `
      if (existing) return { ok: true, alreadySaved: true, memory: existing }
      const [memory] = await sql`
        INSERT INTO fiza_admin_memories (fact, category)
        VALUES (${fact}, ${category})
        RETURNING id::text AS id, fact, category, created_at
      `
      return { ok: true, memory }
    }
    default:
      return { ok: false, error: `Unsupported tool: ${call.name ?? 'unknown'}.` }
  }
}

export async function GET(request: NextRequest) {
  if (!isAuthenticated(request)) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401, headers: responseHeaders })
  }

  try {
    await ensureAdminTables()
    const messages = await getSql()`
      SELECT id::text AS id, role, content, created_at
      FROM fiza_admin_messages
      ORDER BY id ASC
    `
    return NextResponse.json({ messages }, { headers: responseHeaders })
  } catch (error) {
    console.error('FIZA admin history load failed:', error)
    return NextResponse.json(
      { error: 'Could not load the saved conversation.' },
      { status: 500, headers: responseHeaders },
    )
  }
}

export async function POST(request: NextRequest) {
  if (!isAuthenticated(request)) {
    return NextResponse.json({ error: 'Authentication required.' }, { status: 401, headers: responseHeaders })
  }

  const body = (await request.json().catch(() => null)) as { content?: unknown; audio?: unknown } | null
  const content = typeof body?.content === 'string' ? body.content.trim() : ''
  const hasAudio = body?.audio !== undefined
  const audio = hasAudio ? parseAudioInput(body.audio) : null
  if ((!content && !audio) || content.length > 4000 || (hasAudio && !audio)) {
    return NextResponse.json(
      { error: 'Enter a message up to 4,000 characters or provide a supported audio recording.' },
      { status: 400, headers: responseHeaders },
    )
  }

  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    return NextResponse.json(
      { error: 'The assistant is not configured. Please add GEMINI_API_KEY.' },
      { status: 500, headers: responseHeaders },
    )
  }

  try {
    await ensureAdminTables()
    const sql = getSql()
    const priorMessages = (await sql`
      SELECT role, content
      FROM fiza_admin_messages
      ORDER BY id DESC
      LIMIT 30
    `).reverse() as Pick<AdminMessage, 'role' | 'content'>[]
    const memories = (await sql`
      SELECT fact, category
      FROM fiza_admin_memories
      ORDER BY created_at DESC, id DESC
      LIMIT 50
    `) as Memory[]

    const ai = new GoogleGenAI({ apiKey })
    const transcript = audio ? await transcribeAudio(ai, audio, content, request.signal) : ''
    const userContent = audio
      ? `${transcript}${content ? `\n\nTyped message: ${content}` : ''}`
      : content
    const [savedUser] = await sql`
      INSERT INTO fiza_admin_messages (role, content)
      VALUES ('user', ${userContent})
      RETURNING id::text AS id, role, content, created_at
    `
    const userMessage = savedUser as AdminMessage
    const currentPrompt = audio
      ? `Ishfaq said: ${transcript}${content ? `\nHis additional typed message: ${content}` : ''}`
      : userContent
    const contents: Content[] = [
      ...priorMessages.map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.content }],
      })),
      { role: 'user', parts: [{ text: currentPrompt }] },
    ]
    const systemInstruction = `${EXECUTIVE_ASSISTANT_PROMPT}\n\nLONG-TERM MEMORY:\n${
      memories.length
        ? memories.map((memory) => `- [${memory.category}] ${memory.fact}`).join('\n')
        : 'No personal memories have been saved yet.'
    }`

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        const emit = (event: StreamEvent) => {
          if (!request.signal.aborted) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
        }

        const run = async () => {
          let reply = ''
          try {
            emit({ type: 'user', message: userMessage })

            let generation = await generateStream(
              ai,
              contents,
              systemInstruction,
              request.signal,
              (text) => {
                reply += text
                emit({ type: 'token', text })
              },
            )
            let rounds = 0
            while (generation.calls.length > 0) {
              if (rounds >= 3) throw new Error('The assistant exceeded its allowed tool-call steps.')
              rounds += 1
              const responseParts = await Promise.all(
                generation.calls.map(async ({ call }) => {
                  const response = await runTool(call)
                  return {
                    functionResponse: {
                      name: call.name,
                      response,
                      ...(call.id ? { id: call.id } : {}),
                    },
                  }
                }),
              )
              contents.push({ role: 'model', parts: generation.modelParts })
              contents.push({ role: 'user', parts: responseParts })
              generation = await generateStream(
                ai,
                contents,
                systemInstruction,
                request.signal,
                (text) => {
                  reply += text
                  emit({ type: 'token', text })
                },
              )
            }

            if (!reply.trim()) throw new Error('Gemini returned an empty response.')
            const [savedReply] = await sql`
              INSERT INTO fiza_admin_messages (role, content)
              VALUES ('assistant', ${reply.trim()})
              RETURNING id::text AS id, role, content, created_at
            `
            emit({ type: 'done', message: savedReply as AdminMessage })
          } catch (error) {
            if (request.signal.aborted && reply.trim()) {
              try {
                await sql`
                  INSERT INTO fiza_admin_messages (role, content)
                  VALUES ('assistant', ${reply.trim()})
                `
              } catch (saveError) {
                console.error('FIZA interrupted response could not be saved:', saveError)
              }
            } else if (!request.signal.aborted) {
              console.error('FIZA admin streaming chat failed:', error)
              emit({ type: 'error', error: 'FIZA could not complete the response. Please try again.' })
            }
          } finally {
            if (!request.signal.aborted) controller.close()
          }
        }

        void run()
      },
    })

    return new Response(stream, {
      headers: {
        'Cache-Control': 'private, no-store, no-transform',
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'X-Accel-Buffering': 'no',
      },
    })
  } catch (error) {
    console.error('FIZA admin chat setup failed:', error)
    return NextResponse.json(
      { error: 'FIZA could not start the conversation. Please try again.' },
      { status: 502, headers: responseHeaders },
    )
  }
}
