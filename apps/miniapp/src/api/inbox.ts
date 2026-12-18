/**
 * The in-app inbox (docs/WEB-APP-SPEC.md 3.4). The unread count also arrives
 * on every live poll (LiveSnapshot.unreadInbox), so the bell needs no request
 * of its own.
 */
import type { InboxPage, InboxReadBody, InboxReadResult } from '@raffwin/shared/messaging'
import { call } from './session'

/** GET /v1/inbox?cursor=: newest first */
export function getInbox(cursor?: string): Promise<InboxPage> {
  return call<InboxPage>('GET', `/v1/inbox${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
}

/** POST /v1/inbox/read: these ids, or every unread message when ids is left out */
export function markInboxRead(ids?: InboxReadBody['ids']): Promise<InboxReadResult> {
  return call<InboxReadResult>('POST', '/v1/inbox/read', ids ? { ids } : {})
}
