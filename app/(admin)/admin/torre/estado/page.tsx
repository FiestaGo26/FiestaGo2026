'use client'

import { useState } from 'react'
import Link from 'next/link'
import toast, { Toaster } from 'react-hot-toast'
import AdminGate from '../AdminGate'
import { FLOORS, buildLabel, torrePost, useTorre, type Agent } from '../useTorre'

// Checklist por agente: qué está hecho, qué se ha probado y qué falta.
// Se lee de agents (done, tested, missing, build_status) y se actualiza en
// vivo; desde aquí también se puede editar.

export default function EstadoPage() {
  const { data, error, authed, reload, setAuthed } = useTorre()
  if (authed === false) return <AdminGate onLogin={() => { setAuthed(null); reload() }} />
  if (!data) return <div className="min-h-screen bg-[#080B12] p-6 text-white/60">{error ? `Error: ${error}` : 'Cargando…'}</div>

  const total = data.agents.length
  const ready = data.agents.filter(a => a.missing.length === 0 && a.build_status !== 'pendiente').length

  return (
    <div className="min-h-screen bg-[#080B12] text-white">
      <Toaster position="top-center" />
      <header className="border-b border-white/10 px-4 py-3">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-3">
          <Link href="/admin/torre" className="text-sm text-white/50 hover:text-white">← Torre</Link>
          <h1 className="font-mono text-sm uppercase tracking-widest text-[#06B6D4]">Estado por agente</h1>
          <span className="ml-auto text-xs text-white/60">{ready} de {total} sin nada pendiente</span>
        </div>
      </header>
      <main className="mx-auto max-w-4xl space-y-8 px-4 py-6">
        {FLOORS.map(f => (
          <section key={f.floor}>
            <h2 className="mb-3 flex items-center gap-2 font-bold">
              <span className="inline-block h-3 w-3 rounded-sm" style={{ background: f.color }} />Planta {f.floor} · {f.name}
            </h2>
            <div className="space-y-3">
              {data.agents.filter(a => a.floor === f.floor).map(a => <Checklist key={a.id} a={a} onSaved={reload} />)}
            </div>
          </section>
        ))}
      </main>
    </div>
  )
}

function Checklist({ a, onSaved }: { a: Agent; onSaved: () => void }) {
  const [edit, setEdit] = useState(false)
  const [form, setForm] = useState({ done: '', tested: '', missing: '', build_status: a.build_status })
  const label = buildLabel(a)

  const start = () => {
    setForm({ done: a.done.join('\n'), tested: a.tested.join('\n'), missing: a.missing.join('\n'), build_status: a.build_status })
    setEdit(true)
  }
  const lines = (s: string) => s.split('\n').map(x => x.trim()).filter(Boolean)
  const save = async () => {
    try {
      await torrePost({ action: 'update_checklist', id: a.id, build_status: form.build_status, done: lines(form.done), tested: lines(form.tested), missing: lines(form.missing) })
      toast.success('Guardado'); setEdit(false); onSaved()
    } catch (e: any) { toast.error(e.message) }
  }

  return (
    <article className="rounded-xl border border-white/10 bg-[#0D1220] p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-bold">{a.name}</h3>
        <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: label.bg, color: label.color }}>{label.text}</span>
        <button onClick={edit ? () => setEdit(false) : start} className="ml-auto text-xs text-white/50 underline hover:text-white">{edit ? 'Cancelar' : 'Editar'}</button>
      </div>
      {a.source && <p className="mt-1 font-mono text-[11px] text-white/40">{a.source}</p>}

      {!edit ? (
        <div className="mt-3 grid gap-3 text-xs sm:grid-cols-3">
          <List title="Hecho" items={a.done} mark="✓" color="text-emerald-300" empty="Nada todavía" />
          <List title="Probado" items={a.tested} mark="✓" color="text-sky-300" empty="Sin probar" />
          <List title="Falta" items={a.missing} mark="•" color="text-amber-300" empty="Nada: listo para activar" />
        </div>
      ) : (
        <div className="mt-3 space-y-2 text-xs">
          <label className="block">Estado de construcción{' '}
            <select value={form.build_status} onChange={e => setForm({ ...form, build_status: e.target.value as Agent['build_status'] })}
              className="ml-2 rounded border border-white/10 bg-black/30 px-2 py-1">
              <option value="pendiente">Pendiente de construir</option>
              <option value="construido">Construido</option>
              <option value="funcionando">Funcionando</option>
            </select>
          </label>
          {(['done', 'tested', 'missing'] as const).map(k => (
            <label key={k} className="block">
              <span className="text-white/60">{k === 'done' ? 'Hecho' : k === 'tested' ? 'Probado' : 'Le falta'} (una línea por punto)</span>
              <textarea rows={3} value={form[k]} onChange={e => setForm({ ...form, [k]: e.target.value })}
                className="mt-1 w-full rounded border border-white/10 bg-black/30 p-2 text-white" />
            </label>
          ))}
          <p className="text-white/40">Si queda algo en «Le falta» o pasa a «Pendiente», el agente se desactiva solo.</p>
          <button onClick={save} className="rounded-md bg-[#06B6D4] px-4 py-1.5 font-bold text-black">Guardar</button>
        </div>
      )}
    </article>
  )
}

function List({ title, items, mark, color, empty }: { title: string; items: string[]; mark: string; color: string; empty: string }) {
  return (
    <div>
      <div className="mb-1 font-semibold text-white/70">{title}</div>
      {items.length === 0 ? <p className="text-white/30">{empty}</p> : (
        <ul className="space-y-1">{items.map(i => <li key={i} className="flex gap-1.5"><span className={color}>{mark}</span><span className="text-white/80">{i}</span></li>)}</ul>
      )}
    </div>
  )
}
