'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { Search, Loader2, X, BadgeCheck, PencilLine, AlertCircle } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  getVehiclePricingStatus,
  searchVehicleModels,
  getVehicleMarketPrices,
  type VehicleYearPrice,
} from '@/lib/vehicle-price-actions'
import type { InfoAutoModel } from '@/lib/infoauto'
import type { MarketReference } from '@/lib/valuation'
import { formatCurrency } from '@/lib/helpers'

export interface SelectedMarketPrice extends MarketReference {
  priceArs: number
  year: number
}

interface VehicleModelSearchProps {
  /** Texto de marca/modelo que se guarda en la tasación. */
  brandModel: string
  onBrandModelChange: (value: string) => void
  /** Año del vehículo: elegirlo en la lista de precios también lo actualiza. */
  onYearChange: (year: number) => void
  /** Precio de revista elegido, o null si se carga a mano. */
  onMarketChange: (market: SelectedMarketPrice | null) => void
  /** Los inversores no ven mensajes de configuración del sistema. */
  audience: 'admin' | 'investor'
}

/**
 * Buscador de modelos con precio de revista de InfoAuto.
 *
 * Si InfoAuto no está configurado, o el usuario no encuentra su auto, queda
 * el campo de texto libre de siempre y la tasación usa la estimación por
 * segmento.
 */
export function VehicleModelSearch({
  brandModel,
  onBrandModelChange,
  onYearChange,
  onMarketChange,
  audience,
}: VehicleModelSearchProps) {
  const inputId = useId()
  const listId = useId()

  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [manual, setManual] = useState(false)

  const [query, setQuery] = useState('')
  const [results, setResults] = useState<InfoAutoModel[]>([])
  const [searching, setSearching] = useState(false)
  const [open, setOpen] = useState(false)

  const [model, setModel] = useState<InfoAutoModel | null>(null)
  const [prices, setPrices] = useState<VehicleYearPrice[]>([])
  const [loadingPrices, setLoadingPrices] = useState(false)
  const [selectedYear, setSelectedYear] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Descarta respuestas de búsquedas viejas que lleguen tarde
  const searchSeq = useRef(0)

  useEffect(() => {
    getVehiclePricingStatus()
      .then((s) => setEnabled(s.enabled))
      .catch(() => setEnabled(false))
  }, [])

  // Búsqueda con espera: no se consulta la API en cada tecla
  useEffect(() => {
    if (!enabled || manual || model) return
    const q = query.trim()
    if (q.length < 2) {
      setResults([])
      return
    }

    const seq = ++searchSeq.current
    const timer = setTimeout(async () => {
      setSearching(true)
      setError(null)
      const res = await searchVehicleModels(q)
      if (seq !== searchSeq.current) return
      setSearching(false)
      if (res.error) {
        setError(res.error)
        setResults([])
        return
      }
      setResults(res.models ?? [])
      setOpen(true)
    }, 350)

    return () => clearTimeout(timer)
  }, [query, enabled, manual, model])

  const chooseModel = async (m: InfoAutoModel) => {
    setModel(m)
    setOpen(false)
    setResults([])
    setQuery(m.label)
    onBrandModelChange(m.label)
    onMarketChange(null)
    setSelectedYear(null)
    setPrices([])
    setError(null)

    setLoadingPrices(true)
    const res = await getVehicleMarketPrices(m.codia)
    setLoadingPrices(false)

    if (res.error) {
      setError(res.error)
      return
    }
    const list = res.prices ?? []
    setPrices(list)
    if (list.length === 0) {
      setError('InfoAuto no tiene precios para este modelo. Probá con otra versión o cargalo a mano.')
    }
  }

  const chooseYear = (p: VehicleYearPrice) => {
    setSelectedYear(p.year)
    onYearChange(p.year)

    if (p.priceUsd === null) {
      setError('No se pudo obtener la cotización del dólar para convertir el precio. Reintentá en unos minutos.')
      onMarketChange(null)
      return
    }
    setError(null)
    onMarketChange({
      priceUsd: p.priceUsd,
      priceArs: p.priceArs,
      year: p.year,
      label: `${model?.label ?? brandModel} · ${p.isZeroKm ? '0 km' : p.year}`,
    })
  }

  const reset = () => {
    setModel(null)
    setPrices([])
    setSelectedYear(null)
    setQuery('')
    setError(null)
    onBrandModelChange('')
    onMarketChange(null)
  }

  const goManual = () => {
    reset()
    setManual(true)
  }

  // ── Modo texto libre: sin InfoAuto o elegido por el usuario ──
  if (enabled === false || manual) {
    return (
      <div className="space-y-1.5">
        <Label htmlFor={inputId}>Marca y Modelo</Label>
        <Input
          id={inputId}
          value={brandModel}
          onChange={(e) => onBrandModelChange(e.target.value)}
          placeholder="Ej: Toyota Corolla XEi 2.0"
          className="bg-white/5 border-white/10"
        />
        {enabled && manual ? (
          <button
            type="button"
            onClick={() => setManual(false)}
            className="text-[11px] text-blue-400 hover:underline"
          >
            Buscar el modelo en InfoAuto
          </button>
        ) : (
          audience === 'admin' && (
            <p className="text-[11px] text-muted-foreground">
              Valor estimado por segmento. Para usar precios de revista, cargá las credenciales de
              InfoAuto en el servidor.
            </p>
          )
        )}
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <Label htmlFor={inputId}>Marca y Modelo</Label>

      <div className="relative">
        <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <Input
          id={inputId}
          value={query}
          role="combobox"
          aria-expanded={open && results.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          disabled={enabled === null}
          onChange={(e) => {
            if (model) reset()
            setQuery(e.target.value)
          }}
          onFocus={() => results.length > 0 && setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          placeholder={enabled === null ? 'Cargando...' : 'Buscá por marca, modelo o versión (ej: gol trend)'}
          className="pl-9 pr-9 bg-white/5 border-white/10"
        />
        {(searching || loadingPrices) && (
          <Loader2 className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 animate-spin" />
        )}
        {model && !loadingPrices && (
          <button
            type="button"
            onClick={reset}
            aria-label="Elegir otro modelo"
            className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-slate-400 hover:text-slate-200"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        {open && results.length > 0 && !model && (
          <ul
            id={listId}
            role="listbox"
            className="absolute z-50 mt-1 w-full max-h-64 overflow-y-auto rounded-xl border border-white/10 bg-slate-900 shadow-xl py-1"
          >
            {results.map((m) => (
              <li key={m.codia} role="option" aria-selected={false}>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => chooseModel(m)}
                  className="w-full text-left px-3 py-2 text-sm hover:bg-white/5 focus:bg-white/5 focus:outline-none"
                >
                  <span className="font-medium text-slate-100">{m.brand} {m.group}</span>
                  {m.version && <span className="block text-xs text-slate-400">{m.version}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {open && !searching && query.trim().length >= 2 && results.length === 0 && !model && !error && (
        <p className="text-[11px] text-slate-500">Sin resultados para “{query.trim()}”.</p>
      )}

      {/* Años disponibles con su precio de revista */}
      {model && prices.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[11px] text-slate-400">Elegí el año del vehículo:</p>
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Año del vehículo">
            {prices.map((p) => {
              const active = selectedYear === p.year
              return (
                <button
                  key={`${p.year}-${p.isZeroKm}`}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => chooseYear(p)}
                  className={`px-2.5 py-1.5 rounded-lg border text-xs transition-all ${
                    active
                      ? 'bg-blue-500/20 border-blue-400 text-blue-200'
                      : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
                  }`}
                >
                  <span className="font-semibold">{p.isZeroKm ? '0 km' : p.year}</span>
                  <span className="block text-[10px] opacity-75 font-mono">
                    {formatCurrency(p.priceArs, 'ARS').replace(/,\d{2}$/, '')}
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {selectedYear !== null && (() => {
        const p = prices.find((x) => x.year === selectedYear)
        return p && p.priceUsd !== null ? (
          <p className="flex items-start gap-1.5 text-[11px] text-emerald-400">
            <BadgeCheck className="w-3.5 h-3.5 shrink-0 mt-px" />
            <span>
              Precio de revista InfoAuto: {formatCurrency(p.priceArs, 'ARS')} (≈ US$ {p.priceUsd.toLocaleString('es-AR')}).
              Se usa como base y se ajusta según el estado del auto.
            </span>
          </p>
        ) : null
      })()}

      {error && (
        <p className="flex items-start gap-1.5 text-[11px] text-amber-400">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span>{error}</span>
        </p>
      )}

      <button
        type="button"
        onClick={goManual}
        className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200"
      >
        <PencilLine className="w-3 h-3" />
        No encuentro mi auto, lo escribo a mano
      </button>
    </div>
  )
}
