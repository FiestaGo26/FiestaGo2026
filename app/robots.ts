import type { MetadataRoute } from 'next'
import { isSiteHidden } from '@/lib/site-status'

export const dynamic = 'force-dynamic'

export default async function robots(): Promise<MetadataRoute.Robots> {
  // Con la web oculta (lib/site-status.ts), nada indexable
  if (await isSiteHidden()) return { rules: [{ userAgent: '*', disallow: '/' }] }
  return {
    rules: [
      { userAgent: '*',
        allow: '/',
        disallow: ['/admin', '/proveedor/panel', '/mi-cuenta', '/api/'] },
    ],
    sitemap: 'https://fiestago.es/sitemap.xml',
    host: 'https://fiestago.es',
  }
}
