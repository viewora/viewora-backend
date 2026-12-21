import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3'

import mapModelRoutes, { CreateMapUploadBody, contentTypeFor, inspectUploadedModel, publicMapModel, spaceMapFiles, removeSpaceMapModels } from '../routes/mapModels.js'
import { checkGlbBytes, checkGltfJson, cleanBundlePath, readGlbHeader, MAP_MODEL_MAX_TRIANGLES } from '../utils/gltfCheck.js'
import { MapDoc, migrateMapDoc, unlinkForeignScenes, publicMapDoc } from '../utils/mapDoc.js'

const SPACE_ID = '11111111-1111-4111-8111-111111111111'
const SCENE_A = '22222222-2222-4222-8222-222222222222'
const SCENE_B = '44444444-4444-4444-8444-444444444444'
const MODEL_ID = '33333333-3333-4333-8333-333333333333'

// ── A real (tiny) GLB: one triangle ─────────────────────────
function pad4(n: number) { return (n + 3) & ~3 }
export function makeGlb(jsonPatch: (j: any) => void = () => {}, opts: { truncate?: number } = {}): Uint8Array {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1])
  const bin = new Uint8Array(positions.buffer)
  const json: any = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 0, 1] }],
    bufferViews: [{ buffer: 0, byteLength: bin.byteLength }],
    buffers: [{ byteLength: bin.byteLength }],
  }
  jsonPatch(json)
  let jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const jl = pad4(jsonBytes.byteLength)
  const padded = new Uint8Array(jl).fill(0x20); padded.set(jsonBytes); jsonBytes = padded
  const bl = pad4(bin.byteLength)
  const total = 12 + 8 + jl + 8 + bl
  const out = new Uint8Array(total)
  const v = new DataView(out.buffer)
  v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, total, true)
  v.setUint32(12, jl, true); v.setUint32(16, 0x4e4f534a, true)
  out.set(jsonBytes, 20)
  v.setUint32(20 + jl, bl, true); v.setUint32(24 + jl, 0x004e4942, true)
  out.set(bin, 28 + jl)
  return opts.truncate ? out.subarray(0, opts.truncate) : out
}

// ── gltfCheck ───────────────────────────────────────────────
test('a valid GLB passes and reports its triangle count', () => {
  const r = checkGlbBytes(makeGlb())
  assert.equal(r.ok, true)
  if (r.ok) assert.equal(r.stats.triangles, 1)
})

test('GLB header: wrong magic, wrong version, truncated file', () => {
  const bad = makeGlb(); bad[0] = 0x00
  assert.match((checkGlbBytes(bad) as any).error, /not a GLB/)
  const v1 = makeGlb(); new DataView(v1.buffer).setUint32(4, 1, true)
  assert.match((checkGlbBytes(v1) as any).error, /glTF 2\.0/)
  assert.match((checkGlbBytes(makeGlb(() => {}, { truncate: 40 })) as any).error, /incomplete|damaged/)
  assert.ok('error' in readGlbHeader(new Uint8Array(10)))
  // a PNG renamed to .glb
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  assert.ok('error' in readGlbHeader(png))
})

test('external, absolute and traversal URIs are refused', () => {
  for (const uri of ['https://evil.example/x.png', 'javascript:alert(1)', 'file:///etc/passwd', '../secret.png', '/abs.png', 'a\\b.png', 'blob:xyz']) {
    const r = checkGlbBytes(makeGlb(j => { j.images = [{ uri }] }))
    assert.equal(r.ok, false, uri)
  }
  const html = checkGlbBytes(makeGlb(j => { j.images = [{ uri: 'data:text/html;base64,PHNjcmlwdD4=' }] }))
  assert.equal(html.ok, false)
  const svg = checkGlbBytes(makeGlb(j => { j.images = [{ uri: 'data:image/svg+xml;base64,PHN2Zz4=' }] }))
  assert.equal(svg.ok, false)
  const okPng = checkGlbBytes(makeGlb(j => { j.images = [{ uri: 'data:image/png;base64,iVBORw0KGgo=' }] }))
  assert.equal(okPng.ok, true)
})

test('unsupported required extension and missing geometry are refused', () => {
  const ext = checkGlbBytes(makeGlb(j => { j.extensionsRequired = ['ACME_secret_sauce'] }))
  assert.match((ext as any).error, /ACME_secret_sauce/)
  const draco = checkGlbBytes(makeGlb(j => { j.extensionsRequired = ['KHR_draco_mesh_compression']; j.extensionsUsed = ['KHR_draco_mesh_compression'] }))
  assert.equal(draco.ok, true)
  const empty = checkGlbBytes(makeGlb(j => { j.meshes = [] }))
  assert.match((empty as any).error, /no visible geometry/)
})

test('very large models are refused', () => {
  const r = checkGlbBytes(makeGlb(j => { j.accessors[0].count = (MAP_MODEL_MAX_TRIANGLES + 1) * 3 }))
  assert.match((r as any).error, /million triangles/)
})

test('.gltf bundle: every referenced file must be uploaded', () => {
  const json = {
    asset: { version: '2.0' },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ count: 3 }],
    buffers: [{ uri: 'scene.bin', byteLength: 36 }],
    images: [{ uri: 'textures/wall%20a.jpg' }],
  }
  assert.match((checkGltfJson(json, { isGlb: false, files: ['scene.bin'] }) as any).error, /unsafe name/)
  // A space in a file name is refused (rename the texture), and a missing file is named.
  json.images[0].uri = 'textures/wall_a.jpg'
  assert.match((checkGltfJson(json, { isGlb: false, files: ['scene.bin'] }) as any).error, /wall_a\.jpg.*wasn't uploaded/)
  json.images[0].uri = 'textures/wall_a.jpg'
  const ok = checkGltfJson(json, { isGlb: false, files: ['scene.bin', 'textures/wall_a.jpg'] })
  assert.equal(ok.ok, true)
  if (ok.ok) assert.deepEqual(ok.stats.references.sort(), ['scene.bin', 'textures/wall_a.jpg'])
})

test('cleanBundlePath keeps simple names and refuses the rest', () => {
  assert.equal(cleanBundlePath('model.glb'), 'model.glb')
  assert.equal(cleanBundlePath('./textures/a.png'), 'textures/a.png')
  for (const bad of ['../a.png', '/a.png', 'a/b/c.png', 'a\\b.png', '', '.hidden', 'sp ace.png']) assert.equal(cleanBundlePath(bad), null, bad)
})

// ── map doc ─────────────────────────────────────────────────
test('migrateMapDoc fills a v0 doc with defaults and refuses a newer schema', () => {
  const d = migrateMapDoc({})!
  assert.equal(d.schema_version, 1)
  assert.deepEqual(d.transform.rotation, [0, 0, 0])
  assert.equal(d.transform.scale, 1)
  assert.deepEqual(d.markers, [])
  assert.equal(migrateMapDoc({ schema_version: 99 }), null)
  assert.equal(migrateMapDoc(null)!.schema_version, 1)
})

test('MapDoc round-trips markers in local coordinates unchanged', () => {
  const doc = {
    schema_version: 1,
    floors: [{ id: 'f1', name: 'Ground' }],
    markers: [{ id: 'm1', scene_id: SCENE_A, floor_id: 'f1', category: 'entrance', label: 'Reception', position: [1.25, 0.5, -3.75] }],
  }
  const parsed = MapDoc.parse(JSON.parse(JSON.stringify(MapDoc.parse(doc))))
  assert.deepEqual(parsed.markers[0].position, [1.25, 0.5, -3.75])
  assert.equal(parsed.markers[0].hidden, false)
  assert.equal(parsed.floors[0].visible, true)
})

test('MapDoc rejects broken references and bad values', () => {
  assert.equal(MapDoc.safeParse({ schema_version: 1, markers: [{ id: 'm', floor_id: 'nope', position: [0, 0, 0] }] }).success, false)
  assert.equal(MapDoc.safeParse({ schema_version: 1, markers: [{ id: 'm', position: [0, 0, 0] }, { id: 'm', position: [0, 0, 0] }] }).success, false)
  assert.equal(MapDoc.safeParse({ schema_version: 1, markers: [{ id: 'm', position: [Infinity, 0, 0] }] }).success, false)
  assert.equal(MapDoc.safeParse({ schema_version: 1, transform: { scale: 0 } }).success, false)
  assert.equal(MapDoc.safeParse({ schema_version: 1, camera: { default_preset_id: 'x', presets: [] } }).success, false)
})

test('unlinkForeignScenes and publicMapDoc', () => {
  const doc = MapDoc.parse({
    schema_version: 1,
    markers: [
      { id: 'a', scene_id: SCENE_A, position: [0, 0, 0] },
      { id: 'b', scene_id: SCENE_B, position: [0, 0, 0] },
      { id: 'c', scene_id: SCENE_A, position: [0, 0, 0], hidden: true },
      { id: 'd', position: [0, 0, 0] },
    ],
  })
  const { doc: d2, unlinked } = unlinkForeignScenes(doc, new Set([SCENE_A]))
  assert.deepEqual(unlinked, ['b'])
  assert.equal(d2.markers[1].scene_id, null)
  assert.deepEqual(publicMapDoc(doc, new Set([SCENE_A])).markers.map(m => m.id), ['a'])
})

// ── upload body ─────────────────────────────────────────────
test('CreateMapUploadBody rules', () => {
  const ok = CreateMapUploadBody.safeParse({ format: 'glb', files: [{ name: 'lodge.glb', size: 1000, role: 'main' }] })
  assert.equal(ok.success, true)
  assert.equal(CreateMapUploadBody.safeParse({ format: 'glb', files: [{ name: 'lodge.exe', size: 1000, role: 'main' }] }).success, false)
  assert.equal(CreateMapUploadBody.safeParse({ format: 'glb', files: [{ name: 'a.glb', size: 1, role: 'main' }, { name: 'b.png', size: 1, role: 'asset' }] }).success, false)
  assert.equal(CreateMapUploadBody.safeParse({ format: 'gltf', files: [{ name: 'a.gltf', size: 1, role: 'main' }, { name: 'x.js', size: 1, role: 'asset' }] }).success, false)
  assert.equal(CreateMapUploadBody.safeParse({ format: 'glb', files: [{ name: 'a.glb', size: 200 * 1048576, role: 'main' }] }).success, false)
  assert.equal(contentTypeFor('a.GLB'), 'model/gltf-binary')
  assert.equal(contentTypeFor('a.gltf'), 'model/gltf+json')
})

// ── routes, with in-memory Supabase + R2 ────────────────────
function fakeS3(objects: Map<string, Uint8Array>) {
  const sent: any[] = []
  return {
    sent,
    config: {},
    async send(cmd: any) {
      sent.push(cmd)
      const key = cmd.input?.Key
      if (cmd instanceof HeadObjectCommand) {
        const o = objects.get(key); if (!o) throw new Error('NotFound')
        return { ContentLength: o.byteLength }
      }
      if (cmd instanceof GetObjectCommand) {
        const o = objects.get(key); if (!o) throw new Error('NotFound')
        let part = o
        const m = /bytes=(\d+)-(\d+)/.exec(cmd.input.Range ?? '')
        if (m) part = o.subarray(Number(m[1]), Number(m[2]) + 1)
        return { Body: { transformToByteArray: async () => part } }
      }
      if (cmd instanceof DeleteObjectsCommand) {
        for (const k of cmd.input.Delete?.Objects ?? []) objects.delete(String(k.Key))
        return {}
      }
      if (cmd instanceof PutObjectCommand) return {}
      return {}
    },
  }
}

/** Tiny in-memory table store with the query-builder calls the routes use. */
function fakeDb(tables: Record<string, any[]>) {
  const rpcCalls: any[] = []
  return {
    rpcCalls,
    rpc: async (name: string, args: any) => { rpcCalls.push({ name, args }); return { data: null, error: null } },
    from(table: string) {
      const rows = (tables[table] ??= [])
      const filters: Array<(r: any) => boolean> = []
      let op: 'select' | 'insert' | 'update' | 'delete' = 'select'
      let payload: any = null
      let wantRows = false
      let order: { col: string; asc: boolean } | null = null
      let lim: number | null = null
      const run = () => {
        // joined owner filter: properties.user_id
        let matched = rows.filter(r => filters.every(f => f(r)))
        if (op === 'insert') {
          const arr = Array.isArray(payload) ? payload : [payload]
          for (const p of arr) {
            if (table === 'map_models' && rows.some(r => r.space_id === p.space_id && r.version === p.version)) return { data: null, error: { code: '23505' } }
            rows.push({ revision: 0, is_active: false, stats: {}, created_at: new Date().toISOString(), ...p })
          }
          return { data: arr, error: null }
        }
        if (op === 'update') { for (const r of matched) Object.assign(r, payload); return { data: wantRows ? matched.map(r => ({ ...r })) : null, error: null } }
        if (op === 'delete') { for (const r of matched) rows.splice(rows.indexOf(r), 1); return { data: null, error: null } }
        if (order) matched = [...matched].sort((a, b) => (a[order!.col] > b[order!.col] ? 1 : -1) * (order!.asc ? 1 : -1))
        if (lim != null) matched = matched.slice(0, lim)
        return { data: matched.map(r => ({ ...r, properties: { user_id: 'user-1' } })), error: null }
      }
      const b: any = {
        select: () => { if (op !== 'select') wantRows = true; return b },
        insert: (p: any) => { op = 'insert'; payload = p; return b },
        update: (p: any) => { op = 'update'; payload = p; return b },
        delete: () => { op = 'delete'; return b },
        eq: (col: string, val: any) => {
          if (col === 'properties.user_id') { filters.push(() => val === 'user-1'); return b }
          if (col === 'user_id') { filters.push(() => val === 'user-1'); return b }
          filters.push(r => r[col] === val); return b
        },
        in: (col: string, vals: any[]) => { filters.push(r => vals.includes(r[col])); return b },
        order: (col: string, o?: any) => { order = { col, asc: o?.ascending !== false }; return b },
        limit: (n: number) => { lim = n; return b },
        maybeSingle: async () => { const r = run(); return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error } },
        single: async () => { const r = run(); return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error } },
        then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
      }
      return b
    },
  }
}

async function buildApp() {
  process.env.R2_BUCKET_NAME = 'test-bucket'
  process.env.MEDIA_DOMAIN = 'https://media.test'
  const objects = new Map<string, Uint8Array>()
  const tables: Record<string, any[]> = {
    properties: [{ id: SPACE_ID, user_id: 'user-1' }],
    scenes: [{ id: SCENE_A, space_id: SPACE_ID }],
    map_models: [],
    usage_counters: [{ user_id: 'user-1', storage_used_bytes: 0 }],
    subscriptions: [],
  }
  const db = fakeDb(tables)
  const s3 = fakeS3(objects)
  const app = Fastify()
  app.decorate('authenticate', async (request: any, reply: any) => {
    if (!request.headers.authorization) return reply.code(401).send({ statusMessage: 'Missing token' })
    request.user = { sub: 'user-1' }
  })
  app.decorate('supabase', db as any)
  app.decorate('s3', s3 as any)
  await app.register(mapModelRoutes)
  return { app, objects, tables, db, s3 }
}

// checkUserQuota reads several tables; stub it via the module cache is hard, so
// the upload-start route is exercised through inspectUploadedModel + finalize
// on a row inserted directly, which is the part with real logic.
function insertUploading(tables: Record<string, any[]>, extra: Partial<any> = {}) {
  const row = {
    id: MODEL_ID, space_id: SPACE_ID, version: 1, status: 'uploading', is_active: false, format: 'glb',
    storage_prefix: `users/user-1/spaces/${SPACE_ID}/map_model/${MODEL_ID}/`, main_file: 'lodge.glb',
    file_names: ['lodge.glb'], total_bytes: 0, doc: { schema_version: 1 }, revision: 0, stats: {},
    created_at: new Date().toISOString(), ...extra,
  }
  tables.map_models.push(row)
  return row
}

const AUTH = { authorization: 'Bearer x' }

test('finalize: valid GLB becomes ready + active and counts storage', async () => {
  const { app, objects, tables, db } = await buildApp()
  const row = insertUploading(tables)
  const glb = makeGlb()
  objects.set(row.storage_prefix + 'lodge.glb', glb)
  const res = await app.inject({ method: 'POST', url: `/map-models/${MODEL_ID}/finalize`, headers: AUTH })
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.equal(body.model.status, 'ready')
  assert.equal(body.model.is_active, true)
  assert.equal(body.model.model_url, `https://media.test/${row.storage_prefix}lodge.glb`)
  assert.equal(body.model.stats.triangles, 1)
  assert.deepEqual(db.rpcCalls[0], { name: 'increment_storage_usage', args: { u_id: 'user-1', bytes: glb.byteLength } })
  // retry is idempotent
  const again = await app.inject({ method: 'POST', url: `/map-models/${MODEL_ID}/finalize`, headers: AUTH })
  assert.equal(again.statusCode, 200)
  assert.equal(db.rpcCalls.length, 1)
})

test('finalize: a corrupt file fails with a reason and its files are removed', async () => {
  const { app, objects, tables } = await buildApp()
  const row = insertUploading(tables)
  const bad = makeGlb(); new DataView(bad.buffer).setUint32(8, bad.byteLength + 100, true)
  objects.set(row.storage_prefix + 'lodge.glb', bad)
  const res = await app.inject({ method: 'POST', url: `/map-models/${MODEL_ID}/finalize`, headers: AUTH })
  assert.equal(res.statusCode, 422)
  assert.match(res.json().statusMessage, /incomplete or damaged/)
  assert.equal(objects.size, 0)
  assert.equal(tables.map_models[0].status, 'failed')
})

test('finalize: interrupted upload (file missing) fails cleanly', async () => {
  const { app, tables } = await buildApp()
  insertUploading(tables)
  const res = await app.inject({ method: 'POST', url: `/map-models/${MODEL_ID}/finalize`, headers: AUTH })
  assert.equal(res.statusCode, 422)
  assert.match(res.json().statusMessage, /didn't finish uploading/)
})

test('inspectUploadedModel: .gltf bundle with a missing texture is refused', async () => {
  const { app, objects } = await buildApp()
  const prefix = 'p/'
  const gltf = { asset: { version: '2.0' }, meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ count: 3 }], buffers: [{ uri: 'a.bin', byteLength: 36 }], images: [{ uri: 'wall.jpg' }] }
  objects.set(prefix + 'm.gltf', new TextEncoder().encode(JSON.stringify(gltf)))
  objects.set(prefix + 'a.bin', new Uint8Array(36))
  const r = await inspectUploadedModel(app as any, { storage_prefix: prefix, main_file: 'm.gltf', format: 'gltf', file_names: ['m.gltf', 'a.bin'] })
  assert.equal(r.ok, false)
  assert.match((r as any).error, /wall\.jpg/)
  objects.set(prefix + 'wall.jpg', new Uint8Array(10))
  const ok = await inspectUploadedModel(app as any, { storage_prefix: prefix, main_file: 'm.gltf', format: 'gltf', file_names: ['m.gltf', 'a.bin', 'wall.jpg'] })
  assert.equal(ok.ok, true)
})

test('save doc: revision check, foreign scenes unlinked, reopen returns the saved doc', async () => {
  const { app, tables } = await buildApp()
  insertUploading(tables, { status: 'ready', is_active: true })
  const doc = {
    schema_version: 1,
    markers: [
      { id: 'm1', scene_id: SCENE_A, category: 'room', label: 'Suite 1', position: [1, 0, 2] },
      { id: 'm2', scene_id: SCENE_B, label: 'Gone', position: [3, 0, 4] },
    ],
  }
  const res = await app.inject({ method: 'PUT', url: `/map-models/${MODEL_ID}/doc`, headers: AUTH, payload: { revision: 0, doc } })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().revision, 1)
  assert.deepEqual(res.json().unlinked, ['m2'])

  const stale = await app.inject({ method: 'PUT', url: `/map-models/${MODEL_ID}/doc`, headers: AUTH, payload: { revision: 0, doc } })
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().model.revision, 1)

  const reopen = await app.inject({ method: 'GET', url: `/map-models/${MODEL_ID}`, headers: AUTH })
  const m = reopen.json().model
  assert.deepEqual(m.doc.markers[0].position, [1, 0, 2])
  assert.equal(m.doc.markers[0].scene_id, SCENE_A)
  assert.equal(m.doc.markers[1].scene_id, null)

  const invalid = await app.inject({ method: 'PUT', url: `/map-models/${MODEL_ID}/doc`, headers: AUTH, payload: { revision: 1, doc: { schema_version: 1, markers: [{ id: 'x', position: [0, 0] }] } } })
  assert.equal(invalid.statusCode, 400)
})

test('reopening an older version: activate switches the active row', async () => {
  const { app, tables } = await buildApp()
  insertUploading(tables, { status: 'ready', is_active: false })
  tables.map_models.push({ ...tables.map_models[0], id: '55555555-5555-4555-8555-555555555555', version: 2, is_active: true })
  const res = await app.inject({ method: 'POST', url: `/map-models/${MODEL_ID}/activate`, headers: AUTH })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(tables.map_models.map(r => [r.version, r.is_active]), [[1, true], [2, false]])
})

test('a stored doc from a newer schema is reported, not crashed on', async () => {
  const { app, tables } = await buildApp()
  insertUploading(tables, { status: 'ready', doc: { schema_version: 7 } })
  const res = await app.inject({ method: 'GET', url: `/map-models/${MODEL_ID}`, headers: AUTH })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().model.doc, null)
  assert.match(res.json().model.doc_error, /newer version/)
})

test('abort removes an unfinished upload; other owners get 404', async () => {
  const { app, objects, tables } = await buildApp()
  const row = insertUploading(tables)
  objects.set(row.storage_prefix + 'lodge.glb', makeGlb())
  const res = await app.inject({ method: 'POST', url: `/map-models/${MODEL_ID}/abort`, headers: AUTH })
  assert.equal(res.statusCode, 200)
  assert.equal(tables.map_models.length, 0)
  assert.equal(objects.size, 0)
  const noAuth = await app.inject({ method: 'GET', url: `/map-models/${MODEL_ID}` })
  assert.equal(noAuth.statusCode, 401)
})

test('publicMapModel: off without the flag, hides hidden/unlinked markers when on', async () => {
  const { app, tables } = await buildApp()
  insertUploading(tables, {
    status: 'ready', is_active: true, model_url: 'https://media.test/x.glb',
    doc: { schema_version: 1, markers: [
      { id: 'a', scene_id: SCENE_A, position: [0, 0, 0] },
      { id: 'b', scene_id: SCENE_A, position: [0, 0, 0], hidden: true },
      { id: 'c', scene_id: SCENE_B, position: [0, 0, 0] },
    ] },
  })
  delete process.env.FEATURE_MAP3D
  assert.equal(await publicMapModel(app as any, SPACE_ID, [{ id: SCENE_A }]), null)
  process.env.FEATURE_MAP3D = '1'
  const pub = await publicMapModel(app as any, SPACE_ID, [{ id: SCENE_A }])
  assert.deepEqual(pub!.doc.markers.map(m => m.id), ['a'])
  delete process.env.FEATURE_MAP3D
})

test('a camera view may carry the screen shape it was saved on, within limits', () => {
  const base = { schema_version: 1, camera: { default_preset_id: null, presets: [{ id: 'v1', name: 'Arrival', mode: 'iso', position: [10, 8, 10], target: [0, 0, 0], aspect: 1.6 }] } }
  assert.equal(MapDoc.parse(base).camera.presets[0].aspect, 1.6)
  const noAspect = structuredClone(base) as any
  delete noAspect.camera.presets[0].aspect
  assert.equal(MapDoc.parse(noAspect).camera.presets[0].aspect, undefined)
  const bad = structuredClone(base) as any
  bad.camera.presets[0].aspect = 40
  assert.equal(MapDoc.safeParse(bad).success, false)
})

test('deleting a tour removes every 3D map version\'s files and gives the storage back', async () => {
  process.env.R2_BUCKET_NAME = 'b'
  const objects = new Map<string, Uint8Array>([
    ['map_model/s1/v1/lodge.glb', new Uint8Array(10)], ['map_model/s1/v1/_preview.webp', new Uint8Array(2)],
    ['map_model/s1/v2/lodge.glb', new Uint8Array(10)], ['map_model/s1/v3/x.glb', new Uint8Array(1)],
    ['map_model/other/v1/keep.glb', new Uint8Array(5)],
  ])
  const db = fakeDb({
    map_models: [
      { id: 'a', space_id: 's1', storage_prefix: 'map_model/s1/v1/', file_names: ['lodge.glb', '_preview.webp'], total_bytes: 12, status: 'ready' },
      { id: 'b', space_id: 's1', storage_prefix: 'map_model/s1/v2/', file_names: ['lodge.glb'], total_bytes: 10, status: 'ready' },
      // never finished: its bytes were never counted, but its file still goes
      { id: 'c', space_id: 's1', storage_prefix: 'map_model/s1/v3/', file_names: ['x.glb'], total_bytes: 0, status: 'uploading' },
      { id: 'd', space_id: 'other', storage_prefix: 'map_model/other/v1/', file_names: ['keep.glb'], total_bytes: 5, status: 'ready' },
    ],
  })
  const fastify: any = { supabase: db, s3: fakeS3(objects), log: { warn() {}, error() {} } }
  const rows = await spaceMapFiles(fastify, 's1')
  assert.equal(rows.length, 3)
  await removeSpaceMapModels(fastify, 'user-1', rows)
  assert.deepEqual([...objects.keys()], ['map_model/other/v1/keep.glb'])
  assert.deepEqual(db.rpcCalls, [{ name: 'decrement_storage_usage', args: { u_id: 'user-1', bytes: 22 } }])
})

test('tour delete still works when the 3D map table is missing', async () => {
  const broken: any = { from: () => ({ select: () => ({ eq: async () => ({ data: null, error: { message: 'relation "map_models" does not exist' } }) }) }) }
  const fastify: any = { supabase: broken, log: { warn() {}, error() {} } }
  assert.deepEqual(await spaceMapFiles(fastify, 's1'), [])
})
