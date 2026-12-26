'use client'

import { useState } from 'react'

// Misma contraseña y misma clave de localStorage que el panel /admin.
export default function AdminGate({ onLogin }: { onLogin: () => void }) {
  const [pass, setPass] = useState('')
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#080B12] px-4">
      <form
        onSubmit={e => { e.preventDefault(); if (!pass) return; localStorage.setItem('fg_admin_pass', pass); onLogin() }}
        className="w-full max-w-sm rounded-2xl border border-[#1F2937] bg-[#111827] p-7">
        <div className="mb-1 font-mono text-sm uppercase tracking-widest text-[#06B6D4]">Torre de control</div>
        <p className="mb-5 text-xs text-white/40">Solo administración</p>
        <label htmlFor="torre-pass" className="mb-2 block text-xs font-bold uppercase tracking-widest text-[#4B5563]">Contraseña de acceso</label>
        <input id="torre-pass" type="password" value={pass} onChange={e => setPass(e.target.value)} autoComplete="current-password"
          className="mb-4 w-full rounded-lg border border-[#374151] bg-[#0B1220] px-3 py-2.5 text-white outline-none focus:border-[#06B6D4]" />
        <button className="w-full rounded-lg bg-[#06B6D4] py-2.5 text-sm font-bold text-black">Entrar</button>
      </form>
    </div>
  )
}
