// ───────────────────────────────────────────────────────────────────────
// Web oculta (10-12-2026): mientras Mariano no se da de alta, la parte
// pública de fiestago.es enseña solo "Próximamente" (middleware.ts) y se
// pausan las automatizaciones que salen hacia fuera (captación, emails a
// proveedores, publicación en redes, contenido). Siguen funcionando el panel
// de administración, el de los proveedores ya dados de alta y los enlaces ya
// enviados (propuestas, acuerdos, Tu celebración, pagos).
// Se abre y se cierra desde el panel → Ajustes (tabla site_status).
// ───────────────────────────────────────────────────────────────────────

import { createAdminClient } from '@/lib/supabase'

export async function isSiteHidden(): Promise<boolean> {
  try {
    const { data } = await createAdminClient().from('site_status').select('hidden').eq('id', 1).maybeSingle()
    return data?.hidden !== false
  } catch {
    return true   // si no se puede saber, se trata como oculta (lo más prudente)
  }
}

export { OPEN_WHEN_HIDDEN } from '@/lib/site-open-paths'
