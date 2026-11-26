'use client'

import { usePathname } from 'next/navigation'
import { ReactNode } from 'react'

// El panel del proveedor tiene su propio menú lateral fijo (con el logo).
// Si además se pintan la barra y el pie de la web pública, la barra tapa la
// parte de arriba del menú lateral y el menú tapa el lado izquierdo del pie.
const RUTAS_SIN_MARCO = ['/proveedor/panel']

export default function SinMarcoEnPanel({ children }: { children: ReactNode }) {
  const pathname = usePathname() || ''
  if (RUTAS_SIN_MARCO.some(r => pathname === r || pathname.startsWith(r + '/'))) return null
  return <>{children}</>
}
