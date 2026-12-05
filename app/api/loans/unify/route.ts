import { randomUUID } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient, createClient } from '@/lib/supabase/server'

const round2 = (value: number) => Math.round(value * 100) / 100

const parseYMD = (ymd: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd)
  if (!match) return new Date(ymd)
  const year = Number(match[1])
  const month = Number(match[2]) - 1
  const day = Number(match[3])
  return new Date(Date.UTC(year, month, day, 12, 0, 0))
}

const formatGTYMD = (date: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guatemala' }).format(date)

// Same date helpers used by POST /api/loans for normal loans.
const addMonths = (ymd: string, months: number) => {
  const date = parseYMD(ymd)
  date.setUTCMonth(date.getUTCMonth() + months)
  return formatGTYMD(date)
}

const addDays = (ymd: string, days: number) => {
  const date = parseYMD(ymd)
  date.setUTCDate(date.getUTCDate() + days)
  return formatGTYMD(date)
}

type SourceLoanRow = {
  id: string
  client_id: string
  loan_number: string
  status: string
  amount: number
}

type ScheduleRow = {
  loan_id: string
  principal: number | null
  interest: number | null
  admin_fees: number | null
  paid_amount: number | null
  mora: number | null
  waived_amount: number | null
}

async function authorizedActor() {
  const session = await createClient()
  const { data: { user } } = await session.auth.getUser()
  if (!user) return null
  const admin = createAdminClient()
  const { data: profile } = await admin
    .from('users')
    .select('id, role, full_name, email')
    .eq('auth_id', user.id)
    .maybeSingle()
  if (!profile || !['admin', 'asesor'].includes(profile.role)) return null
  return { admin, user, profile }
}

export async function GET(request: NextRequest) {
  const actor = await authorizedActor()
  if (!actor) return NextResponse.json({ error: 'No autorizado' }, { status: 403 })

  const loanId = request.nextUrl.searchParams.get('loanId')
  if (loanId) {
    if (!/^[0-9a-f-]{36}$/i.test(loanId)) return NextResponse.json({ error: 'Préstamo inválido' }, { status: 400 })
    const { data: target } = await actor.admin.from('loans').select('id, client_id').eq('id', loanId).maybeSingle()
    if (!target) return NextResponse.json({ error: 'Préstamo no encontrado' }, { status: 404 })
    const { data: client } = await actor.admin.from('clients').select('advisor_id').eq('id', target.client_id).single()
    if (actor.profile.role === 'asesor' && client?.advisor_id !== actor.profile.id) {
      return NextResponse.json({ error: 'Préstamo no disponible' }, { status: 404 })
    }

    let { data: event } = await actor.admin.from('loan_unifications')
      .select('id, new_loan_id, amount, excluded_mora, created_at')
      .eq('new_loan_id', loanId).maybeSingle()
    if (!event) {
      const { data: source } = await actor.admin.from('loan_unification_sources')
        .select('unification_id').eq('source_loan_id', loanId).maybeSingle()
      if (source) {
        const lookup = await actor.admin.from('loan_unifications')
          .select('id, new_loan_id, amount, excluded_mora, created_at')
          .eq('id', source.unification_id).maybeSingle()
        event = lookup.data
      }
    }
    if (!event) return NextResponse.json({ unification: null }, { headers: { 'Cache-Control': 'no-store' } })

    const { data: sourceRows } = await actor.admin.from('loan_unification_sources')
      .select('source_loan_id, balance_without_mora, excluded_mora').eq('unification_id', event.id)
    const sourceIds = (sourceRows || []).map((row) => row.source_loan_id)
    const [{ data: sourceLoans }, { data: newLoan }] = await Promise.all([
      actor.admin.from('loans').select('id, loan_number, amount').in('id', sourceIds),
      actor.admin.from('loans').select('loan_number').eq('id', event.new_loan_id).single(),
    ])
    return NextResponse.json({ unification: {
      newLoanId: event.new_loan_id,
      newLoanNumber: newLoan?.loan_number,
      amount: Number(event.amount),
      excludedMora: Number(event.excluded_mora),
      createdAt: event.created_at,
      sources: (sourceRows || []).map((row) => {
        const sourceLoan = sourceLoans?.find((loan) => loan.id === row.source_loan_id)
        return {
          id: row.source_loan_id,
          loanNumber: sourceLoan?.loan_number || row.source_loan_id,
          loanAmount: Number(sourceLoan?.amount || 0),
          balance: Number(row.balance_without_mora),
          excludedMora: Number(row.excluded_mora),
        }
      }),
    } }, { headers: { 'Cache-Control': 'no-store' } })
  }

  const clientId = request.nextUrl.searchParams.get('clientId')
  if (!clientId || !/^[0-9a-f-]{36}$/i.test(clientId)) {
    return NextResponse.json({ error: 'Cliente inválido' }, { status: 400 })
  }
  const { data: client } = await actor.admin.from('clients').select('id, advisor_id').eq('id', clientId).maybeSingle()
  if (!client || (actor.profile.role === 'asesor' && client.advisor_id !== actor.profile.id)) {
    return NextResponse.json({ error: 'Cliente no disponible' }, { status: 404 })
  }

  const { data: loans, error } = await actor.admin.from('loans')
    .select('id, loan_number, status, amount, payment_schedule(principal, interest, admin_fees, paid_amount, mora, waived_amount)')
    .eq('client_id', clientId).in('status', ['active', 'defaulted']).order('created_at', { ascending: false })
  if (error) return NextResponse.json({ error: 'No se pudieron consultar los préstamos' }, { status: 500 })

  const available = (loans || []).map((loan) => {
    const schedules = Array.isArray(loan.payment_schedule) ? loan.payment_schedule : []
    const balance = schedules.reduce((sum, row) => sum + Math.max(0,
      Number(row.principal || 0) + Number(row.interest || 0) + Number(row.admin_fees || 0)
      - Math.max(0, Number(row.waived_amount || 0) - Number(row.mora || 0))
      - Math.max(0, Number(row.paid_amount || 0) - Math.max(0, Number(row.mora || 0) - Number(row.waived_amount || 0)))), 0)
    const excludedMora = schedules.reduce((sum, row) => sum + Math.max(0,
      Number(row.mora || 0) - Number(row.waived_amount || 0) - Number(row.paid_amount || 0)), 0)
    return {
      id: loan.id,
      loanNumber: loan.loan_number,
      status: loan.status,
      loanAmount: Number(loan.amount),
      balance: round2(balance),
      excludedMora: round2(excludedMora),
    }
  }).filter((loan) => loan.balance > 0)

  return NextResponse.json({ loans: available }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(request: NextRequest) {
  const actor = await authorizedActor()
  if (!actor) return NextResponse.json({ error: 'No autorizado' }, { status: 403 })

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Solicitud inválida' }, { status: 400 })
  }

  const ids = body.sourceIds
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > 20 ||
    ids.some((id) => typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) ||
    new Set(ids).size !== ids.length) {
    return NextResponse.json({ error: 'Seleccione al menos dos préstamos distintos' }, { status: 400 })
  }
  const sourceIds = ids as string[]

  const amount = Number(body.amount)
  const term = Number(body.term)
  const interestRate = Number(body.interestRate)
  const frequency = String(body.frequency)
  const startDate = body.startDate

  if (!Number.isFinite(amount) || amount <= 0 || amount > 9_999_999_999.99 ||
    !Number.isInteger(term) || term < 1 || term > 120 ||
    !Number.isFinite(interestRate) || interestRate < 0 || interestRate > 100 ||
    !['mensual', 'quincenal'].includes(frequency) ||
    typeof startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    return NextResponse.json({ error: 'Monto, plazo, tasa, frecuencia o fecha inválidos' }, { status: 400 })
  }

  const parsedStartDate = parseYMD(startDate)
  if (Number.isNaN(parsedStartDate.getTime()) || formatGTYMD(parsedStartDate) !== startDate) {
    return NextResponse.json({ error: 'La fecha de la primera cuota no es válida' }, { status: 400 })
  }

  const normalizedAmount = round2(amount)
  if (normalizedAmount <= 0) {
    return NextResponse.json({ error: 'El monto debe ser mayor a cero' }, { status: 400 })
  }
  const normalizedFrequency = frequency as 'mensual' | 'quincenal'

  const { data: sourceData, error: sourceError } = await actor.admin.from('loans')
    .select('id, client_id, loan_number, status, amount')
    .in('id', sourceIds)
  if (sourceError) {
    console.error('Error querying source loans for unification:', sourceError)
    return NextResponse.json({ error: 'No se pudieron consultar los préstamos' }, { status: 500 })
  }
  const sourceLoans = (sourceData || []) as SourceLoanRow[]
  if (sourceLoans.length !== sourceIds.length) {
    return NextResponse.json({ error: 'Uno o más préstamos no existen' }, { status: 400 })
  }

  const clientId = sourceLoans[0].client_id
  if (sourceLoans.some((loan) => loan.client_id !== clientId)) {
    return NextResponse.json({ error: 'Los préstamos deben pertenecer al mismo cliente' }, { status: 400 })
  }
  const invalidStatus = sourceLoans.find((loan) => !['active', 'defaulted'].includes(loan.status))
  if (invalidStatus) {
    return NextResponse.json({ error: `El préstamo ${invalidStatus.loan_number} ya no está activo o en mora` }, { status: 400 })
  }
  if (actor.profile.role === 'asesor') {
    const { data: client } = await actor.admin.from('clients').select('advisor_id').eq('id', clientId).maybeSingle()
    if (!client || client.advisor_id !== actor.profile.id) {
      return NextResponse.json({ error: 'El cliente no pertenece al asesor' }, { status: 404 })
    }
  }

  const { data: pendingPayments, error: pendingError } = await actor.admin.from('payments')
    .select('loan_id')
    .in('loan_id', sourceIds)
    .in('confirmation_status', ['pendiente', 'pending_confirmation'])
  if (pendingError) {
    console.error('Error querying pending payments for unification:', pendingError)
    return NextResponse.json({ error: 'No se pudieron validar los pagos de los préstamos' }, { status: 500 })
  }
  if (pendingPayments && pendingPayments.length > 0) {
    const loan = sourceLoans.find((item) => item.id === pendingPayments[0].loan_id)
    return NextResponse.json({ error: `El préstamo ${loan?.loan_number || ''} tiene pagos pendientes de revisión` }, { status: 400 })
  }

  const { data: alreadyUnified, error: alreadyUnifiedError } = await actor.admin.from('loan_unification_sources')
    .select('source_loan_id')
    .in('source_loan_id', sourceIds)
  if (alreadyUnifiedError) {
    console.error('Error checking previous unifications:', alreadyUnifiedError)
    return NextResponse.json({ error: 'No se pudo validar si los préstamos ya fueron unificados' }, { status: 500 })
  }
  if (alreadyUnified && alreadyUnified.length > 0) {
    const loan = sourceLoans.find((item) => item.id === alreadyUnified[0].source_loan_id)
    return NextResponse.json({ error: `El préstamo ${loan?.loan_number || ''} ya fue unificado` }, { status: 400 })
  }

  const { data: scheduleData, error: scheduleQueryError } = await actor.admin.from('payment_schedule')
    .select('loan_id, principal, interest, admin_fees, paid_amount, mora, waived_amount')
    .in('loan_id', sourceIds)
  if (scheduleQueryError) {
    console.error('Error querying schedules for unification:', scheduleQueryError)
    return NextResponse.json({ error: 'No se pudieron consultar las cuotas de los préstamos' }, { status: 500 })
  }

  const schedulesByLoan = new Map<string, ScheduleRow[]>()
  for (const row of (scheduleData || []) as ScheduleRow[]) {
    const key = String(row.loan_id)
    const rows = schedulesByLoan.get(key) || []
    rows.push(row)
    schedulesByLoan.set(key, rows)
  }

  const sourceDetails = sourceLoans.map((loan) => {
    const rows = schedulesByLoan.get(loan.id) || []
    const balance = rows.reduce((sum, row) => sum + Math.max(0,
      Number(row.principal || 0) + Number(row.interest || 0) + Number(row.admin_fees || 0)
      - Math.max(0, Number(row.waived_amount || 0) - Number(row.mora || 0))
      - Math.max(0, Number(row.paid_amount || 0) - Math.max(0, Number(row.mora || 0) - Number(row.waived_amount || 0)))), 0)
    const excludedMora = rows.reduce((sum, row) => sum + Math.max(0,
      Number(row.mora || 0) - Number(row.waived_amount || 0) - Number(row.paid_amount || 0)), 0)
    return {
      id: loan.id,
      loanNumber: loan.loan_number,
      loanAmount: Number(loan.amount),
      status: loan.status,
      balance: round2(balance),
      excludedMora: round2(excludedMora),
    }
  })

  const withoutBalance = sourceDetails.find((loan) => loan.balance <= 0)
  if (withoutBalance) {
    return NextResponse.json({ error: `El préstamo ${withoutBalance.loanNumber} no tiene saldo pendiente sin mora` }, { status: 400 })
  }
  const totalMora = round2(sourceDetails.reduce((sum, loan) => sum + loan.excludedMora, 0))

  // Same installment math used by POST /api/loans.
  const capitalPerInstallment = round2(normalizedAmount / term)
  const interestPerMonth = round2(normalizedAmount * (interestRate / 100))
  const interestPerInstallment = normalizedFrequency === 'quincenal'
    ? round2(interestPerMonth / 2)
    : interestPerMonth
  const monthlyPayment = round2(
    normalizedFrequency === 'quincenal'
      ? normalizedAmount / term + (normalizedAmount * (interestRate / 100)) / 2 + 20
      : normalizedAmount / term + normalizedAmount * (interestRate / 100) + 20,
  )
  if (!Number.isFinite(monthlyPayment) || monthlyPayment <= 0 || monthlyPayment > 9_999_999_999.99) {
    return NextResponse.json({ error: 'El monto y la tasa generan una cuota fuera de rango' }, { status: 400 })
  }

  // In unification the entered date is the first installment date, so the
  // schedule starts at offset 0 instead of one month / 15 days.
  const endDate = normalizedFrequency === 'quincenal'
    ? addDays(startDate, (term - 1) * 15)
    : addMonths(startDate, term - 1)

  let newLoanId = ''
  let loanNumber = ''
  let newLoanCreated = false
  let lastLoanError: { code?: string; message?: string } | null = null

  for (let attempt = 0; attempt < 3; attempt++) {
    newLoanId = randomUUID()
    loanNumber = `UNI-${newLoanId.replace(/-/g, '').slice(0, 12).toUpperCase()}`
    const { error: loanError } = await actor.admin.from('loans').insert([{
      id: newLoanId,
      client_id: clientId,
      loan_number: loanNumber,
      payment_frequency: normalizedFrequency,
      amount: normalizedAmount,
      interest_rate: interestRate,
      term_months: term,
      start_date: startDate,
      end_date: endDate,
      monthly_payment: monthlyPayment,
      status: 'pending',
    }])
    if (!loanError) {
      newLoanCreated = true
      break
    }
    lastLoanError = loanError
    if (loanError.code !== '23505') {
      console.error('Error creating unified loan:', loanError)
      return NextResponse.json({ error: 'No se pudo crear el préstamo unificado' }, { status: 500 })
    }
  }

  if (!newLoanCreated) {
    console.error('Error creating unified loan after retries:', lastLoanError)
    return NextResponse.json({ error: 'No se pudo generar el número del préstamo unificado' }, { status: 409 })
  }

  const scheduleEntries = Array.from({ length: term }, (_, index) => ({
    loan_id: newLoanId,
    payment_number: index + 1,
    due_date: normalizedFrequency === 'quincenal'
      ? addDays(startDate, index * 15)
      : addMonths(startDate, index),
    amount: round2(capitalPerInstallment + interestPerInstallment + 20),
    principal: capitalPerInstallment,
    interest: interestPerInstallment,
    admin_fees: 20,
    status: 'pending',
  }))

  const cleanupLoan = async () => {
    await actor.admin.from('payment_schedule').delete().eq('loan_id', newLoanId)
    await actor.admin.from('loans').delete().eq('id', newLoanId)
  }

  const { error: scheduleInsertError } = await actor.admin.from('payment_schedule').insert(scheduleEntries)
  if (scheduleInsertError) {
    console.error('Error creating unified payment schedule:', scheduleInsertError)
    await cleanupLoan()
    return NextResponse.json({ error: 'No se pudo crear el plan de pagos del préstamo unificado' }, { status: 500 })
  }

  const { data: unification, error: auditError } = await actor.admin.from('loan_unifications').insert([{
    new_loan_id: newLoanId,
    client_id: clientId,
    actor_user_id: actor.profile.id,
    amount: normalizedAmount,
    excluded_mora: totalMora,
  }]).select('id').single()

  if (auditError || !unification) {
    console.error('Error creating unification audit:', auditError)
    await cleanupLoan()
    return NextResponse.json({ error: 'No se pudo registrar la unificación' }, { status: 500 })
  }

  const { error: sourcesInsertError } = await actor.admin.from('loan_unification_sources').insert(
    sourceDetails.map((source) => ({
      source_loan_id: source.id,
      unification_id: unification.id,
      balance_without_mora: source.balance,
      excluded_mora: source.excludedMora,
    })),
  )

  if (sourcesInsertError) {
    console.error('Error creating unification sources:', sourcesInsertError)
    await actor.admin.from('loan_unifications').delete().eq('id', unification.id)
    await cleanupLoan()
    const alreadyUsed = sourcesInsertError.code === '23505'
    return NextResponse.json({
      error: alreadyUsed ? 'Uno de los préstamos ya fue unificado' : 'No se pudieron registrar los préstamos de origen',
    }, { status: alreadyUsed ? 400 : 500 })
  }

  const { data: updatedLoans, error: updateError } = await actor.admin.from('loans')
    .update({ status: 'unified', updated_at: new Date().toISOString() })
    .in('id', sourceIds)
    .in('status', ['active', 'defaulted'])
    .select('id')

  if (updateError || (updatedLoans?.length ?? 0) !== sourceIds.length) {
    console.error('Error marking source loans as unified:', updateError)
    for (const updated of updatedLoans || []) {
      const original = sourceLoans.find((loan) => loan.id === updated.id)
      if (original) {
        await actor.admin.from('loans')
          .update({ status: original.status, updated_at: new Date().toISOString() })
          .eq('id', original.id)
      }
    }
    await actor.admin.from('loan_unification_sources').delete().eq('unification_id', unification.id)
    await actor.admin.from('loan_unifications').delete().eq('id', unification.id)
    await cleanupLoan()
    return NextResponse.json({ error: 'Alguno de los préstamos cambió de estado. Intente de nuevo.' }, { status: 409 })
  }

  try {
    await actor.admin.from('logs').insert({
      actor_user_id: actor.profile.id,
      action_type: 'CREATE',
      entity_name: 'loan_unifications',
      entity_id: unification.id,
      action_at: new Date().toISOString(),
      details: {
        message: 'Préstamos unificados',
        actor_name: actor.profile.full_name,
        actor_email: actor.profile.email,
        new_loan_id: newLoanId,
        new_loan_number: loanNumber,
        client_id: clientId,
        amount: normalizedAmount,
        excluded_mora: totalMora,
        sources: sourceDetails.map((source) => ({
          id: source.id,
          loanNumber: source.loanNumber,
          balance: source.balance,
          excludedMora: source.excludedMora,
        })),
      },
    })
  } catch (logError) {
    console.error('Error logging loan unification:', logError)
  }

  return NextResponse.json({
    id: newLoanId,
    loanNumber,
    amount: normalizedAmount,
    excludedMora: totalMora,
    clientId,
    sources: sourceDetails,
  }, { status: 201, headers: { 'Cache-Control': 'no-store' } })
}
