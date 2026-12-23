'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase'

export type Agent = {
  id: string
  floor: number
  position: number
  name: string
  description: string | null
  source: string | null
  enabled: boolean
  paused: boolean
  build_status: 'pendiente' | 'construido' | 'funcionando'
  missing: string[]
  done: string[]
  tested: string[]
  status: 'working' | 'idle' | 'error' | 'paused'
  current_task: string | null
  last_heartbeat: string | null
  daily_cap: number | null
  today_count: number
  today_date: string | null
}

export type TorreData = {
  agents: Agent[]
  events: { id: number; agent_id: string | null; at: string; level: 'info' | 'warn' | 'error'; text: string }[]
  decisions: { id: string; proposed_by: string | null; title: string; detail: string | null; cost_eur: number | null; created_at: string }[]
  incidents: { id: string; agent_id: string | null; at: string; diagnosis: string; action_taken: string | null; status: string }[]
  settings: { paused_all: boolean; paused_reason: string | null; monthly_cost_cap_eur: number }
  today: { cost_eur: number; month_cost_eur: number; messages: number; calls: number | null; new_providers: number }
  warnings: string[]
}

export const FLOORS = [
  { floor: 0, name: 'Dirección',   color: '#A78BFA' },
  { floor: 1, name: 'Proveedores', color: '#60A5FA' },
  { floor: 2, name: 'Clientes',    color: '#F472B6' },
  { floor: 3, name: 'Reservas',    color: '#A3E635' },
] as const

export type WindowState = 'working' | 'idle' | 'error' | 'paused' | 'off'

export const WINDOW_COLORS: Record<WindowState, { bg: string; label: string }> = {
  working: { bg: '#2DD4BF', label: 'Trabajando' },
  idle:    { bg: '#9CA3AF', label: 'En espera' },
  error:   { bg: '#EF4444', label: 'Error' },
  paused:  { bg: '#F59E0B', label: 'Pausado' },
  off:     { bg: '#1F2937', label: 'No activado' },
}

export function windowState(a: Agent, pausedAll: boolean): WindowState {
  if (!a.enabled) return 'off'
  if (a.status === 'error') return 'error'
  if (a.status === 'working') return 'working'
  if (a.paused || pausedAll || a.status === 'paused') return 'paused'
  return 'idle'
}

export function buildLabel(a: Agent) {
  if (a.build_status === 'pendiente') return { text: 'Pendiente de construir', bg: '#374151', color: '#D1D5DB' }
  if (a.build_status === 'construido') return a.enabled
    ? { text: 'Construido, activado', bg: '#1E3A8A', color: '#BFDBFE' }
    : { text: 'Construido, sin activar', bg: '#78350F', color: '#FDE68A' }
  return a.enabled
    ? { text: 'Funcionando', bg: '#064E3B', color: '#A7F3D0' }
    : { text: 'Funcionando, desactivado', bg: '#3F3F46', color: '#E4E4E7' }
}

export function ago(ts: string | null) {
  if (!ts) return '—'
  const d = Math.floor((Date.now() - new Date(ts).getTime()) / 1000)
  if (d < 60) return 'hace unos segundos'
  if (d < 3600) return `hace ${Math.floor(d / 60)} min`
  if (d < 86400) return `hace ${Math.floor(d / 3600)} h`
  return `hace ${Math.floor(d / 86400)} d`
}

export function adminPass() {
  return typeof window === 'undefined' ? '' : localStorage.getItem('fg_admin_pass') || ''
}

export async function torrePost(body: Record<string, unknown>) {
  const res = await fetch('/api/admin/torre', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-password': adminPass() },
    body: JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error || `Error ${res.status}`)
  return json
}

/**
 * Datos de la torre en tiempo real. Supabase Realtime (broadcast «torre»)
 * solo avisa de QUÉ tabla ha cambiado; los datos se piden a la API del
 * admin con la contraseña. Respaldo: refresco cada 30 s.
 */
export function useTorre() {
  const [data, setData] = useState<TorreData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [authed, setAuthed] = useState<boolean | null>(null)
  const [live, setLive] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(async () => {
    const pass = adminPass()
    if (!pass) { setAuthed(false); return }
    try {
      const res = await fetch('/api/admin/torre', { headers: { 'x-admin-password': pass }, cache: 'no-store' })
      if (res.status === 401) { setAuthed(false); return }
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || `Error ${res.status}`)
      setAuthed(true); setData(json); setError(null)
    } catch (e: any) {
      setError(e.message)
    }
  }, [])

  const refresh = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(load, 400)   // agrupa ráfagas de cambios
  }, [load])

  useEffect(() => {
    load()
    const supabase = createClient()
    const channel = supabase.channel('torre')
      .on('broadcast', { event: 'change' }, refresh)
      .subscribe(status => setLive(status === 'SUBSCRIBED'))
    const poll = setInterval(load, 30_000)
    return () => {
      clearInterval(poll)
      if (timer.current) clearTimeout(timer.current)
      supabase.removeChannel(channel)
    }
  }, [load, refresh])

  return { data, error, authed, live, reload: load, setAuthed }
}
