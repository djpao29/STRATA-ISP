/** Se ejecuta una vez al arrancar el servidor. */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Falla pronto si el entorno está mal configurado.
    const { env } = await import('@/lib/env')
    env()
    // Respaldos que quedaron a medias por un reinicio.
    const { recoverBackups } = await import('@/lib/backup/service')
    await recoverBackups().catch((e) => console.error('[respaldo] al arrancar', e))
    // Recolector de monitoreo de los MikroTik.
    const { startMonitoring } = await import('@/lib/monitoring/scheduler')
    startMonitoring()
    // Facturación por zonas, cortes y reconexiones automáticas.
    const { startJobs } = await import('@/lib/jobs/scheduler')
    startJobs()
    // WhatsApp por QR: reconecta las sesiones vinculadas y procesa la cola de mensajes.
    const { startWhatsApp } = await import('@/lib/wa/engine')
    startWhatsApp()
    // Telegram: vinculación de clientes, envío alternativo cuando WhatsApp no puede y su propia cola.
    const { startTelegram } = await import('@/lib/tg/engine')
    startTelegram()
    // Túneles WireGuard de los routers registrados por QR: los restaura tras un reinicio y lee su estado.
    const { startTunnels } = await import('@/lib/wg/tunnels')
    startTunnels()
  }
}
