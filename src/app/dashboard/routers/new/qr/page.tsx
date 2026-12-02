import { Card, CardContent } from '@/components/ui/card'
import { PageHeader } from '@/components/app/page-header'
import { requireUser } from '@/lib/session'
import { QrRegister } from './qr-register'

export const metadata = { title: 'Agregar router por QR de WireGuard' }

export default async function QrRouterPage() {
  await requireUser('settings')
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader
        title="Agregar router por QR de WireGuard"
        description="Escanea el QR de un peer WireGuard del MikroTik (WireGuard › Peers › Client QR, o IP › Cloud › Back To Home Users). El servidor abre el túnel con esa configuración y llega a la API del router por él."
      />
      <Card>
        <CardContent className="pt-6">
          <QrRegister />
        </CardContent>
      </Card>
    </div>
  )
}
