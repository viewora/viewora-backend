import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

import adminScenesRoutes from '../routes/adminScenes.js'

const SRC = '11111111-1111-4111-8111-111111111111'
const DST = '22222222-2222-4222-8222-222222222222'
const S1 = '33333333-3333-4333-8333-333333333333'
const S2 = '44444444-4444-4444-8444-444444444444'
const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

type Opts = { targetOwner?: string; maxScenes?: number | null; targetScenes?: number; rpcError?: any }

function stub(opts: Opts, calls: any[]) {
  return {
    rpc: async (fn: string, args: any) => {
      calls.push({ rpc: fn, args })
      if (opts.rpcError) return { data: null, error: opts.rpcError }
      return { data: { scenes: args.p_scene_ids.length, links_removed: 1, copied: args.p_copy, scene_ids: [] }, error: null }
    },
    from(table: string) {
      const b: any = { _table: table }
      for (const m of ['select', 'eq', 'neq', 'in', 'order', 'limit', 'ilike', 'gte']) b[m] = () => b
      b.update = (row: any) => { calls.push({ update: table, row }); return b }
      b.insert = (row: any) => { calls.push({ insert: table, row }); return b }
      b.upsert = (row: any) => { calls.push({ upsert: table, row }); return b }
      const result = () => {
        if (table === 'properties') return {
          data: [
            { id: SRC, slug: 'src', title: 'Source', user_id: OWNER },
            { id: DST, slug: 'dst', title: 'Unit B', user_id: opts.targetOwner ?? OWNER },
          ], error: null,
        }
        if (table === 'scenes') return {
          data: [
            { id: S1, name: 'Entrance', order_index: 0, thumbnail_url: 't1', hotspots: [{ id: 'h1', target_scene_id: S2 }, { id: 'h2', target_scene_id: null }] },
            { id: S2, name: 'Lift', order_index: 1, thumbnail_url: null, hotspots: [] },
          ],
          count: opts.targetScenes ?? 0, error: null,
        }
        if (table === 'property_360_settings') return { data: { viewer_options: { dock: 'open', start_scene_id: null } }, error: null }
        if (table === 'subscriptions') return { data: null, error: { code: 'PGRST116' } }
        if (table === 'plans') return { data: { name: 'Pro', slug: 'pro', max_scenes_per_tour: opts.maxScenes ?? null }, error: null }
        return { data: null, error: null }
      }
      b.maybeSingle = async () => {
        const r = result()
        return { data: Array.isArray(r.data) ? r.data[0] : r.data, error: r.error }
      }
      b.single = b.maybeSingle
      b.then = (res: any, rej: any) => Promise.resolve(result()).then(res, rej)
      return b
    },
  }
}

async function build(opts: Opts = {}, calls: any[] = []) {
  process.env.ADMIN_SECRET = 'test-secret'
  const app = Fastify()
  app.decorate('supabase', stub(opts, calls) as any)
  app.decorate('redis', null as any)
  await app.register(adminScenesRoutes, { prefix: '/admin' })
  return app
}
const auth = { authorization: 'Bearer test-secret', 'x-admin-id': OWNER }

test('admin scene routes need the admin secret', async () => {
  const app = await build()
  const res = await app.inject({ method: 'GET', url: `/admin/spaces/${SRC}/scenes` })
  assert.equal(res.statusCode, 401)
})

test('the scene list counts arrows out, arrows in and info points', async () => {
  const app = await build()
  const res = await app.inject({ method: 'GET', url: `/admin/spaces/${SRC}/scenes`, headers: auth })
  assert.equal(res.statusCode, 200)
  const [entrance, lift] = res.json().data.scenes
  assert.deepEqual([entrance.arrows_out, entrance.info_points, entrance.arrows_in], [1, 1, 0])
  assert.deepEqual([lift.arrows_out, lift.arrows_in], [0, 1])
})

test('copying runs the owner\'s transaction on the owner\'s behalf', async () => {
  const calls: any[] = []
  const app = await build({}, calls)
  const res = await app.inject({ method: 'POST', url: `/admin/spaces/${SRC}/scenes/transfer`, headers: auth, payload: { target_id: DST, scene_ids: [S1], copy: true } })
  assert.equal(res.statusCode, 200, res.body)
  const rpc = calls.find(c => c.rpc)
  assert.equal(rpc.rpc, 'add_scenes_to_tour')
  assert.equal(rpc.args.p_user, OWNER)
  assert.equal(rpc.args.p_copy, true)
  assert.deepEqual(rpc.args.p_photo_ids, [])
  assert.equal(res.json().data.copied, true)
})

test('scenes cannot be moved to another customer\'s tour', async () => {
  const calls: any[] = []
  const app = await build({ targetOwner: OTHER_OWNER }, calls)
  const res = await app.inject({ method: 'POST', url: `/admin/spaces/${SRC}/scenes/transfer`, headers: auth, payload: { target_id: DST, scene_ids: [S1], copy: false } })
  assert.equal(res.statusCode, 400)
  assert.equal(res.json().code, 'DIFFERENT_OWNERS')
  assert.equal(calls.filter(c => c.rpc).length, 0)
})

test('the receiving tour\'s scene limit is respected', async () => {
  const calls: any[] = []
  const app = await build({ maxScenes: 10, targetScenes: 10 }, calls)
  const res = await app.inject({ method: 'POST', url: `/admin/spaces/${SRC}/scenes/transfer`, headers: auth, payload: { target_id: DST, scene_ids: [S1], copy: false } })
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().code, 'SCENE_LIMIT_REACHED')
  assert.equal(calls.filter(c => c.rpc).length, 0)
})

test('a database refusal changes nothing and says so', async () => {
  const app = await build({ rpcError: { message: 'MOVE_SCENE_NOT_IN_TOUR', code: 'P0001' } })
  const res = await app.inject({ method: 'POST', url: `/admin/spaces/${SRC}/scenes/transfer`, headers: auth, payload: { target_id: DST, scene_ids: [S1], copy: false } })
  assert.equal(res.statusCode, 409)
  assert.match(res.json().statusMessage, /Nothing was changed/)
})

test('copying into the same tour is refused', async () => {
  const app = await build()
  const res = await app.inject({ method: 'POST', url: `/admin/spaces/${SRC}/scenes/transfer`, headers: auth, payload: { target_id: SRC, scene_ids: [S1], copy: true } })
  assert.equal(res.statusCode, 400)
})

test('renaming rejects an empty name', async () => {
  const app = await build()
  const res = await app.inject({ method: 'PATCH', url: `/admin/scenes/${S1}`, headers: auth, payload: { name: '   ' } })
  assert.equal(res.statusCode, 400)
})

test('the list reports the first scene as the start when the owner chose none', async () => {
  const app = await build()
  const res = await app.inject({ method: 'GET', url: `/admin/spaces/${SRC}/scenes`, headers: auth })
  assert.equal(res.json().data.start_scene_id, S1)
  assert.equal(res.json().data.start_chosen, false)
  assert.deepEqual(res.json().data.scenes[0].arrows_to, [S2])
})

test('setting the starting scene keeps the owner\'s other viewer options', async () => {
  const calls: any[] = []
  const app = await build({}, calls)
  const res = await app.inject({ method: 'PUT', url: `/admin/spaces/${SRC}/start-scene`, headers: auth, payload: { scene_id: S2 } })
  assert.equal(res.statusCode, 200, res.body)
  const saved = calls.find(c => c.upsert === 'property_360_settings')
  assert.deepEqual(saved.row, { property_id: SRC, viewer_options: { dock: 'open', start_scene_id: S2 } })
})
