/**
 * The Books: money received or spent outside the platform (owner: admin
 * package, spec 4.3 and 8.4.7): /books/accounts*, /books/entries*,
 * /books/transfers, /books/summary and /books/export.csv. Reads need
 * perm('books.read'), writes perm('books.write').
 * Mounted by adminRoutes on /admin/v1 (no path of its own), after
 * auditEveryRequest. Use adminRouteKit(ctx) from ./route-helpers for
 * authed, perm, adminId, isSuper, can and askOrRun, put authed and perm(...)
 * on every route, and never call r.use(middleware) without a path here
 * (it would run for every admin request that reaches this router).
 */
import { Router } from 'express'
import type { AppContext } from '../context'

export function booksRoutes(_ctx: AppContext): Router {
  const r = Router()
  return r
}
