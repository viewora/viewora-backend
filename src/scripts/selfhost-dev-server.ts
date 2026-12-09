// Local self-hosting API for trying exports, the sync script and the admin screens
// without Supabase: the real routes over the in-memory store. Data is lost on restart.
//
//   npx tsx src/scripts/selfhost-dev-server.ts            (port 4020)
//
// Env:
//   SELFHOST_DEV_TOURS   published tour slugs to offer (default halcyon-hospital,bmw)
//   SELFHOST_DEV_SOURCE  where those tours are read from (default https://api.viewora.software)
//   SELF_HOST_PLAYER_BASE_URL  where player releases are (default http://localhost:3001,
//                        the app's dev server; any static server of Viewora/public works)
//   SELF_HOST_SIGNING_KEY  without it a throwaway key is made, so licenses will not match
//                        the public key compiled into real player releases (badge stays)
//
// Admin calls: Authorization: Bearer dev-secret. Owner calls: Authorization: Bearer dev-owner.
// A connected license for the first tour is issued at start and its sync token printed.

import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import cors from '@fastify/cors'
import rateLimit from '@fastify/rate-limit'
import selfHostRoutes from '../routes/selfHost.js'
import selfHostAdmin from '../routes/selfHostAdmin.js'
import { memorySelfHostStore, type OwnerSpace } from '../selfhost/store.js'
import { generateSigningKey, parseSigningKey } from '../selfhost/license.js'
import type { PlayerRelease } from '../selfhost/exportPlan.js'

process.env.ADMIN_SECRET ||= 'dev-secret'
const port = Number(process.env.PORT ?? 4020)
const OWNER = '00000000-0000-4000-8000-0000000000d1'
const source = (process.env.SELFHOST_DEV_SOURCE || 'https://api.viewora.software').replace(/\/+$/, '')
const playerBase = (process.env.SELF_HOST_PLAYER_BASE_URL || 'http://localhost:3001').replace(/\/+$/, '')
const slugs = (process.env.SELFHOST_DEV_TOURS || 'halcyon-hospital,bmw').split(',').map(s => s.trim()).filter(Boolean)

async function fetchTour(slug: string): Promise<any | null> {
  const res = await fetch(`${source}/p/${encodeURIComponent(slug)}`)
  if (!res.ok) return null
  const body: any = await res.json()
  return (body?.data ?? body)?.tour ?? null
}

const tours = new Map<string, any>()
const spaces: Array<OwnerSpace & { user_id: string }> = []
for (const slug of slugs) {
  const t = await fetchTour(slug)
  if (!t?.space) { console.warn(`skipped ${slug}: not found on ${source}`); continue }
  tours.set(slug, t)
  tours.set(t.space.id, t)
  spaces.push({ user_id: OWNER, id: t.space.id, slug, title: t.space.title, is_published: true })
}

const key = parseSigningKey(process.env.SELF_HOST_SIGNING_KEY || generateSigningKey('dev').env)!
const mem = memorySelfHostStore({
  spaces,
  owners: [{ id: OWNER, email: 'owner@example.co.ke', full_name: 'Dev Owner', company_name: 'Example Hospital Group' }],
  prices: [
    { key: 'static_export', label: 'Self-hosted export license', unit: 'per_tour', amount_kes: null, amount_usd_cents: null, note: 'Perpetual use of the exported tour on the licensed domains', sort_order: 10, updated_at: new Date().toISOString() },
    { key: 'connected_export', label: 'Connected export license (with sync)', unit: 'per_tour', amount_kes: null, amount_usd_cents: null, note: 'Static export plus the sync script for updates from Viewora', sort_order: 20, updated_at: new Date().toISOString() },
    { key: 'white_label', label: 'White-label (no Viewora badge)', unit: 'per_tour', amount_kes: null, amount_usd_cents: null, note: null, sort_order: 30, updated_at: new Date().toISOString() },
    { key: 'updates_year', label: 'Player updates and support, per year', unit: 'per_tour_year', amount_kes: null, amount_usd_cents: null, note: 'New player releases and email support for 12 months', sort_order: 40, updated_at: new Date().toISOString() },
    { key: 'install_help', label: 'Installation assistance', unit: 'per_job', amount_kes: null, amount_usd_cents: null, note: null, sort_order: 50, updated_at: new Date().toISOString() },
    { key: 'enterprise', label: 'Enterprise on-premise', unit: 'quote', amount_kes: null, amount_usd_cents: null, note: 'Quoted per contract', sort_order: 60, updated_at: new Date().toISOString() },
  ],
})

const deps = {
  signingKey: () => key,
  mediaOrigins: ['https://media.viewora.software'],
  loadTour: async (slug: string) => tours.get(slug) ?? null,
  loadReleases: async () => {
    const idx: any = await (await fetch(`${playerBase}/self-host/player/releases.json`)).json()
    return Promise.all(idx.releases.map(async (r: any) => ({
      ...(await (await fetch(`${playerBase}/self-host/player/${r.version}/release.json`)).json() as PlayerRelease),
      base_url: `${playerBase}/self-host/player/${r.version}/`,
    })))
  },
}

const app = Fastify({ logger: { level: 'warn' } })
await app.register(cors, { origin: true, allowedHeaders: ['Authorization', 'Content-Type', 'X-Admin-Id'] })
await app.register(rateLimit, { global: false })
app.decorate('authenticate', async (req: FastifyRequest, reply: FastifyReply) => {
  if (req.headers.authorization !== 'Bearer dev-owner') return reply.code(401).send({ statusMessage: 'Unauthorized' })
  ;(req as any).user = { sub: OWNER }
})
// The real API wraps answers as { success, data }; the sync routes keep their own shape.
app.addHook('onSend', async (req, reply, payload) => {
  if (req.url.startsWith('/self-host/sync') || reply.statusCode >= 400 || typeof payload !== 'string') return payload
  try { return JSON.stringify({ success: true, data: JSON.parse(payload) }) } catch { return payload }
})
await app.register(selfHostRoutes, { prefix: '/self-host', store: mem.store, deps })
await app.register(selfHostAdmin, { prefix: '/admin/self-host', store: mem.store, deps })
await app.listen({ port, host: '127.0.0.1' })

if (spaces.length) {
  const res = await app.inject({
    method: 'POST', url: '/admin/self-host', headers: { authorization: 'Bearer dev-secret' },
    payload: {
      customer_name: 'Example Hospital Group', contact_email: 'it@example.co.ke', owner_user_id: OWNER, tier: 'connected',
      domains: ['tours.example.co.ke'], space_ids: spaces.map(s => s.id), white_label: true,
      updates_until: new Date(Date.now() + 365 * 86400_000).toISOString().slice(0, 10),
      leads_mode: 'client', leads_endpoint: 'https://example.co.ke/api/tour-leads',
    },
  })
  const out = JSON.parse(res.body)
  const data = out.data ?? out
  console.log(`Self-host dev API on http://localhost:${port}`)
  console.log(`  tours: ${spaces.map(s => s.slug).join(', ')}`)
  console.log(`  license ${data.license?.license_number}, sync token: ${data.sync_token}`)
  console.log(`  signing key: ${key.kid}${process.env.SELF_HOST_SIGNING_KEY ? '' : ' (throwaway)'}`)
}
