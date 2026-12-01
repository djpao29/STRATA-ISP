'use client'

import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TABS, type Tab } from './labels'
import { useLive } from './live'

export function TabNav({ active }: { active: Tab }) {
  const { live } = useLive()
  const badge = (t: Tab) => (t === 'conversaciones' ? live?.unread : t === 'cola' ? live?.queued : 0) || 0
  return (
    <nav aria-label="Áreas de WhatsApp" className="flex flex-wrap gap-x-1 border-b">
      {TABS.map(([key, label]) => (
        <Link
          key={key}
          href={`/dashboard/whatsapp?tab=${key}`}
          aria-current={key === active ? 'page' : undefined}
          className={cn('-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium', key === active ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-600 hover:text-gray-900')}
        >
          {label}
          {badge(key) > 0 && <span className="rounded-full bg-blue-100 px-1.5 text-xs text-blue-800">{badge(key)}</span>}
        </Link>
      ))}
    </nav>
  )
}
