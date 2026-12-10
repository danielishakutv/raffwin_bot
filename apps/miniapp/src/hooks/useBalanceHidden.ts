import { useAppStore } from '@/store/useAppStore'

/** True while the player has hidden their Raffs balance (the eye next to it); remembered on this device. */
export function useBalanceHidden(): boolean {
  return useAppStore((s) => s.settings.hideBalance === true)
}
