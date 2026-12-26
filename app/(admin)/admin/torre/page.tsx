'use client'

import { useRef, useState } from 'react'
import Link from 'next/link'
import toast, { Toaster } from 'react-hot-toast'
import Building3D from './Building3D'
import AdminGate from './AdminGate'
import { FLOORS, WINDOW_COLORS, ago, buildLabel, torrePost, useTorre, windowState, type Agent } from './useTorre'

const eur = (n: number) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`

export default function TorrePage() {
  const { data, error, authed, live, reload, setAuthed } = useTorre()
  const [selected, setSelected] = useState<number | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const panels = useRef<Record<number, HTMLElement | null>>({})

  if (authed === false) return <AdminGate onLogin={() => { setAuthed(null); reload() }} />
  if (!data) {
    return (
      <div className="min-h-screen bg-[#080B12] p-6 text-white/60">
        {error ? <p className="text-red-400">No se pudo cargar la torre: {error}</p> : 'Cargando la torre…'}
      </div>
    )
  }

  const act = async (key: string, body: Record<string, unknown>, ok?: string) => {
    setBusy(key)
    try {
      await torrePost(body)
      if (ok) toast.success(ok)
      await reload()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(null)
    }
  }

  const selectFloor = (f: number | null) => {
    setSelected(f)
    if (f !== null) panels.current[f]?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
  }

  const s = data.settings
  const counts = {
    on: data.agents.filter(a => a.build_status !== 'pendiente' && a.enabled).length,
    built: data.agents.filter(a => a.build_status !== 'pendiente' && !a.enabled).length,
    pending: data.agents.filter(a => a.build_status === 'pendiente').length,
  }
  const agentName = (id: string | null) => data.agents.find(a => a.id === id)?.name || (id ? id : 'Torre')

  return (
    <div className="min-h-screen bg-[#080B12] text-white">
      <Toaster position="top-center" />

      {/* ── Cabecera ─────────────────────────────────────────────── */}
      <header className="z-20 border-b sm:sticky sm:top-0 border-white/10 bg-[#080B12]/95 px-4 py-3 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-3">
          <Link href="/admin" className="text-sm text-white/50 hover:text-white">← Panel</Link>
          <h1 className="font-mono text-sm uppercase tracking-widest text-[#06B6D4]">Torre de control</h1>
          <span className={`inline-flex items-center gap-1.5 text-[11px] ${live ? 'text-emerald-300' : 'text-white/40'}`}>
            <span className={`h-2 w-2 rounded-full ${live ? 'bg-emerald-400' : 'bg-white/30'}`} />{live ? 'En vivo' : 'Conectando…'}
          </span>
          <Link href="/admin/torre/estado" className="ml-auto text-sm text-white/60 underline-offset-2 hover:text-white hover:underline">Estado por agente</Link>
          <button
            disabled={busy === 'all'}
            onClick={() => {
              if (s.paused_all) return act('all', { action: 'resume_all' }, 'Torre reanudada')
              if (confirm('¿Pausar TODOS los agentes? Ninguno empezará nada nuevo hasta que reanudes.')) act('all', { action: 'pause_all' }, 'Torre pausada')
            }}
            className={`rounded-lg px-4 py-2 text-sm font-bold ${s.paused_all ? 'bg-emerald-500 text-black hover:bg-emerald-400' : 'bg-red-600 hover:bg-red-500'} disabled:opacity-50`}>
            {s.paused_all ? '▶ Reanudar todo' : '⏸ Pausar todo'}
          </button>
        </div>
        <div className="mx-auto mt-3 grid max-w-7xl grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="Coste de hoy" value={eur(data.today.cost_eur)} sub={`Mes: ${eur(data.today.month_cost_eur)} de ${eur(Number(s.monthly_cost_cap_eur))}`} />
          <Stat label="Mensajes enviados" value={String(data.today.messages)} sub="WhatsApp + emails de captación" />
          <Stat label="Llamadas" value={data.today.calls === null ? '—' : String(data.today.calls)} sub={data.today.calls === null ? 'Sin agente de llamadas aún' : 'hoy'} />
          <Stat label="Proveedores nuevos" value={String(data.today.new_providers)} sub="hoy" />
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 pb-16">
        {/* ── Avisos y resumen ──────────────────────────────────── */}
        {s.paused_all && (
          <div className="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-200">
            ⏸ Torre pausada{s.paused_reason ? `: ${s.paused_reason}` : ''}. Ningún agente empieza trabajo nuevo.
          </div>
        )}
        {data.warnings.map(w => (
          <div key={w} className="mt-4 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">⚠️ {w}</div>
        ))}
        <p className="mt-4 text-center text-sm text-white/80">
          <b className="text-emerald-300">{counts.on}</b> agentes funcionando · <b className="text-amber-300">{counts.built}</b> construidos sin activar · <b className="text-white/60">{counts.pending}</b> pendientes
        </p>

        <div className="mt-2 grid gap-6 lg:grid-cols-[1fr_340px]">
          <div>
            {/* ── Edificio ─────────────────────────────────────── */}
            <section className="rounded-2xl border border-white/10 bg-[#0D1220] p-4" aria-label="Edificio de agentes">
              <Building3D agents={data.agents} pausedAll={s.paused_all} selected={selected} onSelect={selectFloor} />
            </section>

            {/* ── Paneles por planta (de arriba abajo, como el edificio) ── */}
            {[...FLOORS].reverse().map(f => (
              <section key={f.floor} ref={el => { panels.current[f.floor] = el }}
                className={`mt-6 scroll-mt-4 sm:scroll-mt-40 rounded-2xl border p-4 transition-colors ${selected === f.floor ? 'border-white/50 bg-white/[.04]' : 'border-white/10'}`}>
                <h2 className="mb-3 flex items-center gap-2 text-base font-bold">
                  <span className="inline-block h-3 w-3 rounded-sm" style={{ background: f.color }} />
                  Planta {f.floor} · {f.name}
                </h2>
                <div className="grid gap-3 sm:grid-cols-2">
                  {data.agents.filter(a => a.floor === f.floor).map(a => (
                    <AgentCard key={a.id} a={a} color={f.color} pausedAll={s.paused_all} busy={busy} act={act} />
                  ))}
                </div>
              </section>
            ))}
          </div>

          {/* ── Barra lateral ─────────────────────────────────── */}
          <aside className="space-y-6 lg:sticky lg:top-40 lg:max-h-[calc(100vh-11rem)] lg:overflow-y-auto">
            <section className="rounded-2xl border border-white/10 bg-[#0D1220] p-4">
              <h3 className="mb-2 text-sm font-bold">🧠 Decisiones pendientes</h3>
              {data.decisions.length === 0 && <p className="text-xs text-white/40">Nada pendiente de aprobar.</p>}
              <ul className="space-y-3">
                {data.decisions.map(d => (
                  <li key={d.id} className="rounded-lg bg-white/5 p-3 text-sm">
                    <div className="font-semibold">{d.title}</div>
                    {d.detail && <p className="mt-1 whitespace-pre-line text-xs text-white/60">{d.detail}</p>}
                    <div className="mt-1 text-[11px] text-white/40">
                      {agentName(d.proposed_by)} · {ago(d.created_at)}{d.cost_eur != null ? ` · coste ${eur(Number(d.cost_eur))}` : ''}
                    </div>
                    <div className="mt-2 flex gap-2">
                      <button disabled={!!busy} onClick={() => act(`d${d.id}`, { action: 'decide', decision_id: d.id, status: 'approved' }, 'Aprobada')}
                        className="rounded-md bg-emerald-500 px-3 py-1 text-xs font-bold text-black disabled:opacity-50">Aprobar</button>
                      <button disabled={!!busy} onClick={() => act(`d${d.id}`, { action: 'decide', decision_id: d.id, status: 'rejected' }, 'Rechazada')}
                        className="rounded-md bg-white/10 px-3 py-1 text-xs font-bold disabled:opacity-50">Rechazar</button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>

            <section className="rounded-2xl border border-white/10 bg-[#0D1220] p-4">
              <h3 className="mb-2 text-sm font-bold">🔧 Incidencias de mantenimiento</h3>
              {data.incidents.length === 0 && <p className="text-xs text-white/40">Sin incidencias.</p>}
              <ul className="space-y-2">
                {data.incidents.map(i => (
                  <li key={i.id} className="rounded-lg bg-white/5 p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{agentName(i.agent_id)}</span>
                      <span className={i.status === 'open' ? 'text-red-300' : 'text-white/40'}>{i.status === 'open' ? 'Abierta' : i.status === 'fixed' ? 'Arreglada' : 'Ignorada'}</span>
                    </div>
                    <p className="mt-1 text-white/70">{i.diagnosis}</p>
                    {i.action_taken && <p className="mt-1 text-white/50">Acción: {i.action_taken}</p>}
                    {i.status === 'open' && (
                      <div className="mt-2 flex gap-2">
                        <button onClick={() => act(`i${i.id}`, { action: 'incident', incident_id: i.id, status: 'fixed' })} className="rounded bg-white/10 px-2 py-0.5">Arreglada</button>
                        <button onClick={() => act(`i${i.id}`, { action: 'incident', incident_id: i.id, status: 'ignored' })} className="rounded bg-white/10 px-2 py-0.5">Ignorar</button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </section>

            <section className="rounded-2xl border border-white/10 bg-[#0D1220] p-4">
              <h3 className="mb-2 text-sm font-bold">📡 Actividad en vivo</h3>
              {data.events.length === 0 && <p className="text-xs text-white/40">Todavía no hay actividad registrada.</p>}
              <ul className="space-y-1.5" aria-live="polite">
                {data.events.map(e => (
                  <li key={e.id} className="text-xs leading-snug">
                    <span className={e.level === 'error' ? 'text-red-300' : e.level === 'warn' ? 'text-amber-300' : 'text-white/80'}>
                      <b>{agentName(e.agent_id)}</b> · {e.text}
                    </span>
                    <span className="ml-1 text-white/30">{ago(e.at)}</span>
                  </li>
                ))}
              </ul>
            </section>

            <CapEditor cap={Number(s.monthly_cost_cap_eur)} onSave={v => act('cap', { action: 'set_cap', monthly_cost_cap_eur: v }, 'Tope guardado')} />
          </aside>
        </div>
      </main>
    </div>
  )
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-white/10 bg-[#0D1220] px-3 py-2">
      <div className="text-[10px] uppercase tracking-wider text-white/40">{label}</div>
      <div className="text-lg font-bold leading-tight">{value}</div>
      {sub && <div className="truncate text-[10px] text-white/40">{sub}</div>}
    </div>
  )
}

function AgentCard({ a, color, pausedAll, busy, act }: {
  a: Agent; color: string; pausedAll: boolean; busy: string | null
  act: (key: string, body: Record<string, unknown>, ok?: string) => Promise<void>
}) {
  const st = windowState(a, pausedAll)
  const label = buildLabel(a)
  const notBuilt = a.build_status !== 'funcionando' && !a.enabled
  const canEnable = a.missing.length === 0 && a.build_status !== 'pendiente'
  const today = a.today_date === new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' }) ? a.today_count : 0

  const toggleEnabled = () => {
    if (a.enabled) {
      if (confirm(`¿Desactivar «${a.name}»? No volverá a ejecutar nada hasta que lo actives.`)) act(a.id, { action: 'disable', id: a.id }, 'Desactivado')
      return
    }
    if (!canEnable) return
    if (confirm(`¿Activar «${a.name}»?\n\nEmpezará a trabajar solo, con un tope de ${a.daily_cap ?? 'sin límite de'} tareas al día y dentro del tope de coste mensual.`)) {
      act(a.id, { action: 'enable', id: a.id, confirm: true }, 'Activado')
    }
  }

  return (
    <article className={`rounded-xl border border-white/10 bg-[#0D1220] p-3 ${notBuilt ? 'opacity-60' : ''}`} style={{ borderLeft: `4px solid ${color}` }}>
      <div className="flex items-start justify-between gap-2">
        <div>
          <h4 className="text-sm font-bold">{a.name}</h4>
          <span className="mt-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: label.bg, color: label.color }}>{label.text}</span>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-white/70">
          <span className="h-2.5 w-2.5 rounded-sm" style={{ background: WINDOW_COLORS[st].bg, outline: '1px solid rgba(255,255,255,.2)' }} />
          {WINDOW_COLORS[st].label}
        </span>
      </div>

      {a.description && <p className="mt-2 text-xs text-white/50">{a.description}</p>}

      <dl className="mt-2 grid grid-cols-2 gap-x-2 text-[11px]">
        <dt className="text-white/40">Tarea actual</dt><dd className="truncate text-right text-white/80" title={a.current_task || ''}>{a.current_task || '—'}</dd>
        <dt className="text-white/40">Hoy</dt><dd className="text-right text-white/80">{today}{a.daily_cap != null ? ` / ${a.daily_cap}` : ''}</dd>
        <dt className="text-white/40">Último latido</dt><dd className="text-right text-white/80">{ago(a.last_heartbeat)}</dd>
      </dl>

      {a.missing.length > 0 && (
        <div className="mt-2 rounded-lg bg-amber-500/10 p-2 text-[11px] text-amber-100">
          <b>Le falta:</b>
          <ul className="ml-4 mt-1 list-disc space-y-0.5">{a.missing.map(m => <li key={m}>{m}</li>)}</ul>
        </div>
      )}

      <div className="mt-3 flex items-center justify-between gap-2">
        <label className={`inline-flex items-center gap-2 text-xs ${!a.enabled && !canEnable ? 'cursor-not-allowed text-white/30' : 'cursor-pointer'}`}
          title={!a.enabled && !canEnable ? 'Solo se puede activar cuando no le falta nada' : ''}>
          <input type="checkbox" role="switch" className="peer sr-only" checked={a.enabled}
            disabled={busy === a.id || (!a.enabled && !canEnable)} onChange={toggleEnabled} />
          <span className="relative h-5 w-9 rounded-full bg-white/15 transition-colors after:absolute after:left-0.5 after:top-0.5 after:h-4 after:w-4 after:rounded-full after:bg-white after:transition-transform peer-checked:bg-emerald-500 peer-checked:after:translate-x-4 peer-focus-visible:ring-2 peer-focus-visible:ring-white motion-reduce:after:transition-none" />
          Activar
        </label>
        {a.enabled && (
          <button disabled={busy === a.id}
            onClick={() => act(a.id, { action: a.paused ? 'resume' : 'pause', id: a.id }, a.paused ? 'Reanudado' : 'Pausado')}
            className={`rounded-md px-3 py-1 text-xs font-bold disabled:opacity-50 ${a.paused ? 'bg-emerald-500 text-black' : 'bg-amber-500 text-black'}`}>
            {a.paused ? '▶ Reanudar' : '⏸ Pausar'}
          </button>
        )}
      </div>
    </article>
  )
}

function CapEditor({ cap, onSave }: { cap: number; onSave: (v: number) => void }) {
  const [v, setV] = useState(String(cap))
  return (
    <section className="rounded-2xl border border-white/10 bg-[#0D1220] p-4 text-xs">
      <h3 className="mb-2 text-sm font-bold">💶 Tope de coste mensual</h3>
      <p className="mb-2 text-white/50">Al llegar a este gasto en el mes, la torre se pausa entera sola.</p>
      <form className="flex gap-2" onSubmit={e => { e.preventDefault(); const n = Number(v.replace(',', '.')); if (Number.isFinite(n)) onSave(n) }}>
        <input value={v} onChange={e => setV(e.target.value)} inputMode="decimal" aria-label="Tope en euros"
          className="w-24 rounded-md border border-white/10 bg-black/30 px-2 py-1 text-white" />
        <span className="self-center text-white/50">€</span>
        <button className="rounded-md bg-white/10 px-3 py-1 font-bold hover:bg-white/20">Guardar</button>
      </form>
    </section>
  )
}
