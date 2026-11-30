'use client'

import { useState } from 'react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { CalendarClock, Plus, Trash2, Info } from 'lucide-react'
import {
  MAX_TERM_MONTHS,
  effectiveAnnualRate,
  termLabel,
  type BaseRates,
  type InvestmentTermsConfig,
  type TermOption,
} from '@/lib/terms'

interface TermsEditorProps {
  value: InvestmentTermsConfig
  onChange: (next: InvestmentTermsConfig) => void
  baseRates: BaseRates
}

const fmt = (n: number) => n.toLocaleString('es-AR', { maximumFractionDigits: 2 })

/**
 * Plazos de inversión y su bonificación de tasa.
 *
 * La bonificación se carga en puntos porcentuales sobre la tasa mensual base
 * de cada moneda. Así, si se cambia la base, todos los plazos se mueven
 * juntos y no hay que recalcular la tabla a mano.
 */
export function TermsEditor({ value, onChange, baseRates }: TermsEditorProps) {
  const [newMonths, setNewMonths] = useState('')
  const [addError, setAddError] = useState<string | null>(null)

  const options = [...value.options].sort((a, b) => a.months - b.months)

  const update = (months: number, patch: Partial<TermOption>) => {
    onChange({
      options: value.options.map((o) => (o.months === months ? { ...o, ...patch } : o)),
    })
  }

  const remove = (months: number) => {
    onChange({ options: value.options.filter((o) => o.months !== months) })
  }

  const add = () => {
    setAddError(null)
    const months = Math.round(Number(newMonths))
    if (!Number.isFinite(months) || months < 1 || months > MAX_TERM_MONTHS) {
      setAddError(`Ingresá una cantidad de meses entre 1 y ${MAX_TERM_MONTHS}.`)
      return
    }
    if (value.options.some((o) => o.months === months)) {
      setAddError('Ese plazo ya existe.')
      return
    }
    onChange({
      options: [...value.options, { months, ars_bonus: 0, usd_bonus: 0, enabled: true }],
    })
    setNewMonths('')
  }

  return (
    <Card className="glass-card">
      <CardHeader className="border-b border-border/20 bg-accent/10">
        <CardTitle className="flex items-center gap-2 text-lg">
          <CalendarClock className="w-5 h-5 text-blue-400" />
          Plazos de Inversión
        </CardTitle>
        <CardDescription>
          Como un plazo fijo: cuanto más tiempo queda inmovilizado el capital, mayor la tasa.
          La bonificación se suma a la tasa mensual base de cada moneda.
        </CardDescription>
      </CardHeader>

      <CardContent className="p-6 space-y-5">
        <div className="overflow-x-auto -mx-2">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                <th className="px-2 pb-2 font-semibold">Plazo</th>
                <th className="px-2 pb-2 font-semibold">Bonif. ARS (pts)</th>
                <th className="px-2 pb-2 font-semibold">Tasa ARS final</th>
                <th className="px-2 pb-2 font-semibold">Bonif. USD (pts)</th>
                <th className="px-2 pb-2 font-semibold">Tasa USD final</th>
                <th className="px-2 pb-2 font-semibold text-center">Activo</th>
                <th className="px-2 pb-2" />
              </tr>
            </thead>
            <tbody>
              {options.map((o) => {
                const arsRate = baseRates.ars_monthly_rate + o.ars_bonus
                const usdRate = baseRates.usd_monthly_rate + o.usd_bonus
                const isMonthly = o.months === 1
                return (
                  <tr key={o.months} className={`border-t border-border/20 ${o.enabled ? '' : 'opacity-50'}`}>
                    <td className="px-2 py-2.5 font-medium whitespace-nowrap">
                      {termLabel(o.months)}
                      {isMonthly && (
                        <span className="block text-[10px] text-muted-foreground font-normal">sin bloqueo</span>
                      )}
                    </td>
                    <td className="px-2 py-2.5">
                      <Input
                        type="number"
                        step="0.05"
                        min="0"
                        value={o.ars_bonus}
                        disabled={isMonthly}
                        onChange={(e) => update(o.months, { ars_bonus: Math.max(0, parseFloat(e.target.value) || 0) })}
                        className="h-8 w-24 bg-input/50"
                        aria-label={`Bonificación en pesos para ${termLabel(o.months)}`}
                      />
                    </td>
                    <td className="px-2 py-2.5 whitespace-nowrap">
                      <span className="font-semibold text-blue-300">{fmt(arsRate)}%</span>
                      <span className="block text-[10px] text-muted-foreground">
                        TEA {fmt(effectiveAnnualRate(arsRate))}%
                      </span>
                    </td>
                    <td className="px-2 py-2.5">
                      <Input
                        type="number"
                        step="0.05"
                        min="0"
                        value={o.usd_bonus}
                        disabled={isMonthly}
                        onChange={(e) => update(o.months, { usd_bonus: Math.max(0, parseFloat(e.target.value) || 0) })}
                        className="h-8 w-24 bg-input/50"
                        aria-label={`Bonificación en dólares para ${termLabel(o.months)}`}
                      />
                    </td>
                    <td className="px-2 py-2.5 whitespace-nowrap">
                      <span className="font-semibold text-cyan-300">{fmt(usdRate)}%</span>
                      <span className="block text-[10px] text-muted-foreground">
                        TEA {fmt(effectiveAnnualRate(usdRate))}%
                      </span>
                    </td>
                    <td className="px-2 py-2.5 text-center">
                      <input
                        type="checkbox"
                        checked={o.enabled}
                        disabled={isMonthly}
                        onChange={(e) => update(o.months, { enabled: e.target.checked })}
                        className="w-4 h-4 accent-blue-500 cursor-pointer disabled:cursor-not-allowed"
                        aria-label={`Ofrecer el plazo de ${termLabel(o.months)}`}
                      />
                    </td>
                    <td className="px-2 py-2.5 text-right">
                      {!isMonthly && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => remove(o.months)}
                          className="h-8 w-8 p-0 text-muted-foreground hover:text-red-400 hover:bg-red-500/10"
                          aria-label={`Eliminar el plazo de ${termLabel(o.months)}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </Button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <label htmlFor="newTermMonths" className="text-xs text-muted-foreground">
              Agregar plazo (meses)
            </label>
            <Input
              id="newTermMonths"
              type="number"
              min={2}
              max={MAX_TERM_MONTHS}
              value={newMonths}
              onChange={(e) => setNewMonths(e.target.value)}
              placeholder="Ej: 9"
              className="h-9 w-32 bg-input/50"
            />
          </div>
          <Button type="button" variant="outline" size="sm" onClick={add} className="h-9 gap-1.5">
            <Plus className="w-3.5 h-3.5" />
            Agregar
          </Button>
          {addError && <p className="text-xs text-amber-400 w-full">{addError}</p>}
        </div>

        <div className="flex gap-2 p-3 rounded-lg bg-blue-500/10 border border-blue-500/20 text-xs text-blue-200/90 leading-relaxed">
          <Info className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
          <p>
            Los cambios valen para las inversiones nuevas. Los contratos ya firmados conservan la tasa
            y el plazo con que se firmaron, y al renovarse automáticamente mantienen ambos. El plazo de
            1 mes es el mensual de siempre: no tiene bonificación ni bloqueo y no se puede desactivar.
          </p>
        </div>
      </CardContent>
    </Card>
  )
}
