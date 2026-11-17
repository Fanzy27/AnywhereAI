import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
// base './' lets the same build load from file:// (Electron) and the Capacitor WebView as well as a web server.
export default defineConfig({ base: './', plugins: [react()], server: { port: 5180 } })
