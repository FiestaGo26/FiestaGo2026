import type { Metadata } from 'next'

export const metadata: Metadata = { title: 'FiestaGo · Próximamente', robots: { index: false, follow: false } }

// Página que se ve mientras la web está oculta (lib/site-status.ts).
export default function Proximamente() {
  return (
    <main style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f4f1ec', padding: 24, fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ textAlign: 'center', maxWidth: 420 }}>
        <div style={{ fontSize: 40, fontWeight: 900, color: '#E8553E', letterSpacing: '-0.04em' }}>FiestaGo</div>
        <p style={{ fontSize: 20, color: '#1a1a1a', marginTop: 16, fontWeight: 600 }}>Muy pronto.</p>
        <p style={{ fontSize: 15, color: '#555', marginTop: 8, lineHeight: 1.5 }}>Estamos preparando algo para que organizar tu celebración sea más fácil.</p>
      </div>
    </main>
  )
}
