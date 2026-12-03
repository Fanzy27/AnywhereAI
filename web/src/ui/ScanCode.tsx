/**
 * Camera scan for a connection QR (personal-edition pairing).
 * - On Capacitor native (iOS / Android): invokes the MLKit BarcodeScanner plugin directly without
 *   opening an intermediate WebView overlay/video modal, avoiding the black-box flash and handling
 *   user cancellation silently.
 * - In browsers with `BarcodeDetector`: opens a styled in-page viewfinder overlay; decoding stays
 *   entirely on-device with no uploaded frames.
 */
import { useEffect, useRef, useState } from 'react'
import { Loader2, ScanLine } from 'lucide-react'
import { X } from './icons'
import { Button, Overlay, cx } from './index'
import { useT } from '../lib/i18n'

interface DetectedBarcode { rawValue: string }
interface BarcodeDetectorLike { detect(source: CanvasImageSource): Promise<DetectedBarcode[]> }
type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => BarcodeDetectorLike

interface NativeBarcodeScannerPlugin {
  isSupported?: () => Promise<{ supported?: boolean }>
  isGoogleBarcodeScannerModuleAvailable?: () => Promise<{ available?: boolean }>
  installGoogleBarcodeScannerModule?: () => Promise<void>
  requestPermissions?: () => Promise<{ camera?: string }>
  scan: (opts: { formats?: string[]; lensFacing?: string }) => Promise<{ barcodes?: Array<{ rawValue?: string }> }>
}

interface CapacitorWindowLike {
  Capacitor?: {
    isNativePlatform?: () => boolean
    getPlatform?: () => string
    Plugins?: { BarcodeScanner?: NativeBarcodeScannerPlugin }
  }
}

function getNativeScanner(): NativeBarcodeScannerPlugin | null {
  if (typeof window === 'undefined') return null
  const cap = (window as unknown as CapacitorWindowLike).Capacitor
  if (!cap?.isNativePlatform?.()) return null
  return cap.Plugins?.BarcodeScanner ?? null
}

export function isNativeScanAvailable(): boolean {
  return getNativeScanner() !== null
}

export function isScanSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  if (isNativeScanAvailable()) return true
  const hasDetector = typeof (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector === 'function'
  return hasDetector && Boolean(navigator.mediaDevices?.getUserMedia)
}

export function isScanCancelError(err: unknown): boolean {
  if (!err) return false
  const msg = typeof err === 'string'
    ? err
    : (typeof (err as { message?: unknown }).message === 'string' ? (err as { message: string }).message : '')
  return /cancel|abort|dismiss/i.test(msg)
}

export interface NativeScanOutcome {
  value?: string
  cancelled?: boolean
  error?: string
}

/**
 * Directly launch Capacitor's native MLKit QR scanner without rendering any intermediate WebView overlay.
 */
export async function runNativeQrScan(t: (key: string) => string): Promise<NativeScanOutcome> {
  const native = getNativeScanner()
  if (!native) return { error: t('scan.unsupported') }
  try {
    const sup = await native.isSupported?.().catch?.(() => ({ supported: true }))
    if (sup && sup.supported === false) return { error: t('scan.unsupported') }

    const platform = (window as unknown as CapacitorWindowLike).Capacitor?.getPlatform?.()
    if (platform === 'android' && typeof native.isGoogleBarcodeScannerModuleAvailable === 'function') {
      const mod = await native.isGoogleBarcodeScannerModuleAvailable().catch(() => ({ available: true }))
      if (mod && mod.available === false) {
        void native.installGoogleBarcodeScannerModule?.().catch(() => undefined)
        return { error: t('scan.unsupported') }
      }
    }

    // Android Google Code Scanner runs in Play Services without app camera permission;
    // iOS / other platforms verify camera permission before opening the native viewfinder.
    if (platform !== 'android' && typeof native.requestPermissions === 'function') {
      const perm = await native.requestPermissions()
      if (perm && perm.camera && perm.camera !== 'granted' && perm.camera !== 'limited') {
        return { error: t('scan.camera') }
      }
    }

    const result = await native.scan({ formats: ['QR_CODE'], lensFacing: 'BACK' })
    const value = String(result?.barcodes?.[0]?.rawValue ?? '').trim()
    if (value !== '') return { value }
    return { error: t('scan.none') }
  } catch (err) {
    if (isScanCancelError(err)) return { cancelled: true }
    return { error: t('scan.camera') }
  }
}

export interface ScanCodeButtonProps {
  onResult: (value: string) => void
  onError?: (message: string) => void
  disabled?: boolean
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'lg'
  block?: boolean
  label?: string
  scanningLabel?: string
  className?: string
}

export function ScanCodeButton({
  onResult,
  onError,
  disabled,
  variant = 'ghost',
  size = 'sm',
  block,
  label,
  scanningLabel,
  className,
}: ScanCodeButtonProps) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [videoReady, setVideoReady] = useState(false)
  const [error, setError] = useState('')
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const nativeAvailable = isNativeScanAvailable()
  const supported = isScanSupported()

  // Browser-only fallback (Web BarcodeDetector). Never used when Capacitor native scanner is present.
  useEffect(() => {
    if (!open || nativeAvailable || !supported) return
    let stream: MediaStream | undefined
    let timer: number | undefined
    let cancelled = false
    setVideoReady(false)
    const start = async () => {
      const Detector = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
      if (Detector === undefined) { setError(t('scan.unsupported')); return }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
        if (cancelled || !videoRef.current) return
        videoRef.current.srcObject = stream
        await videoRef.current.play().catch(() => undefined)
        if (!cancelled) setVideoReady(true)
        const detector = new Detector({ formats: ['qr_code'] })
        const tick = async () => {
          if (cancelled || !videoRef.current) return
          try {
            const found = await detector.detect(videoRef.current)
            const value = found[0]?.rawValue
            if (typeof value === 'string' && value.trim() !== '') {
              onResult(value.trim())
              setOpen(false)
              return
            }
          } catch { /* keep scanning */ }
          timer = window.setTimeout(() => { void tick() }, 320)
        }
        void tick()
      } catch {
        if (!cancelled) setError(t('scan.camera'))
      }
    }
    void start()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
      stream?.getTracks().forEach((track) => track.stop())
    }
  }, [open, nativeAvailable, supported]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!supported) return null

  const handleClick = async () => {
    if (disabled || scanning) return
    setError('')
    if (nativeAvailable) {
      setScanning(true)
      try {
        const res = await runNativeQrScan(t)
        if (!mountedRef.current) return
        if (res.value) {
          onResult(res.value)
        } else if (res.error && !res.cancelled) {
          if (onError) onError(res.error)
          else setError(res.error)
        }
      } finally {
        if (mountedRef.current) setScanning(false)
      }
      return
    }
    setOpen(true)
  }

  return (
    <>
      <Button
        type="button"
        variant={variant}
        size={size}
        block={block}
        className={className}
        disabled={disabled || scanning}
        onClick={() => void handleClick()}
      >
        {scanning ? <Loader2 size={size === 'lg' ? 18 : 15} className="spin" aria-hidden /> : <ScanLine size={size === 'lg' ? 18 : 15} strokeWidth={1.9} aria-hidden />}
        <span>{scanning ? (scanningLabel ?? t('scan.opening')) : (label ?? t('scan.button'))}</span>
      </Button>

      {nativeAvailable && !onError && error !== '' && (
        <span className="settings-err" role="alert">{error}</span>
      )}

      {!nativeAvailable && (
        <Overlay open={open} onClose={() => setOpen(false)} title={t('scan.title')}>
          <div className="stack gap-3">
            {error !== '' ? (
              <p className="settings-hint" role="alert">{error}</p>
            ) : (
              <>
                <div className={cx('scan-viewfinder', videoReady && 'is-ready')}>
                  <video ref={videoRef} playsInline muted className="scan-viewfinder-video" />
                  <div className="scan-viewfinder-reticle" aria-hidden>
                    <span className="scan-corner is-tl" />
                    <span className="scan-corner is-tr" />
                    <span className="scan-corner is-bl" />
                    <span className="scan-corner is-br" />
                    <span className="scan-laser" />
                  </div>
                </div>
                <p className="settings-hint" style={{ textAlign: 'center' }}>{t('scan.hint')}</p>
              </>
            )}
            <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
              <Button variant="ghost" icon={X} onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
            </div>
          </div>
        </Overlay>
      )}
    </>
  )
}
