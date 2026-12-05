// Deterministic 1080p @ 30fps cinematic product promo trailer renderer for AnywhereAI README.
// Combines bespoke editorial motion graphics with genuine latest-UI captures from /tmp/aa-promo-ui/<lang>/.
// Uses pure f(t) time-driven DOM transforms across parallel Chromium workers for silky zero-jitter frames.
// Usage: node scripts/readme-demos/render-hero-promo.mjs --lang zh|en [--fps 30] [--workers 6] [--preview]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(__dirname, '../..')

const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const lang = arg('--lang', 'zh') === 'en' ? 'en' : 'zh'
const FPS = Number(arg('--fps', '30'))
const WORKERS = Math.max(1, Math.min(8, Number(arg('--workers', '6'))))
const DURATION = 42.0
const TOTAL_FRAMES = Math.round(DURATION * FPS)

const UI_DIR = path.join('/tmp', 'aa-promo-ui', lang)
const OUT_FRAMES = path.join('/tmp', 'aa-promo-frames', lang)
const POSTER_OUT = path.join(REPO, 'docs/assets/readme/demos', `hero-loop-${lang}.poster.jpg`)

if (!fs.existsSync(path.join(UI_DIR, 'ui-chat-dark-workbench.png'))) {
  console.error(`Missing latest UI assets in ${UI_DIR}. Run capture-promo-ui.ts --lang ${lang} first.`)
  process.exit(1)
}

fs.rmSync(OUT_FRAMES, { recursive: true, force: true })
fs.mkdirSync(OUT_FRAMES, { recursive: true })

const CHROME_PATH =
  process.env.CHROME ||
  (fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : undefined)

const b64 = (filePath, mime = 'image/png') =>
  `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`

const brand = (name) => b64(path.join(REPO, 'web/src/ui/brands', name), 'image/svg+xml')
const uiImg = (name) => b64(path.join(UI_DIR, name), 'image/png')
const logoSvgData = b64(path.join(REPO, 'docs/assets/readme/logo.svg'), 'image/svg+xml')

// Crisp colored SVG icons matching flow-routing-acceptance.jpg palette (zero goofy emojis!)
const ICO = {
  gmail: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><rect x="2.5" y="4.5" width="19" height="15" rx="3" fill="#fff" stroke="#d94b3d" stroke-width="1.8"/><path d="M3.5 6.5L12 12.8L20.5 6.5" stroke="#d94b3d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  feishu: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M4 5.5L19.5 10.5L13.2 13.8L8.5 19.5L4 5.5Z" fill="#2b85f5" fill-opacity="0.18" stroke="#1f74e0" stroke-width="1.8" stroke-linejoin="round"/><path d="M9.5 12.2L19.5 10.5" stroke="#18b7a5" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  wechat: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><ellipse cx="9.8" cy="10.2" rx="6.8" ry="5.5" fill="#27ae60" fill-opacity="0.18" stroke="#1f9952" stroke-width="1.7"/><ellipse cx="15.2" cy="14.5" rx="5.6" ry="4.5" fill="#fff" stroke="#1f9952" stroke-width="1.7"/><circle cx="7.8" cy="9.6" r="0.9" fill="#1f9952"/><circle cx="11.4" cy="9.6" r="0.9" fill="#1f9952"/><circle cx="13.8" cy="14.2" r="0.8" fill="#1f9952"/><circle cx="16.8" cy="14.2" r="0.8" fill="#1f9952"/></svg>`,
  calendar: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="3"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`,
  flask: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6"/><path d="M10 3v6.2L4.8 18.4A2 2 0 0 0 6.5 21h11a2 2 0 0 0 1.7-2.6L14 9.2V3"/></svg>`,
  bot: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#6855a6" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="7" width="16" height="12" rx="3.5" fill="#f1eef9"/><path d="M12 7V4"/><circle cx="12" cy="3" r="1.2" fill="#6855a6"/><circle cx="9.2" cy="12.5" r="1.1" fill="#6855a6"/><circle cx="14.8" cy="12.5" r="1.1" fill="#6855a6"/><path d="M9.5 16h5"/></svg>`,
  folder: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`,
  history: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>`,
  link: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>`,
  sparkles: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#e48768" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/></svg>`,
  sliders: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#6bc48c" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`,
  check: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  phone: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2.5"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>`,
  fileText: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#4a4845" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`,
  undo: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#6855a6" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>`,
  lock: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#1d5736" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  arrowDown: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>`,
}

// Extract clean Guardian Cat Desktop Pet SVG with happy closed eyes
const petHtml = fs.readFileSync(path.join(REPO, 'desktop/src/pet/pet.html'), 'utf8')
const petSvgMatch = petHtml.match(/<svg id="pet-svg"[\s\S]*?<\/svg>/)
const petSvg = (petSvgMatch?.[0] ?? '')
  .replace('width="144" height="108"', 'width="120" height="90"')
  .replace(
    '<g id="cat-eyes"></g>',
    '<path d="M -12 -15 Q -8.5 -19 -5 -15 M 5 -15 Q 8.5 -19 12 -15" fill="none" stroke="#f3efe5" stroke-width="2.2" stroke-linecap="round"/>',
  )
  .replace('id="fx-sparkles" opacity="0"', 'id="fx-sparkles" opacity="1" transform="translate(30, -44)"')

const zh = lang === 'zh'
const T = (z, e) => (zh ? z : e)

function iphoneStatusBar(dark = false) {
  const bg = dark ? '#0b0b0e' : '#eceae5'
  const fg = dark ? '#f3f2ee' : '#1a1a1a'
  return `<div class="ios-bar" style="background:${bg};color:${fg}">
    <span class="ios-time">9:41</span>
    <span class="ios-pill"></span>
    <span class="ios-icons">
      <svg width="14" height="10" viewBox="0 0 16 11" fill="${fg}"><rect x="0" y="7" width="2.6" height="4" rx="0.8"/><rect x="4" y="5" width="2.6" height="6" rx="0.8"/><rect x="8" y="2.8" width="2.6" height="8.2" rx="0.8"/><rect x="12" y="0.5" width="2.6" height="10.5" rx="0.8"/></svg>
      <svg width="20" height="10" viewBox="0 0 24 12" fill="none"><rect x="1" y="1.5" width="19" height="9" rx="2.5" stroke="${fg}" stroke-opacity="0.55" stroke-width="1.3"/><rect x="3" y="3.5" width="14" height="5" rx="1.2" fill="${fg}"/><rect x="21" y="4.2" width="2" height="3.6" rx="0.8" fill="${fg}" fill-opacity="0.55"/></svg>
    </span>
  </div>`
}

function buildStageHtml() {
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<style>
  @font-face {
    font-family: "Geist";
    src: url("file://${path.join(REPO, 'web/src/assets/fonts/Geist-Variable.woff2')}") format("woff2");
    font-weight: 100 900;
    font-style: normal;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px; height: 1080px; overflow: hidden;
    font-family: "Geist", -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
    background: #faf8f5;
    color: #171717;
  }
  .stage { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
  .scene { position: absolute; inset: 0; opacity: 0; pointer-events: none; will-change: opacity, transform; }

  .bg-paper {
    background:
      radial-gradient(1200px 760px at 18% 10%, rgba(255,255,255,0.92) 0%, rgba(250,248,245,0) 68%),
      radial-gradient(960px 680px at 88% 86%, rgba(217,119,87,0.085) 0%, rgba(250,248,245,0) 65%),
      radial-gradient(840px 580px at 78% 12%, rgba(104,85,166,0.06) 0%, rgba(250,248,245,0) 60%),
      #f8f5ef;
  }
  .dot-grid {
    position: absolute; inset: 0;
    background-image: radial-gradient(rgba(23,23,23,0.075) 1.2px, transparent 1.2px);
    background-size: 32px 32px;
    opacity: 0.65;
  }
  .bg-obsidian {
    background:
      radial-gradient(900px 620px at 16% 18%, rgba(104,85,166,0.16) 0%, rgba(10,10,13,0) 65%),
      radial-gradient(950px 680px at 82% 82%, rgba(217,119,87,0.13) 0%, rgba(10,10,13,0) 65%),
      radial-gradient(700px 500px at 50% 45%, rgba(38,107,68,0.08) 0%, rgba(10,10,13,0) 65%),
      #0a0a0d;
    color: #f3f2ee;
  }
  .dot-grid-dark {
    position: absolute; inset: 0;
    background-image: radial-gradient(rgba(255,255,255,0.065) 1.1px, transparent 1.1px);
    background-size: 32px 32px;
    opacity: 0.7;
  }

  .hdr { position: absolute; left: 86px; top: 54px; z-index: 20; }
  .eyebrow {
    display: inline-flex; align-items: center; gap: 9px;
    padding: 7px 16px; border-radius: 999px;
    font-size: 15px; font-weight: 600; letter-spacing: 0.04em;
    margin-bottom: 12px;
  }
  .ey-blue  { background: #e8f1f6; color: #224d66; border: 1px solid rgba(46,95,122,0.18); }
  .ey-green { background: rgba(52,211,153,0.13); color: #7ce2b1; border: 1px solid rgba(52,211,153,0.28); }
  .ey-terra { background: #faece6; color: #a8492a; border: 1px solid rgba(217,119,87,0.25); }
  .ey-sage  { background: #e8f4ed; color: #1d5736; border: 1px solid rgba(38,107,68,0.22); }

  .headline { font-size: 56px; font-weight: 700; letter-spacing: -0.032em; line-height: 1.12; }
  .headline-dark { color: #f5f4f0; }

  .wm {
    position: absolute; right: 82px; top: 62px; z-index: 25;
    display: flex; align-items: center; gap: 14px;
  }
  .wm-brand {
    display: flex; align-items: center; gap: 9px;
    font-size: 18px; font-weight: 600; letter-spacing: -0.02em; opacity: 0.85;
  }
  .wm-brand img { width: 28px; height: 28px; border-radius: 7px; }

  .ico-well {
    width: 42px; height: 42px; border-radius: 12px;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .ico-well-sm {
    width: 36px; height: 36px; border-radius: 10px;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }

  /* macOS window mockup */
  .mac-win {
    border-radius: 18px; overflow: hidden; background: #ffffff;
    box-shadow:
      0 36px 90px rgba(24, 21, 17, 0.16),
      0 10px 28px rgba(24, 21, 17, 0.08),
      0 0 0 1px rgba(24, 21, 17, 0.09);
  }
  .mac-win.dark {
    background: #111115;
    box-shadow:
      0 42px 110px rgba(0, 0, 0, 0.65),
      0 12px 32px rgba(0, 0, 0, 0.45),
      0 0 0 1px rgba(255, 255, 255, 0.11);
  }
  .mac-bar {
    height: 32px; padding: 0 14px;
    display: flex; align-items: center; gap: 8px;
    background: #f4f2ed; border-bottom: 1px solid #e5e1d9;
  }
  .mac-win.dark .mac-bar { background: #18181e; border-bottom: 1px solid #262630; }
  .tl { width: 11px; height: 11px; border-radius: 50%; }
  .mac-title {
    margin-left: auto; margin-right: auto;
    font-size: 12.5px; font-weight: 500; opacity: 0.58;
    transform: translateX(-18px);
  }
  .mac-body { position: relative; overflow: hidden; background: #fff; }
  .mac-win.dark .mac-body { background: #070708; }
  .mac-body img { width: 100%; height: 100%; object-fit: cover; object-position: top left; display: block; }

  /* Realistic iPhone Titanium Mockup with dedicated Status Bar ABOVE app screen (zero UI occlusion!) */
  .iphone {
    border-radius: 46px; padding: 10px;
    background: linear-gradient(145deg, #2e2e34 0%, #151519 55%, #24242a 100%);
    box-shadow:
      0 34px 80px rgba(20, 18, 15, 0.28),
      0 8px 24px rgba(20, 18, 15, 0.14),
      0 0 0 1px rgba(255, 255, 255, 0.16) inset;
    position: relative;
  }
  .iphone-screen {
    width: 100%; height: 100%; border-radius: 36px; overflow: hidden;
    display: flex; flex-direction: column;
    background: #0b0b0e;
  }
  .ios-bar {
    height: 36px; flex-shrink: 0;
    display: flex; align-items: center; justify-content: space-between;
    padding: 0 22px; position: relative;
    font-size: 12.5px; font-weight: 600;
  }
  .ios-pill {
    position: absolute; left: 50%; top: 8px; transform: translateX(-50%);
    width: 78px; height: 20px; border-radius: 999px; background: #0d0d10;
  }
  .ios-icons { display: flex; align-items: center; gap: 6px; }
  .iphone-body { flex: 1; min-height: 0; position: relative; overflow: hidden; }
  .iphone-body img { width: 100%; height: 100%; object-fit: cover; object-position: top center; display: block; }

  /* ================= ACT 1: CHAOS -> CALM ================= */
  .chaos-card {
    position: absolute;
    display: flex; align-items: center; gap: 14px;
    padding: 15px 22px 15px 16px; border-radius: 18px;
    background: rgba(255,255,255,0.96);
    border: 1px solid #dfd9ce;
    box-shadow: 0 18px 46px rgba(23,23,23,0.10), 0 3px 10px rgba(23,23,23,0.05);
    will-change: transform, opacity;
  }
  .chaos-name { font-size: 19px; font-weight: 600; color: #171717; }
  .chaos-sub { font-size: 13.5px; color: #73706a; margin-top: 2px; }
  .badge-red {
    position: absolute; top: -10px; right: -10px;
    min-width: 30px; height: 30px; padding: 0 9px; border-radius: 999px;
    background: #d94b3d; color: #fff; font-size: 14px; font-weight: 700;
    display: flex; align-items: center; justify-content: center;
    box-shadow: 0 4px 12px rgba(217,75,61,0.38);
  }
  .a1-chaos-title { position: absolute; left: 0; right: 0; top: 416px; text-align: center; }
  .a1-chaos-title h1 { font-size: 76px; font-weight: 700; letter-spacing: -0.036em; color: #171717; }
  .a1-chaos-title p { font-size: 26px; color: #6e6a63; margin-top: 16px; font-weight: 500; }

  .a1-ripple {
    position: absolute; left: 960px; top: 440px;
    width: 140px; height: 140px; margin: -70px 0 0 -70px;
    border-radius: 50%; border: 3px solid #d97757; opacity: 0;
  }
  .a1-brand {
    position: absolute; inset: 0;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    opacity: 0;
  }
  .a1-logo-box {
    width: 148px; height: 148px; border-radius: 36px;
    box-shadow: 0 26px 68px rgba(24,21,17,0.18), 0 0 0 1px rgba(24,21,17,0.08);
    overflow: hidden; margin-bottom: 34px;
  }
  .a1-logo-box img { width: 100%; height: 100%; display: block; }
  .a1-brand-name { font-size: 86px; font-weight: 700; letter-spacing: -0.04em; color: #171717; line-height: 1.04; }
  .a1-brand-tag { font-size: 36px; font-weight: 500; color: #54514b; margin-top: 18px; letter-spacing: -0.02em; }
  .a1-palette { display: flex; gap: 14px; margin-top: 38px; }
  .a1-pdot { width: 14px; height: 14px; border-radius: 50%; }

  /* ================= ACT 2: SOURCES & ROUTING ================= */
  .src-tile {
    position: absolute; left: 92px; width: 222px; height: 68px;
    border-radius: 16px; background: #fff; border: 1px solid #dfd9ce;
    box-shadow: 0 10px 26px rgba(24,21,17,0.06);
    display: flex; align-items: center; gap: 13px; padding: 0 16px 0 14px;
    font-size: 18.5px; font-weight: 600; color: #1d1d1b;
  }
  .src-live {
    margin-left: auto; width: 9px; height: 9px; border-radius: 50%; background: #266b44;
    box-shadow: 0 0 0 4px rgba(38,107,68,0.16);
  }
  .funnel-card {
    position: absolute; left: 374px; top: 446px; width: 156px; height: 164px;
    border-radius: 22px; background: #fff; border: 1.5px solid #d9d3c7;
    box-shadow: 0 18px 42px rgba(24,21,17,0.08);
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px;
  }
  .funnel-label { font-size: 15px; font-weight: 600; color: #4a4845; }
  .noise-pill {
    position: absolute; left: 392px; top: 642px;
    padding: 6px 14px; border-radius: 999px;
    background: #ece8e0; color: #8c877f; font-size: 13.5px; font-weight: 500;
    border: 1px dashed #ccc6ba;
  }
  .hub-card {
    position: absolute; left: 644px; width: 344px;
    border-radius: 22px; background: #fff; border: 1.5px solid #dfd9ce;
    box-shadow: 0 22px 54px rgba(24,21,17,0.09); overflow: hidden;
  }
  .hub-stripe { height: 6px; width: 100%; }
  .hub-inner { padding: 20px 24px 22px; }
  .hub-head { display: flex; align-items: center; gap: 14px; }
  .hub-head img { width: 46px; height: 46px; border-radius: 12px; }
  .hub-bot-ico {
    width: 46px; height: 46px; border-radius: 12px; background: #f1eef9;
    border: 1px solid rgba(104,85,166,0.28);
    display: flex; align-items: center; justify-content: center;
  }
  .hub-title { font-size: 22.5px; font-weight: 700; color: #171717; letter-spacing: -0.02em; }
  .hub-sub { font-size: 14px; color: #73706a; margin-top: 2px; }
  .hub-chips { display: flex; gap: 8px; margin-top: 16px; }
  .hchip {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 6px 11px; border-radius: 10px; font-size: 13.5px; font-weight: 600;
    background: #f5f2fa; color: #503f8a; border: 1px solid rgba(104,85,166,0.22);
  }
  .signal-pill {
    position: absolute;
    padding: 9px 16px; border-radius: 999px;
    font-size: 14.5px; font-weight: 600; white-space: nowrap;
    box-shadow: 0 10px 26px rgba(23,23,23,0.12);
    display: inline-flex; align-items: center; gap: 8px;
  }
  .sig-blue { background: #234c63; color: #fff; }
  .sig-terra { background: #d97757; color: #fff; }

  /* ================= ACT 3: DARK MULTI-AGENT WORKBENCH ================= */
  .dev-node {
    position: absolute; left: 86px; width: 396px;
    border-radius: 20px; background: rgba(24,24,30,0.92);
    border: 1px solid rgba(255,255,255,0.10);
    box-shadow: 0 20px 52px rgba(0,0,0,0.45);
    padding: 20px 22px;
  }
  .dev-head {
    display: flex; align-items: center; gap: 11px; margin-bottom: 15px;
    font-size: 18px; font-weight: 600; color: #f2f1ee;
  }
  .dev-online {
    margin-left: auto; font-size: 12.5px; font-weight: 600; color: #6bc48c;
    background: rgba(107,196,140,0.13); padding: 3px 10px; border-radius: 999px;
    border: 1px solid rgba(107,196,140,0.28);
  }
  .ag-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .ag-chip {
    display: flex; align-items: center; gap: 10px;
    padding: 11px 13px; border-radius: 12px;
    background: rgba(255,255,255,0.045); border: 1px solid rgba(255,255,255,0.08);
    font-size: 14.5px; font-weight: 500; color: #dedcd6;
  }
  .ag-chip img { width: 20px; height: 20px; flex-shrink: 0; }
  .ag-chip.active {
    background: rgba(217,119,87,0.16); border-color: rgba(217,119,87,0.58);
    color: #fff; box-shadow: 0 0 24px rgba(217,119,87,0.22);
  }
  .callout-ring {
    position: absolute; border-radius: 16px;
    border: 2.5px solid #e48768;
    box-shadow: 0 0 0 6px rgba(228,135,104,0.16), 0 0 38px rgba(228,135,104,0.34);
    pointer-events: none; z-index: 30;
  }
  .callout-pill {
    position: absolute; z-index: 35;
    display: inline-flex; align-items: center; gap: 9px;
    padding: 11px 20px; border-radius: 999px;
    background: rgba(22,22,28,0.95); color: #fff;
    border: 1.5px solid rgba(228,135,104,0.65);
    box-shadow: 0 18px 44px rgba(0,0,0,0.55);
    font-size: 16.5px; font-weight: 600; letter-spacing: -0.01em; white-space: nowrap;
  }

  /* ================= ACT 4: INBOX ACCEPTANCE ================= */
  .approve-toast {
    position: absolute; z-index: 40;
    display: inline-flex; align-items: center; gap: 11px;
    padding: 14px 26px; border-radius: 999px;
    background: #175c38; color: #ffffff;
    font-size: 19px; font-weight: 600;
    box-shadow: 0 24px 60px rgba(23,92,56,0.36), 0 0 0 2px rgba(120,200,150,0.45);
    white-space: nowrap;
  }
  .cursor-dot {
    position: absolute; z-index: 45;
    width: 32px; height: 32px; margin: -16px 0 0 -16px;
    border-radius: 50%;
    background: rgba(217,119,87,0.28); border: 3px solid #d97757;
    box-shadow: 0 6px 20px rgba(217,119,87,0.4);
  }
  .click-ring {
    position: absolute; z-index: 44;
    width: 44px; height: 44px; margin: -22px 0 0 -22px;
    border-radius: 50%; border: 3px solid #266b44; opacity: 0;
  }

  /* ================= ACT 5: VAULT & ECOSYSTEM ================= */
  .vault-badge {
    padding: 10px 20px; border-radius: 999px;
    background: #ffffff; border: 1.5px solid #dfd9ce;
    box-shadow: 0 14px 32px rgba(24,21,17,0.10);
    font-size: 16px; font-weight: 600; color: #1d1d1b;
    display: inline-flex; align-items: center; gap: 9px;
  }
  .tray-float {
    position: absolute; border-radius: 18px; overflow: hidden;
    box-shadow: 0 28px 66px rgba(24,21,17,0.19), 0 0 0 1px rgba(24,21,17,0.08);
  }
  .tray-float img { width: 100%; display: block; }
  .sync-badge {
    position: absolute;
    padding: 10px 18px; border-radius: 999px;
    background: #171717; color: #faf8f5;
    font-size: 15px; font-weight: 600;
    box-shadow: 0 14px 36px rgba(23,23,23,0.24);
    display: inline-flex; align-items: center; gap: 8px;
    white-space: nowrap;
  }

  /* ================= ACT 6: FINALE ================= */
  .finale-wrap {
    position: absolute; inset: 0;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
  }
  .f-glow {
    position: absolute; left: 50%; top: 44%; transform: translate(-50%, -50%);
    width: 740px; height: 740px; border-radius: 50%;
    background: radial-gradient(circle, rgba(217,119,87,0.20) 0%, rgba(104,85,166,0.09) 40%, rgba(20,20,20,0) 70%);
  }
  .f-logo-row { display: flex; align-items: center; gap: 24px; margin-bottom: 24px; position: relative; z-index: 2; }
  .f-logo-row img { width: 100px; height: 100px; border-radius: 26px; box-shadow: 0 20px 56px rgba(0,0,0,0.45); }
  .f-logo-row span { font-size: 74px; font-weight: 700; letter-spacing: -0.036em; color: #f6f4ef; }
  .f-tag { font-size: 32px; font-weight: 500; color: #b7b3ab; margin-bottom: 48px; position: relative; z-index: 2; letter-spacing: -0.015em; }
  .f-agents { display: flex; gap: 16px; margin-bottom: 32px; position: relative; z-index: 2; }
  .f-ag {
    display: flex; align-items: center; gap: 11px;
    padding: 13px 22px; border-radius: 14px;
    background: rgba(255,255,255,0.055); border: 1px solid rgba(255,255,255,0.11);
    font-size: 18px; font-weight: 500; color: #eceae4;
  }
  .f-ag img { width: 24px; height: 24px; }
  .f-plats { font-size: 18px; color: #8c8880; letter-spacing: 0.04em; margin-bottom: 44px; position: relative; z-index: 2; }
  .f-cta {
    padding: 15px 34px; border-radius: 999px;
    background: #d97757; color: #fff; font-size: 21px; font-weight: 600;
    box-shadow: 0 18px 46px rgba(217,119,87,0.38); position: relative; z-index: 2;
  }
</style>
</head>
<body>
<div class="stage">

  <!-- ==================== ACT 1: CHAOS -> BRAND (0.0s - 6.5s) ==================== -->
  <section id="act1" class="scene bg-paper">
    <div class="dot-grid"></div>

    <div id="a1-chaos-title" class="a1-chaos-title">
      <h1>${T('太多窗口，太多 AI', 'Too many tabs. Too many AIs.')}</h1>
      <p>${T('消息散落各处 · 会话来回切换', 'Scattered chats. Endless tab switching.')}</p>
    </div>

    <div id="cc-0" class="chaos-card" data-x="295" data-y="186" data-r="-6">
      <div class="ico-well" style="background:#fceeed">${ICO.gmail}</div>
      <div><div class="chaos-name">Gmail</div><div class="chaos-sub">${T('14 封未读', '14 unread')}</div></div>
      <span class="badge-red">14</span>
    </div>
    <div id="cc-1" class="chaos-card" data-x="1305" data-y="174" data-r="5">
      <div class="ico-well" style="background:#eaf3fc">${ICO.feishu}</div>
      <div><div class="chaos-name">${T('飞书群聊', 'Feishu')}</div><div class="chaos-sub">${T('导师 @了你', '@mentioned')}</div></div>
      <span class="badge-red">23</span>
    </div>
    <div id="cc-2" class="chaos-card" data-x="210" data-y="658" data-r="4">
      <div class="ico-well" style="background:#eaf6ef">${ICO.wechat}</div>
      <div><div class="chaos-name">${T('微信', 'WeChat')}</div><div class="chaos-sub">${T('47 条新消息', '47 messages')}</div></div>
      <span class="badge-red">47</span>
    </div>
    <div id="cc-3" class="chaos-card" data-x="1365" data-y="654" data-r="-5">
      <div class="ico-well" style="background:#faede8"><img src="${brand('claude-color.svg')}" style="width:26px;height:26px" /></div>
      <div><div class="chaos-name">Claude Code</div><div class="chaos-sub">Terminal #4</div></div>
      <span class="badge-red">!</span>
    </div>
    <div id="cc-4" class="chaos-card" data-x="595" data-y="756" data-r="-3">
      <div class="ico-well" style="background:#eef0fb"><img src="${brand('codex-color.svg')}" style="width:26px;height:26px" /></div>
      <div><div class="chaos-name">OpenAI Codex</div><div class="chaos-sub">SSH · GPU</div></div>
      <span class="badge-red">2</span>
    </div>
    <div id="cc-5" class="chaos-card" data-x="1065" data-y="764" data-r="4">
      <div class="ico-well" style="background:#fcf4e8"><img src="${brand('slack-color.svg')}" style="width:26px;height:26px" /></div>
      <div><div class="chaos-name">Slack</div><div class="chaos-sub">${T('新需求待排期', 'New request')}</div></div>
      <span class="badge-red">9</span>
    </div>

    <div id="a1-ripple" class="a1-ripple"></div>

    <div id="a1-brand" class="a1-brand">
      <div class="a1-logo-box"><img src="${logoSvgData}" /></div>
      <div class="a1-brand-name">AnywhereAI</div>
      <div class="a1-brand-tag">${T('你的个人 AI 总管', 'Your personal AI chief.')}</div>
      <div class="a1-palette">
        <span class="a1-pdot" style="background:#2e5f7a"></span>
        <span class="a1-pdot" style="background:#6855a6"></span>
        <span class="a1-pdot" style="background:#266b44"></span>
        <span class="a1-pdot" style="background:#d97757"></span>
      </div>
    </div>
  </section>

  <!-- ==================== ACT 2: SOURCES & ROUTING (6.5s - 14.5s) ==================== -->
  <section id="act2" class="scene bg-paper">
    <div class="dot-grid"></div>
    <div id="a2-hdr" class="hdr">
      <div class="eyebrow ey-blue">${T('01 · 信息源与自动路由', '01 · SOURCES & ROUTING')}</div>
      <div class="headline">${T('盯住消息，自动分派', 'Watches sources. Routes work.')}</div>
    </div>
    <div class="wm">
      <div class="wm-brand"><img src="${logoSvgData}" /><span>AnywhereAI</span></div>
    </div>

    <svg id="a2-svg" viewBox="0 0 1920 1080" width="1920" height="1080" style="position:absolute;inset:0;pointer-events:none">
      <defs>
        <filter id="glowSoft" x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="5" result="b" />
          <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
        </filter>
      </defs>
      <!-- 5 source wires into funnel -->
      <path id="w-s0" d="M 314 320 C 348 320, 348 505, 374 505" fill="none" stroke="#c8c1b5" stroke-width="2.4" />
      <path id="w-s1" d="M 314 418 C 348 418, 348 518, 374 518" fill="none" stroke="#c8c1b5" stroke-width="2.4" />
      <path id="w-s2" d="M 314 516 L 374 528" fill="none" stroke="#c8c1b5" stroke-width="2.4" />
      <path id="w-s3" d="M 314 614 C 348 614, 348 540, 374 540" fill="none" stroke="#c8c1b5" stroke-width="2.4" />
      <path id="w-s4" d="M 314 712 C 348 712, 348 552, 374 552" fill="none" stroke="#c8c1b5" stroke-width="2.4" />

      <!-- Funnel -> Calendar direct (clean high blue arch into new Today right-column calendar!) -->
      <path id="w-cal" d="M 452 446 C 460 286, 860 264, 1086 355" fill="none" stroke="#2e5f7a" stroke-width="2.8" stroke-dasharray="8 6" />
      <!-- Funnel -> Chief (terracotta) -->
      <path id="w-chief" d="M 530 528 L 644 528" fill="none" stroke="#d97757" stroke-width="3.4" />
      <!-- Chief -> Project Bot (plum) -->
      <path id="w-bot" d="M 816 588 L 816 690" fill="none" stroke="#6855a6" stroke-width="3.4" />
      <!-- Project Bot -> Today Preview (sage green) -->
      <path id="w-out" d="M 988 784 C 1044 784, 1052 676, 1086 676" fill="none" stroke="#266b44" stroke-width="3.2" />

      <!-- Animated glowing pulses -->
      <circle id="p-s1" cx="314" cy="418" r="7" fill="#d97757" filter="url(#glowSoft)" opacity="0" />
      <circle id="p-s2" cx="314" cy="516" r="6" fill="#2e5f7a" filter="url(#glowSoft)" opacity="0" />
      <circle id="p-cal" cx="452" cy="446" r="7.5" fill="#2e5f7a" filter="url(#glowSoft)" opacity="0" />
      <circle id="p-chief" cx="530" cy="528" r="8" fill="#d97757" filter="url(#glowSoft)" opacity="0" />
      <circle id="p-bot" cx="816" cy="588" r="8" fill="#6855a6" filter="url(#glowSoft)" opacity="0" />
    </svg>

    <!-- 5 Source Tiles with crisp colorful icon wells -->
    <div id="st-0" class="src-tile" style="top:286px"><div class="ico-well-sm" style="background:#fceeed">${ICO.gmail}</div><span>Gmail</span><i class="src-live"></i></div>
    <div id="st-1" class="src-tile" style="top:384px"><div class="ico-well-sm" style="background:#eaf3fc">${ICO.feishu}</div><span>${T('飞书', 'Feishu')}</span><i class="src-live"></i></div>
    <div id="st-2" class="src-tile" style="top:482px"><div class="ico-well-sm" style="background:#eaf6ef">${ICO.wechat}</div><span>${T('微信', 'WeChat')}</span><i class="src-live"></i></div>
    <div id="st-3" class="src-tile" style="top:580px"><div class="ico-well-sm" style="background:#fcf4e8"><img src="${brand('slack-color.svg')}" style="width:22px;height:22px" /></div><span>Slack</span><i class="src-live"></i></div>
    <div id="st-4" class="src-tile" style="top:678px">
      <div class="ico-well-sm" style="background:#e8f1f6;color:#2e5f7a">${ICO.calendar}</div>
      <span>${T('日历 / 纪要', 'Notes / Cal')}</span><i class="src-live"></i>
    </div>

    <!-- Filter Funnel -->
    <div id="a2-funnel" class="funnel-card">
      <svg width="52" height="52" viewBox="0 0 24 24" fill="none" stroke="#2e5f7a" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" fill="#e8f1f6" />
      </svg>
      <div class="funnel-label">${T('智能过滤', 'Smart Filter')}</div>
    </div>
    <div id="a2-noise" class="noise-pill">${T('群聊闲聊已滤除', 'Noise filtered')}</div>

    <!-- Chief Card -->
    <div id="a2-chief" class="hub-card" style="top:430px">
      <div class="hub-stripe" style="background:#d97757"></div>
      <div class="hub-inner">
        <div class="hub-head">
          <img src="${logoSvgData}" />
          <div>
            <div class="hub-title">${T('总管 Anywhere', 'Chief Anywhere')}</div>
            <div class="hub-sub">${T('统筹日常 · 按项目自动分流', 'Daily life · Routes projects')}</div>
          </div>
        </div>
      </div>
    </div>

    <!-- Dispatch Badge -->
    <div id="a2-disp" class="signal-pill" style="left:740px;top:621px;background:#f1eef9;color:#503f8a;border:1.5px solid rgba(104,85,166,0.38);box-shadow:none">
      ${ICO.arrowDown} ${T('派单项目管家', 'Project Dispatch')}
    </div>

    <!-- Project Bot Card -->
    <div id="a2-bot" class="hub-card" style="top:690px;border-color:rgba(104,85,166,0.4)">
      <div class="hub-stripe" style="background:#6855a6"></div>
      <div class="hub-inner">
        <div class="hub-head">
          <div class="hub-bot-ico">${ICO.bot}</div>
          <div>
            <div class="hub-title">${T('论文项目 A 管家', 'Paper-A Bot')}</div>
            <div class="hub-sub">${T('续聊历史会话 · 自动带入上下文', 'Resumes sessions · Carries context')}</div>
          </div>
        </div>
        <div class="hub-chips">
          <span id="hc-0" class="hchip">${ICO.folder} Repo</span>
          <span id="hc-1" class="hchip">${ICO.history} ${T('续聊', 'Resume')}</span>
          <span id="hc-2" class="hchip">${ICO.link} ${T('上下文', 'Context')}</span>
        </div>
      </div>
    </div>

    <!-- Signal Floating Pills (cleanly separated from dashed blue arch!) -->
    <div id="a2-sig-cal" class="signal-pill sig-blue" style="left:656px;top:276px">
      ${ICO.calendar} ${T('牙医复诊 · 10:00 → 自动入日程', 'Dentist · 10:00 → Scheduled')}
    </div>
    <div id="a2-sig-task" class="signal-pill sig-terra" style="left:552px;top:372px">
      ${ICO.flask} ${T('交叉实验 · Paper-A', 'Cross-Exp · Paper-A')}
    </div>

    <!-- Right Preview: Real Latest 2-Column Bento Today UI (exact 1320:820 aspect -> ZERO left/right cropping!) -->
    <div id="a2-today" class="mac-win" style="position:absolute;left:1084px;top:316px;width:776px;height:514px">
      <div class="mac-bar">
        <span class="tl" style="background:#ff5f57"></span><span class="tl" style="background:#febc2e"></span><span class="tl" style="background:#28c840"></span>
        <span class="mac-title">AnywhereAI — ${T('今日工作台', 'Today')}</span>
      </div>
      <div class="mac-body" style="height:482px">
        <img src="${uiImg('ui-today-light.png')}" style="object-fit:fill" />
      </div>
    </div>
  </section>

  <!-- ==================== ACT 3: MULTI-DEVICE DARK WORKBENCH (14.5s - 22.5s) ==================== -->
  <section id="act3" class="scene bg-obsidian">
    <div class="dot-grid-dark"></div>
    <div id="a3-hdr" class="hdr">
      <div class="eyebrow ey-green">${T('02 · 多设备 WORK AGENTS', '02 · MULTI-DEVICE WORK AGENTS')}</div>
      <div class="headline headline-dark">${T('所有 Agent，一处统一调度', 'Every agent. Every machine. One place.')}</div>
    </div>
    <div class="wm" style="color:#f3f2ee">
      <div class="wm-brand"><img src="${logoSvgData}" /><span>AnywhereAI</span></div>
    </div>

    <svg viewBox="0 0 1920 1080" width="1920" height="1080" style="position:absolute;inset:0;pointer-events:none">
      <path id="w-mac" d="M 482 418 C 516 418, 516 450, 548 450" fill="none" stroke="#e48768" stroke-width="2.6" stroke-dasharray="6 5" />
      <path id="w-pc"  d="M 482 706 C 516 706, 516 630, 548 630" fill="none" stroke="#6bc48c" stroke-width="2.6" stroke-dasharray="6 5" />
      <circle id="p-mac" cx="482" cy="418" r="6" fill="#e48768" opacity="0" />
      <circle id="p-pc"  cx="482" cy="706" r="6" fill="#6bc48c" opacity="0" />
    </svg>

    <div id="a3-mac" class="dev-node" style="top:284px">
      <div class="dev-head">
        <img src="${brand('apple.svg')}" style="width:20px;height:20px;filter:invert(1)" />
        <span>MacBook Pro</span>
        <span class="dev-online">● ${T('在线', 'Online')}</span>
      </div>
      <div class="ag-grid">
        <div class="ag-chip active"><img src="${brand('claude-color.svg')}" /><span>Claude Code</span></div>
        <div class="ag-chip"><img src="${brand('cursor.svg')}" style="filter:invert(1)" /><span>Cursor</span></div>
        <div class="ag-chip"><img src="${brand('antigravity-color.svg')}" /><span>Antigravity</span></div>
        <div class="ag-chip"><img src="${brand('deepseek-color.svg')}" /><span>DSH</span></div>
      </div>
    </div>

    <div id="a3-pc" class="dev-node" style="top:588px">
      <div class="dev-head">
        <img src="${brand('windows.svg')}" style="width:18px;height:18px;filter:invert(1)" />
        <span>${T('办公室 PC · SSH 集群', 'Office PC · SSH')}</span>
        <span class="dev-online">● ${T('在线', 'Online')}</span>
      </div>
      <div class="ag-grid">
        <div class="ag-chip active" style="border-color:rgba(107,196,140,0.55);background:rgba(107,196,140,0.14)"><img src="${brand('codex-color.svg')}" /><span>Codex</span></div>
        <div class="ag-chip"><img src="${brand('codebuddy-color.svg')}" /><span>CodeBuddy</span></div>
      </div>
    </div>

    <!-- Main Hero Dark Window: exact 1440:860 body ratio (1286 x 768) -->
    <div id="a3-win" class="mac-win dark" style="position:absolute;left:548px;top:222px;width:1286px;height:800px">
      <div class="mac-bar">
        <span class="tl" style="background:#ff5f57"></span><span class="tl" style="background:#febc2e"></span><span class="tl" style="background:#28c840"></span>
        <span class="mac-title" style="color:#d4d2cc">AnywhereAI — Claude Code @ MacBook Pro</span>
      </div>
      <div class="mac-body" style="height:768px">
        <img src="${uiImg('ui-chat-dark-workbench.png')}" />
      </div>
    </div>

    <!-- Spotlight Callout 1: NEW Scheme-B Multi-Tab Workspace Inspector -->
    <div id="a3-ring-1" class="callout-ring" style="left:1460px;top:252px;width:366px;height:466px;opacity:0"></div>
    <div id="a3-pill-1" class="callout-pill" style="left:1352px;top:738px;opacity:0">
      ${ICO.sparkles} ${T('新版多标签工作台 · Diff · 文件 · 终端', 'New Multi-Tab Inspector · Diff · Files')}
    </div>

    <!-- Spotlight Callout 2: NEW Compact Composer Bar (aligned cleanly with updated wider left sidebar!) -->
    <div id="a3-ring-2" class="callout-ring" style="left:842px;top:926px;width:616px;height:82px;border-color:#6bc48c;box-shadow:0 0 0 6px rgba(107,196,140,0.16),0 0 36px rgba(107,196,140,0.32);opacity:0"></div>
    <div id="a3-pill-2" class="callout-pill" style="left:904px;top:856px;border-color:rgba(107,196,140,0.7);opacity:0">
      ${ICO.sliders} ${T('原生模型 · 权限模式 · 一键切换', 'Native Models · Permission Modes')}
    </div>
  </section>

  <!-- ==================== ACT 4: INBOX ACCEPTANCE WITH PROOF (22.5s - 30.5s) ==================== -->
  <section id="act4" class="scene bg-paper">
    <div class="dot-grid"></div>
    <div id="a4-hdr" class="hdr">
      <div class="eyebrow ey-terra">${T('03 · 收件箱统一验收', '03 · CENTRALIZED INBOX')}</div>
      <div class="headline">${T('带着成果回执，一处验收', 'Finished work returns with proof.')}</div>
    </div>
    <div class="wm">
      <div class="wm-brand"><img src="${logoSvgData}" /><span>AnywhereAI</span></div>
    </div>

    <!-- Left/Center Large macOS Inbox Window: EXACT 1320:820 body ratio (1224 x 760) -> ZERO bottom clipping! -->
    <div id="a4-win" class="mac-win" style="position:absolute;left:86px;top:226px;width:1224px;height:792px">
      <div class="mac-bar">
        <span class="tl" style="background:#ff5f57"></span><span class="tl" style="background:#febc2e"></span><span class="tl" style="background:#28c840"></span>
        <span class="mac-title">AnywhereAI — ${T('收件箱验收', 'Inbox Review')}</span>
      </div>
      <div class="mac-body" style="height:760px">
        <img id="a4-img-card" src="${uiImg('ui-inbox-acceptance.png')}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:top left" />
        <img id="a4-img-html" src="${uiImg('ui-inbox-html.png')}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:top left;opacity:0" />
      </div>
    </div>

    <!-- Animated Cursor + Click Ripple calibrated dead-center on the updated pill Accept button (596, 968) -->
    <div id="a4-cursor" class="cursor-dot" style="left:820px;top:740px;opacity:0"></div>
    <div id="a4-ring" class="click-ring" style="left:596px;top:968px"></div>
    <div id="a4-toast" class="approve-toast" style="left:416px;top:852px;opacity:0">
      ${ICO.check} ${T('验收通过 · 待办自动完成 · 同步文档库', 'Approved · To-do completed · Synced to Vault')}
    </div>

    <!-- Floating Right iPhone with exact 390:844 body ratio (336 x 727) so Accept button is 100% visible! -->
    <div id="a4-phone" class="iphone" style="position:absolute;left:1428px;top:218px;width:356px;height:783px">
      <div class="iphone-screen">
        ${iphoneStatusBar(false)}
        <div class="iphone-body"><img src="${uiImg('ui-mobile-acceptance.png')}" style="object-fit:fill" /></div>
      </div>
    </div>
    <div id="a4-phone-tag" class="sync-badge" style="left:1474px;top:1016px;opacity:0">
      ${ICO.phone} ${T('手机随时看报告、点通过', 'Review & approve on mobile')}
    </div>
  </section>

  <!-- ==================== ACT 5: MARKDOWN VAULT + EVERY DEVICE (30.5s - 37.5s) ==================== -->
  <section id="act5" class="scene bg-paper">
    <div class="dot-grid"></div>
    <div id="a5-hdr" class="hdr">
      <div class="eyebrow ey-sage">${T('04 · MARKDOWN 文档库 × 全端同步', '04 · MARKDOWN VAULT · EVERY DEVICE')}</div>
      <div class="headline">${T('结果自动沉淀，多端实时同步', 'Saved to Markdown. Synced everywhere.')}</div>
    </div>
    <div class="wm">
      <div class="wm-brand"><img src="${logoSvgData}" /><span>AnywhereAI</span></div>
    </div>

    <!-- Left/Center Markdown Vault Window: exact 1320:820 ratio (1168 x 726 body) -->
    <div id="a5-win" class="mac-win" style="position:absolute;left:86px;top:228px;width:1168px;height:758px">
      <div class="mac-bar">
        <span class="tl" style="background:#ff5f57"></span><span class="tl" style="background:#febc2e"></span><span class="tl" style="background:#28c840"></span>
        <span class="mac-title">AnywhereAI — ${T('Markdown 文档库', 'Markdown Vault')}</span>
      </div>
      <div class="mac-body" style="height:726px">
        <img src="${uiImg('ui-docs-vault.png')}" />
      </div>
    </div>

    <!-- Bottom Floating Vault Pills (clean crisp SVG icons) -->
    <div id="a5-badges" style="position:absolute;left:98px;top:1004px;display:flex;gap:16px">
      <div id="vb-0" class="vault-badge">${ICO.fileText} ${T('纯文本 .md', 'Plain .md')}</div>
      <div id="vb-1" class="vault-badge" style="border-color:rgba(104,85,166,0.35);color:#503f8a">${ICO.undo} ${T('AI 改动一键撤销', '1-Click AI Undo')}</div>
      <div id="vb-2" class="vault-badge" style="border-color:rgba(38,107,68,0.32);color:#1d5736">${ICO.lock} ${T('sealed/ 私密隔离', 'sealed/ Private')}</div>
    </div>

    <!-- Right Multi-Device Ecosystem (cleanly inside 1080p frame with zero bottom clip!) -->
    <div id="a5-pet" style="position:absolute;left:1468px;top:122px;z-index:22;opacity:0">
      ${petSvg}
    </div>
    <div id="a5-tray" class="tray-float" style="left:1292px;top:192px;width:356px">
      <img src="${uiImg('ui-desktop-tray.png')}" />
    </div>

    <!-- Dark Mobile iPhone with exact 390:844 body ratio (294 x 636) so the brand-new 2-row composer is 100% visible! -->
    <div id="a5-phone" class="iphone" style="position:absolute;left:1516px;top:352px;width:314px;height:692px;z-index:25">
      <div class="iphone-screen">
        ${iphoneStatusBar(true)}
        <div class="iphone-body"><img src="${uiImg('ui-mobile-chat-dark.png')}" style="object-fit:fill" /></div>
      </div>
    </div>

    <div id="a5-sync" class="sync-badge" style="left:1290px;top:886px;z-index:30">
      <span style="width:9px;height:9px;border-radius:50%;background:#6bc48c;display:inline-block"></span>
      ${T('7×24 云端同步', '24/7 Cloud Sync')}
    </div>
  </section>

  <!-- ==================== ACT 6: FINALE (37.5s - 42.0s) ==================== -->
  <section id="act6" class="scene bg-obsidian">
    <div class="dot-grid-dark"></div>
    <div class="f-glow"></div>
    <div id="a6-wrap" class="finale-wrap">
      <div id="a6-logo" class="f-logo-row">
        <img src="${logoSvgData}" />
        <span>AnywhereAI</span>
      </div>
      <div id="a6-tag" class="f-tag">${T('开源 · 自托管 · 你的个人 AI 总管', 'Open-source. Self-hosted. Your personal AI chief.')}</div>
      <div id="a6-agents" class="f-agents">
        <div class="f-ag"><img src="${brand('claude-color.svg')}" />Claude Code</div>
        <div class="f-ag"><img src="${brand('codex-color.svg')}" />Codex</div>
        <div class="f-ag"><img src="${brand('cursor.svg')}" style="filter:invert(1)" />Cursor</div>
        <div class="f-ag"><img src="${brand('antigravity-color.svg')}" />Antigravity</div>
        <div class="f-ag"><img src="${brand('deepseek-color.svg')}" />DSH</div>
        <div class="f-ag"><img src="${brand('codebuddy-color.svg')}" />CodeBuddy</div>
      </div>
      <div id="a6-plats" class="f-plats">macOS · Windows · Linux · iOS · Android · 24/7 Server</div>
      <div id="a6-cta" class="f-cta">github.com/Fanzy27/AnywhereAI</div>
    </div>
  </section>

  <div id="prog-bar" style="position:absolute;left:0;bottom:0;height:4px;width:0%;background:linear-gradient(90deg,#2e5f7a,#6855a6,#d97757);z-index:99"></div>
</div>

<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const prog = (t, a, b) => clamp((t - a) / Math.max(0.0001, b - a));
  const lerp = (a, b, p) => a + (b - a) * p;
  const easeOutCubic = (x) => 1 - Math.pow(1 - clamp(x), 3);
  const easeOutQuint = (x) => 1 - Math.pow(1 - clamp(x), 5);
  const easeInOutCubic = (x) => {
    x = clamp(x);
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  };
  const easeOutBack = (x) => {
    const c1 = 1.45, c3 = c1 + 1;
    x = clamp(x);
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  };

  const pathMeta = {};
  for (const id of ['w-s0','w-s1','w-s2','w-s3','w-s4','w-cal','w-chief','w-bot','w-out','w-mac','w-pc']) {
    const el = $(id);
    if (el) pathMeta[id] = { el, len: el.getTotalLength() };
  }
  function setPathDraw(id, p, dashPattern = null) {
    const m = pathMeta[id];
    if (!m) return;
    if (dashPattern) {
      m.el.style.opacity = String(clamp(p));
      m.el.style.strokeDashoffset = String(-p * 36);
    } else {
      m.el.style.strokeDasharray = String(m.len);
      m.el.style.strokeDashoffset = String(m.len * (1 - clamp(p)));
    }
  }
  function moveDotOnPath(dotId, pathId, p, alpha = 1) {
    const dot = $(dotId), m = pathMeta[pathId];
    if (!dot || !m) return;
    if (p <= 0 || p >= 1) { dot.setAttribute('opacity', '0'); return; }
    const pt = m.el.getPointAtLength(m.len * clamp(p));
    dot.setAttribute('cx', pt.x.toFixed(1));
    dot.setAttribute('cy', pt.y.toFixed(1));
    const fade = Math.min(1, p * 6, (1 - p) * 6);
    dot.setAttribute('opacity', (fade * alpha).toFixed(3));
  }

  function sceneAlpha(t, start, end, fadeIn = 0.55, fadeOut = 0.55) {
    if (t < start - 0.05 || t > end + 0.05) return 0;
    const fi = fadeIn > 0 ? easeInOutCubic(prog(t, start, start + fadeIn)) : 1;
    const fo = fadeOut > 0 ? 1 - easeInOutCubic(prog(t, end - fadeOut, end)) : 1;
    return fi * fo;
  }

  const chaosCards = Array.from({ length: 6 }, (_, i) => {
    const el = $('cc-' + i);
    return { el, x: Number(el.dataset.x), y: Number(el.dataset.y), r: Number(el.dataset.r) };
  });

  window.__seekTo = function seekTo(t) {
    $('prog-bar').style.width = ((t / 42.0) * 100).toFixed(3) + '%';

    // ==================== ACT 1 (0.0s - 6.8s) ====================
    const a1 = $('act1');
    const a1Op = sceneAlpha(t, 0.0, 6.9, 0.25, 0.6);
    a1.style.opacity = a1Op.toFixed(4);
    if (a1Op > 0) {
      const collapse = easeInOutCubic(prog(t, 2.55, 3.65));
      const chaosFade = 1 - easeInOutCubic(prog(t, 2.35, 3.25));
      const titleIn = easeOutCubic(prog(t, 0.15, 0.85));
      $('a1-chaos-title').style.opacity = (titleIn * chaosFade).toFixed(4);
      $('a1-chaos-title').style.transform = \`translateY(\${lerp(24, 0, titleIn) - collapse * 20}px) scale(\${lerp(1, 0.92, collapse)})\`;

      chaosCards.forEach((c, idx) => {
        const enter = easeOutBack(prog(t, 0.15 + idx * 0.12, 0.75 + idx * 0.12));
        const bob = Math.sin(t * 2.4 + idx * 1.1) * 7 * (1 - collapse);
        const cx = lerp(c.x, 860, collapse);
        const cy = lerp(c.y, 440, collapse) + bob;
        const rot = lerp(c.r, c.r * 3.5, collapse);
        const sc = lerp(0.82, 1.0, enter) * lerp(1.0, 0.15, collapse);
        const op = clamp(enter) * (1 - clamp(prog(t, 3.25, 3.62)));
        c.el.style.left = cx.toFixed(1) + 'px';
        c.el.style.top = cy.toFixed(1) + 'px';
        c.el.style.opacity = op.toFixed(4);
        c.el.style.transform = \`rotate(\${rot.toFixed(2)}deg) scale(\${sc.toFixed(3)})\`;
      });

      const rip = prog(t, 3.45, 4.65);
      $('a1-ripple').style.opacity = (rip > 0 && rip < 1 ? (1 - rip) * 0.65 : 0).toFixed(4);
      $('a1-ripple').style.transform = \`scale(\${lerp(0.6, 5.2, easeOutCubic(rip)).toFixed(3)})\`;

      const bIn = easeOutBack(prog(t, 3.45, 4.35));
      const bOp = easeOutCubic(prog(t, 3.40, 4.05));
      $('a1-brand').style.opacity = bOp.toFixed(4);
      $('a1-brand').style.transform = \`scale(\${lerp(0.84, 1.0, bIn).toFixed(4)})\`;
    }

    // ==================== ACT 2 (6.3s - 14.8s) ====================
    const a2 = $('act2');
    const a2Op = sceneAlpha(t, 6.3, 14.9, 0.6, 0.6);
    a2.style.opacity = a2Op.toFixed(4);
    if (a2Op > 0) {
      const hIn = easeOutCubic(prog(t, 6.5, 7.2));
      $('a2-hdr').style.opacity = hIn.toFixed(4);
      $('a2-hdr').style.transform = \`translateY(\${lerp(20, 0, hIn)}px)\`;

      for (let i = 0; i < 5; i++) {
        const p = easeOutCubic(prog(t, 6.8 + i * 0.11, 7.45 + i * 0.11));
        const el = $('st-' + i);
        el.style.opacity = p.toFixed(4);
        el.style.transform = \`translateX(\${lerp(-36, 0, p)}px)\`;
        setPathDraw('w-s' + i, easeOutCubic(prog(t, 7.35 + i * 0.08, 8.05 + i * 0.08)));
      }

      const fIn = easeOutBack(prog(t, 7.3, 8.0));
      $('a2-funnel').style.opacity = clamp(fIn).toFixed(4);
      $('a2-funnel').style.transform = \`scale(\${lerp(0.84, 1, fIn)})\`;

      const nP = prog(t, 8.2, 9.6);
      const nOp = easeOutCubic(prog(t, 8.2, 8.65)) * (1 - 0.35 * prog(t, 9.5, 11.0));
      $('a2-noise').style.opacity = nOp.toFixed(4);
      $('a2-noise').style.transform = \`translateY(\${lerp(-14, 10, easeOutCubic(nP))}px)\`;

      moveDotOnPath('p-s1', 'w-s1', prog(t, 7.8, 8.75));
      moveDotOnPath('p-s2', 'w-s2', prog(t, 8.05, 8.95));

      setPathDraw('w-chief', easeOutCubic(prog(t, 8.65, 9.35)));
      moveDotOnPath('p-chief', 'w-chief', prog(t, 8.8, 9.75));
      const cIn = easeOutBack(prog(t, 8.85, 9.6));
      $('a2-chief').style.opacity = clamp(cIn).toFixed(4);
      $('a2-chief').style.transform = \`scale(\${lerp(0.9, 1, cIn)})\`;

      const sigTaskIn = easeOutCubic(prog(t, 8.65, 9.25));
      $('a2-sig-task').style.opacity = sigTaskIn.toFixed(4);
      $('a2-sig-task').style.transform = \`translateY(\${lerp(12, 0, sigTaskIn)}px)\`;

      setPathDraw('w-cal', prog(t, 9.1, 14.5), true);
      moveDotOnPath('p-cal', 'w-cal', prog(t, 9.2, 10.7));
      const sigCalIn = easeOutCubic(prog(t, 9.45, 10.15));
      $('a2-sig-cal').style.opacity = sigCalIn.toFixed(4);
      $('a2-sig-cal').style.transform = \`translateY(\${lerp(14, 0, sigCalIn)}px)\`;

      setPathDraw('w-bot', easeOutCubic(prog(t, 9.85, 10.5)));
      moveDotOnPath('p-bot', 'w-bot', prog(t, 9.95, 10.95));
      $('a2-disp').style.opacity = easeOutCubic(prog(t, 10.0, 10.55)).toFixed(4);

      const bIn = easeOutBack(prog(t, 10.35, 11.1));
      $('a2-bot').style.opacity = clamp(bIn).toFixed(4);
      $('a2-bot').style.transform = \`translateY(\${lerp(22, 0, clamp(bIn))}px) scale(\${lerp(0.94, 1, bIn)})\`;

      for (let i = 0; i < 3; i++) {
        const cp = easeOutBack(prog(t, 10.9 + i * 0.22, 11.35 + i * 0.22));
        const ce = $('hc-' + i);
        ce.style.opacity = clamp(cp).toFixed(4);
        ce.style.transform = \`scale(\${lerp(0.85, 1, cp)})\`;
      }

      setPathDraw('w-out', easeOutCubic(prog(t, 11.1, 11.8)));
      const todIn = easeOutQuint(prog(t, 11.0, 12.15));
      $('a2-today').style.opacity = todIn.toFixed(4);
      $('a2-today').style.transform = \`translateX(\${lerp(68, 0, todIn)}px) perspective(1400px) rotateY(\${lerp(-6, -1.5, todIn)}deg)\`;
    }

    // ==================== ACT 3 (14.3s - 22.8s) ====================
    const a3 = $('act3');
    const a3Op = sceneAlpha(t, 14.3, 22.9, 0.65, 0.6);
    a3.style.opacity = a3Op.toFixed(4);
    if (a3Op > 0) {
      const hIn = easeOutCubic(prog(t, 14.6, 15.35));
      $('a3-hdr').style.opacity = hIn.toFixed(4);
      $('a3-hdr').style.transform = \`translateY(\${lerp(20, 0, hIn)}px)\`;

      const macIn = easeOutCubic(prog(t, 15.0, 15.8));
      $('a3-mac').style.opacity = macIn.toFixed(4);
      $('a3-mac').style.transform = \`translateX(\${lerp(-40, 0, macIn)}px)\`;

      const pcIn = easeOutCubic(prog(t, 15.3, 16.1));
      $('a3-pc').style.opacity = pcIn.toFixed(4);
      $('a3-pc').style.transform = \`translateX(\${lerp(-40, 0, pcIn)}px)\`;

      setPathDraw('w-mac', prog(t, 15.4, 22.8), true);
      setPathDraw('w-pc', prog(t, 15.6, 22.8), true);
      moveDotOnPath('p-mac', 'w-mac', (t * 0.75) % 1, macIn);
      moveDotOnPath('p-pc', 'w-pc', ((t + 0.5) * 0.75) % 1, pcIn);

      const wIn = easeOutQuint(prog(t, 15.1, 16.4));
      $('a3-win').style.opacity = wIn.toFixed(4);
      $('a3-win').style.transform = \`translateY(\${lerp(36, 0, wIn)}px) scale(\${lerp(0.95, 1.0, wIn)})\`;

      const c1In = easeOutCubic(prog(t, 17.0, 17.55));
      const c1Out = 1 - easeOutCubic(prog(t, 19.25, 19.7));
      const c1 = c1In * c1Out;
      $('a3-ring-1').style.opacity = c1.toFixed(4);
      $('a3-pill-1').style.opacity = c1.toFixed(4);
      $('a3-pill-1').style.transform = \`translateY(\${lerp(14, 0, c1In)}px)\`;

      const c2In = easeOutCubic(prog(t, 19.65, 20.2));
      const c2Out = 1 - easeOutCubic(prog(t, 22.0, 22.45));
      const c2 = c2In * c2Out;
      $('a3-ring-2').style.opacity = c2.toFixed(4);
      $('a3-pill-2').style.opacity = c2.toFixed(4);
      $('a3-pill-2').style.transform = \`translateY(\${lerp(14, 0, c2In)}px)\`;
    }

    // ==================== ACT 4 (22.3s - 30.8s) ====================
    const a4 = $('act4');
    const a4Op = sceneAlpha(t, 22.3, 30.9, 0.6, 0.6);
    a4.style.opacity = a4Op.toFixed(4);
    if (a4Op > 0) {
      const hIn = easeOutCubic(prog(t, 22.55, 23.25));
      $('a4-hdr').style.opacity = hIn.toFixed(4);
      $('a4-hdr').style.transform = \`translateY(\${lerp(20, 0, hIn)}px)\`;

      const wIn = easeOutQuint(prog(t, 22.75, 23.85));
      $('a4-win').style.opacity = wIn.toFixed(4);
      $('a4-win').style.transform = \`translateY(\${lerp(32, 0, wIn)}px) scale(\${lerp(0.96, 1.0, wIn)})\`;

      const htmlShow = easeInOutCubic(prog(t, 24.55, 25.15)) * (1 - easeInOutCubic(prog(t, 27.25, 27.8)));
      $('a4-img-html').style.opacity = htmlShow.toFixed(4);
      $('a4-img-html').style.transform = \`scale(\${lerp(0.97, 1.0, htmlShow)})\`;

      // Cursor lands dead-center on the updated pill Accept button (596, 968)
      const curIn = easeOutCubic(prog(t, 27.7, 28.05));
      const curMove = easeInOutCubic(prog(t, 27.75, 28.35));
      const press = prog(t, 28.38, 28.55) * (1 - prog(t, 28.55, 28.75));
      const curOut = 1 - easeOutCubic(prog(t, 29.05, 29.45));
      $('a4-cursor').style.opacity = (curIn * curOut).toFixed(4);
      $('a4-cursor').style.left = lerp(800, 596, curMove).toFixed(1) + 'px';
      $('a4-cursor').style.top = lerp(760, 968, curMove).toFixed(1) + 'px';
      $('a4-cursor').style.transform = \`scale(\${lerp(1, 0.72, press).toFixed(3)})\`;

      const rP = prog(t, 28.45, 29.25);
      $('a4-ring').style.opacity = (rP > 0 && rP < 1 ? (1 - rP) * 0.85 : 0).toFixed(4);
      $('a4-ring').style.transform = \`scale(\${lerp(0.7, 3.0, easeOutCubic(rP)).toFixed(3)})\`;

      const tIn = easeOutBack(prog(t, 28.55, 29.15));
      $('a4-toast').style.opacity = clamp(tIn).toFixed(4);
      $('a4-toast').style.transform = \`translateY(\${lerp(22, 0, clamp(tIn))}px) scale(\${lerp(0.92, 1, tIn)})\`;

      const phIn = easeOutQuint(prog(t, 23.6, 24.8));
      const phBob = Math.sin((t - 23.6) * 1.4) * 4;
      $('a4-phone').style.opacity = phIn.toFixed(4);
      $('a4-phone').style.transform = \`translateY(\${lerp(56, 0, phIn) + phBob}px)\`;

      const ptIn = easeOutCubic(prog(t, 24.3, 24.95));
      $('a4-phone-tag').style.opacity = ptIn.toFixed(4);
      $('a4-phone-tag').style.transform = \`translateY(\${lerp(12, 0, ptIn)}px)\`;
    }

    // ==================== ACT 5 (30.3s - 37.8s) ====================
    const a5 = $('act5');
    const a5Op = sceneAlpha(t, 30.3, 37.9, 0.6, 0.65);
    a5.style.opacity = a5Op.toFixed(4);
    if (a5Op > 0) {
      const hIn = easeOutCubic(prog(t, 30.55, 31.25));
      $('a5-hdr').style.opacity = hIn.toFixed(4);
      $('a5-hdr').style.transform = \`translateY(\${lerp(20, 0, hIn)}px)\`;

      const wIn = easeOutQuint(prog(t, 30.75, 31.9));
      $('a5-win').style.opacity = wIn.toFixed(4);
      $('a5-win').style.transform = \`translateX(\${lerp(-40, 0, wIn)}px)\`;

      for (let i = 0; i < 3; i++) {
        const bp = easeOutBack(prog(t, 31.6 + i * 0.18, 32.15 + i * 0.18));
        const be = $('vb-' + i);
        be.style.opacity = clamp(bp).toFixed(4);
        be.style.transform = \`translateY(\${lerp(18, 0, clamp(bp))}px)\`;
      }

      const trayIn = easeOutQuint(prog(t, 31.45, 32.45));
      $('a5-tray').style.opacity = trayIn.toFixed(4);
      $('a5-tray').style.transform = \`translateY(\${lerp(-28, 0, trayIn)}px)\`;

      const petIn = easeOutBack(prog(t, 32.35, 33.1));
      $('a5-pet').style.opacity = clamp(petIn).toFixed(4);
      $('a5-pet').style.transform = \`translateY(\${lerp(26, 0, petIn)}px)\`;

      const phIn = easeOutQuint(prog(t, 31.8, 32.95));
      const phBob = Math.sin((t - 31.8) * 1.5) * 4;
      $('a5-phone').style.opacity = phIn.toFixed(4);
      $('a5-phone').style.transform = \`translateY(\${lerp(56, 0, phIn) + phBob}px)\`;

      const syIn = easeOutBack(prog(t, 32.6, 33.25));
      $('a5-sync').style.opacity = clamp(syIn).toFixed(4);
      $('a5-sync').style.transform = \`scale(\${lerp(0.85, 1, syIn)})\`;
    }

    // ==================== ACT 6: FINALE (37.3s - 42.0s) ====================
    const a6 = $('act6');
    const a6Op = sceneAlpha(t, 37.3, 42.05, 0.65, 0.35);
    a6.style.opacity = a6Op.toFixed(4);
    if (a6Op > 0) {
      const lIn = easeOutBack(prog(t, 37.6, 38.4));
      $('a6-logo').style.opacity = clamp(lIn).toFixed(4);
      $('a6-logo').style.transform = \`scale(\${lerp(0.88, 1, lIn)})\`;

      const tagIn = easeOutCubic(prog(t, 38.05, 38.7));
      $('a6-tag').style.opacity = tagIn.toFixed(4);
      $('a6-tag').style.transform = \`translateY(\${lerp(16, 0, tagIn)}px)\`;

      const agIn = easeOutCubic(prog(t, 38.35, 39.05));
      $('a6-agents').style.opacity = agIn.toFixed(4);
      $('a6-agents').style.transform = \`translateY(\${lerp(18, 0, agIn)}px)\`;

      $('a6-plats').style.opacity = easeOutCubic(prog(t, 38.7, 39.3)).toFixed(4);

      const ctaIn = easeOutBack(prog(t, 38.9, 39.55));
      $('a6-cta').style.opacity = clamp(ctaIn).toFixed(4);
      $('a6-cta').style.transform = \`scale(\${lerp(0.9, 1, ctaIn)})\`;
    }
  };
})();
</script>
</body>
</html>`
}

async function main() {
  const htmlPath = path.join('/tmp', `aa-promo-stage-${lang}.html`)
  fs.writeFileSync(htmlPath, buildStageHtml(), 'utf8')
  console.log(`[render:${lang}] rendering ${TOTAL_FRAMES} frames (${DURATION}s @ ${FPS}fps) with ${WORKERS} parallel workers...`)

  const browser = await chromium.launch({
    ...(CHROME_PATH ? { executablePath: CHROME_PATH } : {}),
    args: ['--font-render-hinting=none', '--disable-gpu-vsync'],
  })

  try {
    const t0 = Date.now()
    const pages = await Promise.all(
      Array.from({ length: WORKERS }, async () => {
        const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 })
        const page = await ctx.newPage()
        await page.goto(`file://${htmlPath}`, { waitUntil: 'load' })
        await page.evaluate(() => document.fonts?.ready)
        return { ctx, page }
      }),
    )

    // Render crisp poster image from peak visual showcase frame (Act 4 HTML report + iPhone at t=26.2s)
    await pages[0].page.evaluate(() => window.__seekTo(26.2))
    await pages[0].page.screenshot({ path: POSTER_OUT, type: 'jpeg', quality: 92 })
    console.log(`[render:${lang}] saved poster -> ${POSTER_OUT}`)

    if (process.argv.includes('--preview')) {
      const previewDir = path.join('/tmp', 'aa-promo-preview', lang)
      fs.rmSync(previewDir, { recursive: true, force: true })
      fs.mkdirSync(previewDir, { recursive: true })
      const times = [1.5, 12.8, 20.8, 26.2, 29.1, 35.2]
      for (const ts of times) {
        await pages[0].page.evaluate((s) => window.__seekTo(s), ts)
        const p = path.join(previewDir, `t-${String(ts).replace('.', '_')}.jpg`)
        await pages[0].page.screenshot({ path: p, type: 'jpeg', quality: 90 })
      }
      console.log(`[render:${lang}] saved ${times.length} preview keyframes -> ${previewDir}`)
      for (const { ctx } of pages) await ctx.close()
      return
    }

    let completed = 0
    await Promise.all(
      pages.map(async ({ page }, wIdx) => {
        for (let f = wIdx; f < TOTAL_FRAMES; f += WORKERS) {
          const t = f / FPS
          await page.evaluate((timeSec) => window.__seekTo(timeSec), t)
          const outFile = path.join(OUT_FRAMES, `${String(f).padStart(5, '0')}.jpg`)
          await page.screenshot({ path: outFile, type: 'jpeg', quality: 92 })
          completed++
          if (completed % 240 === 0 || completed === TOTAL_FRAMES) {
            const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
            console.log(`[render:${lang}] ${completed}/${TOTAL_FRAMES} frames (${elapsed}s)`)
          }
        }
      }),
    )

    for (const { ctx } of pages) await ctx.close()
    console.log(`[render:${lang}] complete in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${OUT_FRAMES}`)
  } finally {
    await browser.close()
  }
}

main().catch((err) => {
  console.error('[render fatal]', err)
  process.exit(1)
})
