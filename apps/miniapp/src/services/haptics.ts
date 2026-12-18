import { haptic } from './platform'

/**
 * Haptic feedback through the Vibration API (services/platform.ts). Android
 * browsers buzz; iOS Safari has no vibration, so there it does nothing.
 */
export const haptics = {
  impact(style: 'light' | 'medium' | 'heavy' = 'light') {
    haptic(style === 'heavy' ? 24 : style === 'medium' ? 14 : 8)
  },
  notify(type: 'success' | 'error' | 'warning') {
    haptic(type === 'success' ? [12, 40, 18] : type === 'error' ? [30, 40, 30] : 20)
  },
  select() {
    haptic(5)
  },
}
