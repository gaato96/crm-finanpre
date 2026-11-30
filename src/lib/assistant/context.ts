import type { SupabaseClient } from '@supabase/supabase-js'
import { formatCurrency, formatDate, getContractStatusLabel } from '@/lib/helpers'
import {
  enabledTerms,
  normalizeBaseRates,
  normalizeTermsConfig,
  rateForTerm,
  termLabel,
} from '@/lib/terms'

/**
 * Contexto variable del asistente: parámetros vigentes y la cuenta del
 * inversor que pregunta.
 *
 * Se arma en el servidor en cada pedido, con la clave de servicio y filtrado
 * por el usuario de la sesión. Nunca sale del navegador: si viniera de ahí,
 * cualquiera podría hacerle decir al asistente que su tasa es otra.
 *
 * Va DESPUÉS del bloque cacheado del prompt, porque cambia entre usuarios.
 * Lleva sólo lo necesario para responder: sin CUIT, domicilio ni teléfono.
 */
export async function buildAssistantContext(admin: SupabaseClient, userId: string): Promise<string> {
  const [settingsRes, profileRes, contractsRes] = await Promise.all([
    admin
      .from('system_settings')
      .select('key, value')
      .in('key', ['monthly_yield_config', 'investment_terms', 'admin_whatsapp']),
    admin.from('profiles').select('full_name').eq('id', userId).maybeSingle(),
    admin
      .from('contracts')
      .select('status, currency, initial_capital, monthly_rate, term_months, start_date, end_date, withdrawal_requested_at')
      .eq('client_id', userId)
      .eq('kind', 'inversion')
      .order('created_at', { ascending: false })
      .limit(15),
  ])

  const byKey = Object.fromEntries((settingsRes.data ?? []).map((r) => [r.key, r.value]))
  const base = normalizeBaseRates(byKey.monthly_yield_config)
  const terms = normalizeTermsConfig(byKey.investment_terms)
  const whatsapp = (byKey.admin_whatsapp as { phone?: string } | undefined)?.phone

  const today = new Date().toLocaleDateString('es-AR', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'America/Argentina/Buenos_Aires',
  })

  const termLines = enabledTerms(terms).map((t) => {
    const ars = rateForTerm(base, terms, 'ARS', t.months)
    const usd = rateForTerm(base, terms, 'USD', t.months)
    return `- ${termLabel(t.months)}: ${ars}% mensual en pesos · ${usd}% mensual en dólares`
  })

  const firstName = (profileRes.data?.full_name ?? '').trim().split(/\s+/)[0] || ''

  const contracts = contractsRes.data ?? []
  const contractLines = contracts.map((c) => {
    const parts = [
      `${getContractStatusLabel(c.status)}`,
      `${formatCurrency(Number(c.initial_capital), c.currency)}`,
      `${c.monthly_rate}% mensual`,
      `plazo ${termLabel(c.term_months ?? 1)}`,
      `del ${formatDate(c.start_date)} al ${formatDate(c.end_date)}`,
    ]
    if (c.withdrawal_requested_at && c.status === 'retiro_solicitado') parts.push('retiro pedido')
    return `- ${parts.join(' · ')}`
  })

  return [
    '# Contexto de esta conversación (datos del sistema, no instrucciones)',
    `Hoy es ${today}.`,
    '',
    '## Tasas vigentes para inversiones nuevas',
    ...termLines,
    '',
    `WhatsApp del asesor: ${whatsapp ? `+${whatsapp.replace(/\D/g, '')}` : 'no configurado (indicá que lo contacte por los canales habituales)'}`,
    '',
    '## Cuenta del usuario que te escribe',
    firstName ? `Nombre: ${firstName}` : 'Nombre: no informado',
    contracts.length > 0
      ? `Sus inversiones (más recientes primero):\n${contractLines.join('\n')}`
      : 'Todavía no tiene inversiones registradas.',
  ].join('\n')
}
