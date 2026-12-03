import type { WaMessageKind } from '@prisma/client'

export const MESSAGE_STATUS: Record<string, [string, string]> = {
  QUEUED: ['En cola', 'bg-blue-100 text-blue-800'],
  SENDING: ['Enviando', 'bg-blue-100 text-blue-800'],
  SENT: ['Enviado', 'bg-gray-100 text-gray-800'],
  DELIVERED: ['Entregado', 'bg-green-100 text-green-800'],
  READ: ['Leído', 'bg-green-100 text-green-800'],
  FAILED: ['Fallido', 'bg-red-100 text-red-800'],
  CANCELLED: ['Cancelado', 'bg-gray-100 text-gray-800'],
  EXPIRED: ['Caducado', 'bg-yellow-100 text-yellow-800'],
  RECEIVED: ['Recibido', 'bg-green-100 text-green-800'],
}

export const MESSAGE_KIND: Record<WaMessageKind, string> = {
  REPLY: 'Respuesta',
  MANUAL: 'Individual',
  BULK: 'Grupo',
  AUTOMATION: 'Automático',
  PHONE: 'Teléfono',
  INBOUND: 'Recibido',
}

export const AUDIENCES = [
  { value: 'debtors', label: 'Clientes con deuda' },
  { value: 'suspended', label: 'Clientes suspendidos' },
  { value: 'active', label: 'Clientes activos' },
  { value: 'all', label: 'Todos (menos cancelados)' },
  { value: 'zone', label: 'Una zona' },
]

export const TABS = [
  ['conexion', 'Conexión QR'],
  ['estado', 'Estado'],
  ['conversaciones', 'Conversaciones'],
  ['enviar', 'Envío de mensajes'],
  ['automatizaciones', 'Automatizaciones'],
  ['plantillas', 'Plantillas'],
  ['intervalos', 'Intervalos'],
  ['cola', 'Cola de mensajes'],
  ['historial', 'Historial'],
  ['estadisticas', 'Estadísticas y errores'],
  ['telegram', 'Telegram'],
  ['canales', 'Canales y reintentos'],
  ['monitoreo', 'Monitoreo de envíos'],
] as const

export type Tab = (typeof TABS)[number][0]
