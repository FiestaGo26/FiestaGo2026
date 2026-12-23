// ───────────────────────────────────────────────────────────────────────
// Torre de control · runtime común de los agentes
//
// Todo agente ejecuta su trabajo dentro de runAgent(). Antes de hacer nada
// se llama a la función SQL torre_try_start (atómica), que comprueba:
//   1. el agente existe y está ACTIVADO (enabled = false → nunca ejecuta)
//   2. no está pausado, ni la torre entera («Pausar todo»)
//   3. el gasto del mes no supera el tope global (si lo supera, pausa todo)
//   4. el tope diario del agente (daily_cap)
// y entonces marca el agente «working» con su tarea y latido.
// Durante el trabajo: ctx.log() escribe en agent_events, ctx.cost() en
// agent_costs y ctx.heartbeat() renueva el latido. Al terminar deja el
// agente en «idle» (o «error») y cierra su fila de jobs.
//
// Las llamadas a Claude hechas con newAnthropic() dentro de runAgent()
// apuntan su coste estimado solas (lib/anthropic-client.ts).
//
// Si la torre no responde (tablas ausentes, Supabase caído) el agente NO
// ejecuta: ante la duda, quieto.
// ───────────────────────────────────────────────────────────────────────

import { AsyncLocalStorage } from 'node:async_hooks'
import { createAdminClient } from '@/lib/supabase'

export type AgentId =
  | 'cerebro' | 'mantenimiento'
  | 'rastrear' | 'filtrar' | 'redactar' | 'llamar' | 'seguir'
  | 'contenido' | 'atender' | 'proponer' | 'reactivar'
  | 'cobro' | 'factura' | 'evidencia' | 'whatsapp'

export type AgentLevel = 'info' | 'warn' | 'error'

export type AgentContext = {
  agentId: AgentId
  jobId: string | null
  log: (text: string, level?: AgentLevel) => Promise<void>
  cost: (concept: string, amountEur: number) => Promise<void>
  heartbeat: (task?: string) => Promise<void>
}

export type RunResult<T> =
  | { ran: true; result: T }
  | { ran: false; reason: string }

type RunOptions = {
  /** Unidades que cuenta contra daily_cap (p. ej. nº de mensajes). Por defecto 1. */
  units?: number
  payload?: unknown
  /** Si es true, un fallo del trabajo se relanza después de registrarlo. Por defecto true. */
  rethrow?: boolean
}

const store = new AsyncLocalStorage<AgentContext>()

/** Contexto del agente que se está ejecutando ahora (o null fuera de runAgent). */
export function currentAgent(): AgentContext | null {
  return store.getStore() ?? null
}

function db() {
  return createAdminClient() as any
}

export async function logEvent(agentId: AgentId | null, text: string, level: AgentLevel = 'info') {
  try {
    await db().from('agent_events').insert({ agent_id: agentId, level, text: text.slice(0, 2000) })
  } catch { /* el registro nunca rompe al agente */ }
}

export async function recordCost(agentId: AgentId | null, concept: string, amountEur: number) {
  if (!Number.isFinite(amountEur) || amountEur <= 0) return
  try {
    await db().from('agent_costs').insert({ agent_id: agentId, concept: concept.slice(0, 200), amount_eur: Number(amountEur.toFixed(4)) })
  } catch { /* idem */ }
}

/**
 * Solo pregunta (sin contar ni marcar nada) si el agente podría ejecutar
 * ahora. Útil para decidir antes de reclamar trabajo de una cola.
 */
export async function canRun(agentId: AgentId): Promise<{ ok: boolean; reason?: string }> {
  try {
    const supabase = db()
    const [{ data: a, error }, { data: s }] = await Promise.all([
      supabase.from('agents').select('enabled, paused').eq('id', agentId).maybeSingle(),
      supabase.from('torre_settings').select('paused_all, paused_reason').eq('id', 1).maybeSingle(),
    ])
    if (error || !a) return { ok: false, reason: 'torre no disponible' }
    if (!a.enabled) return { ok: false, reason: 'no activado' }
    if (a.paused) return { ok: false, reason: 'pausado' }
    if (s?.paused_all) return { ok: false, reason: 'torre pausada' }
    return { ok: true }
  } catch {
    return { ok: false, reason: 'torre no disponible' }
  }
}

export async function runAgent<T>(
  agentId: AgentId,
  task: string,
  work: (ctx: AgentContext) => Promise<T>,
  opts: RunOptions = {},
): Promise<RunResult<T>> {
  const supabase = db()
  const units = Math.max(1, Math.floor(opts.units ?? 1))

  let gate: { ok: boolean; reason?: string }
  try {
    const { data, error } = await supabase.rpc('torre_try_start', { p_agent: agentId, p_task: task.slice(0, 300), p_units: units })
    gate = error ? { ok: false, reason: `torre no disponible (${error.message})` } : data
  } catch (err: any) {
    gate = { ok: false, reason: `torre no disponible (${err?.message || err})` }
  }

  if (!gate?.ok) {
    const reason = gate?.reason || 'bloqueado'
    // Solo anotamos los bloqueos «interesantes» (tope, pausa global, error):
    // un agente sin activar no llena la actividad en vivo de ruido.
    if (reason !== 'no activado' && reason !== 'pausado') {
      await logEvent(agentId, `No ejecuta «${task}»: ${reason}`, 'warn')
    }
    return { ran: false, reason }
  }

  let jobId: string | null = null
  try {
    const { data } = await supabase.from('jobs')
      .insert({ agent_id: agentId, status: 'running', payload: (opts.payload ?? { task }) as any })
      .select('id').single()
    jobId = data?.id ?? null
  } catch { /* sigue sin fila de job */ }

  const ctx: AgentContext = {
    agentId,
    jobId,
    log: (text, level = 'info') => logEvent(agentId, text, level),
    cost: (concept, eur) => recordCost(agentId, concept, eur),
    heartbeat: async (t?: string) => {
      try {
        await supabase.from('agents').update({
          last_heartbeat: new Date().toISOString(),
          ...(t ? { current_task: t.slice(0, 300) } : {}),
        }).eq('id', agentId)
      } catch { /* idem */ }
    },
  }

  await ctx.log(`Empieza: ${task}`)
  try {
    const result = await store.run(ctx, () => work(ctx))
    await finish(supabase, agentId, jobId, 'done', { result: summarize(result) })
    await ctx.log(`Termina: ${task}`)
    return { ran: true, result }
  } catch (err: any) {
    const msg = String(err?.message || err).slice(0, 1000)
    await finish(supabase, agentId, jobId, 'failed', { error: msg })
    await ctx.log(`Error en «${task}»: ${msg}`, 'error')
    if (opts.rethrow !== false) throw err
    return { ran: false, reason: `error: ${msg}` }
  }
}

async function finish(supabase: any, agentId: AgentId, jobId: string | null, status: 'done' | 'failed', extra: { result?: unknown; error?: string }) {
  try {
    await supabase.from('agents').update({
      status: status === 'done' ? 'idle' : 'error',
      current_task: null,
      last_heartbeat: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('id', agentId)
    if (jobId) {
      await supabase.from('jobs').update({
        status, finished_at: new Date().toISOString(),
        result: extra.result ?? null, error: extra.error ?? null,
      }).eq('id', jobId)
    }
  } catch { /* idem */ }
}

/** Guarda en jobs.result una versión corta y serializable del resultado. */
function summarize(result: unknown): unknown {
  if (result === undefined) return null
  try {
    const s = JSON.stringify(result)
    return s.length > 4000 ? { truncated: s.slice(0, 4000) } : JSON.parse(s)
  } catch {
    return { value: String(result).slice(0, 1000) }
  }
}

// ── Coste estimado de Claude ────────────────────────────────────────
// Precios oficiales (USD por millón de tokens, platform.claude.com/docs/en/about-claude/pricing,
// consultado el 23-12-2026). Conversión a euros con TORRE_USD_EUR (por defecto 0,92).
const PRICES_USD: Record<string, [number, number]> = {
  'claude-opus-5-5':   [4, 20],
  'claude-opus-4-8':   [5, 25],
  'claude-sonnet-5-5': [2, 10],
  'claude-sonnet-5':   [2, 10],
  'claude-sonnet-4-5': [3, 15],
  'claude-haiku-5-5':  [0.1, 0.5],
  'claude-haiku-4-5':  [1, 5],
}

export function estimateClaudeCostEur(model: string, inputTokens: number, outputTokens: number): number | null {
  const key = Object.keys(PRICES_USD).find(k => model === k || model.startsWith(`${k}-`))
  if (!key) return null
  let [inP, outP] = PRICES_USD[key]
  // Haiku 5.5: más caro por encima de 100k tokens de entrada
  if (key === 'claude-haiku-5-5' && inputTokens > 100_000) { inP = 0.5; outP = 2.5 }
  const rate = Number(process.env.TORRE_USD_EUR || 0.92)
  return ((inputTokens * inP + outputTokens * outP) / 1_000_000) * rate
}
