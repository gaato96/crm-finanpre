'use client'

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { MessageCircleQuestion, X, Send, Loader2, Sparkles, RotateCcw } from 'lucide-react'

interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

const STORAGE_KEY = 'rendimax-assistant-chat'
const MAX_INPUT = 1500

const SUGGESTIONS = [
  '¿Cómo funcionan los plazos y las tasas?',
  '¿Cuándo vence mi inversión?',
  '¿Cómo pido un retiro?',
  '¿Dónde descargo mi contrato firmado?',
]

const GREETING: ChatMessage = {
  role: 'assistant',
  content:
    'Hola, soy el asistente de RENDIMAX. Te ayudo con dudas sobre tus inversiones, plazos, retiros, la firma de contratos y tus documentos. ¿Qué querés saber?',
}

/** Negrita **así** dentro de una línea, sin HTML crudo. */
function renderInline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
      <strong key={i} className="font-semibold text-slate-100">
        {part.slice(2, -2)}
      </strong>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    )
  )
}

/**
 * Formato mínimo de las respuestas: párrafos, listas con guiones o números y
 * negrita. Se arma con elementos de React, nunca con dangerouslySetInnerHTML:
 * el texto lo genera un modelo y no se inyecta como HTML.
 */
function renderAssistant(text: string): ReactNode {
  const lines = text.split('\n')
  const blocks: ReactNode[] = []
  let list: { ordered: boolean; items: string[] } | null = null

  const flush = () => {
    if (!list) return
    const Tag = list.ordered ? 'ol' : 'ul'
    blocks.push(
      <Tag
        key={`l${blocks.length}`}
        className={`${list.ordered ? 'list-decimal' : 'list-disc'} pl-4 space-y-0.5`}
      >
        {list.items.map((item, i) => (
          <li key={i}>{renderInline(item)}</li>
        ))}
      </Tag>
    )
    list = null
  }

  for (const raw of lines) {
    const line = raw.trim()
    const bullet = line.match(/^[-•*]\s+(.*)$/)
    const numbered = line.match(/^\d+[.)]\s+(.*)$/)
    if (bullet || numbered) {
      const ordered = Boolean(numbered)
      if (!list || list.ordered !== ordered) {
        flush()
        list = { ordered, items: [] }
      }
      list.items.push((bullet ?? numbered)![1])
      continue
    }
    flush()
    if (line) blocks.push(<p key={`p${blocks.length}`}>{renderInline(line)}</p>)
  }
  flush()
  return blocks
}

/**
 * Asistente del portal: chat flotante que responde sólo sobre RENDIMAX.
 *
 * La conversación vive en el navegador (sessionStorage, por pestaña) y se
 * reenvía como texto en cada consulta; el servidor arma por su cuenta el
 * contexto con los datos de la cuenta.
 */
export function InvestorAssistant() {
  const [open, setOpen] = useState(false)
  const [messages, setMessages] = useState<ChatMessage[]>([GREETING])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [remaining, setRemaining] = useState<number | null>(null)

  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  // Recupera la charla de esta pestaña
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY)
      if (saved) {
        const parsed = JSON.parse(saved) as ChatMessage[]
        if (Array.isArray(parsed) && parsed.length > 0) setMessages(parsed)
      }
    } catch {
      // sin almacenamiento disponible: se arranca de cero
    }
  }, [])

  useEffect(() => {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-30)))
    } catch {
      // no es crítico
    }
  }, [messages])

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages, open])

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  useEffect(() => () => abortRef.current?.abort(), [])

  const send = useCallback(
    async (text: string) => {
      const question = text.trim().slice(0, MAX_INPUT)
      if (!question || sending) return

      setError(null)
      setInput('')
      setSending(true)

      // El saludo es local: no se manda al modelo
      const history = [...messages.filter((m) => m !== GREETING), { role: 'user' as const, content: question }]
      setMessages((prev) => [...prev, { role: 'user', content: question }, { role: 'assistant', content: '' }])

      const controller = new AbortController()
      abortRef.current = controller

      try {
        const res = await fetch('/api/assistant', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: history }),
          signal: controller.signal,
        })

        if (!res.ok || !res.body) {
          const body = await res.json().catch(() => null)
          throw new Error(body?.error ?? 'No pude responder en este momento.')
        }

        const left = Number(res.headers.get('X-Assistant-Remaining'))
        if (Number.isFinite(left)) setRemaining(left)

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let answer = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          answer += decoder.decode(value, { stream: true })
          setMessages((prev) => {
            const next = [...prev]
            next[next.length - 1] = { role: 'assistant', content: answer }
            return next
          })
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') return
        setError(err?.message || 'No pude responder en este momento.')
        // Se saca la burbuja vacía y se devuelve la pregunta al campo de texto
        setMessages((prev) => prev.slice(0, -2))
        setInput(question)
      } finally {
        setSending(false)
        abortRef.current = null
      }
    },
    [messages, sending]
  )

  const reset = () => {
    abortRef.current?.abort()
    setMessages([GREETING])
    setError(null)
    setInput('')
  }

  const showSuggestions = messages.length === 1 && !sending

  return (
    <>
      {/* Botón flotante, por encima de la barra de pestañas del portal */}
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Abrir el asistente de RENDIMAX"
          className="fixed right-4 bottom-24 z-40 flex items-center gap-2 pl-3.5 pr-4 h-12 rounded-full text-sm font-semibold text-white shadow-lg shadow-blue-900/40 transition-transform hover:scale-[1.03] active:scale-95"
          style={{ background: 'linear-gradient(135deg, #3b82f6, #1d4ed8)' }}
        >
          <MessageCircleQuestion className="w-5 h-5" />
          <span className="hidden sm:inline">¿Dudas?</span>
        </button>
      )}

      {open && (
        <div
          role="dialog"
          aria-label="Asistente de RENDIMAX"
          className="fixed z-50 inset-x-3 bottom-24 top-20 sm:inset-auto sm:right-4 sm:bottom-24 sm:w-[380px] sm:h-[560px] flex flex-col rounded-2xl border border-white/10 bg-[#0b1424] shadow-2xl shadow-black/50 overflow-hidden animate-fade-in"
        >
          {/* Encabezado */}
          <div className="flex items-center gap-3 px-4 py-3 border-b border-white/5 bg-white/[0.02]">
            <div
              className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
              style={{ background: 'linear-gradient(135deg, #3b82f6, #1d4ed8)' }}
            >
              <Sparkles className="w-4 h-4 text-white" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-slate-100 leading-tight">Asistente RENDIMAX</p>
              <p className="text-[10px] text-slate-500 leading-tight">Respuestas automáticas sobre el portal</p>
            </div>
            {messages.length > 1 && (
              <button
                type="button"
                onClick={reset}
                aria-label="Empezar una conversación nueva"
                title="Nueva conversación"
                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-200 hover:bg-white/5"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Cerrar el asistente"
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-200 hover:bg-white/5"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Conversación */}
          <div ref={listRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-3" aria-live="polite">
            {messages.map((m, i) => (
              <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-[13px] leading-relaxed space-y-1.5 ${
                    m.role === 'user'
                      ? 'bg-blue-600 text-white rounded-br-md'
                      : 'bg-white/[0.06] text-slate-300 rounded-bl-md'
                  }`}
                >
                  {m.role === 'assistant' ? (
                    m.content ? (
                      renderAssistant(m.content)
                    ) : (
                      <span className="flex items-center gap-1.5 text-slate-500">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Escribiendo...
                      </span>
                    )
                  ) : (
                    <p className="whitespace-pre-wrap">{m.content}</p>
                  )}
                </div>
              </div>
            ))}

            {showSuggestions && (
              <div className="pt-1 space-y-1.5">
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => send(s)}
                    className="block w-full text-left px-3 py-2 rounded-xl border border-white/10 text-xs text-slate-300 hover:bg-white/5 hover:border-blue-500/40 transition-colors"
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
          </div>

          {error && (
            <p className="mx-4 mb-2 px-3 py-2 rounded-lg bg-red-500/10 border border-red-500/20 text-[11px] text-red-300">
              {error}
            </p>
          )}

          {/* Campo de consulta */}
          <form
            onSubmit={(e) => {
              e.preventDefault()
              send(input)
            }}
            className="border-t border-white/5 p-3"
          >
            <div className="flex items-end gap-2">
              <textarea
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value.slice(0, MAX_INPUT))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    send(input)
                  }
                }}
                rows={1}
                placeholder="Escribí tu consulta..."
                aria-label="Tu consulta"
                disabled={sending}
                className="flex-1 resize-none max-h-28 min-h-10 rounded-xl bg-white/5 border border-white/10 px-3 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500/50 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={sending || !input.trim()}
                aria-label="Enviar consulta"
                className="h-10 w-10 shrink-0 rounded-xl bg-blue-600 text-white flex items-center justify-center hover:bg-blue-500 disabled:opacity-40 disabled:hover:bg-blue-600 transition-colors"
              >
                {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              </button>
            </div>
            <p className="mt-2 text-[10px] text-slate-500 leading-snug">
              Respuestas generadas con IA sobre el funcionamiento del portal. No es asesoramiento
              financiero.{remaining !== null && remaining <= 5 && ` Te quedan ${remaining} consultas hoy.`}
            </p>
          </form>
        </div>
      )}
    </>
  )
}
