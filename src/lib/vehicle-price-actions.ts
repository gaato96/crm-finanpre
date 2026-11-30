'use server'

import { getCurrentUser } from '@/lib/auth-guard'
import {
  InfoAutoError,
  getModelPrices,
  isInfoAutoConfigured,
  searchModels,
  type InfoAutoModel,
} from '@/lib/infoauto'

/**
 * Búsqueda de precios de revista para la tasación de vehículos.
 *
 * Pasa siempre por el servidor: las credenciales de InfoAuto son de la cuenta
 * comercial y cada consulta tiene costo. Exige sesión iniciada para que nadie
 * pueda usar la API contratada desde afuera del sistema.
 */

// Caché por instancia del servidor. Los precios de revista se actualizan una
// vez por mes, así que unas horas de caché no cambian ningún resultado.
const SEARCH_TTL_MS = 60 * 60 * 1000
const PRICES_TTL_MS = 6 * 60 * 60 * 1000
const FX_TTL_MS = 30 * 60 * 1000

const searchCache = new Map<string, { at: number; value: InfoAutoModel[] }>()
const pricesCache = new Map<string, { at: number; value: Awaited<ReturnType<typeof getModelPrices>> }>()
let fxCache: { at: number; value: number } | null = null

function fresh<T>(entry: { at: number; value: T } | undefined | null, ttl: number): T | null {
  return entry && Date.now() - entry.at < ttl ? entry.value : null
}

/** Dólar blue (venta), para expresar el precio en la moneda de la tasación. */
async function getBlueRate(): Promise<number | null> {
  const cached = fresh(fxCache, FX_TTL_MS)
  if (cached) return cached
  try {
    const res = await fetch('https://dolarapi.com/v1/dolares/blue', { cache: 'no-store' })
    if (!res.ok) return null
    const body = await res.json()
    const venta = Number(body?.venta)
    if (!Number.isFinite(venta) || venta <= 0) return null
    fxCache = { at: Date.now(), value: venta }
    return venta
  } catch {
    return null
  }
}

function friendlyError(err: unknown): string {
  if (err instanceof InfoAutoError) {
    if (err.status === 401 || err.status === 403) {
      return 'InfoAuto rechazó las credenciales. Avisale al administrador.'
    }
    return 'No se pudo consultar InfoAuto en este momento. Podés cargar el valor a mano.'
  }
  return 'Error inesperado al consultar precios.'
}

export async function getVehiclePricingStatus(): Promise<{ enabled: boolean }> {
  return { enabled: isInfoAutoConfigured() }
}

export async function searchVehicleModels(
  query: string
): Promise<{ models?: InfoAutoModel[]; error?: string; disabled?: true }> {
  const user = await getCurrentUser()
  if (!user) return { error: 'Sesión expirada. Volvé a iniciar sesión.' }
  if (!isInfoAutoConfigured()) return { disabled: true }

  const q = (query ?? '').trim().replace(/\s+/g, ' ')
  if (q.length < 2) return { models: [] }
  if (q.length > 80) return { error: 'La búsqueda es demasiado larga.' }

  const key = q.toLowerCase()
  const cached = fresh(searchCache.get(key), SEARCH_TTL_MS)
  if (cached) return { models: cached }

  try {
    const models = await searchModels(q)
    searchCache.set(key, { at: Date.now(), value: models })
    return { models }
  } catch (err) {
    console.error('[infoauto] búsqueda falló:', err)
    return { error: friendlyError(err) }
  }
}

export interface VehicleYearPrice {
  year: number
  priceArs: number
  /** null si no se pudo obtener la cotización del dólar. */
  priceUsd: number | null
  isZeroKm: boolean
}

export async function getVehicleMarketPrices(codia: string): Promise<{
  prices?: VehicleYearPrice[]
  usdRate?: number | null
  error?: string
  disabled?: true
}> {
  const user = await getCurrentUser()
  if (!user) return { error: 'Sesión expirada. Volvé a iniciar sesión.' }
  if (!isInfoAutoConfigured()) return { disabled: true }
  if (!/^[\w-]{1,40}$/.test(codia ?? '')) return { error: 'Modelo inválido.' }

  try {
    let raw = fresh(pricesCache.get(codia), PRICES_TTL_MS)
    if (!raw) {
      raw = await getModelPrices(codia)
      pricesCache.set(codia, { at: Date.now(), value: raw })
    }

    const usdRate = await getBlueRate()
    const prices: VehicleYearPrice[] = raw.map((p) => ({
      year: p.year,
      priceArs: Math.round(p.priceArs),
      priceUsd: usdRate ? Math.round(p.priceArs / usdRate) : null,
      isZeroKm: p.isZeroKm,
    }))

    return { prices, usdRate }
  } catch (err) {
    console.error('[infoauto] precios fallaron:', err)
    return { error: friendlyError(err) }
  }
}
