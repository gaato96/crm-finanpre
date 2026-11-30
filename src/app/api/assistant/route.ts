import { NextRequest, NextResponse } from 'next/server'
import { getCurrentRole, getServiceClient } from '@/lib/auth-guard'
import { ASSISTANT_SYSTEM_PROMPT } from '@/lib/assistant/knowledge'
import { buildAssistantContext } from '@/lib/assistant/context'

/**
 * Asistente del portal del inversor, con Google Gemini.
 *
 * Responde sólo sobre el funcionamiento de RENDIMAX (lo define el prompt de
 * `knowledge.ts`). Barreras de este lado, que el navegador no puede saltear:
 *   - sólo usuarios con rol de inversor y sesión válida;
 *   - cupo diario de mensajes por inversor, reservado en la base de forma
 *     atómica (cada consulta tiene costo);
 *   - tamaño máximo de cada mensaje y del historial;
 *   - el contexto de la cuenta lo arma el servidor, nunca el navegador.
 *
 * Usa el endpoint REST `streamGenerateContent` (respuesta en partes, SSE), el
 * mismo formato que ya usa el scoring crediticio. La respuesta se reenvía al
 * navegador como texto plano a medida que llega.
 */

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** Modelo de Gemini. Se puede cambiar por entorno sin tocar código. */
const MODEL = process.env.GEMINI_ASSISTANT_MODEL || 'gemini-3.8-flash'
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`

/** Mensajes por inversor por día. */
const DAILY_LIMIT = Math.max(1, Number(process.env.ASSISTANT_DAILY_LIMIT) || 30)
const MAX_MESSAGE_CHARS = 1500
const MAX_HISTORY_MESSAGES = 16
const MAX_HISTORY_CHARS = 16_000

const REFUSAL_TEXT =
  'Disculpá, no puedo ayudarte con eso. Puedo responder dudas sobre tus inversiones, plazos, retiros, la firma de contratos o tus documentos en RENDIMAX.'

/** Motivos de corte por filtros de seguridad de Gemini: se responde con la negativa estándar. */
const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'RECITATION',
])

interface GeminiContent {
  role: 'user' | 'model'
  parts: { text: string }[]
}

/** Normaliza el historial que manda el navegador: sólo texto, alternado y acotado. */
function sanitizeHistory(raw: unknown): GeminiContent[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'No se recibió ninguna consulta.' }

  const cleaned: { role: 'user' | 'model'; text: string }[] = []
  for (const item of raw.slice(-MAX_HISTORY_MESSAGES)) {
    const rawRole = (item as { role?: unknown })?.role
    const content = (item as { content?: unknown })?.content
    // El navegador habla de "assistant"; Gemini llama "model" a sus turnos
    const role = rawRole === 'user' ? 'user' : rawRole === 'assistant' ? 'model' : null
    if (!role || typeof content !== 'string') continue
    const text = content.trim()
    if (!text) continue
    if (role === 'user' && text.length > MAX_MESSAGE_CHARS) {
      return { error: `La consulta es demasiado larga (máximo ${MAX_MESSAGE_CHARS} caracteres).` }
    }
    // Dos mensajes seguidos del mismo rol se unen en uno
    const last = cleaned[cleaned.length - 1]
    if (last && last.role === role) last.text = `${last.text}\n\n${text}`
    else cleaned.push({ role, text: text.slice(0, 4000) })
  }

  // Tiene que empezar y terminar con el inversor
  while (cleaned.length > 0 && cleaned[0].role !== 'user') cleaned.shift()
  if (cleaned.length === 0 || cleaned[cleaned.length - 1].role !== 'user') {
    return { error: 'No se recibió ninguna consulta.' }
  }

  // Si el historial es largo, se descartan los turnos más viejos
  let total = cleaned.reduce((s, m) => s + m.text.length, 0)
  while (total > MAX_HISTORY_CHARS && cleaned.length > 1) {
    const dropped = cleaned.splice(0, 2)
    total -= dropped.reduce((s, m) => s + m.text.length, 0)
    while (cleaned.length > 0 && cleaned[0].role !== 'user') cleaned.shift()
  }

  return cleaned.map((m) => ({ role: m.role, parts: [{ text: m.text }] }))
}

export async function POST(req: NextRequest) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    return NextResponse.json({ error: 'El asistente todavía no está disponible.' }, { status: 503 })
  }

  const current = await getCurrentRole()
  if (!current) return NextResponse.json({ error: 'Sesión expirada. Volvé a iniciar sesión.' }, { status: 401 })
  if (current.role !== 'investor') {
    return NextResponse.json({ error: 'El asistente está disponible sólo para inversores.' }, { status: 403 })
  }

  const body = await req.json().catch(() => null)
  const history = sanitizeHistory(body?.messages)
  if ('error' in history) return NextResponse.json({ error: history.error }, { status: 400 })

  const admin = getServiceClient()

  // Cupo diario, reservado antes de llamar al modelo
  const { data: quota, error: quotaError } = await admin.rpc('reserve_assistant_message', {
    p_user_id: current.userId,
    p_daily_limit: DAILY_LIMIT,
  })
  if (quotaError) {
    console.error('[assistant] cupo:', quotaError.message)
    return NextResponse.json({ error: 'El asistente no está disponible en este momento.' }, { status: 503 })
  }
  if (!quota?.allowed) {
    return NextResponse.json(
      {
        error: `Llegaste al límite de ${DAILY_LIMIT} consultas por hoy. Mañana podés seguir, o escribile a tu asesor por WhatsApp.`,
      },
      { status: 429 }
    )
  }

  const context = await buildAssistantContext(admin, current.userId)

  const upstream = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // La clave va en el header y no en la URL: así no queda en los logs
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      // Primero el bloque fijo (base de conocimiento) y después el variable:
      // el prefijo idéntico entre consultas es lo que aprovecha la caché
      // implícita de Gemini.
      systemInstruction: {
        parts: [{ text: ASSISTANT_SYSTEM_PROMPT }, { text: context }],
      },
      contents: history,
      generationConfig: {
        // Respuestas cortas por diseño; el tope incluye el razonamiento
        maxOutputTokens: 2048,
        // Chat de preguntas frecuentes: razonamiento bajo es suficiente y más
        // rápido. Gemini 3.8 Flash acepta LOW/MEDIUM/HIGH; MINIMAL da error.
        // `temperature` no se envía: Gemini 3.6 en adelante la ignora.
        thinkingConfig: { thinkingLevel: 'LOW' },
      },
    }),
  }).catch((err) => {
    console.error('[assistant] sin conexión con Gemini:', err?.message)
    return null
  })

  if (!upstream || !upstream.ok || !upstream.body) {
    if (upstream) {
      const detail = await upstream.text().catch(() => '')
      console.error(`[assistant] Gemini respondió ${upstream.status}:`, detail.slice(0, 500))
    }
    const status = upstream?.status === 429 ? 429 : 503
    return NextResponse.json(
      {
        error:
          status === 429
            ? 'El asistente está muy solicitado en este momento. Probá de nuevo en un minuto.'
            : 'No pude responder en este momento. Probá de nuevo en unos minutos o escribile a tu asesor.',
      },
      { status }
    )
  }

  const encoder = new TextEncoder()
  const reader = upstream.body.getReader()

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const decoder = new TextDecoder()
      let buffer = ''
      let wroteText = false
      let finishReason: string | null = null
      let blockReason: string | null = null
      let usage: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number } | null = null

      /** Procesa un evento SSE `data: {...}` de Gemini. */
      const handleEvent = (raw: string) => {
        const json = raw.replace(/^data:\s*/, '').trim()
        if (!json || json === '[DONE]') return
        let chunk: any
        try {
          chunk = JSON.parse(json)
        } catch {
          return
        }

        if (chunk?.promptFeedback?.blockReason) blockReason = chunk.promptFeedback.blockReason
        if (chunk?.usageMetadata) usage = chunk.usageMetadata

        const candidate = chunk?.candidates?.[0]
        if (candidate?.finishReason) finishReason = candidate.finishReason

        for (const part of candidate?.content?.parts ?? []) {
          // Las partes de razonamiento nunca se muestran al inversor
          if (part?.thought) continue
          if (typeof part?.text === 'string' && part.text) {
            wroteText = true
            controller.enqueue(encoder.encode(part.text))
          }
        }
      }

      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })

          // Los eventos SSE se separan con una línea en blanco
          let sep: number
          while ((sep = buffer.search(/\r?\n\r?\n/)) !== -1) {
            const event = buffer.slice(0, sep)
            buffer = buffer.slice(sep).replace(/^\r?\n\r?\n/, '')
            for (const line of event.split(/\r?\n/)) {
              if (line.startsWith('data:')) handleEvent(line)
            }
          }
        }
        if (buffer.trim().startsWith('data:')) handleEvent(buffer.trim())

        const blocked =
          Boolean(blockReason) || (finishReason !== null && BLOCKED_FINISH_REASONS.has(finishReason))

        if (!wroteText) {
          controller.enqueue(
            encoder.encode(
              blocked
                ? REFUSAL_TEXT
                : 'No pude responder en este momento. Probá de nuevo en unos minutos o escribile a tu asesor.'
            )
          )
        } else if (finishReason === 'MAX_TOKENS') {
          controller.enqueue(encoder.encode('…'))
        }

        const u = usage as {
          promptTokenCount?: number
          candidatesTokenCount?: number
          thoughtsTokenCount?: number
        } | null
        if (u) {
          await admin.rpc('record_assistant_tokens', {
            p_user_id: current.userId,
            p_input: u.promptTokenCount ?? 0,
            p_output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
          })
        }
      } catch (err: any) {
        console.error('[assistant] corte en el streaming:', err?.message)
        controller.enqueue(
          encoder.encode(
            wroteText
              ? '\n\n(Se cortó la respuesta. Probá preguntar de nuevo.)'
              : 'No pude responder en este momento. Probá de nuevo en unos minutos o escribile a tu asesor.'
          )
        )
      } finally {
        controller.close()
      }
    },
    cancel() {
      // El inversor cerró el chat: se corta también el pedido a Gemini
      reader.cancel().catch(() => {})
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Assistant-Remaining': String(quota.remaining ?? 0),
    },
  })
}
