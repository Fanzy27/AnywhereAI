/**
 * Camera scan for a connection QR (personal-edition pairing). Uses the browser `BarcodeDetector` when available
 * (Android Chrome / some desktop Chromium); otherwise the dialog explains that the code can be pasted.
 * No third-party scanner binary and no uploaded frames: decoding happens in the page.
 */
import { useEffect, useRef, useState } from 'react'
import { Camera } from 'lucide-react'
import { X } from './icons'
import { Button } from './index'
import { Overlay } from './index'
import { useT } from '../lib/i18n'

interface DetectedBarcode { rawValue: string }
interface BarcodeDetectorLike { detect(source: CanvasImageSource): Promise<DetectedBarcode[]> }
type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => BarcodeDetectorLike

export function isScanSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  if (window.Capacitor?.isNativePlatform?.()) {
    return Boolean(window.Capacitor?.Plugins?.BarcodeScanner)
  }
  const hasDetector = typeof (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector === 'function'
  return hasDetector && Boolean(navigator.mediaDevices?.getUserMedia)
}

export function ScanCodeButton({ onResult, disabled }: { onResult: (value: string) => void; disabled?: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const supported = isScanSupported()
  useEffect(() => {
    if (!open || !supported) return
    let stream: MediaStream | undefined
    let timer: number | undefined
    let cancelled = false
    const start = async () => {
      // Native (Capacitor): use the MLKit scanner — the WebView has no BarcodeDetector on most Android devices.
      const native = (window as unknown as { Capacitor?: { Plugins?: Record<string, any> } }).Capacitor?.Plugins?.BarcodeScanner
      if (native) {
        try {
          const supported = await native.isSupported?.().catch?.(() => ({ supported: true }))
          if (supported && supported.supported === false) { setError(t('scan.unsupported')); return }
          const perm = await native.requestPermissions?.()
          if (perm && perm.camera && perm.camera !== 'granted' && perm.camera !== 'limited') { setError(t('scan.camera')); return }
          const result = await native.scan({ formats: ['QR_CODE'], lensFacing: 'BACK' })
          const value = String(result?.barcodes?.[0]?.rawValue ?? '').trim()
          if (value !== '') { onResult(value); setOpen(false); return }
          setError(t('scan.none'))
          return
        } catch {
          setError(t('scan.camera'))
          return
        }
      }
      const Detector = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
      if (Detector === undefined) { setError(t('scan.unsupported')); return }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
        if (cancelled || !videoRef.current) return
        videoRef.current.srcObject = stream
        await videoRef.current.play().catch(() => undefined)
        const detector = new Detector({ formats: ['qr_code'] })
        const tick = async () => {
          if (cancelled || !videoRef.current) return
          try {
            const found = await detector.detect(videoRef.current)
            const value = found[0]?.rawValue
            if (typeof value === 'string' && value.trim() !== '') {
              onResult(value.trim()); setOpen(false); return
            }
          } catch { /* keep scanning */ }
          timer = window.setTimeout(() => { void tick() }, 350)
        }
        void tick()
      } catch { setError(t('scan.camera')) }
    }
    void start()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
      stream?.getTracks().forEach((track) => track.stop())
    }
  }, [open, supported]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!supported) return null
  return (
    <>
      <Button type="button" variant="ghost" size="sm" icon={Camera} disabled={disabled} onClick={() => { setError(''); setOpen(true) }}>{t('scan.button')}</Button>
      <Overlay open={open} onClose={() => setOpen(false)} title={t('scan.title')}>
        <div className="stack gap-3">
          {error !== '' ? <p className="settings-hint" role="alert">{error}</p> : <><video ref={videoRef} playsInline muted style={{ width: '100%', borderRadius: 10, background: '#000', aspectRatio: '4 / 3', objectFit: 'cover' }} /><p className="settings-hint">{t('scan.hint')}</p></>}
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}><Button variant="ghost" icon={X} onClick={() => setOpen(false)}>{t('common.cancel')}</Button></div>
        </div>
      </Overlay>
    </>
  )
}
