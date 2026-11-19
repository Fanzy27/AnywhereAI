import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
// base './' lets the same build load from file:// (Electron) and the Capacitor WebView as well as a web server.
// server.fs.allow: web/src shims re-export ../packages/docs/src (the shared @anywhereai/docs sources, no install step needed), so the dev server may read the platform root.
// alias zod: packages/protocol/src (imported by src/lib/api/protocol.ts) resolves `zod` from web/node_modules even when platform/node_modules is absent.
// proxy: opt-in (AA_HUB_PROXY=http://127.0.0.1:8787) so the browser talks to the hub same-origin in dev (the hub sets no CORS headers). Default: none.
const hub = process.env.AA_HUB_PROXY
export default defineConfig({
  base: './', plugins: [react()],
  resolve: { alias: { zod: fileURLToPath(new URL('./node_modules/zod', import.meta.url)) } },
  server: { port: 5180, fs: { allow: ['..'] }, ...(hub ? { proxy: { '/api': { target: hub, changeOrigin: false }, '/healthz': { target: hub } } } : {}) },
})
