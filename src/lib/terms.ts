import type { Currency } from './types'
import { adjustToNextBusinessDay, parseDbDate, toLocalISODate } from './helpers'

/**
 * Plazos de inversión, al estilo de un plazo fijo de home banking: cuanto más
 * tiempo queda inmovilizado el capital, mayor es la tasa mensual.
 *
 * La tasa de cada plazo es la tasa base de la moneda (configuración de
 * "Rendimiento mensual") más una bonificación en puntos porcentuales. Se
 * guarda como bonificación y no como tasa absoluta para que, si el
 * administrador cambia la base, todos los plazos se muevan juntos.
 */

export interface TermOption {
  /** Duración del plazo en meses (1 mes = 30 días, como un plazo fijo). */
  months: number
  /** Puntos porcentuales que se suman a la tasa mensual base en pesos. */
  ars_bonus: number
  /** Puntos porcentuales que se suman a la tasa mensual base en dólares. */
  usd_bonus: number
  enabled: boolean
}

export interface InvestmentTermsConfig {
  options: TermOption[]
}

export interface BaseRates {
  ars_monthly_rate: number
  usd_monthly_rate: number
}

export const DEFAULT_TERMS_CONFIG: InvestmentTermsConfig = {
  options: [
    { months: 1, ars_bonus: 0, usd_bonus: 0, enabled: true },
    { months: 3, ars_bonus: 0.3, usd_bonus: 0.15, enabled: true },
    { months: 6, ars_bonus: 0.6, usd_bonus: 0.3, enabled: true },
    { months: 12, ars_bonus: 1, usd_bonus: 0.5, enabled: true },
  ],
}

export const DEFAULT_BASE_RATES: BaseRates = { ars_monthly_rate: 8.5, usd_monthly_rate: 5 }

/** Días que dura un mes de plazo: igual que un plazo fijo bancario. */
export const DAYS_PER_TERM_MONTH = 30

/** Máximo de meses admitido (lo controla también la base de datos). */
export const MAX_TERM_MONTHS = 60

const round2 = (n: number) => Math.round(n * 100) / 100

/** Normaliza lo que viene de la base: tolera configuraciones viejas o incompletas. */
export function normalizeTermsConfig(raw: unknown): InvestmentTermsConfig {
  const options = (raw as InvestmentTermsConfig | null)?.options
  if (!Array.isArray(options) || options.length === 0) return DEFAULT_TERMS_CONFIG

  const clean = options
    .map((o) => ({
      months: Math.round(Number(o?.months)),
      ars_bonus: Number(o?.ars_bonus) || 0,
      usd_bonus: Number(o?.usd_bonus) || 0,
      enabled: o?.enabled !== false,
    }))
    .filter((o) => Number.isFinite(o.months) && o.months >= 1 && o.months <= MAX_TERM_MONTHS)

  // Sin duplicados, ordenados de menor a mayor plazo
  const unique = new Map<number, TermOption>()
  for (const o of clean) unique.set(o.months, o)
  const sorted = [...unique.values()].sort((a, b) => a.months - b.months)

  return sorted.length > 0 ? { options: sorted } : DEFAULT_TERMS_CONFIG
}

export function normalizeBaseRates(raw: unknown): BaseRates {
  const r = raw as Partial<BaseRates> | null
  return {
    ars_monthly_rate: Number(r?.ars_monthly_rate) || DEFAULT_BASE_RATES.ars_monthly_rate,
    usd_monthly_rate: Number(r?.usd_monthly_rate) || DEFAULT_BASE_RATES.usd_monthly_rate,
  }
}

/** Plazos que el inversor puede elegir. El de 1 mes está siempre disponible. */
export function enabledTerms(config: InvestmentTermsConfig): TermOption[] {
  const enabled = config.options.filter((o) => o.enabled)
  if (!enabled.some((o) => o.months === 1)) {
    enabled.unshift({ months: 1, ars_bonus: 0, usd_bonus: 0, enabled: true })
  }
  return enabled.sort((a, b) => a.months - b.months)
}

/** Bonificación de un plazo (0 si el plazo no existe en la configuración). */
export function bonusForTerm(config: InvestmentTermsConfig, currency: Currency, months: number): number {
  const option = config.options.find((o) => o.months === months)
  if (!option) return 0
  return currency === 'ARS' ? option.ars_bonus : option.usd_bonus
}

/** Tasa mensual final de un plazo: base de la moneda + bonificación. */
export function rateForTerm(
  base: BaseRates,
  config: InvestmentTermsConfig,
  currency: Currency,
  months: number
): number {
  const baseRate = currency === 'ARS' ? base.ars_monthly_rate : base.usd_monthly_rate
  return round2(baseRate + bonusForTerm(config, currency, months))
}

/**
 * Vencimiento de un plazo: inicio + 30 días por mes, corrido al siguiente día
 * hábil si cae en fin de semana.
 */
export function termEndDate(startISO: string, months: number): string {
  const d = parseDbDate(startISO)
  d.setDate(d.getDate() + DAYS_PER_TERM_MONTH * Math.max(1, months))
  return adjustToNextBusinessDay(toLocalISODate(d))
}

/** Capital al vencimiento con interés compuesto mensual. */
export function capitalAtMaturity(capital: number, monthlyRate: number, months: number): number {
  return capital * Math.pow(1 + monthlyRate / 100, months)
}

/** Tasa efectiva anual equivalente, para comparar plazos entre sí. */
export function effectiveAnnualRate(monthlyRate: number): number {
  return (Math.pow(1 + monthlyRate / 100, 12) - 1) * 100
}

export function termLabel(months: number): string {
  if (months === 1) return '1 mes'
  if (months === 12) return '12 meses (1 año)'
  if (months === 24) return '24 meses (2 años)'
  return `${months} meses`
}

/** `true` si el contrato inmoviliza el capital más de un mes. */
export function isLockedTerm(termMonths: number | null | undefined): boolean {
  return (termMonths ?? 1) > 1
}

/**
 * Texto de la cláusula de plazo para el contrato (variable {{condicion_plazo}}).
 * Deja por escrito qué se inmoviliza y qué pasa al vencimiento, que es lo que
 * después se discute si hay un reclamo.
 */
export function termConditionText(months: number, maturityDate: string): string {
  if (!isLockedTerm(months)) {
    return (
      'La inversión se pacta a 30 días y se renueva automáticamente al vencimiento, ' +
      'salvo que el INVERSOR solicite el retiro desde su portal.'
    )
  }
  return (
    `La inversión se pacta a un plazo de ${termLabel(months)}, con vencimiento el ${maturityDate}. ` +
    'Durante ese plazo el capital permanece inmovilizado y no puede retirarse. ' +
    'El INVERSOR puede solicitar desde su portal que la inversión no se renueve; en ese caso, ' +
    'el capital más los intereses devengados se abonan al vencimiento. ' +
    'Si no lo solicita, la inversión se renueva automáticamente por el mismo plazo y a la misma tasa.'
  )
}
