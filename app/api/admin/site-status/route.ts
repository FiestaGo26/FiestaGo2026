import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const auth = (req: NextRequest) => req.headers.get('x-admin-password') === process.env.ADMIN_PASSWORD

// GET → { hidden } · POST { hidden: boolean } → oculta o abre la web (lib/site-status.ts)
export async function GET(req: NextRequest) {
  if (!auth(req)) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const { data } = await createAdminClient().from('site_status').select('hidden, updated_at').eq('id', 1).maybeSingle()
  return NextResponse.json({ hidden: data?.hidden !== false, updated_at: data?.updated_at || null })
}
export async function POST(req: NextRequest) {
  if (!auth(req)) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const b = await req.json().catch(() => ({}))
  if (typeof b.hidden !== 'boolean') return NextResponse.json({ error: 'hidden requerido' }, { status: 400 })
  const { error } = await createAdminClient().from('site_status').upsert({ id: 1, hidden: b.hidden, updated_at: new Date().toISOString() })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ hidden: b.hidden })
}
