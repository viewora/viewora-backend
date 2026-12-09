// Staff-only self-hosting admin (/admin/self-host). Same ADMIN_SECRET guard and audit log
// as the rest of /admin; the admin app checks the staff member's role before calling.
//
//   GET    /status                    signing key + player releases (is it set up?)
//   GET    /                          licenses
//   GET    /owners?q=                 find the Viewora account a license is for
//   GET    /owners/:userId/spaces     that account's tours
//   POST   /                          issue a license (returns the sync token once)
//   PATCH  /:id                       change domains, tours, white-label, updates, leads
//   POST   /:id/revoke                stop new exports and syncs
//   POST   /:id/token                 new sync token (the old one stops working)
//   GET    /:id/license.json          the signed license file
//   GET    /:id/exports               export history
//   POST   /:id/plan/:spaceId         an export plan (staff packaging for the client)
//   GET    /prices  PATCH /prices/:key
//   POST   /verify                    check a license file a client sent in

import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAdmin, auditLog } from './admin.js'
import { staffGuard } from '../utils/staffRoles.js'
import { parseWithSchema } from '../utils/validation.js'
import { generateSyncToken, normaliseDomain, verifyLicenseFile, type LicenseFile } from '../selfhost/license.js'
import { buildPlan, defaultDeps, licensePayloadOf, signedLicenseFor, type SelfHostDeps } from '../selfhost/service.js'
import { pickRelease } from '../selfhost/exportPlan.js'
import { supabaseSelfHostStore, type LicensePatch, type LicenseRow, type SelfHostStore } from '../selfhost/store.js'
import { sendSelfHostError } from './selfHost.js'

// The change is already saved when this runs (and a new sync token exists only in this
// response), so a failed audit write is logged, never turned into an error for staff.
async function audit(fastify: FastifyInstance, request: FastifyRequest, ...rest: [string, string, string, Record<string, unknown>?]) {
  try {
    await auditLog(fastify, request, ...rest)
  } catch (err) {
    request.log.warn({ err, action: rest[0] }, 'self-host audit log not written')
  }
}

export interface SelfHostAdminOptions {
  store?: SelfHostStore
  deps?: Partial<SelfHostDeps>
  now?: () => Date
}

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-12-31')
const DOMAINS = z.array(z.string().max(260)).min(1, 'Add at least one domain').max(20)
const LEADS_ENDPOINT = z.string().trim().max(500).regex(/^https:\/\/[^\s]+$/i, 'Use an https:// address').nullable()

const leadsRefine = (b: { leads_mode?: string; leads_endpoint?: string | null; leads_email?: string | null }) =>
  !(b.leads_mode === 'client' && b.leads_endpoint === null)

const createBody = z.object({
  customer_name: z.string().trim().min(1).max(160),
  contact_email: z.string().trim().email().max(255).nullable().optional(),
  owner_user_id: z.string().uuid(),
  tier: z.enum(['static', 'connected']),
  domains: DOMAINS,
  space_ids: z.array(z.string().uuid()).min(1, 'Pick at least one tour').max(500),
  white_label: z.boolean().default(false),
  updates_until: DATE,
  leads_mode: z.enum(['client', 'email', 'off']).default('client'),
  leads_endpoint: LEADS_ENDPOINT.optional(),
  leads_email: z.string().trim().email().max(255).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
})

const updateBody = z.object({
  customer_name: z.string().trim().min(1).max(160).optional(),
  contact_email: z.string().trim().email().max(255).nullable().optional(),
  tier: z.enum(['static', 'connected']).optional(),
  domains: DOMAINS.optional(),
  space_ids: z.array(z.string().uuid()).min(1).max(500).optional(),
  white_label: z.boolean().optional(),
  updates_until: DATE.optional(),
  leads_mode: z.enum(['client', 'email', 'off']).optional(),
  leads_endpoint: LEADS_ENDPOINT.optional(),
  leads_email: z.string().trim().email().max(255).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
}).refine(b => Object.keys(b).length > 0, 'Nothing to update')

const idParams = z.object({ id: z.string().uuid() })
const planParams = z.object({ id: z.string().uuid(), spaceId: z.string().uuid() })
const ownerParams = z.object({ userId: z.string().uuid() })
const ownerQuery = z.object({ q: z.string().trim().min(3, 'Type at least 3 characters').max(120) })
const revokeBody = z.object({ reason: z.string().trim().min(1, 'Say why, for the record').max(500) })
const priceParams = z.object({ key: z.string().regex(/^[a-z0-9_]{2,60}$/) })
const priceBody = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  amount_kes: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  amount_usd_cents: z.number().int().min(0).max(100_000_000_000).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
}).refine(b => Object.keys(b).length > 0, 'Nothing to update')
const verifyBody = z.object({ file: z.object({ format: z.literal('viewora-license'), v: z.literal(1), kid: z.string().max(40), payload: z.string().max(20000), sig: z.string().max(200) }) })

function cleanDomains(input: string[]): { domains: string[]; bad: string[] } {
  const domains: string[] = []
  const bad: string[] = []
  for (const d of input) {
    const n = normaliseDomain(d)
    if (!n) bad.push(d)
    else if (!domains.includes(n)) domains.push(n)
  }
  return { domains, bad }
}

/** Staff view of a license: everything except the token hash. */
function staffLicense(row: LicenseRow) {
  const { sync_token_hash: _h, ...rest } = row
  return { ...rest, sync_enabled: Boolean(_h) }
}

export default async function selfHostAdmin(fastify: FastifyInstance, opts: SelfHostAdminOptions = {}) {
  const guard = staffGuard(fastify, 'selfhost:manage')
  fastify.addHook('preHandler', async (request, reply) => {
    await requireAdmin(fastify, request, reply)
    if (reply.sent) return
    await guard(request, reply)
  })
  const store = opts.store ?? supabaseSelfHostStore(fastify)
  const deps: SelfHostDeps = { ...defaultDeps(fastify, store), ...opts.deps, store }
  const today = () => (opts.now?.() ?? new Date()).toISOString().slice(0, 10)

  async function checkTours(ownerId: string, spaceIds: string[]): Promise<string | null> {
    const owned = new Set((await store.ownerSpaces(ownerId)).map(s => s.id))
    const missing = spaceIds.filter(id => !owned.has(id))
    return missing.length ? `These tours do not belong to the account: ${missing.join(', ')}` : null
  }

  fastify.get('/status', async (request, reply) => {
    const key = deps.signingKey()
    let releases: Array<{ version: string; built_on: string; key_ids?: string[] }> = []
    let releaseError: string | null = null
    try {
      releases = (await deps.loadReleases()).map(r => ({ version: r.version, built_on: r.built_on, key_ids: (r as any).key_ids }))
    } catch (err: any) {
      releaseError = err?.message ?? 'unreadable'
    }
    return reply.send({
      signing_key: key ? { kid: key.kid, public_key: key.publicRaw } : null,
      releases,
      release_error: releaseError,
      // A release that cannot check this server's key would leave every license unapplied.
      key_in_latest_release: key && releases[0] ? Boolean(releases[0].key_ids?.includes(key.kid)) : null,
    })
  })

  fastify.get('/', async (request, reply) => {
    try {
      const rows = await store.listLicenses()
      const owners = new Map<string, Awaited<ReturnType<SelfHostStore['getOwner']>>>()
      for (const id of new Set(rows.map(r => r.owner_user_id))) owners.set(id, await store.getOwner(id))
      return reply.send({ licenses: rows.map(r => ({ ...staffLicense(r), owner: owners.get(r.owner_user_id) ?? null })) })
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })

  fastify.get('/owners', async (request, reply) => {
    const q = parseWithSchema(reply, ownerQuery, request.query)
    if (!q) return
    return reply.send({ owners: await store.findOwner(q.q) })
  })

  fastify.get('/owners/:userId/spaces', async (request, reply) => {
    const p = parseWithSchema(reply, ownerParams, request.params)
    if (!p) return
    return reply.send({ spaces: await store.ownerSpaces(p.userId) })
  })

  fastify.post('/', async (request, reply) => {
    const body = parseWithSchema(reply, createBody, request.body)
    if (!body) return
    const { domains, bad } = cleanDomains(body.domains)
    if (bad.length) return reply.code(400).send({ code: 'BAD_DOMAIN', statusMessage: `Not a domain name: ${bad.join(', ')}. Use names like tours.example.co.ke.` })
    if (body.updates_until < today()) return reply.code(400).send({ code: 'BAD_DATE', statusMessage: 'Updates must run until today or later.' })
    if (!leadsRefine(body) || (body.leads_mode === 'client' && !body.leads_endpoint)) {
      return reply.code(400).send({ code: 'LEADS_ENDPOINT_MISSING', statusMessage: 'Enquiries set to the client\'s own address need that https:// address. Or choose email or off.' })
    }
    if (body.leads_mode === 'email' && !body.leads_email) return reply.code(400).send({ code: 'LEADS_EMAIL_MISSING', statusMessage: 'Add the email address enquiries go to.' })
    try {
      if (!(await store.getOwner(body.owner_user_id))) return reply.code(404).send({ code: 'OWNER_NOT_FOUND', statusMessage: 'No Viewora account with that id.' })
      const tourProblem = await checkTours(body.owner_user_id, body.space_ids)
      if (tourProblem) return reply.code(400).send({ code: 'TOUR_NOT_OWNED', statusMessage: tourProblem })
      const token = body.tier === 'connected' ? generateSyncToken() : null
      const row = await store.insertLicense({
        customer_name: body.customer_name,
        contact_email: body.contact_email ?? null,
        owner_user_id: body.owner_user_id,
        tier: body.tier,
        domains,
        space_ids: [...new Set(body.space_ids)],
        white_label: body.white_label,
        updates_until: body.updates_until,
        leads_mode: body.leads_mode,
        leads_endpoint: body.leads_endpoint ?? null,
        leads_email: body.leads_email ?? null,
        sync_token_prefix: token?.prefix ?? null,
        sync_token_hash: token?.hash ?? null,
        notes: body.notes ?? null,
      })
      await audit(fastify, request, 'self_host.license.create', 'self_host_license', row.id, { license: row.license_number, tier: row.tier, tours: row.space_ids.length, white_label: row.white_label })
      return reply.code(201).send({ license: staffLicense(row), sync_token: token?.token ?? null })
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })

  fastify.patch('/:id', async (request, reply) => {
    const p = parseWithSchema(reply, idParams, request.params)
    if (!p) return
    const body = parseWithSchema(reply, updateBody, request.body)
    if (!body) return
    try {
      const row = await store.getLicense(p.id)
      if (!row) return reply.code(404).send({ code: 'LICENSE_NOT_FOUND', statusMessage: 'License not found.' })
      if (row.status !== 'active') return reply.code(409).send({ code: 'LICENSE_REVOKED', statusMessage: 'A revoked license cannot be changed. Issue a new one.' })
      const patch: LicensePatch = { ...body } as LicensePatch
      if (body.domains) {
        const { domains, bad } = cleanDomains(body.domains)
        if (bad.length) return reply.code(400).send({ code: 'BAD_DOMAIN', statusMessage: `Not a domain name: ${bad.join(', ')}.` })
        patch.domains = domains
      }
      if (body.space_ids) {
        const tourProblem = await checkTours(row.owner_user_id, body.space_ids)
        if (tourProblem) return reply.code(400).send({ code: 'TOUR_NOT_OWNED', statusMessage: tourProblem })
        patch.space_ids = [...new Set(body.space_ids)]
      }
      const mode = body.leads_mode ?? row.leads_mode
      const endpoint = body.leads_endpoint !== undefined ? body.leads_endpoint : row.leads_endpoint
      const email = body.leads_email !== undefined ? body.leads_email : row.leads_email
      if (mode === 'client' && !endpoint) return reply.code(400).send({ code: 'LEADS_ENDPOINT_MISSING', statusMessage: 'Enquiries set to the client\'s own address need that https:// address.' })
      if (mode === 'email' && !email) return reply.code(400).send({ code: 'LEADS_EMAIL_MISSING', statusMessage: 'Add the email address enquiries go to.' })
      // Moving to connected gives the license a token; moving back to static removes it.
      let token: ReturnType<typeof generateSyncToken> | null = null
      if (body.tier === 'connected' && !row.sync_token_hash) {
        token = generateSyncToken()
        patch.sync_token_hash = token.hash
        patch.sync_token_prefix = token.prefix
      } else if (body.tier === 'static') {
        patch.sync_token_hash = null
        patch.sync_token_prefix = null
      }
      const updated = await store.updateLicense(row.id, patch)
      await audit(fastify, request, 'self_host.license.update', 'self_host_license', row.id, { fields: Object.keys(body) })
      return reply.send({ license: staffLicense(updated!), sync_token: token?.token ?? null })
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })

  fastify.post('/:id/revoke', async (request, reply) => {
    const p = parseWithSchema(reply, idParams, request.params)
    if (!p) return
    const body = parseWithSchema(reply, revokeBody, request.body)
    if (!body) return
    const row = await store.getLicense(p.id)
    if (!row) return reply.code(404).send({ code: 'LICENSE_NOT_FOUND', statusMessage: 'License not found.' })
    if (row.status === 'revoked') return reply.send({ license: staffLicense(row) })
    const updated = await store.updateLicense(row.id, { status: 'revoked', revoked_at: new Date().toISOString(), revoked_reason: body.reason, sync_token_hash: null, sync_token_prefix: null })
    await audit(fastify, request, 'self_host.license.revoke', 'self_host_license', row.id, { reason: body.reason })
    return reply.send({ license: staffLicense(updated!) })
  })

  fastify.post('/:id/token', async (request, reply) => {
    const p = parseWithSchema(reply, idParams, request.params)
    if (!p) return
    const row = await store.getLicense(p.id)
    if (!row) return reply.code(404).send({ code: 'LICENSE_NOT_FOUND', statusMessage: 'License not found.' })
    if (row.status !== 'active') return reply.code(409).send({ code: 'LICENSE_REVOKED', statusMessage: 'A revoked license has no sync token.' })
    if (row.tier !== 'connected') return reply.code(409).send({ code: 'NOT_CONNECTED', statusMessage: 'Only connected licenses use a sync token.' })
    const token = generateSyncToken()
    const updated = await store.updateLicense(row.id, { sync_token_hash: token.hash, sync_token_prefix: token.prefix, sync_last_used_at: null })
    await audit(fastify, request, 'self_host.license.token', 'self_host_license', row.id, { prefix: token.prefix })
    return reply.send({ license: staffLicense(updated!), sync_token: token.token })
  })

  fastify.get('/:id/license.json', async (request, reply) => {
    const p = parseWithSchema(reply, idParams, request.params)
    if (!p) return
    try {
      const row = await store.getLicense(p.id)
      if (!row) return reply.code(404).send({ code: 'LICENSE_NOT_FOUND', statusMessage: 'License not found.' })
      return reply.send({ file: signedLicenseFor(deps, row), payload: licensePayloadOf(row) })
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })

  fastify.get('/:id/exports', async (request, reply) => {
    const p = parseWithSchema(reply, idParams, request.params)
    if (!p) return
    return reply.send({ exports: await store.listExports(p.id, 200) })
  })

  fastify.post('/:id/plan/:spaceId', async (request, reply) => {
    const p = parseWithSchema(reply, planParams, request.params)
    if (!p) return
    try {
      const row = await store.getLicense(p.id)
      if (!row) return reply.code(404).send({ code: 'LICENSE_NOT_FOUND', statusMessage: 'License not found.' })
      const plan = await buildPlan(deps, row, p.spaceId, 'staff')
      await audit(fastify, request, 'self_host.export', 'self_host_license', row.id, { space_id: p.spaceId, export: plan.export.number })
      return reply.send(plan)
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })

  fastify.get('/prices', async (_request, reply) => reply.send({ prices: await store.listPrices() }))

  fastify.patch('/prices/:key', async (request, reply) => {
    const p = parseWithSchema(reply, priceParams, request.params)
    if (!p) return
    const body = parseWithSchema(reply, priceBody, request.body)
    if (!body) return
    const updated = await store.updatePrice(p.key, body)
    if (!updated) return reply.code(404).send({ code: 'PRICE_NOT_FOUND', statusMessage: 'No price with that key.' })
    await audit(fastify, request, 'self_host.price.update', 'self_host_price', p.key, body)
    return reply.send({ price: updated })
  })

  fastify.post('/verify', async (request, reply) => {
    const body = parseWithSchema(reply, verifyBody, request.body)
    if (!body) return
    const key = deps.signingKey()
    if (!key) return reply.code(503).send({ code: 'SIGNING_KEY_MISSING', statusMessage: 'No signing key is set on this server.' })
    let payload = null
    try { payload = verifyLicenseFile(body.file as LicenseFile, { [key.kid]: key.publicRaw }) } catch { payload = null }
    if (!payload) return reply.send({ valid: false, reason: 'The signature does not match a Viewora key: the file was changed or is not ours.' })
    let releaseCovered: string | null = null
    try { releaseCovered = pickRelease(await deps.loadReleases(), payload.updates_until)?.release.version ?? null } catch { /* list unavailable */ }
    return reply.send({ valid: true, payload, newest_covered_player: releaseCovered })
  })
}
