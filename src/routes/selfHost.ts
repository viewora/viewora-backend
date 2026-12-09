// Self-hosted tours for tour owners and their developers.
//
//  Owner (signed in to Viewora, /self-host/...):
//    GET  /licenses                       their licenses, tours and recent exports
//    POST /licenses/:id/plan/:spaceId     an export plan to package in the browser
//
//  Sync script (Bearer vosh_... token, /self-host/sync/...; connected licenses only):
//    GET  /sync/license                   what the token may export
//    POST /sync/plan/:spaceId             an export plan
//
// No files are packaged or stored here: the plan lists files on the media CDN and the
// client's browser or machine downloads them.

import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { hashSyncToken, parseSyncToken } from '../selfhost/license.js'
import { buildPlan, defaultDeps, SelfHostError, type SelfHostDeps } from '../selfhost/service.js'
import { supabaseSelfHostStore, type LicenseRow, type SelfHostStore } from '../selfhost/store.js'

export interface SelfHostRouteOptions {
  store?: SelfHostStore
  deps?: Partial<SelfHostDeps>
}

const planParams = z.object({ id: z.string().uuid(), spaceId: z.string().uuid() })
const syncPlanParams = z.object({ spaceId: z.string().uuid() })

/** What an owner or their developer may see of a license: no token hash, no staff notes. */
export function publicLicense(row: LicenseRow) {
  return {
    id: row.id,
    license_number: row.license_number,
    customer_name: row.customer_name,
    tier: row.tier,
    domains: row.domains,
    space_ids: row.space_ids,
    white_label: row.white_label,
    updates_until: row.updates_until,
    leads_mode: row.leads_mode,
    leads_endpoint: row.leads_endpoint,
    leads_email: row.leads_email,
    sync_enabled: row.tier === 'connected' && Boolean(row.sync_token_hash),
    sync_token_prefix: row.sync_token_prefix,
    sync_last_used_at: row.sync_last_used_at,
    status: row.status,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  }
}

export function sendSelfHostError(reply: any, err: unknown, log: any) {
  if (err instanceof SelfHostError) return reply.code(err.statusCode).send({ code: err.code, statusMessage: err.message })
  log.error({ err }, 'self-host request failed')
  return reply.code(500).send({ code: 'INTERNAL', statusMessage: 'Something went wrong on our side. Try again in a minute.' })
}

export default async function selfHostRoutes(fastify: FastifyInstance, opts: SelfHostRouteOptions = {}) {
  const store = opts.store ?? supabaseSelfHostStore(fastify)
  const deps: SelfHostDeps = { ...defaultDeps(fastify, store), ...opts.deps, store }

  // ── Public: the price list the marketing page shows ────────────────────────
  // Only what a visitor may see. An empty amount means "ask for a quote".
  fastify.get('/prices', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    try {
      const prices = (await store.listPrices()).map(p => ({
        key: p.key, label: p.label, unit: p.unit, amount_kes: p.amount_kes, amount_usd_cents: p.amount_usd_cents, note: p.note,
      }))
      return reply.header('Cache-Control', 'public, max-age=300').send({ prices })
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })

  // ── Owner ──────────────────────────────────────────────────────────────────
  fastify.get('/licenses', { preHandler: fastify.authenticate }, async (request, reply) => {
    const userId = (request.user as any).sub as string
    try {
      const [rows, spaces] = await Promise.all([store.licensesForOwner(userId), store.ownerSpaces(userId)])
      const byId = new Map(spaces.map(s => [s.id, s]))
      const licenses = await Promise.all(rows.map(async (row) => ({
        ...publicLicense(row),
        tours: row.space_ids.map(id => {
          const s = byId.get(id)
          return s ? { id, slug: s.slug, title: s.title, is_published: s.is_published, available: true } : { id, slug: null, title: null, is_published: false, available: false }
        }),
        exports: await store.listExports(row.id, 20),
      })))
      return reply.send({ licenses })
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })

  fastify.post('/licenses/:id/plan/:spaceId', {
    preHandler: fastify.authenticate,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const params = parseWithSchema(reply, planParams, request.params)
    if (!params) return
    const userId = (request.user as any).sub as string
    try {
      const row = await store.getLicense(params.id)
      // Someone else's license looks the same as no license.
      if (!row || row.owner_user_id !== userId) return reply.code(404).send({ code: 'LICENSE_NOT_FOUND', statusMessage: 'License not found.' })
      return reply.send(await buildPlan(deps, row, params.spaceId, 'dashboard'))
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })

  // ── Sync script (token) ────────────────────────────────────────────────────
  async function tokenLicense(request: any, reply: any): Promise<LicenseRow | null> {
    const token = parseSyncToken(request.headers.authorization)
    const row = token ? await store.findByTokenHash(hashSyncToken(token)) : null
    if (!row || row.tier !== 'connected') {
      reply.code(401).send({ code: 'TOKEN_INVALID', statusMessage: 'This sync token is not valid. Ask the tour owner for the current one.' })
      return null
    }
    if (row.status !== 'active') {
      reply.code(403).send({ code: 'LICENSE_REVOKED', statusMessage: 'This license was revoked: syncing is switched off. The copy you already have keeps working.' })
      return null
    }
    void store.touchToken(row.id).catch(() => {})
    return row
  }

  const syncLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } }

  fastify.get('/sync/license', { config: syncLimit }, async (request, reply) => {
    try {
      const row = await tokenLicense(request, reply)
      if (!row) return
      const spaces = new Map((await store.ownerSpaces(row.owner_user_id)).map(s => [s.id, s]))
      const exports = await store.listExports(row.id, 200)
      return reply.send({
        license: publicLicense(row),
        tours: row.space_ids.map((id) => {
          const s = spaces.get(id)
          const last = exports.find(e => e.space_id === id)
          return { id, slug: s?.slug ?? null, title: s?.title ?? null, is_published: Boolean(s?.is_published), last_export: last ? { number: last.export_number, tour_sha256: last.tour_sha256, created_at: last.created_at } : null }
        }),
      })
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })

  fastify.post('/sync/plan/:spaceId', { config: syncLimit }, async (request, reply) => {
    const params = parseWithSchema(reply, syncPlanParams, request.params)
    if (!params) return
    try {
      const row = await tokenLicense(request, reply)
      if (!row) return
      return reply.send(await buildPlan(deps, row, params.spaceId, 'sync'))
    } catch (err) {
      return sendSelfHostError(reply, err, request.log)
    }
  })
}
