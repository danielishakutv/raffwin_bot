import { useEffect } from 'react'
import { useAppStore } from '@/store/useAppStore'

/**
 * Keeps the hourly Naira/Raff quote current: fetches it once `active`, then
 * again when its hour runs out (the store's tickRate, checked every second,
 * also retries a failed fetch after a pause). Mount once near the app root.
 */
export function useRateLifecycle(active: boolean): void {
  const refreshRate = useAppStore((s) => s.refreshRate)
  const tickRate = useAppStore((s) => s.tickRate)
  useEffect(() => {
    if (!active) return
    void refreshRate()
    const id = window.setInterval(() => tickRate(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [active, refreshRate, tickRate])
}
