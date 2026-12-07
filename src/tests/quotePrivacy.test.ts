import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

import quoteRoutes from '../routes/quote.js'
import quoteAdminRoutes from '../routes/quoteAdmin.js'
import { memoryStore } from '../quote/store.js'
import { memoryAdminStore } from '../quote/adminStore.js'
import { memoryDeskStore } from '../quote/deskStore.js'
import { memoryPrivacyStore, runRetention } from '../quote/privacyStore.js'
import { parseRetention, retentionKind, scrubAnswers, RETENTION_DEFAULTS } from '../quote/privacy.js'
import { rateTableV1 } from '../quote/seed/rateTable.v1.js'

process.env.ADMIN_SECRET = 'test-admin-secret'
const ADMIN = { authorization: 'Bearer test-admin-secret', 'x-admin-id': '00000000-0000-4000-8000-000000000001' }
const SALES_ID = '00000000-0000-4000-8000-000000000002'
const SALES = { ...ADMIN, 'x-admin-id': SALES_ID }

async function setup() {
  const store = memoryStore({
    rateTable: rateTableV1, consent: { id: 'c1', body: 'Consent wording' }, templates: {},
    staff: [{ userId: ADMIN['x-admin-id'], displayName: 'Admin', role: 'admin', discountLimitBp: 10000, email: null, active: true },
      { userId: SALES_ID, displayName: 'Wanjiru', role: 'sales', discountLimitBp: 500, email: null, active: true }],
  })
  const desk = memoryDeskStore(() => store.dump())
  const privacy = memoryPrivacyStore(() => store.dump())
  const fastify = Fastify()
  await fastify.register(quoteRoutes, { prefix: '/quote', store, desk })
  await fastify.register(quoteAdminRoutes, { prefix: '/admin/quote', store, desk, adminStore: memoryAdminStore(() => store.dump()), privacy })
  return { fastify, store, privacy }
}

async function lead(fastify: any, name: string, phone: string, finish = true) {
  const start = await fastify.inject({ method: 'POST', url: '/quote/requests', payload: { moduleKey: 'homes', entry: { source: 'site-header' } } })
  const token = start.json().token
  const patch = (payload: object) => fastify.inject({ method: 'PATCH', url: `/quote/requests/${token}`, payload })
  await patch({ step: 'contact', clientType: 'owner', firstName: name, whatsapp: phone, consent: true, consentTextId: 'c1' })
  if (finish) {
    await patch({ step: 'details', details: { size: '2br', purpose: 'let' } })
    await patch({ step: 'extras', addons: {} })
    await patch({ step: 'where', location: { town: 'Kilimani, Nairobi' }, timing: 'this_month', note: 'Gate is blue' })
  }
  return token
}

test('scrubAnswers keeps choices and drops location, note and free text', () => {
  const out = scrubAnswers('other', {
    details: { setting: 'indoors', description: 'Two floors, ask for Dr Otieno' } as any, addons: { drone: 1 },
    location: { town: 'Embakasi' }, note: 'Call after 5', timing: 'this_week',
    items: [{ moduleKey: 'homes', details: { size: '2br' }, addons: {}, location: { town: 'Thika' } } as any],
  })
  assert.equal(out.details.setting, 'indoors')
  assert.equal((out.details as any).description, undefined)
  assert.equal(out.location, undefined)
  assert.equal(out.note, undefined)
  assert.equal(out.timing, 'this_week')
  assert.deepEqual(out.addons, { drone: 1 })
  assert.equal((out.items![0] as any).location, undefined)
  assert.equal((out.items![0] as any).details.size, '2br')
})

test('retention rules: 90 days unfinished, 12 months quoted, never booked', () => {
  const now = new Date('2026-12-07T00:00:00Z')
  const ago = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString()
  const s = RETENTION_DEFAULTS
  assert.equal(retentionKind({ booked: false, finished: false, lastActivityAt: ago(91) }, s, now), 'unfinished')
  assert.equal(retentionKind({ booked: false, finished: false, lastActivityAt: ago(89) }, s, now), null)
  assert.equal(retentionKind({ booked: false, finished: true, lastActivityAt: ago(200) }, s, now), null)
  assert.equal(retentionKind({ booked: false, finished: true, lastActivityAt: ago(366) }, s, now), 'quoted')
  assert.equal(retentionKind({ booked: true, finished: true, lastActivityAt: ago(2000) }, s, now), null)
  assert.equal(retentionKind({ booked: false, finished: false, lastActivityAt: ago(500) }, { ...s, enabled: false }, now), null)
  assert.deepEqual(parseRetention({ unfinishedDays: 3, quotedDays: 'x' }), { enabled: true, unfinishedDays: 90, quotedDays: 365 })
})

test('admin deletes a lead: details blanked, reason logged, gone from the list', async () => {
  const { fastify, store } = await setup()
  await lead(fastify, 'Akinyi', '+254712000001')
  const id = store.dump().leads[0].id
  const res = await fastify.inject({ method: 'DELETE', url: `/admin/quote/leads/${id}`, headers: ADMIN, payload: { reason: 'Asked on WhatsApp' } })
  assert.equal(res.statusCode, 200)
  const l = store.dump().leads[0]
  assert.equal(l.firstName, null); assert.equal(l.whatsappE164, null); assert.ok(l.deletedAt); assert.ok(l.optedOutAt)
  const r = store.dump().requests[0]
  assert.equal(r.answers.location, undefined); assert.equal(r.answers.note, undefined)
  assert.equal(r.answers.details.size, '2br')
  const log = store.dump().audit.at(-1)!
  assert.equal(log.action, 'details_deleted'); assert.equal(log.reason, 'Asked on WhatsApp'); assert.deepEqual(log.after, { via: 'staff' })
  const again = await fastify.inject({ method: 'DELETE', url: `/admin/quote/leads/${id}`, headers: ADMIN, payload: { reason: 'again' } })
  assert.equal(again.statusCode, 404)
  const list = (await fastify.inject({ method: 'GET', url: '/admin/quote/leads', headers: ADMIN })).json()
  assert.ok(!list.rows.some((x: any) => x.leadId === id || x.id === id))
})

test('sales cannot delete; a reason is required', async () => {
  const { fastify, store } = await setup()
  await lead(fastify, 'Baraka', '+254712000002')
  const id = store.dump().leads[0].id
  const sales = await fastify.inject({ method: 'DELETE', url: `/admin/quote/leads/${id}`, headers: SALES, payload: { reason: 'please' } })
  assert.equal(sales.statusCode, 403)
  const noReason = await fastify.inject({ method: 'DELETE', url: `/admin/quote/leads/${id}`, headers: ADMIN, payload: {} })
  assert.equal(noReason.statusCode, 400)
  assert.equal(store.dump().leads[0].firstName, 'Baraka')
  assert.equal((await fastify.inject({ method: 'GET', url: '/admin/quote/retention', headers: SALES })).statusCode, 403)
})

test('nightly clean-up deletes old unfinished leads only, and the preview counts them first', async () => {
  const { fastify, store, privacy } = await setup()
  await lead(fastify, 'Old unfinished', '+254712000003', false)
  await lead(fastify, 'Old quoted', '+254712000004', true)
  await lead(fastify, 'New unfinished', '+254712000005', false)
  const d = store.dump()
  const old = new Date(Date.now() - 100 * 86_400_000).toISOString()
  for (const name of ['Old unfinished', 'Old quoted']) {
    const l = d.leads.find(x => x.firstName === name)!
    l.lastActivityAt = old
    for (const r of d.requests.filter(x => x.leadId === l.id)) r.lastSavedAt = old
  }
  const preview = (await fastify.inject({ method: 'GET', url: '/admin/quote/retention', headers: ADMIN })).json()
  assert.deepEqual(preview.due, { total: 1, unfinished: 1, quoted: 0 })
  assert.equal(preview.settings.unfinishedDays, 90)
  const run = await runRetention(privacy, new Date())
  assert.deepEqual(run, { enabled: true, deleted: 1, unfinished: 1, quoted: 0, failed: 0 })
  const names = store.dump().leads.map(l => l.firstName)
  assert.deepEqual(names.sort(), [null, 'New unfinished', 'Old quoted'].sort() as any)
  assert.equal(store.dump().audit.at(-1)!.actorId, null)
})
