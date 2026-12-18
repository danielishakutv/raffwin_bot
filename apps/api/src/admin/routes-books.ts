/**
 * The Books: money received or spent outside the platform (owner: admin
 * package, spec 4.3 and 8.4.7): /books/accounts*, /books/entries*,
 * /books/transfers, /books/summary and /books/export.csv. Reads need
 * perm('books.read'), writes perm('books.write').
 * Mounted by adminRoutes on /admin/v1 (no path of its own), after
 * auditEveryRequest. authed and perm(...) sit on every route; this router
 * never calls r.use(middleware) without a path (it would run for every admin
 * request that reaches it).
 */
import { Router } from 'express'
import {
  bookAccountBody,
  bookAccountUpdateBody,
  bookEntriesQuery,
  bookEntryBody,
  bookPeriodQuery,
  bookTransferBody,
  bookVoidBody,
} from '@raffwin/shared/admin-web'
import type { AppContext } from '../context'
import { requestMeta } from '../http/middleware'
import * as books from './books'
import { adminRouteKit, idParam } from './route-helpers'

export function booksRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, perm, adminId } = adminRouteKit(ctx)
  const read = [authed, perm('books.read')]
  const write = [authed, perm('books.write')]

  r.get('/books/accounts', ...read, async (_req, res) => {
    res.json(await books.listAccounts(ctx))
  })
  r.post('/books/accounts', ...write, async (req, res) => {
    res.status(201).json(await books.createAccount(ctx, adminId(req), bookAccountBody.parse(req.body), requestMeta(ctx, req)))
  })
  r.put('/books/accounts/:id', ...write, async (req, res) => {
    res.json(await books.updateAccount(ctx, adminId(req), idParam(req), bookAccountUpdateBody.parse(req.body), requestMeta(ctx, req)))
  })
  r.post('/books/accounts/:id/archive', ...write, async (req, res) => {
    res.json(await books.archiveAccount(ctx, adminId(req), idParam(req), requestMeta(ctx, req)))
  })

  r.get('/books/entries', ...read, async (req, res) => {
    res.json(await books.listEntries(ctx, bookEntriesQuery.parse(req.query)))
  })
  // A replay of the same Save answers 200 with the entry it made the first time
  r.post('/books/entries', ...write, async (req, res) => {
    const { entry, created } = await books.createEntry(ctx, adminId(req), bookEntryBody.parse(req.body), requestMeta(ctx, req))
    res.status(created ? 201 : 200).json(entry)
  })
  r.post('/books/transfers', ...write, async (req, res) => {
    const { entries, created } = await books.createTransfer(ctx, adminId(req), bookTransferBody.parse(req.body), requestMeta(ctx, req))
    res.status(created ? 201 : 200).json({ entries })
  })
  r.post('/books/entries/:id/void', ...write, async (req, res) => {
    const { reason } = bookVoidBody.parse(req.body)
    res.json({ entries: await books.voidEntry(ctx, adminId(req), idParam(req), reason, requestMeta(ctx, req)) })
  })

  r.get('/books/summary', ...read, async (req, res) => {
    res.json(await books.summary(ctx, bookPeriodQuery.parse(req.query)))
  })
  r.get('/books/export.csv', ...read, async (req, res) => {
    const q = bookPeriodQuery.parse(req.query)
    const name = `books${q.from ? `-from-${q.from}` : ''}${q.to ? `-to-${q.to}` : ''}.csv`
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`)
    res.setHeader('Cache-Control', 'no-store')
    res.send(await books.exportCsv(ctx, q))
  })

  return r
}
