import { NextResponse, type NextRequest } from 'next/server'
import { OPEN_WHEN_HIDDEN } from './lib/site-open-paths'

// Web oculta (lib/site-status.ts): si site_status.hidden, toda la parte
// pública muestra /proximamente y se pide a los buscadores que no indexen.
// El estado se lee de Supabase con la clave pública y se guarda 30 s.

let cache: { hidden: boolean; at: number } | null = null

async function hidden(): Promise<boolean> {
  if (cache && Date.now() - cache.at < 30_000) return cache.hidden
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    const res = await fetch(`${url}/rest/v1/site_status?id=eq.1&select=hidden`, { headers: { apikey: key!, Authorization: `Bearer ${key}` }, cache: 'no-store' })
    const rows = await res.json()
    cache = { hidden: rows?.[0]?.hidden !== false, at: Date.now() }
  } catch {
    cache = { hidden: true, at: Date.now() }
  }
  return cache.hidden
}

export async function middleware(req: NextRequest) {
  if (!(await hidden())) return NextResponse.next()
  const path = req.nextUrl.pathname
  const open = OPEN_WHEN_HIDDEN.some(p => p.endsWith('/') ? path.startsWith(p) : path === p || path.startsWith(`${p}/`))
  const res = open ? NextResponse.next() : NextResponse.rewrite(new URL('/proximamente', req.url))
  res.headers.set('X-Robots-Tag', 'noindex, nofollow')
  return res
}

export const config = {
  // Todo salvo ficheros estáticos de Next, imágenes e iconos
  matcher: ['/((?!_next/static|_next/image|favicon|icon|apple-icon|manifest|.*\\.(?:png|jpg|jpeg|svg|webp|ico|gif|txt|xml|webmanifest|mp4|pdf)$).*)'],
}
