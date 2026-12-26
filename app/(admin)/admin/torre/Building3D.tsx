'use client'

import { useState } from 'react'
import { FLOORS, WINDOW_COLORS, windowState, type Agent } from './useTorre'

// Edificio en 3D solo con CSS (perspective + preserve-3d): 4 plantas
// apiladas (la 0 abajo) sobre la base común de Supabase. Cada planta es una
// caja con 4 caras; en la cara delantera y la trasera hay una ventana por
// agente. Se gira con los botones y al tocar una planta se destaca.

const W = 250   // ancho de planta
const D = 120   // fondo
const H = 62    // alto

export default function Building3D({ agents, pausedAll, selected, onSelect }: {
  agents: Agent[]
  pausedAll: boolean
  selected: number | null
  onSelect: (floor: number | null) => void
}) {
  const [angle, setAngle] = useState(-30)
  const rotate = (d: number) => setAngle(a => a + d)

  return (
    <div className="torre-3d select-none">
      <style>{`
        .torre-3d .scene { perspective: 1100px; perspective-origin: 50% 30%; }
        .torre-3d .building { transform-style: preserve-3d; transition: transform .6s cubic-bezier(.2,.7,.2,1); }
        .torre-3d .floor { transform-style: preserve-3d; transition: filter .3s, transform .3s; cursor: pointer; }
        .torre-3d .face { position: absolute; backface-visibility: hidden; display: flex; align-items: center; justify-content: center; gap: 8px; }
        .torre-3d .win { width: 26px; height: 30px; border-radius: 3px; box-shadow: inset 0 0 0 2px rgba(0,0,0,.25); transition: background-color .4s; }
        .torre-3d .win.working { animation: torre-pulse 1.6s ease-in-out infinite; }
        @keyframes torre-pulse { 0%,100% { filter: brightness(1); } 50% { filter: brightness(1.45); box-shadow: 0 0 12px #2DD4BF; } }
        @media (prefers-reduced-motion: reduce) {
          .torre-3d .building, .torre-3d .floor, .torre-3d .win { transition: none !important; animation: none !important; }
        }
      `}</style>

      <div className="scene relative mx-auto flex items-center justify-center" style={{ height: 4 * H + 150 }}>
        <div className="building relative" style={{ width: W, height: 4 * H + 24, transform: `rotateX(-14deg) rotateY(${angle}deg)` }}>
          {FLOORS.map(f => {
            const list = agents.filter(a => a.floor === f.floor).sort((a, b) => a.position - b.position)
            const top = (3 - f.floor) * H          // planta 0 abajo
            const isSel = selected === f.floor
            const dim = selected !== null && !isSel
            const windows = list.map(a => {
              const st = windowState(a, pausedAll)
              return <div key={a.id} className={`win ${st}`} title={`${a.name} · ${WINDOW_COLORS[st].label}`}
                style={{ background: WINDOW_COLORS[st].bg }} />
            })
            return (
              <div key={f.floor} role="button" tabIndex={0}
                aria-label={`Planta ${f.floor} · ${f.name}`} aria-pressed={isSel}
                onClick={() => onSelect(isSel ? null : f.floor)}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(isSel ? null : f.floor) } }}
                className="floor absolute left-0"
                style={{
                  top, width: W, height: H,
                  transform: isSel ? 'translateZ(18px)' : undefined,
                  filter: dim ? 'saturate(.35) brightness(.6)' : isSel ? 'brightness(1.15)' : undefined,
                }}>
                {/* delante */}
                <div className="face" style={{ width: W, height: H, background: f.color, transform: `translateZ(${D / 2}px)`, borderTop: '3px solid rgba(255,255,255,.35)', outline: isSel ? '3px solid #fff' : undefined }}>
                  <span className="absolute left-2 top-1 text-[10px] font-bold text-black/60">P{f.floor}</span>
                  {windows}
                </div>
                {/* detrás */}
                <div className="face" style={{ width: W, height: H, background: f.color, filter: 'brightness(.75)', transform: `rotateY(180deg) translateZ(${D / 2}px)` }}>
                  {windows}
                </div>
                {/* derecha / izquierda */}
                <div className="face" style={{ width: D, height: H, left: (W - D) / 2, background: f.color, filter: 'brightness(.62)', transform: `rotateY(90deg) translateZ(${W / 2}px)` }}>
                  <span className="text-[11px] font-bold text-black/70">{f.name}</span>
                </div>
                <div className="face" style={{ width: D, height: H, left: (W - D) / 2, background: f.color, filter: 'brightness(.62)', transform: `rotateY(-90deg) translateZ(${W / 2}px)` }}>
                  <span className="text-[11px] font-bold text-black/70">{f.name}</span>
                </div>
                {/* tejado de la última planta */}
                {f.floor === 3 && (
                  <div className="face" style={{ width: W, height: D, top: (H - D) / 2, background: '#4D7C0F', transform: `rotateX(90deg) translateZ(${H / 2}px)` }}>
                    <span className="text-[11px] font-bold text-white/70">FiestaGo</span>
                  </div>
                )}
              </div>
            )
          })}
          {/* Base común: Supabase */}
          <div className="absolute left-0" style={{ top: 4 * H, width: W, height: 24, transformStyle: 'preserve-3d' }}>
            <div className="face" style={{ width: W + 40, left: -20, height: 24, background: '#065F46', transform: `translateZ(${D / 2 + 20}px)` }}>
              <span className="text-[11px] font-bold text-emerald-200">Base común · Supabase</span>
            </div>
            <div className="face" style={{ width: W + 40, left: -20, height: 24, background: '#064E3B', transform: `rotateY(180deg) translateZ(${D / 2 + 20}px)` }} />
            <div className="face" style={{ width: D + 40, height: 24, left: (W - D) / 2 - 20, background: '#053B2E', transform: `rotateY(90deg) translateZ(${W / 2 + 20}px)` }} />
            <div className="face" style={{ width: D + 40, height: 24, left: (W - D) / 2 - 20, background: '#053B2E', transform: `rotateY(-90deg) translateZ(${W / 2 + 20}px)` }} />
          </div>
        </div>
      </div>

      <div className="mt-2 flex items-center justify-center gap-2">
        <button onClick={() => rotate(-45)} className="rounded-lg bg-white/10 px-3 py-2 text-sm text-white hover:bg-white/20" aria-label="Girar a la izquierda">⟲ Girar</button>
        <button onClick={() => setAngle(-30)} className="rounded-lg bg-white/10 px-3 py-2 text-sm text-white hover:bg-white/20">Centrar</button>
        <button onClick={() => rotate(45)} className="rounded-lg bg-white/10 px-3 py-2 text-sm text-white hover:bg-white/20" aria-label="Girar a la derecha">Girar ⟳</button>
      </div>
      <div className="mt-3 flex flex-wrap justify-center gap-x-4 gap-y-1 text-[11px] text-white/60">
        {Object.entries(WINDOW_COLORS).map(([k, v]) => (
          <span key={k} className="inline-flex items-center gap-1.5">
            <span className="inline-block h-3 w-3 rounded-sm" style={{ background: v.bg, outline: '1px solid rgba(255,255,255,.2)' }} />{v.label}
          </span>
        ))}
      </div>
    </div>
  )
}
