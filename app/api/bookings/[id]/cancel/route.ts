import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase'
import { requireClientAuth } from '@/lib/auth'
import { calcRefund, type CancellationPolicy } from '@/lib/constants'
import { emailClientBookingCancelled, sendEmail } from '@/lib/resend'
import { formatEuro } from '@/lib/pricing'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// El cliente cancela su reserva él mismo (simulación 15: la Reserva sin riesgo
// pesaba mucho en la decisión). Durante los 7 días siguientes a pagar la señal
// (si faltan 30 días o más) se le devuelve todo lo pagado; después, lo que
// diga la política de cancelación del servicio (lib/constants.ts → calcRefund).
//   GET  → cuánto se le devolvería si cancela ahora (para enseñarlo antes)
//   POST → body { reason? } cancela la reserva

async function load(id: string) {
  const supabase = createAdminClient()
  const { data: b } = await supabase.from('bookings')
    .select('*, providers(id, name, email, phone)').eq('id', id).maybeSingle()
  if (!b) return null
  const { data: svc } = b.service_id
    ? await supabase.from('provider_services').select('cancellation_policy').eq('id', b.service_id).maybeSingle()
    : { data: null }
  const paid = (b.first_payment_status === 'paid' ? Number(b.first_payment_amount) || 0 : 0)
    + (b.second_payment_status === 'paid' ? Number(b.second_payment_amount) || 0 : 0)
  const refund = calcRefund({
    policy: (svc?.cancellation_policy || 'moderate') as CancellationPolicy,
    eventDate: b.event_date, totalAmount: paid,
    firstPaidAt: b.first_payment_status === 'paid' ? b.first_payment_paid_at : null,
  })
  return { supabase, b, paid, refund }
}

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  const x = await load(params.id)
  if (!x) return NextResponse.json({ error: 'Reserva no encontrada' }, { status: 404 })
  const auth = await requireClientAuth(req, x.b.client_email)
  if (!auth.ok) return auth.response
  return NextResponse.json({ paid: x.paid, refund: x.refund })
}

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const x = await load(params.id)
  if (!x) return NextResponse.json({ error: 'Reserva no encontrada' }, { status: 404 })
  const auth = await requireClientAuth(req, x.b.client_email)
  if (!auth.ok) return auth.response
  const { supabase, b, refund } = x
  if (['cancelled', 'completed'].includes(b.status)) return NextResponse.json({ error: 'Esta reserva ya no se puede cancelar' }, { status: 400 })
  if (b.event_date && new Date(`${b.event_date}T23:59:59`) < new Date()) return NextResponse.json({ error: 'El evento ya ha pasado' }, { status: 400 })

  const body = await req.json().catch(() => ({}))
  const reason = String(body.reason || '').trim().slice(0, 500) || 'Cancelada por el cliente'
  const { data, error } = await supabase.from('bookings').update({
    status: 'cancelled', cancelled_at: new Date().toISOString(), cancel_reason: `Cliente: ${reason}`,
    refund_percent: refund.percent, refund_amount: refund.amount,
  }).eq('id', b.id).neq('status', 'cancelled').select().maybeSingle()
  if (error || !data) return NextResponse.json({ error: 'No se ha podido cancelar' }, { status: 500 })

  if (b.event_date) {
    await supabase.from('service_availability').delete().eq('blocked_date', b.event_date).like('reason', 'Reservado por%').then(() => {}, () => {})
  }
  const prov: any = Array.isArray(b.providers) ? b.providers[0] : b.providers
  await Promise.all([
    emailClientBookingCancelled(data, prov || {}, 'client', reason, refund).catch(() => {}),
    prov?.email ? sendEmail({ to: prov.email, subject: `Reserva cancelada por el cliente · FiestaGo`,
      text: `Hola ${prov.name},\n\n${b.client_name} ha cancelado su reserva del ${b.event_date || '(sin fecha)'}.\nMotivo: ${reason}\nDevolución al cliente: ${formatEuro(refund.amount)} (${refund.rule}).\n\nLa fecha vuelve a quedar libre en tu calendario.\n\nFiestaGo` }).catch(() => {}) : Promise.resolve(),
    sendEmail({ to: process.env.ADMIN_EMAIL || 'contacto@fiestago.es', subject: `Cancelación del cliente: devolver ${formatEuro(refund.amount)}`,
      text: `${b.client_name} (${b.client_email}) ha cancelado la reserva ${b.id} con ${prov?.name || '—'}.\nDevolución: ${formatEuro(refund.amount)} de ${formatEuro(x.paid)} pagados (${refund.rule}).\nMotivo: ${reason}\n\nTramitar la devolución (máximo 5 días hábiles).` }).catch(() => {}),
  ])
  return NextResponse.json({ ok: true, refund })
}
