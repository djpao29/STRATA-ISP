'use client'

import { useEffect } from 'react'

const KEY = 'clientes-posicion'

/** En la ficha: recuerda qué cliente se abrió y desde qué posición de la lista (solo en esta pestaña del navegador). */
export function RememberCustomer({ id, back }: { id: string; back: string }) {
  useEffect(() => {
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ id, back }))
    } catch {
      /* navegador sin almacenamiento: se vuelve igual a la página, sin la altura */
    }
  }, [id, back])
  return null
}

/** En la lista: al volver a la misma posición, deja a la vista el cliente que se abrió. */
export function RestoreCustomer({ back }: { back: string }) {
  useEffect(() => {
    // Después de que Next suba al inicio de la página.
    const t = setTimeout(() => {
      try {
        const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { id: string; back: string } | null
        sessionStorage.removeItem(KEY)
        if (saved?.back === back) document.getElementById(`cliente-${saved.id}`)?.scrollIntoView({ block: 'center' })
      } catch {
        /* sin posición guardada */
      }
    }, 60)
    return () => clearTimeout(t)
  }, [back])
  return null
}
