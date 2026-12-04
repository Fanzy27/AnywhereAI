'use strict'
;(function () {
  const api = window.aaPetSnip
  const bgImg = document.getElementById('bg-img')
  const scrim = document.getElementById('scrim')
  const hint = document.getElementById('hint')
  const cancelBtn = document.getElementById('cancel-btn')
  const sel = document.getElementById('sel')
  const dim = document.getElementById('dim')

  let sourceImg = null
  let pendingCrop = null
  let start = null
  let rect = { x: 0, y: 0, w: 0, h: 0 }
  let settled = false
  let loadFailed = false

  function safeCancel() {
    if (settled) return
    settled = true
    pendingCrop = null
    start = null
    api?.cancel?.()
  }

  function clampCoord(val, max) {
    const n = Number(val)
    if (!Number.isFinite(n)) return 0
    return Math.max(0, Math.min(max, n))
  }

  function applyLang(lang) {
    if (lang === 'en') {
      hint.textContent = '✂ Drag to capture region · Click for full screen · Esc or Right-click to cancel'
      cancelBtn.textContent = 'Cancel (Esc)'
    } else {
      hint.textContent = '✂ 拖动框选区域 · 单击截全屏 · 按 Esc 或右键取消'
      cancelBtn.textContent = '取消 (Esc)'
    }
  }

  function loadImage(dataUrl) {
    loadFailed = false
    bgImg.onload = () => {
      if (!sourceImg && bgImg.naturalWidth > 0 && bgImg.naturalHeight > 0) {
        sourceImg = bgImg
        if (pendingCrop && !settled) {
          const c = pendingCrop
          pendingCrop = null
          cropAndSubmit(c.rx, c.ry, c.rw, c.rh)
        }
      }
    }
    bgImg.onerror = () => {
      if (!sourceImg) {
        loadFailed = true
        safeCancel()
      }
    }
    bgImg.src = dataUrl
    const img = new Image()
    img.onload = () => {
      sourceImg = img
      if (pendingCrop && !settled) {
        const c = pendingCrop
        pendingCrop = null
        cropAndSubmit(c.rx, c.ry, c.rw, c.rh)
      }
    }
    img.onerror = () => {
      if (!sourceImg) {
        loadFailed = true
        safeCancel()
      }
    }
    img.src = dataUrl
  }

  function encodeCanvasSafe(canvas) {
    let dataUrl = canvas.toDataURL('image/png')
    // If a detailed Retina PNG exceeds ~10 MiB raw (~13.5M base64 chars), fall back to high-quality JPEG so upload stays snappy.
    if (dataUrl.length > 13_500_000) {
      const jpg = canvas.toDataURL('image/jpeg', 0.92)
      if (jpg.startsWith('data:image/jpeg;base64,') && jpg.length < dataUrl.length) {
        dataUrl = jpg
      }
    }
    return dataUrl
  }

  function cropAndSubmit(rx, ry, rw, rh) {
    if (settled) return
    const img = sourceImg || (bgImg && bgImg.naturalWidth > 0 ? bgImg : null)
    if (!img || !img.naturalWidth || !img.naturalHeight) {
      if (!loadFailed && bgImg && bgImg.src) {
        pendingCrop = { rx, ry, rw, rh }
        return
      }
      safeCancel()
      return
    }
    settled = true
    const vw = Math.max(1, window.innerWidth)
    const vh = Math.max(1, window.innerHeight)
    // Match `#bg-img { object-fit: cover; }` centered scaling so cropped pixels align with the crosshair even when
    // the OS constrains the overlay height (e.g. menu bar / notch aspect mismatch).
    const scale = Math.max(vw / img.naturalWidth, vh / img.naturalHeight)
    const renderW = img.naturalWidth * scale
    const renderH = img.naturalHeight * scale
    const offsetX = (renderW - vw) / 2
    const offsetY = (renderH - vh) / 2

    const safeRx = clampCoord(rx, vw)
    const safeRy = clampCoord(ry, vh)
    const safeRw = Math.max(1, Math.min(vw - safeRx, Number(rw) || vw))
    const safeRh = Math.max(1, Math.min(vh - safeRy, Number(rh) || vh))

    let cx = Math.max(0, Math.min(img.naturalWidth - 1, Math.round((safeRx + offsetX) / scale)))
    let cy = Math.max(0, Math.min(img.naturalHeight - 1, Math.round((safeRy + offsetY) / scale)))
    let cw = Math.max(1, Math.round(safeRw / scale))
    let ch = Math.max(1, Math.round(safeRh / scale))
    if (cx + cw > img.naturalWidth) cw = Math.max(1, img.naturalWidth - cx)
    if (cy + ch > img.naturalHeight) ch = Math.max(1, img.naturalHeight - cy)

    // Keep screenshots crisp yet compact (cap long edge to 2048px)
    const maxSide = Math.max(cw, ch)
    const downscale = maxSide > 2048 ? 2048 / maxSide : 1
    const outW = Math.max(1, Math.round(cw * downscale))
    const outH = Math.max(1, Math.round(ch * downscale))

    const canvas = document.createElement('canvas')
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, cx, cy, cw, ch, 0, 0, outW, outH)
    const dataUrl = encodeCanvasSafe(canvas)
    api?.submit?.({
      dataUrl,
      width: Math.round(safeRw),
      height: Math.round(safeRh),
    })
  }

  cancelBtn.addEventListener('pointerdown', (e) => { e.stopPropagation() })
  cancelBtn.addEventListener('click', (e) => { e.stopPropagation(); safeCancel() })

  window.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    safeCancel()
  })

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      safeCancel()
    }
  })

  window.addEventListener('pointerdown', (e) => {
    if (settled || e.button !== 0) return
    const x = clampCoord(e.clientX, window.innerWidth)
    const y = clampCoord(e.clientY, window.innerHeight)
    start = { x, y }
    rect = { x, y, w: 0, h: 0 }
    scrim.style.background = 'transparent'
    sel.style.display = 'block'
    sel.style.left = rect.x + 'px'
    sel.style.top = rect.y + 'px'
    sel.style.width = '0px'
    sel.style.height = '0px'
    dim.textContent = '0 × 0'
  })

  window.addEventListener('pointermove', (e) => {
    if (settled || !start) return
    const curX = clampCoord(e.clientX, window.innerWidth)
    const curY = clampCoord(e.clientY, window.innerHeight)
    const x = Math.min(start.x, curX)
    const y = Math.min(start.y, curY)
    const w = Math.abs(curX - start.x)
    const h = Math.abs(curY - start.y)
    rect = { x, y, w, h }
    sel.style.left = x + 'px'
    sel.style.top = y + 'px'
    sel.style.width = w + 'px'
    sel.style.height = h + 'px'
    dim.textContent = `${Math.round(w)} × ${Math.round(h)}`
    dim.style.bottom = (y + h + 30 > window.innerHeight) ? '6px' : '-26px'
  })

  window.addEventListener('pointerup', (e) => {
    if (settled || !start || e.button !== 0) return
    const cur = rect
    start = null
    if (cur.w >= 14 && cur.h >= 14) {
      cropAndSubmit(cur.x, cur.y, cur.w, cur.h)
    } else {
      // Single quick click captures the entire display cleanly.
      cropAndSubmit(0, 0, window.innerWidth, window.innerHeight)
    }
  })

  if (api) {
    api.onInit((payload) => {
      applyLang(payload?.lang || 'zh')
      if (payload?.imageDataUrl) loadImage(payload.imageDataUrl)
    })
    api.ready()
  } else {
    // Standalone QA preview mode (for headless Chrome verification!)
    const qp = new URLSearchParams(window.location.search)
    applyLang(qp.get('lang') || 'zh')
    if (qp.get('demo') === '1') {
      document.body.style.background = 'linear-gradient(135deg, #212531 0%, #141720 100%)'
      scrim.style.background = 'transparent'
      sel.style.display = 'block'
      sel.style.left = '220px'
      sel.style.top = '150px'
      sel.style.width = '460px'
      sel.style.height = '240px'
      dim.textContent = '460 × 240'
    }
  }
})()
