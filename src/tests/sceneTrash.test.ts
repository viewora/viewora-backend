import test from 'node:test'
import assert from 'node:assert/strict'
import { purgeDeletedScene, restoreSceneRows, type SceneSnapshot } from '../utils/sceneTrash.js'

/** A tiny in-memory stand-in for the Supabase calls these helpers make. */
function fakeDb(tables: Record<string, any[]>, opts: { failFirstSceneInsertWith?: string } = {}) {
  const inserts: Array<{ table: string; rows: any[] }> = []
  let sceneInserts = 0
  return {
    inserts,
    from(table: string) {
      const filters: Array<(r: any) => boolean> = []
      let order: { col: string; asc: boolean } | null = null
      let pending: any[] | null = null
      const rows = () => {
        let out = (tables[table] ?? []).filter(r => filters.every(f => f(r)))
        if (order) out = [...out].sort((a, b) => (order!.asc ? 1 : -1) * (a[order!.col] - b[order!.col]))
        return out
      }
      const b: any = {
        select: () => b,
        eq: (c: string, v: any) => { filters.push(r => r[c] === v); return b },
        in: (c: string, v: any[]) => { filters.push(r => v.includes(r[c])); return b },
        or: () => b,
        order: (col: string, o: any) => { order = { col, asc: !!o?.ascending }; return b },
        limit: () => b,
        update: () => b,
        delete: () => b,
        insert: (r: any) => {
          const list = Array.isArray(r) ? r : [r]
          if (table === 'scenes' && sceneInserts++ === 0 && opts.failFirstSceneInsertWith) {
            pending = null
            b._error = { code: opts.failFirstSceneInsertWith, message: 'duplicate' }
            return b
          }
          inserts.push({ table, rows: list })
          ;(tables[table] ??= []).push(...list)
          pending = list
          return b
        },
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        single: async () => b._error ? { data: null, error: b._error } : { data: pending?.[0] ?? rows()[0] ?? null, error: null },
        then: (res: any, rej: any) => Promise.resolve({ data: rows(), error: null }).then(res, rej),
      }
      return b
    },
    rpc: async () => ({ data: null, error: null }),
  }
}

const SCENE = { id: 's1', space_id: 'p1', order_index: 2, name: 'Kitchen' }
const snap: SceneSnapshot = {
  scene: SCENE,
  hotspots: [{ id: 'h1', scene_id: 's1' }],
  incoming: [{ id: 'h2', scene_id: 's2', target_scene_id: 's1' }, { id: 'h3', scene_id: 'gone', target_scene_id: 's1' }],
  spotlights: [{ id: 'sp1', scene_id: 's1' }],
  spotlightFiles: [],
  mapIntelligence: [],
}

test('restore puts the scene, its hotspots, live incoming arrows and highlights back with their ids', async () => {
  const db = fakeDb({ scenes: [{ id: 's2', space_id: 'p1', order_index: 0 }] })
  const row = await restoreSceneRows(db, snap)
  assert.equal(row.id, 's1')
  assert.equal(row.order_index, 2)
  const hot = db.inserts.filter(i => i.table === 'hotspots').flatMap(i => i.rows.map(r => r.id))
  assert.deepEqual(hot, ['h1', 'h2'])   // the arrow from a scene that is gone too stays out
  assert.deepEqual(db.inserts.filter(i => i.table === 'scene_spotlights').flatMap(i => i.rows.map(r => r.id)), ['sp1'])
})

test('restore goes last when its place in the order was taken', async () => {
  const db = fakeDb({ scenes: [{ id: 's2', space_id: 'p1', order_index: 5 }] }, { failFirstSceneInsertWith: '23505' })
  const row = await restoreSceneRows(db, snap)
  assert.equal(row.order_index, 6)
})

test('the delayed clean-up leaves a restored scene alone', async () => {
  const sent: any[] = []
  const db = fakeDb({ scenes: [{ id: 's1', space_id: 'p1' }] })
  const log = { info() {}, warn() {}, error() {} }
  const r = await purgeDeletedScene({ supabase: db, s3: { send: async (c: any) => { sent.push(c); return {} } } as any, log }, {
    sceneId: 's1', spaceId: 'p1', userId: 'u1', uploadedUrl: null, mediaRecord: null, storage: {}, snapshot: null,
  })
  assert.equal(r, 'restored')
  assert.equal(sent.length, 0)
})

test('the clean-up frees the scene folder and the storage of replaced photos', async () => {
  process.env.R2_BUCKET_NAME = 'bucket'
  const sent: any[] = []
  const rpcs: any[] = []
  const db: any = fakeDb({ scenes: [] })
  db.rpc = async (fn: string, args: any) => { rpcs.push({ fn, args }); return { data: null, error: null } }
  const s3 = { send: async (c: any) => {
    sent.push(c)
    if (c.constructor.name === 'ListObjectsV2Command') return { Contents: [
      { Key: 'spaces/p1/scenes/s1/thumbnail.jpg', Size: 10 },
      { Key: 'spaces/p1/scenes/s1/replace/a.jpg', Size: 700 },
    ] }
    return {}
  } }
  const log = { info() {}, warn() {}, error() {} }
  const r = await purgeDeletedScene({ supabase: db, s3: s3 as any, log }, {
    sceneId: 's1', spaceId: 'p1', userId: 'u1', uploadedUrl: null, mediaRecord: null, storage: {}, snapshot: null,
  })
  assert.equal(r, 'purged')
  assert.equal(sent[0].input.Prefix, 'spaces/p1/scenes/s1/')
  assert.deepEqual(rpcs.filter(r => r.fn === 'decrement_storage_usage'), [{ fn: 'decrement_storage_usage', args: { u_id: 'u1', bytes: 700 } }])
})
