'use client'

// Interruptor de la web pública (lib/site-status.ts): oculta → solo "Próximamente".

import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'

function adminHeaders() {
  const pass = typeof window !== 'undefined' ? localStorage.getItem('fg_admin_pass') || '' : ''
  return { 'Content-Type': 'application/json', 'x-admin-password': pass }
}

export default function SiteStatusCard() {
  const [hidden, setHidden] = useState<boolean | null>(null)
  useEffect(() => { fetch('/api/admin/site-status', { headers: adminHeaders() }).then(r => r.json()).then(d => setHidden(d.hidden)).catch(() => {}) }, [])
  async function toggle() {
    const next = !hidden
    if (!confirm(next ? '¿Ocultar la web? La parte pública mostrará solo «Próximamente» y se pausan captación, redes y emails a proveedores.' : '¿Abrir la web al público? Se reanudan captación, redes y emails a proveedores.')) return
    const res = await fetch('/api/admin/site-status', { method: 'POST', headers: adminHeaders(), body: JSON.stringify({ hidden: next }) })
    if (!res.ok) { toast.error('No se ha podido cambiar'); return }
    setHidden(next); toast.success(next ? 'Web oculta' : 'Web abierta al público')
  }
  if (hidden === null) return null
  return (
    <div style={{ background: '#111827', border: `1px solid ${hidden ? '#F59E0B' : '#1F2937'}`, borderRadius: 12, padding: '16px 18px', marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700, color: '#F0F4FF' }}>{hidden ? '🙈 Web oculta' : '🌐 Web abierta al público'}</div>
          <div style={{ fontSize: 12, color: '#9CA3AF', marginTop: 4, maxWidth: 560 }}>
            {hidden
              ? 'La parte pública solo muestra «Próximamente» y no se indexa. Siguen funcionando este panel, el de los proveedores ya dados de alta y los enlaces ya enviados (propuestas, acuerdos, pagos). Pausados: búsqueda y emails de captación, recordatorios a proveedores, publicación en redes y contenido diario.'
              : 'Todo el mundo puede ver la web y registrarse, y las automatizaciones funcionan.'}
          </div>
        </div>
        <button onClick={toggle} style={{ background: hidden ? '#10B981' : '#F59E0B', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>
          {hidden ? 'Abrir la web' : 'Ocultar la web'}
        </button>
      </div>
    </div>
  )
}
