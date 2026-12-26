import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase'
import { logEvent, type AgentId } from '@/lib/agents/runtime'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Torre de control (/admin/torre y /admin/torre/estado).
//   GET  → agentes, actividad, decisiones, incidencias, ajustes y cifras de hoy
//   POST → { action, ... } ver abajo
// Auth: x-admin-password (como el resto del panel). Las tablas tienen RLS
// sin políticas: solo este servidor (service_role) las lee y escribe.

const auth = (req: NextRequest) => !!process.env.ADMIN_PASSWORD && req.headers.get('x-admin-password') === process.env.ADMIN_PASSWORD

function madridDayStartIso() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' })
  // Medianoche de Madrid: probamos +01:00 (invierno) y +02:00 (verano)
  for (const off of ['+01:00', '+02:00']) {
    const d = new Date(`${today}T00:00:00${off}`)
    if (d.toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' }) === today &&
        new Date(d.getTime() - 1).toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' }) !== today) return d.toISOString()
  }
  return new Date(`${today}T00:00:00+01:00`).toISOString()
}

function monthStartIso() {
  const [y, m] = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' }).split('-')
  return new Date(`${y}-${m}-01T00:00:00+01:00`).toISOString()
}

export async function GET(req: NextRequest) {
  if (!auth(req)) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const db = createAdminClient() as any
  const dayStart = madridDayStartIso()

  const [agents, events, decisions, incidents, settings, costsToday, costsMonth, waToday, emailsToday, providersToday] = await Promise.all([
    db.from('agents').select('*').order('floor').order('position'),
    db.from('agent_events').select('id, agent_id, at, level, text').order('at', { ascending: false }).limit(60),
    db.from('decisions').select('*').eq('status', 'pending').order('created_at', { ascending: false }).limit(30),
    db.from('agent_incidents').select('*').order('at', { ascending: false }).limit(20),
    db.from('torre_settings').select('*').eq('id', 1).maybeSingle(),
    db.from('agent_costs').select('amount_eur').gte('at', dayStart),
    db.from('agent_costs').select('amount_eur').gte('at', monthStartIso()),
    db.from('whatsapp_messages').select('id', { count: 'exact', head: true }).eq('direction', 'outbound').gte('created_at', dayStart),
    db.from('providers').select('id', { count: 'exact', head: true }).gte('outreach_at', dayStart),
    db.from('providers').select('id', { count: 'exact', head: true }).gte('created_at', dayStart),
  ])

  if (agents.error) return NextResponse.json({ error: `Torre sin migrar: ${agents.error.message}` }, { status: 500 })

  const sum = (r: any) => (r.data || []).reduce((s: number, x: any) => s + Number(x.amount_eur || 0), 0)

  return NextResponse.json({
    agents: agents.data || [],
    events: events.data || [],
    decisions: decisions.data || [],
    incidents: incidents.data || [],
    settings: settings.data || { paused_all: false, monthly_cost_cap_eur: 50 },
    today: {
      cost_eur: sum(costsToday),
      month_cost_eur: sum(costsMonth),
      // Mensajes: WhatsApp salientes + emails de captación de hoy
      messages: (waToday.count || 0) + (emailsToday.count || 0),
      // Aún no hay agente de llamadas (Llamar está pendiente de construir)
      calls: null,
      new_providers: providersToday.count || 0,
    },
    warnings: [
      ...(process.env.FIESTAGO_TEST_MODE === 'true' && process.env.CONTEXT === 'production'
        ? ['FIESTAGO_TEST_MODE=true en producción: no puede quedarse así cuando se cobre de verdad.'] : []),
    ],
  })
}

const AGENT_IDS: AgentId[] = ['cerebro', 'mantenimiento', 'rastrear', 'filtrar', 'redactar', 'llamar', 'seguir',
  'contenido', 'atender', 'proponer', 'reactivar', 'cobro', 'factura', 'evidencia', 'whatsapp']

const cleanList = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.map(x => String(x).trim()).filter(Boolean).slice(0, 30).map(x => x.slice(0, 300)) : null

export async function POST(req: NextRequest) {
  if (!auth(req)) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const db = createAdminClient() as any
  const b = await req.json().catch(() => ({}))
  const now = new Date().toISOString()
  const id = b.id as AgentId

  if (b.action !== 'pause_all' && b.action !== 'resume_all' && b.action !== 'set_cap' &&
      b.action !== 'decide' && b.action !== 'incident' && !AGENT_IDS.includes(id)) {
    return NextResponse.json({ error: 'Agente desconocido' }, { status: 400 })
  }

  switch (b.action) {
    case 'pause_all':
    case 'resume_all': {
      const paused = b.action === 'pause_all'
      const { error } = await db.from('torre_settings').update({
        paused_all: paused, paused_reason: paused ? 'Pausado a mano desde la torre' : null, updated_at: now,
      }).eq('id', 1)
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      await logEvent(null, paused ? '⏸ Torre pausada entera desde el panel' : '▶ Torre reanudada desde el panel', 'warn')
      return NextResponse.json({ ok: true })
    }
    case 'set_cap': {
      const cap = Number(b.monthly_cost_cap_eur)
      if (!Number.isFinite(cap) || cap < 0 || cap > 10000) return NextResponse.json({ error: 'Tope no válido' }, { status: 400 })
      await db.from('torre_settings').update({ monthly_cost_cap_eur: cap, updated_at: now }).eq('id', 1)
      await logEvent(null, `Tope de coste mensual: ${cap} €`)
      return NextResponse.json({ ok: true })
    }
    case 'pause':
    case 'resume': {
      const paused = b.action === 'pause'
      const { data: cur } = await db.from('agents').select('status').eq('id', id).maybeSingle()
      // Si está trabajando, terminará la tarea en curso; no se corta a medias
      const status = paused ? (cur?.status === 'working' ? 'working' : 'paused') : (cur?.status === 'paused' ? 'idle' : cur?.status)
      await db.from('agents').update({ paused, status, updated_at: now }).eq('id', id)
      await logEvent(id, paused ? 'Pausado desde el panel' : 'Reanudado desde el panel', 'warn')
      return NextResponse.json({ ok: true })
    }
    case 'enable': {
      const { data: a } = await db.from('agents').select('missing, build_status').eq('id', id).maybeSingle()
      if (!a) return NextResponse.json({ error: 'Agente no encontrado' }, { status: 404 })
      if ((a.missing || []).length) return NextResponse.json({ error: 'No se puede activar: le falta algo (ver «Le falta»)' }, { status: 409 })
      if (a.build_status === 'pendiente') return NextResponse.json({ error: 'No se puede activar: está pendiente de construir' }, { status: 409 })
      if (b.confirm !== true) return NextResponse.json({ error: 'Falta la confirmación' }, { status: 400 })
      await db.from('agents').update({ enabled: true, updated_at: now }).eq('id', id)
      await logEvent(id, '✅ Activado desde el panel', 'warn')
      return NextResponse.json({ ok: true })
    }
    case 'disable': {
      await db.from('agents').update({ enabled: false, updated_at: now }).eq('id', id)
      await logEvent(id, '⛔ Desactivado desde el panel', 'warn')
      return NextResponse.json({ ok: true })
    }
    case 'update_checklist': {
      const patch: Record<string, unknown> = { updated_at: now }
      for (const k of ['missing', 'done', 'tested'] as const) {
        const l = cleanList(b[k]); if (l) patch[k] = l
      }
      if (['pendiente', 'construido', 'funcionando'].includes(b.build_status)) patch.build_status = b.build_status
      // Un agente con algo pendiente no puede quedar activado
      if (Array.isArray(patch.missing) && (patch.missing as string[]).length) patch.enabled = false
      if (patch.build_status === 'pendiente') patch.enabled = false
      const { error } = await db.from('agents').update(patch).eq('id', id)
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      await logEvent(id, 'Checklist actualizada desde el panel')
      return NextResponse.json({ ok: true })
    }
    case 'decide': {
      if (!['approved', 'rejected'].includes(b.status) || typeof b.decision_id !== 'string') {
        return NextResponse.json({ error: 'Decisión no válida' }, { status: 400 })
      }
      const { data, error } = await db.from('decisions').update({ status: b.status, decided_at: now })
        .eq('id', b.decision_id).eq('status', 'pending').select('title, proposed_by').maybeSingle()
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      if (!data) return NextResponse.json({ error: 'Ya estaba decidida' }, { status: 409 })
      await logEvent(data.proposed_by, `${b.status === 'approved' ? '👍 Aprobada' : '👎 Rechazada'}: ${data.title}`)
      return NextResponse.json({ ok: true })
    }
    case 'incident': {
      if (!['fixed', 'ignored', 'open'].includes(b.status) || typeof b.incident_id !== 'string') {
        return NextResponse.json({ error: 'Incidencia no válida' }, { status: 400 })
      }
      await db.from('agent_incidents').update({ status: b.status }).eq('id', b.incident_id)
      return NextResponse.json({ ok: true })
    }
  }
  return NextResponse.json({ error: 'Acción desconocida' }, { status: 400 })
}
