import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
// base './' lets the same build load from file:// (Electron) and the Capacitor WebView as well as a web server.
// server.fs.allow: web/src shims re-export ../packages/docs/src (the shared @anywhereai/docs sources, no install step needed), so the dev server may read the platform root.
export default defineConfig({ base: './', plugins: [react()], server: { port: 5180, fs: { allow: ['..'] } } })
