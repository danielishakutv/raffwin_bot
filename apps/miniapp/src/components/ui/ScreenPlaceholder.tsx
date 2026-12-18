import type { ReactNode } from 'react'

/**
 * Stands in for a screen whose package has not built it yet (see
 * apps/miniapp/ROUTES.md). Keeps every route of the spec registered and
 * navigable in the meantime.
 */
export function ScreenPlaceholder({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <section className="mx-auto flex w-full max-w-[520px] flex-col gap-2 px-4 py-10">
      <h1 className="text-2xl font-bold text-cloud">{title}</h1>
      <p className="text-[14px] text-mist">This screen is not ready yet.</p>
      {children}
    </section>
  )
}
