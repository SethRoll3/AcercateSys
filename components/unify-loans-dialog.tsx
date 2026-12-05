'use client'

import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { GitMerge, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn, formatYMDGT, gtDateInputValue, parseYMDToUTC } from '@/lib/utils'

type ClientOption = { id: string; fullName: string }
type Candidate = {
  id: string
  loanNumber: string
  status: string
  loanAmount: number
  balance: number
  excludedMora: number
}

const money = (n: number) => new Intl.NumberFormat('es-GT', { style: 'currency', currency: 'GTQ' }).format(n)

const addMonthsYMD = (ymd: string, months: number) => {
  const date = parseYMDToUTC(ymd)
  date.setUTCMonth(date.getUTCMonth() + months)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guatemala' }).format(date)
}

const addDaysYMD = (ymd: string, days: number) => {
  const date = parseYMDToUTC(ymd)
  date.setUTCDate(date.getUTCDate() + days)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guatemala' }).format(date)
}

export function UnifyLoansDialog({ clients, onUnified }: { clients: ClientOption[]; onUnified: () => void }) {
  const [open, setOpen] = useState(false)
  const [step, setStep] = useState<1 | 2>(1)
  const [clientId, setClientId] = useState('')
  const [clientSearch, setClientSearch] = useState('')
  const [loans, setLoans] = useState<Candidate[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [amount, setAmount] = useState('')
  const [term, setTerm] = useState('')
  const [rate, setRate] = useState('')
  const [frequency, setFrequency] = useState<'mensual' | 'quincenal'>('mensual')
  const [firstInstallmentDate, setFirstInstallmentDate] = useState(gtDateInputValue())
  const [loading, setLoading] = useState(false)

  const resetForm = () => {
    setStep(1)
    setClientId('')
    setClientSearch('')
    setLoans([])
    setSelected([])
    setAmount('')
    setTerm('')
    setRate('')
    setFrequency('mensual')
    setFirstInstallmentDate(gtDateInputValue())
  }

  useEffect(() => {
    if (!open || !clientId) {
      setLoans([])
      setSelected([])
      return
    }
    let alive = true
    setLoading(true)
    fetch(`/api/loans/unify?clientId=${encodeURIComponent(clientId)}`, { cache: 'no-store' })
      .then(async (res) => {
        const data = await res.json()
        if (!res.ok) throw new Error(data.error)
        return data
      })
      .then((data) => {
        if (alive) {
          setLoans(data.loans || [])
          setSelected([])
        }
      })
      .catch((e) => {
        if (alive) toast.error(e instanceof Error ? e.message : 'Error al consultar préstamos')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => { alive = false }
  }, [clientId, open])

  const toggle = (id: string) => {
    setSelected((current) => current.includes(id) ? current.filter((x) => x !== id) : [...current, id])
  }

  const amountNum = Number.parseFloat(amount)
  const termNum = Number.parseInt(term, 10)
  const rateNum = Number.parseFloat(rate)
  const hasValidPlan = Number.isFinite(amountNum) && amountNum > 0 &&
    Number.isInteger(termNum) && termNum >= 1 && termNum <= 120 &&
    Number.isFinite(rateNum) && rateNum >= 0 && rateNum <= 100 &&
    Boolean(firstInstallmentDate)

  const installment = useMemo(() => {
    if (!hasValidPlan) return 0
    const capitalPerInstallment = amountNum / termNum
    const monthlyInterest = amountNum * (rateNum / 100)
    return frequency === 'quincenal'
      ? capitalPerInstallment + monthlyInterest / 2 + 20
      : capitalPerInstallment + monthlyInterest + 20
  }, [hasValidPlan, amountNum, termNum, rateNum, frequency])

  const lastInstallmentDate = useMemo(() => {
    if (!hasValidPlan) return ''
    return frequency === 'quincenal'
      ? addDaysYMD(firstInstallmentDate, (termNum - 1) * 15)
      : addMonthsYMD(firstInstallmentDate, termNum - 1)
  }, [hasValidPlan, firstInstallmentDate, termNum, frequency])

  const selectedLoans = loans.filter((loan) => selected.includes(loan.id))
  const canReview = selected.length >= 2 && hasValidPlan
  const matchingClients = clients
    .filter((client) => client.fullName.toLowerCase().includes(clientSearch.trim().toLowerCase()))
    .slice(0, 8)
  const selectedClient = clients.find((client) => client.id === clientId)

  const confirm = async () => {
    if (!canReview) return
    setLoading(true)
    try {
      const res = await fetch('/api/loans/unify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceIds: selected,
          amount: amountNum,
          term: termNum,
          interestRate: rateNum,
          frequency,
          startDate: firstInstallmentDate,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      toast.success(`Préstamo ${data.loanNumber} creado por ${money(data.amount)}`)
      setOpen(false)
      resetForm()
      onUnified()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'No se pudieron unificar los préstamos')
    } finally {
      setLoading(false)
    }
  }

  return <>
    <Button variant="outline" size="sm" className="gap-2" onClick={() => setOpen(true)}>
      <GitMerge className="h-4 w-4" />Unificar préstamos
    </Button>
    <Dialog open={open} onOpenChange={(value) => {
      if (loading) return
      setOpen(value)
      if (!value) resetForm()
    }}>
      <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Unificar préstamos</DialogTitle></DialogHeader>
        <p className="text-sm text-muted-foreground">
          Seleccione dos o más préstamos del mismo cliente, escriba el monto del nuevo préstamo y defina su plan de pagos.
        </p>

        {step === 1 && <>
          {!clientId ? <div className="space-y-2">
            <Label htmlFor="unify-client-search">Buscar cliente por nombre</Label>
            <Input id="unify-client-search" placeholder="Escriba el nombre del cliente" value={clientSearch}
              onChange={(e) => setClientSearch(e.target.value)} disabled={loading} autoComplete="off" />
            {clientSearch.trim() && <div className="max-h-48 overflow-y-auto rounded-md border">
              {matchingClients.length ? matchingClients.map((client) => <button key={client.id} type="button"
                className="block w-full px-3 py-2 text-left text-sm hover:bg-muted" disabled={loading}
                onClick={() => setClientId(client.id)}>{client.fullName}</button>)
                : <p className="p-3 text-sm text-muted-foreground">No se encontraron clientes.</p>}
            </div>}
          </div> : <div className="flex items-center justify-between rounded-md border p-3">
            <div>
              <div className="text-xs text-muted-foreground">Cliente seleccionado</div>
              <div className="font-medium">{selectedClient?.fullName}</div>
            </div>
            <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={resetForm}>Cambiar cliente</Button>
          </div>}

          {clientId && <>
            <div className="space-y-2">
              <Label>Préstamos activos o en mora</Label>
              {loans.length === 0 && !loading && <p className="text-sm text-muted-foreground">No hay préstamos con saldo elegibles.</p>}
              {loans.map((loan) => {
                const isSelected = selected.includes(loan.id)
                return <label key={loan.id} className={cn(
                  'flex items-start gap-3 rounded-md border p-3 cursor-pointer transition-colors',
                  isSelected ? 'border-primary/60 bg-primary/5' : 'hover:bg-muted/40',
                )}>
                  <input type="checkbox" className="mt-1" checked={isSelected} onChange={() => toggle(loan.id)} disabled={loading} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{loan.loanNumber}</span>
                      <span className="text-xs text-muted-foreground">{loan.status === 'defaulted' ? 'En mora' : 'Activo'}</span>
                    </div>
                    <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
                      <div>
                        <span className="text-muted-foreground">Monto</span>
                        <div className="font-medium">{money(loan.loanAmount)}</div>
                      </div>
                      <div>
                        <span className="text-muted-foreground">Saldo pendiente</span>
                        <div className="font-medium">{money(loan.balance)}</div>
                      </div>
                      <div>
                        <span className="text-muted-foreground">Mora</span>
                        <div className="font-medium text-rose-500">{money(loan.excludedMora)}</div>
                      </div>
                    </div>
                  </div>
                </label>
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="unify-amount">Monto</Label>
                <Input id="unify-amount" type="number" min="0.01" step="0.01" placeholder="0.00"
                  value={amount} onChange={(e) => setAmount(e.target.value)} disabled={loading} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="unify-term">Número de cuotas</Label>
                <Input id="unify-term" type="number" min="1" max="120" step="1" placeholder="12"
                  value={term} onChange={(e) => setTerm(e.target.value)} disabled={loading} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="unify-rate">Interés mensual (%)</Label>
                <Input id="unify-rate" type="number" min="0" max="100" step="0.01" placeholder="5"
                  value={rate} onChange={(e) => setRate(e.target.value)} disabled={loading} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="unify-frequency">Frecuencia</Label>
                <select id="unify-frequency" className="w-full h-10 rounded-md border bg-background px-3"
                  value={frequency} onChange={(e) => setFrequency(e.target.value as 'mensual' | 'quincenal')} disabled={loading}>
                  <option value="mensual">Mensual</option>
                  <option value="quincenal">Quincenal</option>
                </select>
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="unify-first-date">Fecha de la primera cuota</Label>
                <Input id="unify-first-date" type="date" min={gtDateInputValue()} value={firstInstallmentDate}
                  onChange={(e) => setFirstInstallmentDate(e.target.value)} disabled={loading} />
                <p className="text-xs text-muted-foreground">La primera cuota se programará exactamente en esta fecha.</p>
              </div>
            </div>
          </>}
        </>}

        {step === 2 && <div className="space-y-4">
          <div className="rounded-lg border bg-card p-4 shadow-sm">
            <div className="space-y-2 text-sm text-muted-foreground">
              <div className="flex justify-between"><span>Monto</span><span className="font-medium text-foreground">{money(amountNum)}</span></div>
              <div className="flex justify-between"><span>Tasa</span><span className="font-medium text-foreground">{rateNum}%</span></div>
              <div className="flex justify-between"><span>Plazo</span><span className="font-medium text-foreground">{termNum} cuotas</span></div>
              <div className="flex justify-between"><span>Frecuencia</span><span className="font-medium text-foreground">{frequency === 'quincenal' ? 'Quincenal' : 'Mensual'}</span></div>
              <div className="flex justify-between"><span>Primera cuota</span><span className="font-medium text-foreground">{formatYMDGT(firstInstallmentDate)}</span></div>
              <div className="flex justify-between"><span>Última cuota</span><span className="font-medium text-foreground">{formatYMDGT(lastInstallmentDate)}</span></div>
              <div className="flex justify-between text-base font-semibold text-primary">
                <span>Cuota {frequency === 'quincenal' ? 'quincenal' : 'mensual'}</span>
                <span>{money(installment)}</span>
              </div>
            </div>
          </div>

          <div className="rounded-lg border p-3 space-y-2">
            <p className="text-sm font-medium">Préstamos que se unificarán</p>
            {selectedLoans.map((loan) => <div key={loan.id} className="space-y-1 border-t pt-2 first:border-t-0 first:pt-0">
              <div className="flex justify-between text-xs">
                <span className="font-medium">{loan.loanNumber}</span>
                <span>Monto {money(loan.loanAmount)}</span>
              </div>
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>Saldo pendiente {money(loan.balance)}</span>
                <span>Mora {money(loan.excludedMora)}</span>
              </div>
            </div>)}
          </div>

          <p className="text-xs text-muted-foreground">
            El préstamo nuevo quedará pendiente de activación, como uno creado normalmente. Los préstamos originales quedarán como unificados y conservarán su historial.
          </p>
        </div>}

        <DialogFooter>
          {step === 1 ? <>
            <Button variant="outline" onClick={() => { setOpen(false); resetForm() }} disabled={loading}>Cerrar</Button>
            <Button onClick={() => setStep(2)} disabled={!canReview || loading}>Ver resumen</Button>
          </> : <>
            <Button variant="outline" onClick={() => setStep(1)} disabled={loading}>Anterior</Button>
            <Button onClick={confirm} disabled={loading}>
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Unificar préstamos
            </Button>
          </>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
