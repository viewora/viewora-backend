import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

import scenesRoutes from '../routes/scenes.js'

const SPACE_ID = '11111111-1111-4111-8111-111111111111'
const URL = `/spaces/${SPACE_ID}/scenes/fingerprints`
const HASH = 'a'.repeat(64)

// Query-builder stub: answers by table and the columns selected.
function supabaseStub(answer: (table: string, cols: string) => { data: unknown; error: unknown }) {
  return {
    from(table: string) {
      let cols = ''
      const b: any = {}
      for (const m of ['eq', 'in', 'order', 'limit']) b[m] = () => b
      b.select = (c: string) => { cols = c; return b }
      b.maybeSingle = async () => answer(table, cols)
      b.then = (res: any, rej: any) => Promise.resolve(answer(table, cols)).then(res, rej)
      return b
    },
  }
}

async function buildApp(supabase: any) {
  const app = Fastify()
  app.decorate('authenticate', async (req: any) => { req.user = { sub: 'user-1' } })
  app.decorate('supabase', supabase)
  app.decorate('redis', null as any)
  await app.register(scenesRoutes)
  return app
}

const media = { data: [{ public_url: 'https://m/a.jpg', file_size_bytes: 1234 }], error: null }

test('fingerprints list each scene with its hash and file size', async () => {
  const app = await buildApp(supabaseStub((table) => {
    if (table === 'properties') return { data: { id: SPACE_ID }, error: null }
    if (table === 'property_media') return media
    return { data: [
      { id: 's1', name: 'IMG 1', status: 'ready', raw_image_url: 'https://m/a.jpg', source_hash: HASH },
      { id: 's2', name: 'IMG 2', status: 'ready', raw_image_url: 'https://m/b.jpg', source_hash: null },
    ], error: null }
  }))
  const res = await app.inject({ method: 'GET', url: URL })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json().scenes, [
    { id: 's1', name: 'IMG 1', status: 'ready', source_hash: HASH, file_size: 1234 },
    { id: 's2', name: 'IMG 2', status: 'ready', source_hash: null, file_size: null },
  ])
})

test('before the migration: still lists scenes, without hashes', async () => {
  const app = await buildApp(supabaseStub((table, cols) => {
    if (table === 'properties') return { data: { id: SPACE_ID }, error: null }
    if (table === 'property_media') return media
    if (cols.includes('source_hash')) return { data: null, error: { code: '42703', message: 'column scenes.source_hash does not exist' } }
    return { data: [{ id: 's1', name: 'IMG 1', status: 'ready', raw_image_url: 'https://m/a.jpg' }], error: null }
  }))
  const res = await app.inject({ method: 'GET', url: URL })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json().scenes, [{ id: 's1', name: 'IMG 1', status: 'ready', source_hash: null, file_size: 1234 }])
})

test('someone else’s tour: 404', async () => {
  const app = await buildApp(supabaseStub((table) => (table === 'properties' ? { data: null, error: null } : { data: [], error: null })))
  const res = await app.inject({ method: 'GET', url: URL })
  assert.equal(res.statusCode, 404)
})
