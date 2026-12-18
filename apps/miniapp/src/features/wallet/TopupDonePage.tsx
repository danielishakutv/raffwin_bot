import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W2 fills it in; see apps/miniapp/ROUTES.md).
 * /wallet/topup/done?reference= (signed in; Paystack returns here). Polls api.getTopupStatus every 3 s for up to 3 minutes. Spec 5.3 and 8.2.10.
 */
export function TopupDonePage() {
  return <ScreenPlaceholder title="Payment" />
}
