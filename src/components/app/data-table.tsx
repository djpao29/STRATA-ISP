import { Inbox } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

/** Tabla simple dentro de una tarjeta, con estado vacío. */
export function DataTable({
  title,
  headers,
  emptyText = 'No hay registros todavía.',
  rowCount,
  actions,
  children,
}: {
  title?: string
  /** Textos de las columnas; también admite un elemento (p. ej. una casilla de selección). */
  headers: React.ReactNode[]
  emptyText?: string
  rowCount: number
  /** Botones a la derecha del título. */
  actions?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <Card>
      {title && (
        <CardHeader className={actions ? 'flex flex-row items-center justify-between gap-2 space-y-0' : undefined}>
          <CardTitle>{title}</CardTitle>
          {actions}
        </CardHeader>
      )}
      <CardContent className={title ? '' : 'pt-6'}>
        {rowCount === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-muted-foreground">
            <Inbox className="h-8 w-8" />
            <p className="text-sm">{emptyText}</p>
          </div>
        ) : (
          <div className="table-container">
            <table className="table">
              <thead>
                <tr>
                  {headers.map((h, i) => (
                    <th key={typeof h === 'string' ? h : i}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 bg-white">{children}</tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
