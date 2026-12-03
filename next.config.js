/** @type {import('next').NextConfig} */

const securityHeaders = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // La cámara solo la usa el propio sitio (lector del QR de WireGuard al agregar routers).
  { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=(self), payment=()' },
  // Solo tiene efecto cuando la app se sirve por HTTPS.
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
]

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Genera un servidor autocontenido en .next/standalone para la imagen Docker.
  output: 'standalone',
  // Habilita src/instrumentation.ts (validación del entorno al arrancar).
  experimental: {
    instrumentationHook: true,
    // Permite subir comprobantes de hasta 5 MB en los formularios.
    serverActions: { bodySizeLimit: '6mb' },
    // Librerías de red para OLT (SNMP y SSH) que no deben empaquetarse.
    serverComponentsExternalPackages: ['net-snmp', 'ssh2', 'yazl', 'yauzl', 'baileys', 'qrcode', 'pino', 'telegram'],
  },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }]
  },
}

module.exports = nextConfig
