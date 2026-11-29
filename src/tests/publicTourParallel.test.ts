import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import publicRoutes from '../routes/public.js'

const SPACE_ID = '22222222-2222-4222-8222-222222222222'
const DELAY_MS = 120

// A chainable query stub: every builder method returns itself, awaiting it (or
// maybeSingle/single) resolves after DELAY_MS with canned rows per table.
function builder(table: string, log: string[]) {
  const rows: Record<string, any> = {
    property_media: [{ id: 'm1', public_url: 'https://cdn/x.jpg', is_primary: true, sort_order: 1 }],
    properties: { id: SPACE_ID, slug: 'demo-tour', title: 'Demo', cover_image_url: 'https://media.viewora.software/cover.jpg', user_id: 'owner-1', profiles: { id: 'owner-1', full_name: 'Jane Seller' } },
    scenes: [{ id: 's1', thumbnail_url: 'https://cdn/scene.jpg', group_name: 'Downstairs', floor_plan_id: 'fp1', plan_x: 1, plan_y: 2, north_offset: 0 }],
  }
  const settle = () => {
    log.push(table)
    return new Promise((resolve) => setTimeout(() => resolve({ data: rows[table] ?? [], error: null }), DELAY_MS))
  }
  const b: any = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return (res: any, rej: any) => settle().then(res, rej)
      if (prop === 'maybeSingle' || prop === 'single') return () => settle()
      return () => b
    },
  })
  return b
}

async function buildApp() {
  const queries: string[] = []
  const tour = {
    space: { id: SPACE_ID, slug: 'demo-tour', title: 'Demo', property_type: 'residential', branding_enabled: false, lead_form_enabled: false },
    scenes: [{ id: 's1', name: 'Hall' }],
  }
  const supabase: any = {
    rpc: async () => ({ data: JSON.parse(JSON.stringify(tour)), error: null }),
    from: (table: string) => builder(table, queries),
  }
  const app = Fastify()
  app.decorate('authenticate', async () => {})
  app.decorate('supabase', supabase)
  app.decorate('redis', null)
  await app.register(publicRoutes)
  return { app, queries }
}

test('public tour response keeps its shape', async () => {
  const { app } = await buildApp()
  const res = await app.inject({ method: 'GET', url: '/p/demo-tour' })
  assert.equal(res.statusCode, 200, res.body)
  const { tour } = res.json()
  assert.equal(tour.gallery.length, 1)
  assert.equal(tour.gallery[0].url, 'https://cdn/x.jpg')
  assert.equal(tour.seller.full_name, 'Jane Seller')
  assert.ok(Array.isArray(tour.aerial_maps))
  assert.ok(Array.isArray(tour.floor_plans))
  assert.equal(tour.scenes[0].group_name, 'Downstairs')
  assert.equal(tour.space.space_type, 'residential')
  assert.equal('user_id' in tour.space, false, 'owner id must never be sent to the browser')
  await app.close()
})

test('independent lookups run in parallel, not one after another', async () => {
  const { app, queries } = await buildApp()
  const t0 = Date.now()
  const res = await app.inject({ method: 'GET', url: '/p/demo-tour' })
  const took = Date.now() - t0
  assert.equal(res.statusCode, 200, res.body)
  // At least gallery, owner, aerial, floor plans and scene groups were queried.
  assert.ok(queries.length >= 5, `expected 5+ queries, saw ${queries.length}`)
  // One at a time would be 5 x 120 ms = 600+ ms. In parallel it is about one delay.
  assert.ok(took < DELAY_MS * 3.5, `took ${took} ms, queries look sequential`)
  await app.close()
})

test('assembled public tour cache skips every Supabase lookup on a warm request', async () => {
  const { app, queries } = await buildApp()
  const store = new Map<string, string>()
  ;(app as any).redis = {
    get: async (key: string) => store.get(key) ?? null,
    setEx: async (key: string, _ttl: number, value: string) => { store.set(key, value) },
  }

  const cold = await app.inject({ method: 'GET', url: '/p/demo-tour' })
  assert.equal(cold.statusCode, 200, cold.body)
  assert.ok(queries.length >= 5, 'the first request assembles the public payload')
  assert.ok(store.has('tour:assembled:v1:demo-tour'))

  queries.length = 0
  const warm = await app.inject({ method: 'GET', url: '/p/demo-tour' })
  assert.equal(warm.statusCode, 200, warm.body)
  assert.equal(warm.headers['x-cache'], 'ASSEMBLED-HIT')
  assert.match(String(warm.headers['server-timing']), /assembled-hit/)
  assert.equal(queries.length, 0, 'a warm assembled payload must not query Supabase')
  assert.deepEqual(warm.json(), cold.json())
  await app.close()
})

test('link preview: loads the tour once, then answers from the cache', async () => {
  const { app } = await buildApp()
  const store = new Map<string, string>()
  ;(app as any).redis = {
    get: async (k: string) => store.get(k) ?? null,
    setEx: async (k: string, _ttl: number, v: string) => { store.set(k, v) },
  }
  const first = await app.inject({ method: 'GET', url: '/p/demo-tour/share' })
  assert.equal(first.statusCode, 200, first.body)
  const meta = first.json()
  assert.equal(meta.title, 'Demo')
  assert.equal(meta.white_label, false)
  assert.equal(meta.image?.url, 'https://cdn/x.jpg', 'falls back to the first photo while the preview is made')
  await new Promise(r => setTimeout(r, 20))
  assert.ok(store.has('share:demo-tour'), 'the full load filled the preview cache')
  store.set('share:demo-tour', JSON.stringify({ ...meta, title: 'Cached' }))
  const second = await app.inject({ method: 'GET', url: '/p/demo-tour/share' })
  assert.equal(second.json().title, 'Cached')
  await app.close()
})

test('embed poster: serves the cached share image without assembling the tour', async () => {
  const { app, queries } = await buildApp()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    assert.equal(String(input), 'https://media.viewora.software/og/demo.jpg')
    return new Response(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]), { headers: { 'content-type': 'image/jpeg' } })
  }
  ;(app as any).redis = {
    get: async (key: string) => key === 'share:demo-tour'
      ? JSON.stringify({ image: { url: 'https://media.viewora.software/og/demo.jpg' } })
      : null,
  }
  try {
    const res = await app.inject({ method: 'GET', url: '/embed/demo-tour/poster-v1.jpg' })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.headers['content-type'], 'image/jpeg')
    assert.match(String(res.headers['cache-control']), /s-maxage=86400/)
    assert.deepEqual(res.rawPayload, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    assert.equal(queries.length, 0, 'a warm poster must not query Supabase')
  } finally {
    globalThis.fetch = originalFetch
    await app.close()
  }
})

test('embed poster: a cold cache uses the published tour cover', async () => {
  const { app, queries } = await buildApp()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    assert.equal(String(input), 'https://media.viewora.software/cover.jpg')
    return new Response(Uint8Array.from([1, 2, 3]), { headers: { 'content-type': 'image/webp' } })
  }
  try {
    const res = await app.inject({ method: 'GET', url: '/embed/demo-tour/poster' })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.headers['content-type'], 'image/webp')
    assert.deepEqual(res.rawPayload, Buffer.from([1, 2, 3]))
    assert.deepEqual(queries, ['properties'])
  } finally {
    globalThis.fetch = originalFetch
    await app.close()
  }
})
