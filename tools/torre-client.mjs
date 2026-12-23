// ───────────────────────────────────────────────────────────────────────
// Torre de control para los scripts que corren en el PC (tools/*).
// Hace lo mismo que lib/agents/runtime.ts pero por la API REST de Supabase
// con la clave service_role del .env del script (nunca en el repo).
//
//   const t = await torreStart('contenido', 'Posts de marketing', 3)
//   if (!t.ok) { console.error(t.reason); process.exit(1) }
//   await t.log('…'); await t.cost('Kling', 0.46); await t.finish(true, { ok: 3 })
//
// Sin URL/clave de Supabase o si la torre no contesta, NO deja ejecutar.
// ───────────────────────────────────────────────────────────────────────

export async function torreStart(agentId, task, units = 1) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return { ok: false, reason: 'faltan NEXT_PUBLIC_SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en .env (la torre no puede autorizar)' }
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
  const rest = (path, method, body, extra = {}) =>
    fetch(`${url}/rest/v1/${path}`, { method, headers: { ...headers, ...extra }, body: body ? JSON.stringify(body) : undefined })

  let gate
  try {
    const r = await rest('rpc/torre_try_start', 'POST', { p_agent: agentId, p_task: task, p_units: units })
    gate = r.ok ? await r.json() : { ok: false, reason: `torre no disponible (HTTP ${r.status})` }
  } catch (err) {
    gate = { ok: false, reason: `torre no disponible (${err.message})` }
  }
  if (!gate?.ok) return { ok: false, reason: `Torre de control: «${agentId}» no ejecuta (${gate?.reason || 'bloqueado'})` }

  const log = (text, level = 'info') =>
    rest('agent_events', 'POST', { agent_id: agentId, level, text: String(text).slice(0, 2000) }).catch(() => {})
  let jobId = null
  try {
    const r = await rest('jobs', 'POST', { agent_id: agentId, status: 'running', payload: { task, units, origen: 'PC' } }, { Prefer: 'return=representation' })
    jobId = (await r.json())?.[0]?.id ?? null
  } catch { /* sin fila de job */ }
  await log(`Empieza (PC): ${task}`)

  return {
    ok: true,
    log,
    cost: (concept, eur) => eur > 0
      ? rest('agent_costs', 'POST', { agent_id: agentId, concept: String(concept).slice(0, 200), amount_eur: Number(eur.toFixed(4)) }).catch(() => {})
      : Promise.resolve(),
    finish: async (ok, result) => {
      const now = new Date().toISOString()
      await rest(`agents?id=eq.${agentId}`, 'PATCH', { status: ok ? 'idle' : 'error', current_task: null, last_heartbeat: now, updated_at: now }).catch(() => {})
      if (jobId) await rest(`jobs?id=eq.${jobId}`, 'PATCH', { status: ok ? 'done' : 'failed', finished_at: now, result: result ?? null }).catch(() => {})
      await log(`${ok ? 'Termina' : 'Falla'} (PC): ${task}`, ok ? 'info' : 'error')
    },
  }
}
