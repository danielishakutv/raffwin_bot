import { lazy, type ComponentType, type LazyExoticComponent } from 'react'
import { Reloading, ScreenUnavailable } from '@/components/ui/ScreenUnavailable'
import { reloadForNewVersion } from '@/services/pwa'

/**
 * A route component loaded on demand (docs/WEB-APP-SPEC.md 8.5.2). If the
 * download fails (usually: a new version was released and this file name is
 * gone), the page shows "A new version is ready" and reloads once; a second
 * failure shows a retry instead of reloading in a loop.
 *
 *   const WalletPage = lazyPage(() => import('@/features/wallet/WalletPage').then((m) => m.WalletPage))
 */
export function lazyPage<P extends object>(load: () => Promise<ComponentType<P>>): LazyExoticComponent<ComponentType<P>> {
  return lazy(async (): Promise<{ default: ComponentType<P> }> => {
    try {
      return { default: await load() }
    } catch (error) {
      console.warn('[lazy] a screen failed to load', error)
      return { default: reloadForNewVersion() ? Reloading : ScreenUnavailable }
    }
  })
}
