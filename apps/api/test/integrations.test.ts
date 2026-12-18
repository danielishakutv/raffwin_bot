/**
 * services/integrations.ts (spec 3.2 and 8.3): provider keys encrypted with
 * ADMIN_DATA_KEY, hints, the 30 s cache, and readers that never throw.
 * A schema of its own: the three integrations rows are global.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { DEFAULT_ROLES } from '@raffwin/shared/admin-web'
import { adminAlerts, adminRoles, auditLog, integrations, securityEvents } from '../src/db/schema'
import { HttpError } from '../src/lib/http-error'
import {
  FAILURES_BEFORE_ALERT,
  getPaystack,
  getTermii,
  getZeptoMail,
  invalidateIntegrations,
  listIntegrations,
  recordIntegrationTest,
  recordProviderOutcome,
  saveIntegration,
  secretHint,
} from '../src/services/integrations'
import { isolatedSchema, testApp } from './helpers'

const schema = await isolatedSchema('integ')
const { ctx, db } = testApp({}, { schema })
const meta = { ipHash: 'iphash-integrations', userAgent: 'vitest', requestId: randomUUID(), route: 'PUT /admin/v1/integrations/:key' }
// The same schema read with no data key, and with a different one (a rotated key)
const noKey = testApp({ ADMIN_DATA_KEY: '' }, { schema })
const rotated = testApp({ ADMIN_DATA_KEY: Buffer.alloc(32, 7).toString('base64url') }, { schema })

/** A real admin row for updated_by and the audit log */
async function adminId(): Promise<string> {
  const { adminUsers } = await import('../src/db/schema')
  const [a] = await db
    .insert(adminUsers)
    .values({ name: 'Integrations admin', username: `int_${randomBytes(4).toString('hex')}`, role: 'super_admin' })
    .returning({ id: adminUsers.id })
  return a!.id
}

async function refused(p: Promise<unknown>): Promise<HttpError> {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(HttpError)
  return error as HttpError
}

describe('migration 0028 seeds', () => {
  it('has one switched-off row per provider and the five built-in roles with their permissions', async () => {
    const rows = await db.select().from(integrations)
    expect(rows.map((r) => r.key).sort()).toEqual(['paystack', 'termii', 'zeptomail'])
    for (const r of rows) expect(r).toMatchObject({ enabled: false, secretsEnc: null })

    const roles = await db.select().from(adminRoles)
    expect(roles.map((r) => r.key).sort()).toEqual(DEFAULT_ROLES.map((r) => r.key).sort())
    for (const d of DEFAULT_ROLES) {
      const r = roles.find((x) => x.key === d.key)!
      expect(r.name).toBe(d.name)
      expect(r.isSystem).toBe(d.isSystem)
      expect([...r.permissions].sort()).toEqual([...d.permissions].sort())
    }
  })
})

describe('integrations', () => {
  it('reads nothing usable before anything is saved, and the view says why', async () => {
    expect(await getPaystack(ctx)).toBeNull()
    expect(await getTermii(ctx)).toBeNull()
    expect(await getZeptoMail(ctx)).toBeNull()
    const view = await listIntegrations(ctx)
    expect(view.keyMissing).toBe(false)
    const termii = view.items.find((i) => i.key === 'termii')!
    expect(termii).toMatchObject({ status: 'not_set', usable: false, enabled: false, secrets: { apiKey: { set: false, hint: null } } })
    expect(termii.problem).toMatch(/No API key/)
  })

  it('saves a key encrypted, shows only its last 4 characters, audits field names only and records a security event', async () => {
    const by = await adminId()
    const apiKey = `TLtermiikey${randomBytes(8).toString('hex')}`
    const view = await saveIntegration(ctx, by, 'termii', { secrets: { apiKey }, config: { senderId: 'RaffleWin' }, enabled: true }, meta)
    expect(view).toMatchObject({ key: 'termii', enabled: true, usable: true, status: 'set', secrets: { apiKey: { set: true, hint: apiKey.slice(-4) } } })
    expect(JSON.stringify(view)).not.toContain(apiKey)

    const [row] = await db.select().from(integrations).where(eq(integrations.key, 'termii'))
    expect(row!.secretsEnc).toMatch(/^v1\./)
    expect(row!.secretsEnc).not.toContain(apiKey)
    expect(row!.updatedByAdminId).toBe(by)

    expect(await getTermii(ctx)).toMatchObject({ apiKey, senderId: 'RaffleWin', baseUrl: 'https://v3.api.termii.com', channel: 'dnd' })

    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.action, 'integration.update'), eq(auditLog.adminId, by)))
    expect(audit!.after).toEqual({ fields: expect.arrayContaining(['config.senderId', 'secrets.apiKey', 'enabled']) })
    expect(JSON.stringify(audit)).not.toContain(apiKey)
    const events = await db.select().from(securityEvents).where(eq(securityEvents.kind, 'integration_updated'))
    expect(events.some((e) => (e.details as { adminId?: string }).adminId === by)).toBe(true)
  })

  it("'' keeps a stored secret, null clears it, and a new address without the secret clears it too", async () => {
    const by = await adminId()
    const apiKey = `TLkeep${randomBytes(8).toString('hex')}`
    await saveIntegration(ctx, by, 'termii', { secrets: { apiKey }, enabled: true }, meta)
    await saveIntegration(ctx, by, 'termii', { secrets: { apiKey: '' }, config: { channel: 'generic' } }, meta)
    expect((await getTermii(ctx))?.apiKey).toBe(apiKey)

    // The key would be sent somewhere new: it must come again in the same request (spec 8.3.4)
    await expect(saveIntegration(ctx, by, 'termii', { config: { baseUrl: 'https://api.ng.termii.com' } }, meta)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await saveIntegration(ctx, by, 'termii', { config: { baseUrl: 'https://api.ng.termii.com' }, enabled: false }, meta)
    const [row] = await db.select().from(integrations).where(eq(integrations.key, 'termii'))
    expect(row!.secretsEnc).toBeNull()
    expect(row!.config).toMatchObject({ baseUrl: 'https://api.ng.termii.com' })

    await saveIntegration(ctx, by, 'termii', { secrets: { apiKey }, config: { baseUrl: 'https://v3.api.termii.com' }, enabled: true }, meta)
    await saveIntegration(ctx, by, 'termii', { secrets: { apiKey: null }, enabled: false }, meta)
    expect(await getTermii(ctx)).toBeNull()
  })

  it('refuses settings that do not validate, an unknown secret, a bad Paystack key and switching on an incomplete provider', async () => {
    const by = await adminId()
    expect((await refused(saveIntegration(ctx, by, 'termii', { config: { baseUrl: 'https://evil.example' } }, meta))).fields).toHaveProperty(['config.baseUrl'])
    expect((await refused(saveIntegration(ctx, by, 'zeptomail', { config: { host: 'smtp.example.com' } }, meta))).code).toBe('INVALID_INPUT')
    expect((await refused(saveIntegration(ctx, by, 'termii', { secrets: { password: 'x' } }, meta))).fields).toHaveProperty(['secrets.password'])
    expect((await refused(saveIntegration(ctx, by, 'paystack', { secrets: { secretKey: 'not-a-key-at-all' } }, meta))).fields).toHaveProperty(['secrets.secretKey'])
    // A token but no From address
    const e = await refused(saveIntegration(ctx, by, 'zeptomail', { secrets: { token: 'Zoho-enczapikey abcdefghijklmnop' }, enabled: true }, meta))
    expect(e.message).toMatch(/From address/)
  })

  it('stores a ZeptoMail token without its prefix and a Paystack key with its mode', async () => {
    const by = await adminId()
    await saveIntegration(ctx, by, 'zeptomail', { secrets: { token: 'Zoho-enczapikey tokenvalue123456' }, config: { fromAddress: 'NoReply@Example.com' }, enabled: true }, meta)
    expect(await getZeptoMail(ctx)).toMatchObject({ token: 'tokenvalue123456', fromAddress: 'noreply@example.com', host: 'api.zeptomail.com' })

    const secretKey = `sk_test_${randomBytes(12).toString('hex')}`
    const view = await saveIntegration(ctx, by, 'paystack', { secrets: { secretKey }, enabled: true }, meta)
    expect(view).toMatchObject({ mode: 'test', usable: true, secrets: { secretKey: { set: true, hint: secretKey.slice(-4) } } })
    expect(await getPaystack(ctx)).toMatchObject({ secretKey, mode: 'test' })
  })

  it('reuses a read for 30 seconds; a save or invalidate shows the change at once', async () => {
    const by = await adminId()
    const apiKey = `TLcache${randomBytes(8).toString('hex')}`
    await saveIntegration(ctx, by, 'termii', { secrets: { apiKey }, enabled: true }, meta)
    expect((await getTermii(ctx))?.apiKey).toBe(apiKey)
    // Switched off behind the service's back: the cached read still says on
    await db.update(integrations).set({ enabled: false }).where(eq(integrations.key, 'termii'))
    expect((await getTermii(ctx))?.apiKey).toBe(apiKey)
    invalidateIntegrations(ctx)
    expect(await getTermii(ctx)).toBeNull()
  })

  it('records test results in the view', async () => {
    await recordIntegrationTest(ctx, 'paystack', false, 'Paystack said: Invalid key')
    const p = (await listIntegrations(ctx)).items.find((i) => i.key === 'paystack')!
    expect(p.status).toBe('failing')
    expect(p.lastTest).toMatchObject({ ok: false, message: 'Paystack said: Invalid key' })
    await recordIntegrationTest(ctx, 'paystack', true, 'Balance read')
    expect((await listIntegrations(ctx)).items.find((i) => i.key === 'paystack')!.status).toBe('working')
  })

  it('raises provider_failing on the fifth failure in a row, once a day, and a success resets the count', async () => {
    for (let i = 0; i < FAILURES_BEFORE_ALERT - 1; i++) await recordProviderOutcome(ctx, 'zeptomail', { ok: false, kind: 'unreachable', message: 'timeout' })
    const alerts = () => db.select().from(adminAlerts).where(eq(adminAlerts.kind, 'provider_failing'))
    expect(await alerts()).toHaveLength(0)
    // not_configured is not the provider failing
    await recordProviderOutcome(ctx, 'zeptomail', { ok: false, kind: 'not_configured', message: 'no token' })
    expect(await alerts()).toHaveLength(0)
    await recordProviderOutcome(ctx, 'zeptomail', { ok: false, kind: 'unreachable', message: 'timeout' })
    await recordProviderOutcome(ctx, 'zeptomail', { ok: false, kind: 'rejected', message: 'bad from' })
    const raised = await alerts()
    expect(raised).toHaveLength(1)
    expect(raised[0]).toMatchObject({ severity: 'high', data: { integration: 'zeptomail' } })
    await recordProviderOutcome(ctx, 'zeptomail', { ok: true })
    const [row] = await db.select().from(integrations).where(eq(integrations.key, 'zeptomail'))
    expect(row!.consecutiveFailures).toBe(0)
    expect(row!.lastSuccessAt).not.toBeNull()
  })

  it('without ADMIN_DATA_KEY: the view says keyMissing, saving is NOT_READY, readers give null', async () => {
    expect(noKey.ctx.config.ADMIN_DATA_KEY).toBeUndefined()
    expect((await listIntegrations(noKey.ctx)).keyMissing).toBe(true)
    const e = await refused(saveIntegration(noKey.ctx, await adminId(), 'termii', { secrets: { apiKey: 'abcdefghijkl' } }, meta))
    expect(e).toMatchObject({ code: 'NOT_READY', status: 409 })
    expect(e.message).toBe('Add ADMIN_DATA_KEY to the server settings first.')
    expect(await getPaystack(noKey.ctx)).toBeNull()
  })

  it('a key that cannot be decrypted counts as not configured, raises one alert, and never throws', async () => {
    const by = await adminId()
    await saveIntegration(ctx, by, 'termii', { secrets: { apiKey: `TLrot${randomBytes(8).toString('hex')}` }, enabled: true }, meta)
    expect(await getTermii(rotated.ctx)).toBeNull()
    invalidateIntegrations(rotated.ctx)
    expect(await getTermii(rotated.ctx)).toBeNull()
    // One per provider with a stored key (Paystack and ZeptoMail were saved earlier in this file), however often it is read
    const raised = await db.select().from(adminAlerts).where(eq(adminAlerts.kind, 'integration_unreadable'))
    expect(raised.map((r) => (r.data as { integration: string }).integration).sort()).toEqual(['paystack', 'termii', 'zeptomail'])
    const view = (await listIntegrations(rotated.ctx)).items.find((i) => i.key === 'termii')!
    expect(view.problem).toMatch(/cannot be read/)
    // Replacing it needs the whole key again
    expect((await refused(saveIntegration(rotated.ctx, by, 'termii', { config: { senderId: 'Other' } }, meta))).code).toBe('NOT_READY')
    await saveIntegration(rotated.ctx, by, 'termii', { secrets: { apiKey: 'TLnewkey-123456789' } }, meta)
    expect((await getTermii(rotated.ctx))?.apiKey).toBe('TLnewkey-123456789')
  })

  it('hints nothing for a very short value', () => {
    expect(secretHint('abcdefgh')).toBe('')
    expect(secretHint('abcdefghi')).toBe('fghi')
  })
})
