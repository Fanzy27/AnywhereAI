/** Renders a QR image for a connection payload (installer card / “add phone” dialog). */
import { useEffect, useState } from 'react'

export function QrCode({ value, size = 180, label }: { value: string; size?: number; label?: string }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    // Loaded on demand: the encoder is only needed on the pairing/installer screens, not in the entry chunk.
    void import('qrcode')
      .then((mod) => (mod.default ?? mod).toDataURL(value, { margin: 1, width: size, errorCorrectionLevel: 'M', color: { dark: '#141414', light: '#ffffff' } }))
      .then((url) => { if (alive) setSrc(url) })
      .catch(() => { if (alive) setSrc(null) })
    return () => { alive = false }
  }, [value, size])
  if (src === null) return <div className="settings-qr-placeholder" style={{ width: size, height: size }} aria-label={label ?? 'QR'} />
  return <img className="settings-qr-image" src={src} width={size} height={size} alt={label ?? 'QR code'} />
}
