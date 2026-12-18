/**
 * RETIRING: Telegram's native back button. The web has the browser's own Back
 * (every sub-screen is a route, so history back works) and each sub-screen has
 * a PageHeader with a back arrow. Kept as a no-op so screens that still call
 * it compile until they are converted; new code must not use it.
 */
export function useBackButton(visible: boolean, onBack: () => void): void {
  void visible
  void onBack
}
