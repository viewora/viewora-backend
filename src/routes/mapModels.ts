import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { parseWithSchema } from '../utils/validation.js'
import { checkUserQuota, checkStorageQuota } from '../utils/quotas.js'
import { invalidateSpaceCache } from '../utils/cache.js'
import {
  MAP_MODEL_MAX_BYTES, MAP_MODEL_MAX_TOTAL_BYTES, MAP_MODEL_MAX_FILES, MAP_MODEL_MAX_JSON_BYTES,
  GLB_CHUNK_BIN, cleanBundlePath, readGlbHeader, parseGltfJsonText, checkGltfJson, type GltfCheck,
} from '../utils/gltfCheck.js'
import { MapDoc, migrateMapDoc, unlinkForeignScenes, publicMapDoc, MAP_DOC_SCHEMA_VERSION } from '../utils/mapDoc.js'

// 3D floor maps (see src/utils/migration-map-models.sql).
//
// Upload flow, all owner-only:
//   1. POST /spaces/:spaceId/map-models/uploads → new version row (status
//      'uploading') + one presigned PUT per file (the .glb, or the .gltf with
//      its .bin and textures, plus an optional static preview picture).
//   2. Browser PUTs the files straight to R2.
//   3. POST /map-models/:id/finalize → server checks every file in R2 (size,
//      magic bytes, glTF structure, references); ready + active, or failed
//      with the reason and the files removed.
//   POST /map-models/:id/abort cancels an unfinished upload.
// Editing: PUT /map-models/:id/doc saves markers/floors/transform/camera with
// an optimistic revision check (409 carries the newer copy).

export const MAP_PREVIEW_MAX_BYTES = 2 * 1048576
const PREVIEW_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
const STALE_UPLOAD_MS = 24 * 3600 * 1000

const spaceParams = z.object({ spaceId: z.string().uuid() })
const modelParams = z.object({ modelId: z.string().uuid() })

export const CreateMapUploadBody = z.object({
  format: z.enum(['glb', 'gltf']),
  files: z.array(z.object({
    name: z.string().trim().min(1).max(160),
    size: z.number().int().positive().max(MAP_MODEL_MAX_BYTES),
    role: z.enum(['main', 'asset']),
  })).min(1).max(MAP_MODEL_MAX_FILES),
  preview: z.object({
    size: z.number().int().positive().max(MAP_PREVIEW_MAX_BYTES),
    content_type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  }).optional(),
  // Copy markers/floors/transform/camera from this version (model replacement).
  copy_from: z.string().uuid().optional(),
}).superRefine((b, ctx) => {
  const mains = b.files.filter(f => f.role === 'main')
  if (mains.length !== 1) { ctx.addIssue({ code: 'custom', message: 'Send exactly one main model file' }); return }
  const main = mains[0].name.toLowerCase()
  if (b.format === 'glb' && (!main.endsWith('.glb') || b.files.length !== 1)) {
    ctx.addIssue({ code: 'custom', message: 'A GLB model is a single .glb file' })
  }
  if (b.format === 'gltf' && !main.endsWith('.gltf')) ctx.addIssue({ code: 'custom', message: 'The main file must be a .gltf file' })
  const names = new Set<string>()
  for (const f of b.files) {
    const clean = cleanBundlePath(f.name)
    if (!clean) { ctx.addIssue({ code: 'custom', message: `Unsafe file name: ${f.name.slice(0, 60)}` }); continue }
    if (f.role === 'asset' && !/\.(bin|png|jpe?g|webp|ktx2|avif)$/i.test(clean)) {
      ctx.addIssue({ code: 'custom', message: `${clean} isn't a .bin or texture file` })
    }
    if (names.has(clean.toLowerCase())) ctx.addIssue({ code: 'custom', message: `${clean} is listed twice` })
    names.add(clean.toLowerCase())
  }
  const total = b.files.reduce((s, f) => s + f.size, 0)
  if (total > MAP_MODEL_MAX_TOTAL_BYTES) ctx.addIssue({ code: 'custom', message: 'These files are larger than 120 MB together' })
})

const SaveDocBody = z.object({ revision: z.number().int().min(0), doc: z.unknown() })

/** Content type a file is uploaded and served with (fixed by us, not the browser). */
export function contentTypeFor(name: string): string {
  const n = name.toLowerCase()
  if (n.endsWith('.glb')) return 'model/gltf-binary'
  if (n.endsWith('.gltf')) return 'model/gltf+json'
  if (n.endsWith('.bin')) return 'application/octet-stream'
  if (n.endsWith('.png')) return 'image/png'
  if (n.endsWith('.jpg') || n.endsWith('.jpeg')) return 'image/jpeg'
  if (n.endsWith('.webp')) return 'image/webp'
  if (n.endsWith('.ktx2')) return 'image/ktx2'
  if (n.endsWith('.avif')) return 'image/avif'
  return 'application/octet-stream'
}

export function map3dPublicEnabled(): boolean {
  return process.env.FEATURE_MAP3D === '1'
}

const LIST_COLUMNS = 'id, space_id, version, status, is_active, format, model_url, preview_url, total_bytes, stats, error, revision, created_at, updated_at'
const FULL_COLUMNS = `${LIST_COLUMNS}, doc, storage_prefix, main_file, file_names`

function mediaBase() {
  return process.env.MEDIA_DOMAIN || `https://pub-${process.env.R2_ACCOUNT_ID}.r2.dev`
}

async function bodyBytes(body: any): Promise<Uint8Array> {
  return new Uint8Array(await body.transformToByteArray())
}

/**
 * Check the uploaded files of one version in R2. Reads only the GLB header
 * and JSON chunk (two small range requests); a .gltf is read whole (≤16 MB).
 */
export async function inspectUploadedModel(fastify: FastifyInstance, row: any): Promise<GltfCheck & { totalBytes?: number }> {
  const bucket = process.env.R2_BUCKET_NAME!
  const files: string[] = row.file_names ?? []
  let total = 0
  const sizes = new Map<string, number>()
  for (const f of files) {
    try {
      const head = await fastify.s3.send(new HeadObjectCommand({ Bucket: bucket, Key: row.storage_prefix + f }))
      const size = Number(head.ContentLength ?? 0)
      if (!size) return { ok: false, error: `${f} arrived empty. Try the upload again.` }
      if (size > MAP_MODEL_MAX_BYTES) return { ok: false, error: `${f} is larger than ${MAP_MODEL_MAX_BYTES / 1048576} MB.` }
      sizes.set(f, size)
      total += size
    } catch {
      return { ok: false, error: `${f} didn't finish uploading. Try again.` }
    }
  }
  if (total > MAP_MODEL_MAX_TOTAL_BYTES) return { ok: false, error: 'These files are larger than 120 MB together.' }

  const mainKey = row.storage_prefix + row.main_file
  if (row.format === 'glb') {
    const head = await bodyBytes((await fastify.s3.send(new GetObjectCommand({ Bucket: bucket, Key: mainKey, Range: 'bytes=0-19' }))).Body)
    const h = readGlbHeader(head)
    if ('error' in h) return { ok: false, error: h.error }
    if (h.length !== sizes.get(row.main_file)) return { ok: false, error: 'This GLB file is incomplete or damaged (its size doesn\'t match). Upload it again.' }
    const end = Math.min(h.length - 1, 20 + h.jsonLength + 7)
    const chunk = await bodyBytes((await fastify.s3.send(new GetObjectCommand({ Bucket: bucket, Key: mainKey, Range: `bytes=20-${end}` }))).Body)
    const json = parseGltfJsonText(chunk.subarray(0, h.jsonLength))
    if (!json) return { ok: false, error: 'This GLB file is damaged (its description isn\'t valid).' }
    let hasBin = false
    if (chunk.byteLength >= h.jsonLength + 8) {
      hasBin = new DataView(chunk.buffer, chunk.byteOffset + h.jsonLength + 4, 4).getUint32(0, true) === GLB_CHUNK_BIN
    }
    return { ...checkGltfJson(json, { isGlb: true, hasBinChunk: hasBin }), totalBytes: total }
  }

  if ((sizes.get(row.main_file) ?? 0) > MAP_MODEL_MAX_JSON_BYTES) return { ok: false, error: 'This .gltf file is too large; export a .glb instead.' }
  const bytes = await bodyBytes((await fastify.s3.send(new GetObjectCommand({ Bucket: bucket, Key: mainKey }))).Body)
  const json = parseGltfJsonText(bytes)
  if (!json) return { ok: false, error: 'This .gltf file isn\'t valid JSON.' }
  const assets = files.filter(f => f !== row.main_file && !f.startsWith('_preview.'))
  const res = checkGltfJson(json, { isGlb: false, files: assets })
  if (res.ok) {
    const unused = assets.filter(a => !res.stats.references.some(r => r.toLowerCase() === a.toLowerCase()))
    if (unused.length) return { ok: false, error: `${unused[0]} isn't used by this model. Remove it and try again.` }
  }
  return { ...res, totalBytes: total }
}

export default async function mapModelRoutes(fastify: FastifyInstance) {
  const bucket = () => process.env.R2_BUCKET_NAME

  async function ownsSpace(spaceId: string, userId: string) {
    const { data } = await fastify.supabase
      .from('properties').select('id').eq('id', spaceId).eq('user_id', userId).maybeSingle()
    return !!data
  }

  async function ownedModel(modelId: string, userId: string, columns = FULL_COLUMNS) {
    const { data } = await fastify.supabase
      .from('map_models')
      .select(`${columns}, properties!inner(user_id)`)
      .eq('id', modelId)
      .eq('properties.user_id', userId)
      .maybeSingle()
    if (!data) return null
    const { properties: _p, ...row } = data as any
    return row
  }

  async function removeFiles(row: any) {
    const b = bucket()
    const names: string[] = row.file_names ?? []
    if (!b || !names.length || !row.storage_prefix) return
    try {
      await fastify.s3.send(new DeleteObjectsCommand({
        Bucket: b,
        Delete: { Objects: names.map(n => ({ Key: row.storage_prefix + n })), Quiet: true },
      }))
    } catch (err) {
      fastify.log.error({ err, modelId: row.id }, 'Could not delete map model files')
    }
  }

  async function setActive(spaceId: string, modelId: string | null) {
    const off = await fastify.supabase.from('map_models').update({ is_active: false }).eq('space_id', spaceId).eq('is_active', true)
    if (off.error) throw off.error
    if (modelId) {
      const on = await fastify.supabase.from('map_models').update({ is_active: true, updated_at: new Date().toISOString() }).eq('id', modelId)
      if (on.error) throw on.error
    }
  }

  async function sceneIdsOf(spaceId: string): Promise<Set<string> | null> {
    const { data, error } = await fastify.supabase.from('scenes').select('id').eq('space_id', spaceId)
    if (error) return null
    return new Set((data ?? []).map((s: any) => s.id))
  }

  function withDoc(row: any) {
    if (!row) return row
    const doc = migrateMapDoc(row.doc)
    return { ...row, doc, doc_error: doc ? null : 'This map was saved by a newer version of Viewora. Reload the page.' }
  }

  // ── LIST versions (owner) ─────────────────────────────────
  fastify.get('/spaces/:spaceId/map-models', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParams, (req as any).params)
    if (!params) return
    if (!(await ownsSpace(params.spaceId, userId))) return reply.code(404).send({ statusMessage: 'Space not found' })
    const { data, error } = await fastify.supabase
      .from('map_models').select(FULL_COLUMNS).eq('space_id', params.spaceId).order('version', { ascending: false })
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Could not load the 3D map' })
    }
    // Uploads abandoned more than a day ago: drop them (files included).
    const now = Date.now()
    const stale = (data ?? []).filter((r: any) => r.status === 'uploading' && now - Date.parse(r.created_at) > STALE_UPLOAD_MS)
    for (const r of stale) {
      await removeFiles(r)
      await fastify.supabase.from('map_models').delete().eq('id', r.id)
    }
    const rows = (data ?? []).filter((r: any) => !stale.includes(r))
    const active = rows.find((r: any) => r.is_active) ?? null
    return reply.send({
      versions: rows.map(({ doc: _d, storage_prefix: _s, ...r }: any) => r),
      active: withDoc(active),
    })
  })

  // ── GET one version (owner) ───────────────────────────────
  fastify.get('/map-models/:modelId', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, modelParams, (req as any).params)
    if (!params) return
    const row = await ownedModel(params.modelId, userId)
    if (!row) return reply.code(404).send({ statusMessage: 'Map not found' })
    return reply.send({ model: withDoc(row) })
  })

  // ── START an upload ───────────────────────────────────────
  fastify.post('/spaces/:spaceId/map-models/uploads', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParams, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, CreateMapUploadBody, req.body)
    if (!body) return
    if (!(await ownsSpace(params.spaceId, userId))) return reply.code(404).send({ statusMessage: 'Space not found' })
    const b = bucket()
    if (!b) return reply.code(500).send({ statusMessage: 'Storage configuration error' })

    const { plan, canWrite, isGrace } = await checkUserQuota(fastify, userId)
    if (isGrace) return reply.code(403).send({ statusMessage: 'Uploads are paused during the grace period. Renew your subscription to continue.' })
    if (!canWrite) return reply.code(403).send({ statusMessage: 'Your plan does not allow uploads right now.' })
    const total = body.files.reduce((s, f) => s + f.size, 0) + (body.preview?.size ?? 0)
    if (!(await checkStorageQuota(fastify, userId, total, plan))) {
      return reply.code(403).send({ statusMessage: 'Storage limit reached. Delete old files or upgrade your plan.' })
    }

    let doc: unknown = { schema_version: MAP_DOC_SCHEMA_VERSION }
    if (body.copy_from) {
      const from = await ownedModel(body.copy_from, userId, 'id, space_id, doc')
      if (!from || from.space_id !== params.spaceId) return reply.code(404).send({ statusMessage: 'The map to copy from was not found' })
      doc = migrateMapDoc(from.doc) ?? doc
    }

    const { data: last } = await fastify.supabase
      .from('map_models').select('version').eq('space_id', params.spaceId).order('version', { ascending: false }).limit(1).maybeSingle()
    const version = Number((last as any)?.version ?? 0) + 1

    const modelId = crypto.randomUUID()
    const prefix = `users/${userId}/spaces/${params.spaceId}/map_model/${modelId}/`
    const files = body.files.map(f => ({ ...f, name: cleanBundlePath(f.name)! }))
    const main = files.find(f => f.role === 'main')!
    const previewName = body.preview ? `_preview.${PREVIEW_TYPES[body.preview.content_type]}` : null
    const fileNames = [...files.map(f => f.name), ...(previewName ? [previewName] : [])]

    const { error: insErr } = await fastify.supabase.from('map_models').insert({
      id: modelId,
      space_id: params.spaceId,
      version,
      status: 'uploading',
      format: body.format,
      storage_prefix: prefix,
      main_file: main.name,
      file_names: fileNames,
      total_bytes: 0,
      doc,
    })
    if (insErr) {
      fastify.log.error(insErr)
      // Two uploads racing for the same version number.
      if ((insErr as any).code === '23505') return reply.code(409).send({ statusMessage: 'Another upload is starting. Try again in a moment.' })
      return reply.code(500).send({ statusMessage: 'Could not start the upload' })
    }

    try {
      const sign = (name: string, contentType: string) => getSignedUrl(fastify.s3, new PutObjectCommand({
        Bucket: b,
        Key: prefix + name,
        ContentType: contentType,
        CacheControl: 'public, max-age=31536000, immutable',
      }), { expiresIn: 1800 })
      const uploads = await Promise.all(files.map(async f => ({
        name: f.name, content_type: contentTypeFor(f.name), url: await sign(f.name, contentTypeFor(f.name)),
      })))
      const preview = previewName && body.preview
        ? { name: previewName, content_type: body.preview.content_type, url: await sign(previewName, body.preview.content_type) }
        : null
      return reply.send({ model_id: modelId, version, uploads, preview })
    } catch (err) {
      fastify.log.error(err)
      await fastify.supabase.from('map_models').delete().eq('id', modelId)
      return reply.code(500).send({ statusMessage: 'Could not prepare the upload' })
    }
  })

  // ── FINALIZE: check files, then ready + active ───────────
  fastify.post('/map-models/:modelId/finalize', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, modelParams, (req as any).params)
    if (!params) return
    const row = await ownedModel(params.modelId, userId)
    if (!row) return reply.code(404).send({ statusMessage: 'Map not found' })
    if (row.status === 'ready') return reply.send({ model: withDoc(row) }) // idempotent retry
    if (row.status !== 'uploading') return reply.code(409).send({ statusMessage: row.error || 'This upload failed. Start a new one.' })

    let result: Awaited<ReturnType<typeof inspectUploadedModel>>
    try {
      result = await inspectUploadedModel(fastify, row)
    } catch (err) {
      fastify.log.error({ err, modelId: row.id }, 'Map model check failed')
      // Storage hiccup: leave it 'uploading' so the browser can retry finalize.
      return reply.code(503).send({ statusMessage: 'Could not check the model right now. Try again.', retryable: true })
    }

    if (!result.ok) {
      await removeFiles(row)
      await fastify.supabase.from('map_models').update({ status: 'failed', error: result.error, updated_at: new Date().toISOString() }).eq('id', row.id)
      return reply.code(422).send({ statusMessage: result.error })
    }

    const base = mediaBase()
    const previewName = (row.file_names as string[]).find(n => n.startsWith('_preview.'))
    let previewUrl: string | null = null
    if (previewName) {
      try {
        await fastify.s3.send(new HeadObjectCommand({ Bucket: bucket()!, Key: row.storage_prefix + previewName }))
        previewUrl = `${base}/${row.storage_prefix}${previewName}`
      } catch { /* preview is optional */ }
    }
    const totalBytes = result.totalBytes ?? 0
    const { error: upErr } = await fastify.supabase.from('map_models').update({
      status: 'ready',
      error: null,
      model_url: `${base}/${row.storage_prefix}${row.main_file}`,
      preview_url: previewUrl,
      stats: result.stats,
      total_bytes: totalBytes,
      updated_at: new Date().toISOString(),
    }).eq('id', row.id).eq('status', 'uploading')
    if (upErr) {
      fastify.log.error(upErr)
      return reply.code(503).send({ statusMessage: 'Could not save the model. Try again.', retryable: true })
    }
    await fastify.supabase.rpc('increment_storage_usage', { u_id: userId, bytes: totalBytes })
    try { await setActive(row.space_id, row.id) } catch (err) { fastify.log.error(err) }
    await invalidateSpaceCache(fastify, row.space_id)
    const fresh = await ownedModel(row.id, userId)
    return reply.send({ model: withDoc(fresh) })
  })

  // ── ABORT an unfinished upload ────────────────────────────
  fastify.post('/map-models/:modelId/abort', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, modelParams, (req as any).params)
    if (!params) return
    const row = await ownedModel(params.modelId, userId)
    if (!row) return reply.send({ ok: true })
    if (row.status === 'ready') return reply.code(409).send({ statusMessage: 'This model is already saved. Delete it instead.' })
    await removeFiles(row)
    await fastify.supabase.from('map_models').delete().eq('id', row.id)
    return reply.send({ ok: true })
  })

  // ── SAVE editable state ───────────────────────────────────
  fastify.put('/map-models/:modelId/doc', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, modelParams, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, SaveDocBody, req.body)
    if (!body) return
    const parsed = MapDoc.safeParse(body.doc)
    if (!parsed.success) {
      return reply.code(400).send({ statusMessage: parsed.error.issues[0]?.message ?? 'Invalid map data' })
    }
    const row = await ownedModel(params.modelId, userId, LIST_COLUMNS)
    if (!row) return reply.code(404).send({ statusMessage: 'Map not found' })
    if (row.status !== 'ready') return reply.code(409).send({ statusMessage: 'This model is not ready yet' })

    const sceneIds = await sceneIdsOf(row.space_id)
    if (!sceneIds) return reply.code(503).send({ statusMessage: 'Could not check the linked scenes. Try again.', retryable: true })
    const { doc, unlinked } = unlinkForeignScenes(parsed.data, sceneIds)

    const { data, error } = await fastify.supabase
      .from('map_models')
      .update({ doc, revision: body.revision + 1, updated_at: new Date().toISOString() })
      .eq('id', row.id)
      .eq('revision', body.revision)
      .select('id, revision, updated_at')
    if (error) {
      fastify.log.error(error)
      return reply.code(503).send({ statusMessage: 'Could not save. Your changes are kept; retrying.', retryable: true })
    }
    if (!data || !data.length) {
      const current = await ownedModel(row.id, userId)
      return reply.code(409).send({
        statusMessage: 'This map was changed in another tab or device.',
        model: withDoc(current),
      })
    }
    if (row.is_active) await invalidateSpaceCache(fastify, row.space_id)
    return reply.send({ revision: (data[0] as any).revision, updated_at: (data[0] as any).updated_at, unlinked, doc })
  })

  // ── ACTIVATE an older (or newer) version ──────────────────
  fastify.post('/map-models/:modelId/activate', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, modelParams, (req as any).params)
    if (!params) return
    const row = await ownedModel(params.modelId, userId, LIST_COLUMNS)
    if (!row) return reply.code(404).send({ statusMessage: 'Map not found' })
    if (row.status !== 'ready') return reply.code(409).send({ statusMessage: 'Only a finished model can be used' })
    try {
      await setActive(row.space_id, row.id)
    } catch (err) {
      fastify.log.error(err)
      return reply.code(503).send({ statusMessage: 'Could not switch versions. Try again.' })
    }
    await invalidateSpaceCache(fastify, row.space_id)
    return reply.send({ model: withDoc(await ownedModel(row.id, userId)) })
  })

  // ── HIDE the 3D map (no version active) ───────────────────
  fastify.post('/spaces/:spaceId/map-models/deactivate', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParams, (req as any).params)
    if (!params) return
    if (!(await ownsSpace(params.spaceId, userId))) return reply.code(404).send({ statusMessage: 'Space not found' })
    try { await setActive(params.spaceId, null) } catch (err) {
      fastify.log.error(err)
      return reply.code(503).send({ statusMessage: 'Could not hide the map. Try again.' })
    }
    await invalidateSpaceCache(fastify, params.spaceId)
    return reply.send({ ok: true })
  })

  // ── DELETE a version and its files ────────────────────────
  fastify.delete('/map-models/:modelId', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, modelParams, (req as any).params)
    if (!params) return
    const row = await ownedModel(params.modelId, userId)
    if (!row) return reply.code(404).send({ statusMessage: 'Map not found' })
    const { error } = await fastify.supabase.from('map_models').delete().eq('id', row.id)
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Could not delete this version' })
    }
    await removeFiles(row)
    if (row.status === 'ready' && Number(row.total_bytes) > 0) {
      await fastify.supabase.rpc('decrement_storage_usage', { u_id: userId, bytes: Number(row.total_bytes) })
    }
    if (row.is_active) await invalidateSpaceCache(fastify, row.space_id)
    return reply.send({ ok: true })
  })
}

/**
 * The active 3D map for the public tour, or null (flag off, no map, or the
 * migration not run yet — none of which may break the tour).
 */
export async function publicMapModel(fastify: FastifyInstance, spaceId: string, scenes?: any[] | null) {
  if (!map3dPublicEnabled()) return null
  const { data, error } = await fastify.supabase
    .from('map_models')
    .select('id, version, format, model_url, preview_url, total_bytes, stats, doc, updated_at')
    .eq('space_id', spaceId)
    .eq('is_active', true)
    .eq('status', 'ready')
    .maybeSingle()
  if (error || !data) return null
  const doc = migrateMapDoc((data as any).doc)
  if (!doc || !(data as any).model_url) return null
  const sceneIds = Array.isArray(scenes) ? new Set(scenes.map(s => s?.id).filter(Boolean)) : null
  const stats = (data as any).stats ?? {}
  return {
    id: (data as any).id,
    version: (data as any).version,
    format: (data as any).format,
    model_url: (data as any).model_url,
    preview_url: (data as any).preview_url,
    total_bytes: Number((data as any).total_bytes ?? 0),
    triangles: Number(stats.triangles ?? 0),
    updated_at: (data as any).updated_at,
    doc: publicMapDoc(doc, sceneIds),
  }
}

// ── Tour deletion ────────────────────────────────────────────────────────────
// map_models rows go with the tour (ON DELETE CASCADE), but their R2 files and
// the storage they count against do not. Read the rows BEFORE deleting the tour,
// then call removeSpaceMapModels after. Errors never block the tour delete
// (e.g. the table not existing yet): they are logged and skipped.
export interface SpaceMapFiles { id: string; storage_prefix: string; file_names: string[]; total_bytes: number; status: string }

export async function spaceMapFiles(fastify: FastifyInstance, spaceId: string): Promise<SpaceMapFiles[]> {
  try {
    const { data, error } = await fastify.supabase
      .from('map_models')
      .select('id, storage_prefix, file_names, total_bytes, status')
      .eq('space_id', spaceId)
    if (error) { fastify.log.warn({ error: error.message, spaceId }, 'Could not list 3D maps for tour delete'); return [] }
    return (data ?? []) as SpaceMapFiles[]
  } catch (err: any) {
    fastify.log.warn({ error: err?.message, spaceId }, 'Could not list 3D maps for tour delete')
    return []
  }
}

export async function removeSpaceMapModels(fastify: FastifyInstance, userId: string, rows: SpaceMapFiles[]): Promise<void> {
  const b = process.env.R2_BUCKET_NAME
  const keys = rows.flatMap(r => (r.storage_prefix ? (r.file_names ?? []).map(n => ({ Key: r.storage_prefix + n })) : []))
  if (b && keys.length) {
    // DeleteObjects takes at most 1000 keys per call.
    for (let i = 0; i < keys.length; i += 1000) {
      try {
        await fastify.s3.send(new DeleteObjectsCommand({ Bucket: b, Delete: { Objects: keys.slice(i, i + 1000), Quiet: true } }))
      } catch (err: any) {
        fastify.log.error({ error: err?.message }, 'R2 delete failed for 3D map files during tour deletion')
      }
    }
  }
  const bytes = rows.filter(r => r.status === 'ready').reduce((a, r) => a + Number(r.total_bytes || 0), 0)
  if (bytes > 0) {
    try { await fastify.supabase.rpc('decrement_storage_usage', { u_id: userId, bytes }) } catch (err: any) {
      fastify.log.error({ error: err?.message }, 'Could not give back 3D map storage after tour deletion')
    }
  }
}
