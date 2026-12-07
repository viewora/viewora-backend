import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

import quoteRoutes from '../routes/quote.js'
import { memoryStore } from '../quote/store.js'
import { memoryDeskStore } from '../quote/deskStore.js'
import { modules } from '../quote/modules/index.js'
import { SW } from '../quote/locales/sw.js'
import { rateTableV1 } from '../quote/seed/rateTable.v1.js'

async function setup() {
  const store = memoryStore({ rateTable: rateTableV1, consent: { id: 'c1', body: 'Consent wording' }, templates: {} })
  const fastify = Fastify()
  await fastify.register(quoteRoutes, { prefix: '/quote', store, desk: memoryDeskStore(() => store.dump()) })
  return { fastify, store }
}

// Every label the form can show, under the key sw.ts uses
function englishKeys(): Map<string, string> {
  const out = new Map<string, string>()
  for (const m of Object.values(modules)) {
    if (!m.enabled) continue
    out.set(m.key, m.label)
    for (const q of m.questions) {
      out.set(`${m.key}.${q.id}`, q.label)
      if (q.help) out.set(`${m.key}.${q.id}.help`, q.help)
      for (const o of q.options ?? []) out.set(`${m.key}.${q.id}.${o.value}`, o.label)
    }
    for (const k of m.pricing.addons) if (rateTableV1.items[k]) out.set(`addon.${k}`, rateTableV1.items[k].label)
  }
  return out
}

test('every Swahili key points at a real label (no typos, nothing stale)', () => {
  const keys = englishKeys()
  const stale = Object.keys(SW).filter(k => !keys.has(k))
  assert.deepEqual(stale, [])
})

test('every label the form shows has a Swahili translation', () => {
  const missing = [...englishKeys().keys()].filter(k => !SW[k])
  assert.deepEqual(missing, [], 'add these to src/quote/locales/sw.ts (and the review sheet)')
})

test('GET /quote/config?lang=sw: labels in Swahili, prices and keys unchanged', async () => {
  const { fastify } = await setup()
  const en = (await fastify.inject({ method: 'GET', url: '/quote/config' })).json()
  const sw = (await fastify.inject({ method: 'GET', url: '/quote/config?lang=sw' })).json()
  const homesEn = en.modules.find((m: any) => m.key === 'homes')
  const homesSw = sw.modules.find((m: any) => m.key === 'homes')
  assert.equal(homesEn.label, 'Homes')
  assert.equal(homesSw.label, 'Nyumba')
  assert.equal(homesSw.questions[0].label, 'Nyumba ina ukubwa gani?')
  assert.equal(homesSw.questions[0].options[1].label, 'Chumba 1 cha kulala')
  // Same structure, same prices, same values: only words differ
  const strip = (c: any) => JSON.stringify(c, (k, v) => (k === 'label' || k === 'help' ? undefined : v))
  assert.equal(strip(sw), strip(en))
  // Consent stays the recorded English wording (owner's decision until a lawyer approves a Swahili one)
  assert.deepEqual(sw.consent, en.consent)
  // Anything else falls back to English, never an error
  const bad = await fastify.inject({ method: 'GET', url: '/quote/config?lang=fr' })
  assert.equal(bad.statusCode, 200)
  assert.equal(bad.json().modules.find((m: any) => m.key === 'homes').label, 'Homes')
})

test('the form language is saved with the request; English is the default', async () => {
  const { fastify, store } = await setup()
  await fastify.inject({ method: 'POST', url: '/quote/requests', payload: { moduleKey: 'homes', entry: { source: 'site-header', lang: 'sw' } } })
  await fastify.inject({ method: 'POST', url: '/quote/requests', payload: { moduleKey: 'homes', entry: { source: 'site-header' } } })
  await fastify.inject({ method: 'POST', url: '/quote/requests', payload: { moduleKey: 'homes', entry: { lang: 'xx' } } })
  const [a, b, c] = store.dump().requests
  assert.equal(a.entry.lang, 'sw')
  assert.equal(b.entry.lang, undefined)
  assert.equal(c.entry.lang, undefined)   // an unknown language is dropped, never a reason to refuse
})
