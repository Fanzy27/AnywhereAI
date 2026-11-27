// App and tray icons are derived from the brand master artwork by scripts/make-brand-icons.py (repository root),
// which writes build/icon.png, build/tray.png and build/trayTemplate(@2x).png together with the iOS and Android icons.
// Run: npm run icons   (needs python3 with Pillow and numpy, and rsvg-convert)
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const script = fileURLToPath(new URL('../../scripts/make-brand-icons.py', import.meta.url))
const r = spawnSync('python3', [script], { stdio: 'inherit' })
process.exit(r.status ?? 1)
