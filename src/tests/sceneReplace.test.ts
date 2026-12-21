import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

import sceneReplaceRoutes, { replaceKeyPattern } from '../routes/sceneReplace.js'

const SPACE = '11111111-1111-4111-8111-111111111111'
const SCENE = '22222222-2222-4222-8222-222222222222'
const OTHER = '33333333-3333-4333-8333-333333333333'

function supabaseStub(result: (table: string, op: string) => any, writes: any[] = []) {
  return {
    rpc: async (fn: string, args: any) => { writes.push({ table: 'rpc:' + fn, op: 'rpc', row: args }); return { data: null, error: null } },
    from(table: string) {
      let op = 'select'
      const b: any = {}
      for (const m of ['select', 'in', 'or', 'order', 'limit', 'gt', 'is', 'eq', 'gte', 'lte']) b[m] = () => b
      for (const m of ['insert', 'update', 'delete', 'upsert']) b[m] = (row?: any) => { op = m; writes.push({ table, op, row }); return b }
      b.single = async () => result(table, op)
      b.maybeSingle = async () => result(table, op)
      b.then = (res: any, rej: any) => Promise.resolve(result(table, op)).then(res, rej)
      return b
    },
  }
}

function db(owner = true) {
  return (table: string, _op: string) => {
    if (table === 'scenes') return { data: owner ? { id: SCENE, space_id: SPACE, status: 'ready' } : null, error: null }
    if (table === 'subscriptions') return { data: null, error: { code: 'PGRST116', message: 'no rows' } }
    if (table === 'plans') return { data: { slug: 'free', max_active_properties: 3, max_storage_bytes: 10e9, max_upload_bytes: 50e6 }, error: null }
    if (table === 'usage_counters') return { data: { storage_used_bytes: 0 }, error: null }
    if (table === 'properties') return { data: { id: SPACE }, error: null, count: 1 }
    return { data: null, error: null }
  }
}

async function build(opts: { owner?: boolean; headOk?: boolean; writes?: any[]; jobs?: any[] } = {}) {
  process.env.R2_BUCKET_NAME = 'bucket'
  process.env.MEDIA_DOMAIN = 'https://media.viewora.software'
  const app = Fastify()
  app.decorate('authenticate', async (req: any, reply: any) => {
    if (!req.headers.authorization) return reply.code(401).send({ statusMessage: 'Missing token' })
    req.user = { sub: 'user-1' }
  })
  app.decorate('supabase', supabaseStub(db(opts.owner ?? true), opts.writes) as any)
  app.decorate('redis', null as any)
  app.decorate('s3', { send: async () => { if (opts.headOk === false) throw new Error('NotFound'); return { ContentLength: 12_345 } } } as any)
  app.decorate('uploadQueue', { add: async (name: string, data: any) => { opts.jobs?.push({ name, data }) } } as any)
  await app.register(sceneReplaceRoutes, { sign: async (cmd: any) => `https://signed.example/${cmd.input.Key}` })
  return app
}

const auth = { authorization: 'Bearer t' }

test('the replace key must be in this scene\'s own folder', () => {
  const re = replaceKeyPattern(SPACE, SCENE)
  assert.ok(re.test(`spaces/${SPACE}/scenes/${SCENE}/replace/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg`))
  assert.ok(!re.test(`spaces/${SPACE}/scenes/${OTHER}/replace/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg`))
  assert.ok(!re.test(`spaces/${SPACE}/scenes/${SCENE}/replace/../../x.jpg`))
  assert.ok(!re.test(`spaces/${SPACE}/scenes/${SCENE}/replace/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.svg`))
})

test('upload URL: a signed PUT into the scene\'s replace folder', async () => {
  const app = await build()
  const res = await app.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image/upload-url`, headers: auth, payload: { contentType: 'image/jpeg', fileSize: 20_000_000 } })
  assert.equal(res.statusCode, 200, res.body)
  const { key, uploadUrl } = res.json()
  assert.match(key, replaceKeyPattern(SPACE, SCENE))
  assert.ok(uploadUrl.endsWith(key))
  // not a picture type, no login, someone else's scene
  assert.equal((await app.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image/upload-url`, headers: auth, payload: { contentType: 'image/svg+xml', fileSize: 10 } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image/upload-url`, payload: { contentType: 'image/jpeg', fileSize: 10 } })).statusCode, 401)
  const other = await build({ owner: false })
  assert.equal((await other.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image/upload-url`, headers: auth, payload: { contentType: 'image/jpeg', fileSize: 10 } })).statusCode, 404)
})

test('replace: points the scene at the new photo and re-tiles it; hotspots untouched', async () => {
  const writes: any[] = []
  const jobs: any[] = []
  const app = await build({ writes, jobs })
  const key = `spaces/${SPACE}/scenes/${SCENE}/replace/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg`
  const res = await app.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image`, headers: auth, payload: { key } })
  assert.equal(res.statusCode, 202, res.body)
  assert.equal(res.json().variant, 'replace-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
  assert.deepEqual(writes.map(w => w.table), ['scenes', 'scenes', 'rpc:increment_storage_usage'])   // hotspots untouched
  assert.equal(writes[1].row.source_hash, null)                // its old photo's fingerprint no longer applies
  assert.equal(writes[2].row.bytes, 12_345)                    // the new photo counts toward storage
  assert.equal(writes[0].row.raw_image_url, `https://media.viewora.software/${key}`)
  assert.equal(jobs[0].name, 'tile-scene')
  assert.equal(jobs[0].data.variant, 'replace-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
})

test('replace: refuses a key for another scene, and a photo that never arrived', async () => {
  const app = await build()
  const bad = `spaces/${SPACE}/scenes/${OTHER}/replace/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg`
  assert.equal((await app.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image`, headers: auth, payload: { key: bad } })).statusCode, 400)
  const missing = await build({ headOk: false })
  const key = `spaces/${SPACE}/scenes/${SCENE}/replace/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg`
  assert.equal((await missing.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image`, headers: auth, payload: { key } })).statusCode, 400)
})

test('replace: going back to an earlier photo of the scene (undo)', async () => {
  const writes: any[] = []
  const jobs: any[] = []
  const app = await build({ writes, jobs })
  const old = `https://media.viewora.software/spaces/${SPACE}/scenes/${SCENE}/replace/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg`
  const res = await app.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image`, headers: auth, payload: { restore: { raw: old, original: null } } })
  assert.equal(res.statusCode, 202, res.body)
  assert.match(res.json().variant, /^restore-/)
  assert.equal(writes[0].row.raw_image_url, old)
  assert.ok(!writes.some(w => w.table.startsWith('rpc:')))     // going back adds nothing
  assert.equal(jobs[0].data.rawImageUrl, old)
  // another scene's folder, another site, a missing file
  const notOurs = `https://media.viewora.software/spaces/${SPACE}/scenes/${OTHER}/x.jpg`
  const stub = await build({ owner: true })
  ;(stub as any).supabase.from = ((orig: any) => (t: string) => t === 'property_media'
    ? { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) }) }
    : orig(t))((stub as any).supabase.from)
  assert.equal((await stub.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image`, headers: auth, payload: { restore: { raw: notOurs } } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image`, headers: auth, payload: { restore: { raw: 'https://evil.example/x.jpg' } } })).statusCode, 400)
  const missing = await build({ headOk: false })
  assert.equal((await missing.inject({ method: 'POST', url: `/scenes/${SCENE}/replace-image`, headers: auth, payload: { restore: { raw: old } } })).statusCode, 400)
})
