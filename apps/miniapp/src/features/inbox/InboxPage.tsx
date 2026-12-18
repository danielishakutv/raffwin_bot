import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W2 fills it in; see apps/miniapp/ROUTES.md).
 * /inbox (signed in). api.getInbox, api.markInboxRead, then store.setUnreadInbox(unread). Spec 3.4 and 5.4.
 */
export function InboxPage() {
  return <ScreenPlaceholder title="Inbox" />
}
