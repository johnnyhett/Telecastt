import { createRequire } from 'node:module'
import { defineConfig, type ServerOptions } from 'vite'
import react from '@vitejs/plugin-react'

// The dev server shares the host companion's local CA + leaf certificate
// (backend/lib/tls.js) so the app is served over HTTPS by default — screen
// capture, the async clipboard and PWA install require a secure context.
// Set TELECASTT_TLS=0 to serve plain HTTP instead.
function devHttps(): ServerOptions['https'] {
  if (process.env.TELECASTT_TLS === '0') return undefined
  try {
    const require = createRequire(import.meta.url)
    const tls = require('../backend/lib/tls.js') as {
      ensureCertificates: () => { key: string; cert: string }
    }
    const { key, cert } = tls.ensureCertificates()
    return { key, cert }
  } catch (err) {
    console.warn(
      '[telecastt] HTTPS unavailable (run `npm install` in backend/ first); serving plain HTTP.',
      (err as Error).message,
    )
    return undefined
  }
}

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  plugins: [react()],
  server: command === 'serve' ? { https: devHttps() } : undefined,
}))
