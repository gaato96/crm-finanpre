/**
 * Cliente de la API de InfoAuto (precios de revista de vehículos, Argentina).
 *
 * SÓLO SERVIDOR: usa credenciales comerciales que nunca deben llegar al
 * navegador. Se importa únicamente desde server actions.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * QUÉ ESTÁ VERIFICADO Y QUÉ NO
 * ─────────────────────────────────────────────────────────────────────────
 * InfoAuto no publica documentación abierta: el acceso a la API es un
 * servicio pago que se contrata con ellos. Contra los servidores reales se
 * confirmó (sin credenciales):
 *   - Producción: https://api.infoauto.com.ar · Pruebas: https://demo.api.infoauto.com.ar
 *   - POST /cars/auth/login    existe y responde "Missing credentials."
 *   - POST /cars/auth/refresh  existe
 *   - GET  /cars/pub/brands/   existe y exige "Authorization" (token JWT)
 *   - GET  /cars/pub/search/   existe y exige "Authorization"
 *
 * NO se pudo verificar (requiere la cuenta contratada):
 *   - El formato exacto del login (se intenta Basic Auth y, si falla, JSON).
 *   - Las rutas de precios por modelo y los nombres de los campos.
 *   - La unidad de los precios (InfoAuto publica en miles de pesos; se
 *     configura con INFOAUTO_PRICE_UNIT).
 *
 * Todo lo no verificado está concentrado en ENDPOINTS y en las funciones
 * `pick*` de abajo, que aceptan varias formas de respuesta. Cuando llegue la
 * documentación oficial con la cuenta, se ajusta sólo este archivo.
 */

const BASE_URL = (process.env.INFOAUTO_API_URL || 'https://api.infoauto.com.ar').replace(/\/$/, '')

const ENDPOINTS = {
  login: '/cars/auth/login', // verificado
  refresh: '/cars/auth/refresh', // verificado
  search: '/cars/pub/search/', // verificado (existe); parámetros supuestos
  prices: (codia: string | number) => `/cars/pub/models/${codia}/prices/`, // supuesto
  listPrice: (codia: string | number) => `/cars/pub/models/${codia}/list_price`, // supuesto
}

/**
 * InfoAuto publica los valores en miles de pesos. Si la cuenta devolviera
 * pesos enteros, se cambia esta variable a 1 sin tocar código.
 */
const PRICE_UNIT = Number(process.env.INFOAUTO_PRICE_UNIT) || 1000

const REQUEST_TIMEOUT_MS = 10_000

export class InfoAutoError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message)
    this.name = 'InfoAutoError'
  }
}

export function isInfoAutoConfigured(): boolean {
  return Boolean(process.env.INFOAUTO_USERNAME && process.env.INFOAUTO_PASSWORD)
}

// ──────────────────────────────────────────
// AUTENTICACIÓN (token en memoria del proceso)
// ──────────────────────────────────────────

interface TokenState {
  access: string
  refresh: string | null
  /** Momento (ms) a partir del cual conviene renovar el access token. */
  expiresAt: number
}

let tokenState: TokenState | null = null
let loginInFlight: Promise<TokenState> | null = null

/** Lee el vencimiento del JWT; si no se puede, asume 50 minutos. */
function jwtExpiry(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    if (typeof payload.exp === 'number') return payload.exp * 1000 - 60_000
  } catch {
    // token opaco: se usa el valor por defecto
  }
  return Date.now() + 50 * 60_000
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    return await fetch(url, { ...init, signal: controller.signal, cache: 'no-store' })
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new InfoAutoError('InfoAuto no respondió a tiempo.')
    throw new InfoAutoError('No se pudo conectar con InfoAuto.')
  } finally {
    clearTimeout(timer)
  }
}

function readTokens(body: any): TokenState | null {
  const access = body?.access_token ?? body?.accessToken ?? body?.token
  if (!access || typeof access !== 'string') return null
  const refresh = body?.refresh_token ?? body?.refreshToken ?? null
  return { access, refresh, expiresAt: jwtExpiry(access) }
}

async function login(): Promise<TokenState> {
  const user = process.env.INFOAUTO_USERNAME
  const pass = process.env.INFOAUTO_PASSWORD
  if (!user || !pass) throw new InfoAutoError('InfoAuto no está configurado.')

  // 1º intento: Basic Auth (el formato habitual de esta API)
  const basic = Buffer.from(`${user}:${pass}`).toString('base64')
  let res = await fetchWithTimeout(`${BASE_URL}${ENDPOINTS.login}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}` },
  })

  // 2º intento: credenciales en el cuerpo, por si la cuenta usa ese formato
  if (res.status === 401 || res.status === 400 || res.status === 415) {
    res = await fetchWithTimeout(`${BASE_URL}${ENDPOINTS.login}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: pass }),
    })
  }

  if (!res.ok) {
    throw new InfoAutoError(
      res.status === 401 || res.status === 403
        ? 'InfoAuto rechazó las credenciales configuradas.'
        : `InfoAuto respondió ${res.status} al iniciar sesión.`,
      res.status
    )
  }

  const tokens = readTokens(await res.json().catch(() => null))
  if (!tokens) throw new InfoAutoError('InfoAuto no devolvió un token de acceso.')
  return tokens
}

async function refreshTokens(refresh: string): Promise<TokenState | null> {
  const res = await fetchWithTimeout(`${BASE_URL}${ENDPOINTS.refresh}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${refresh}` },
  })
  if (!res.ok) return null
  const tokens = readTokens(await res.json().catch(() => null))
  if (tokens && !tokens.refresh) tokens.refresh = refresh
  return tokens
}

async function getAccessToken(forceLogin = false): Promise<string> {
  if (!forceLogin && tokenState && tokenState.expiresAt > Date.now()) return tokenState.access

  // Un solo login a la vez aunque lleguen varias búsquedas juntas
  if (!loginInFlight) {
    loginInFlight = (async () => {
      if (!forceLogin && tokenState?.refresh) {
        const renewed = await refreshTokens(tokenState.refresh).catch(() => null)
        if (renewed) return renewed
      }
      return login()
    })().finally(() => {
      loginInFlight = null
    })
  }

  tokenState = await loginInFlight
  return tokenState.access
}

async function apiGet(path: string, params?: Record<string, string | number>): Promise<any> {
  const url = new URL(`${BASE_URL}${path}`)
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, String(v))

  const call = async (token: string) =>
    fetchWithTimeout(url.toString(), { headers: { Authorization: `Bearer ${token}` } })

  let res = await call(await getAccessToken())
  // Token vencido o revocado: un reintento con login limpio
  if (res.status === 401) res = await call(await getAccessToken(true))

  if (res.status === 404) return null
  if (!res.ok) throw new InfoAutoError(`InfoAuto respondió ${res.status}.`, res.status)
  return res.json()
}

// ──────────────────────────────────────────
// LECTURA TOLERANTE DE RESPUESTAS
// ──────────────────────────────────────────

function asList(body: any): any[] {
  if (Array.isArray(body)) return body
  for (const key of ['results', 'data', 'items', 'models']) {
    if (Array.isArray(body?.[key])) return body[key]
  }
  return []
}

const nameOf = (v: any): string =>
  typeof v === 'string' ? v : (v?.name ?? v?.description ?? v?.list_name ?? '')

export interface InfoAutoModel {
  codia: string
  brand: string
  group: string
  version: string
  /** "Marca Modelo Versión", listo para mostrar. */
  label: string
}

function pickModel(raw: any): InfoAutoModel | null {
  const codia = raw?.codia ?? raw?.id ?? raw?.code
  if (codia === undefined || codia === null) return null

  const brand = nameOf(raw?.brand) || raw?.brand_name || ''
  const group = nameOf(raw?.group) || raw?.group_name || ''
  const version = raw?.description ?? raw?.name ?? raw?.version ?? ''
  const label = [brand, group, version]
    .map((s) => String(s).trim())
    .filter(Boolean)
    // "VOLKSWAGEN GOL GOL 1.6" → sin la repetición del grupo en la versión
    .filter((part, i, arr) => i === 0 || !arr[i - 1].toLowerCase().endsWith(part.toLowerCase()))
    .join(' ')

  return { codia: String(codia), brand, group, version: String(version), label: label || String(codia) }
}

export interface InfoAutoYearPrice {
  year: number
  /** Valor de revista en pesos (ya multiplicado por la unidad de InfoAuto). */
  priceArs: number
  isZeroKm: boolean
}

function pickYearPrices(body: any): InfoAutoYearPrice[] {
  const list = asList(body)
  const out: InfoAutoYearPrice[] = []
  for (const row of list) {
    const year = Number(row?.year ?? row?.anio ?? row?.model_year)
    const price = Number(row?.price ?? row?.value ?? row?.precio)
    if (Number.isFinite(year) && year > 1950 && Number.isFinite(price) && price > 0) {
      out.push({ year, priceArs: price * PRICE_UNIT, isZeroKm: false })
    }
  }
  return out
}

// ──────────────────────────────────────────
// API PÚBLICA DEL MÓDULO
// ──────────────────────────────────────────

/** Busca modelos por texto libre ("gol trend 2018", "hilux srv"). */
export async function searchModels(query: string, limit = 15): Promise<InfoAutoModel[]> {
  const body = await apiGet(ENDPOINTS.search, { query_string: query, page: 1, page_size: limit })
  return asList(body)
    .map(pickModel)
    .filter((m): m is InfoAutoModel => m !== null)
    .slice(0, limit)
}

/** Precios de revista por año de un modelo, del más nuevo al más viejo. */
export async function getModelPrices(codia: string): Promise<InfoAutoYearPrice[]> {
  const [usedBody, listBody] = await Promise.all([
    apiGet(ENDPOINTS.prices(codia)),
    apiGet(ENDPOINTS.listPrice(codia)).catch(() => null),
  ])

  const prices = pickYearPrices(usedBody)

  // Precio de lista del 0 km, si la cuenta lo incluye
  const list = Number(listBody?.list_price ?? listBody?.price)
  if (Number.isFinite(list) && list > 0) {
    const year = new Date().getFullYear()
    if (!prices.some((p) => p.year === year)) {
      prices.push({ year, priceArs: list * PRICE_UNIT, isZeroKm: true })
    }
  }

  return prices.sort((a, b) => b.year - a.year)
}
