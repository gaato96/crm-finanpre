import Anthropic from '@anthropic-ai/sdk'
import { NextRequest, NextResponse } from 'next/server'
import { getCurrentRole, getServiceClient } from '@/lib/auth-guard'
import { ASSISTANT_SYSTEM_PROMPT } from '@/lib/assistant/knowledge'
import { buildAssistantContext } from '@/lib/assistant/context'

/**
 * Asistente del portal del inversor.
 *
 * Responde sólo sobre el funcionamiento de RENDIMAX (lo define el prompt de
 * `knowledge.ts`). Barreras de este lado, que el navegador no puede saltear:
 *   - sólo usuarios con rol de inversor y sesión válida;
 *   - cupo diario de mensajes por inversor, reservado en la base de forma
 *     atómica (cada consulta tiene costo);
 *   - tamaño máximo de cada mensaje y del historial;
 *   - el contexto de la cuenta lo arma el servidor, nunca el navegador.
 *
 * La respuesta se transmite en partes (streaming) como texto plano, para que
 * el inversor vea la respuesta escribiéndose en vez de esperar en blanco.
 */

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MODEL = 'claude-opus-5-5'

/** Mensajes por inversor por día. Se puede ajustar sin tocar código. */
const DAILY_LIMIT = Math.max(1, Number(process.env.ASSISTANT_DAILY_LIMIT) || 30)
const MAX_MESSAGE_CHARS = 1500
const MAX_HISTORY_MESSAGES = 16
const MAX_HISTORY_CHARS = 16_000

const REFUSAL_TEXT =
  'Disculpá, no puedo ayudarte con eso. Puedo responder dudas sobre tus inversiones, plazos, retiros, la firma de contratos o tus documentos en RENDIMAX.'

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null

/** Normaliza el historial que manda el navegador: sólo texto, alternado y acotado. */
function sanitizeHistory(raw: unknown): Anthropic.Beta.BetaMessageParam[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'No se recibió ninguna consulta.' }

  const cleaned: Anthropic.Beta.BetaMessageParam[] = []
  for (const item of raw.slice(-MAX_HISTORY_MESSAGES)) {
    const role = (item as { role?: unknown })?.role
    const content = (item as { content?: unknown })?.content
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') continue
    const text = content.trim()
    if (!text) continue
    if (role === 'user' && text.length > MAX_MESSAGE_CHARS) {
      return { error: `La consulta es demasiado larga (máximo ${MAX_MESSAGE_CHARS} caracteres).` }
    }
    // Dos mensajes seguidos del mismo rol se unen en uno
    const last = cleaned[cleaned.length - 1]
    if (last && last.role === role) {
      last.content = `${last.content as string}\n\n${text}`
    } else {
      cleaned.push({ role, content: text.slice(0, 4000) })
    }
  }

  // Tiene que empezar y terminar con el inversor
  while (cleaned.length > 0 && cleaned[0].role !== 'user') cleaned.shift()
  if (cleaned.length === 0 || cleaned[cleaned.length - 1].role !== 'user') {
    return { error: 'No se recibió ninguna consulta.' }
  }

  // Si el historial es largo, se descartan los turnos más viejos
  let total = cleaned.reduce((s, m) => s + (m.content as string).length, 0)
  while (total > MAX_HISTORY_CHARS && cleaned.length > 1) {
    const dropped = cleaned.splice(0, 2)
    total -= dropped.reduce((s, m) => s + (m.content as string).length, 0)
    while (cleaned.length > 0 && cleaned[0].role !== 'user') cleaned.shift()
  }

  return cleaned
}

export async function POST(req: NextRequest) {
  if (!client) {
    return NextResponse.json(
      { error: 'El asistente todavía no está disponible.' },
      { status: 503 }
    )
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

  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let wroteText = false
      try {
        const response = client.beta.messages.stream({
          model: MODEL,
          // Respuestas cortas por diseño; el tope incluye el razonamiento
          max_tokens: 4000,
          // Chat de preguntas frecuentes: esfuerzo bajo es suficiente y más rápido
          output_config: { effort: 'low' },
          // Si el modelo declina por un falso positivo de seguridad, el pedido
          // se reintenta solo en el modelo de respaldo que corresponda
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          system: [
            // Bloque fijo: se cachea y se cobra a una fracción en cada consulta
            { type: 'text', text: ASSISTANT_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
            // Bloque variable: después del punto de caché
            { type: 'text', text: context },
          ],
          messages: history,
        })

        for await (const event of response) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            wroteText = true
            controller.enqueue(encoder.encode(event.delta.text))
          }
        }

        const final = await response.finalMessage()
        if (final.stop_reason === 'refusal' && !wroteText) {
          controller.enqueue(encoder.encode(REFUSAL_TEXT))
        } else if (final.stop_reason === 'max_tokens') {
          controller.enqueue(encoder.encode('…'))
        }

        await admin.rpc('record_assistant_tokens', {
          p_user_id: current.userId,
          p_input:
            (final.usage.input_tokens ?? 0) +
            (final.usage.cache_creation_input_tokens ?? 0) +
            (final.usage.cache_read_input_tokens ?? 0),
          p_output: final.usage.output_tokens ?? 0,
        })
      } catch (err) {
        if (err instanceof Anthropic.RateLimitError) {
          console.error('[assistant] límite de la API:', err.message)
        } else if (err instanceof Anthropic.AuthenticationError) {
          console.error('[assistant] ANTHROPIC_API_KEY inválida')
        } else if (err instanceof Anthropic.APIError) {
          console.error(`[assistant] error ${err.status}:`, err.message)
        } else {
          console.error('[assistant] error inesperado:', err)
        }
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
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Assistant-Remaining': String(quota.remaining ?? 0),
    },
  })
}
