'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import jsQR from 'jsqr'
import { Camera, ClipboardPaste, Image as ImageUp, Loader2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type Mode = 'camera' | 'image' | 'text'

/** Busca un QR en una imagen. Prueba a varios tamaños: las capturas grandes de Winbox se leen mejor reducidas. */
function decodeImage(img: CanvasImageSource & { width: number; height: number }) {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  for (const max of [1600, 1000, 2400, 700]) {
    const scale = Math.min(1, max / Math.max(img.width, img.height))
    canvas.width = Math.round(img.width * scale)
    canvas.height = Math.round(img.height * scale)
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const code = jsQR(data.data, data.width, data.height, { inversionAttempts: 'attemptBoth' })
    if (code?.data) return code.data
  }
  return null
}

/**
 * Lector del QR de WireGuard: cámara (móvil o computadora), imagen subida o texto pegado de «Client Config».
 * Entrega el texto leído; la validación la hace el servidor.
 */
// Tras un QR rechazado el lector se vuelve a montar: se conserva la forma de lectura elegida y el texto pegado.
const last: { mode: Mode; text: string } = { mode: 'camera', text: '' }

export function QrScanner({ onText, onCancel, busy }: { onText: (text: string) => void; onCancel?: () => void; busy?: boolean }) {
  const [mode, setModeState] = useState<Mode>(last.mode)
  const setMode = (m: Mode) => setModeState((last.mode = m))
  const [status, setStatus] = useState<string>('')
  const [error, setError] = useState<string>('')
  const [text, setTextState] = useState(last.text)
  const setText = (t: string) => setTextState((last.text = t))
  const video = useRef<HTMLVideoElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const frame = useRef<number>()
  const done = useRef(false)

  const stop = useCallback(() => {
    if (frame.current) cancelAnimationFrame(frame.current)
    stream.current?.getTracks().forEach((t) => t.stop())
    stream.current = null
  }, [])

  const found = useCallback(
    (data: string) => {
      if (done.current) return
      done.current = true
      stop()
      setStatus('QR leído. Validando…')
      onText(data)
    },
    [onText, stop]
  )

  // Cámara: se enciende al elegir la pestaña y se apaga al salir.
  useEffect(() => {
    if (mode !== 'camera') return
    done.current = false
    setError('')
    if (typeof window !== 'undefined' && !window.isSecureContext) {
      setError('El navegador solo permite usar la cámara en páginas con HTTPS (o en localhost). Sube una foto o captura del QR, o pega el texto de «Client Config».')
      return
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Este navegador no permite usar la cámara. Sube una imagen del QR.')
      return
    }
    let cancelled = false
    setStatus('Abriendo la cámara…')
    // Algunos navegadores no responden nunca si el permiso está bloqueado: se avisa en vez de esperar sin fin.
    const slow = setTimeout(() => {
      if (!stream.current && !cancelled) setStatus('La cámara no responde. Revisa el permiso de cámara del navegador, o sube una imagen del QR.')
    }, 8000)
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
      .then((s) => {
        if (cancelled) return s.getTracks().forEach((t) => t.stop())
        stream.current = s
        const v = video.current!
        v.srcObject = s
        v.setAttribute('playsinline', 'true')
        return v.play().then(() => {
          setStatus('Apunta la cámara al QR del MikroTik…')
          const canvas = document.createElement('canvas')
          const ctx = canvas.getContext('2d', { willReadFrequently: true })!
          const tick = () => {
            if (cancelled || done.current) return
            if (v.readyState === v.HAVE_ENOUGH_DATA && v.videoWidth) {
              canvas.width = v.videoWidth
              canvas.height = v.videoHeight
              ctx.drawImage(v, 0, 0)
              const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
              const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })
              if (code?.data) return found(code.data)
            }
            frame.current = requestAnimationFrame(tick)
          }
          tick()
        })
      })
      .catch((e: DOMException) => {
        if (cancelled) return
        setStatus('')
        setError(
          e?.name === 'NotAllowedError'
            ? 'No diste permiso para usar la cámara. Actívalo en el candado de la barra de direcciones o sube una imagen del QR.'
            : e?.name === 'NotFoundError'
              ? 'No se encontró ninguna cámara. Sube una imagen del QR.'
              : `No se pudo abrir la cámara (${e?.message ?? e}). Sube una imagen del QR.`
        )
      })
    return () => {
      cancelled = true
      clearTimeout(slow)
      stop()
    }
  }, [mode, found, stop])

  const onFile = (file?: File) => {
    if (!file) return
    setError('')
    setStatus('Buscando el QR en la imagen…')
    done.current = false
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      const data = decodeImage(img)
      URL.revokeObjectURL(url)
      if (data) found(data)
      else {
        setStatus('')
        setError('No se encontró un QR legible en la imagen. Usa una captura nítida donde el QR se vea completo.')
      }
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      setStatus('')
      setError('No se pudo abrir la imagen.')
    }
    img.src = url
  }

  const tabs: Array<{ id: Mode; label: string; icon: typeof Camera }> = [
    { id: 'camera', label: 'Cámara', icon: Camera },
    { id: 'image', label: 'Subir imagen', icon: ImageUp },
    { id: 'text', label: 'Pegar texto', icon: ClipboardPaste },
  ]

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2" role="tablist">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={mode === t.id}
            onClick={() => {
              setMode(t.id)
              setStatus('')
              setError('')
            }}
            className={cn(
              'inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium',
              mode === t.id ? 'border-blue-600 bg-blue-50 text-blue-700' : 'bg-white text-gray-700 hover:bg-gray-50'
            )}
          >
            <t.icon className="h-4 w-4" />
            {t.label}
          </button>
        ))}
      </div>

      {mode === 'camera' && (
        <div className="relative mx-auto aspect-square w-full max-w-sm overflow-hidden rounded-lg bg-gray-900">
          <video ref={video} className="h-full w-full object-cover" muted playsInline />
          <div className="pointer-events-none absolute inset-8 rounded-lg border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
        </div>
      )}

      {mode === 'image' && (
        <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed bg-gray-50 px-4 py-10 text-center text-sm text-gray-600 hover:bg-gray-100">
          <ImageUp className="h-8 w-8 text-gray-400" />
          <span>Elige una foto o captura del QR (Winbox › WireGuard › Peers › el peer › Client QR)</span>
          <input type="file" accept="image/*" className="sr-only" onChange={(e) => onFile(e.target.files?.[0])} />
        </label>
      )}

      {mode === 'text' && (
        <div className="space-y-2">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={9}
            spellCheck={false}
            autoComplete="off"
            placeholder={'[Interface]\nPrivateKey = …\nAddress = …\n\n[Peer]\nPublicKey = …\nEndpoint = …'}
            className="w-full rounded-md border px-3 py-2 font-mono text-xs"
          />
          <Button type="button" size="sm" disabled={!text.trim() || busy} onClick={() => ((done.current = false), found(text))}>
            Validar configuración
          </Button>
        </div>
      )}

      <div aria-live="polite" className="min-h-[1.25rem] text-sm">
        {busy ? (
          <span className="inline-flex items-center gap-2 text-blue-700">
            <Loader2 className="h-4 w-4 animate-spin" /> Validando la configuración…
          </span>
        ) : error ? (
          <span className="text-red-700">{error}</span>
        ) : (
          status && <span className="text-gray-600">{status}</span>
        )}
      </div>

      {onCancel && (
        <Button type="button" variant="outline" onClick={() => (stop(), onCancel())}>
          <X className="mr-2 h-4 w-4" /> Cancelar
        </Button>
      )}
    </div>
  )
}

/** Permite volver a leer después de un QR inválido. */
export function useScanKey() {
  const [key, setKey] = useState(0)
  return [key, () => setKey((k) => k + 1)] as const
}
