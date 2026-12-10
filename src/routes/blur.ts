import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { download, get, put } from '../utils/aiImageEdit.js'
import { RetouchRefused, retouchConfigured, wakeWorker } from '../utils/retouch.js'
import { createLightSession, isLightExpired, readLightMeta, type LightMeta } from '../utils/light.js'
import { BLUR, areasId, blurPrefix, callFaces, normaliseAreas, type Face } from '../utils/blur.js'

// Blur faces — see utils/blur.ts for the flow. Free on every plan: it protects
// the people in the photo, so it never counts as a photo edit.

const sceneParams   = z.object({ sceneId: z.string().uuid() })
const sessionParams = z.object({ sceneId: z.string().uuid(), sessionId: z.string().uuid() })
const area = z.object({
  u: z.number().finite().min(0).max(1),
  v: z.number().finite().min(0).max(1),
  w: z.number().finite().gt(0).max(0.5),
  h: z.number().finite().gt(0).max(0.5),
}).strict()
const areasBody = z.object({ areas: z.array(area).min(1).max(BLUR.MAX_AREAS) }).strict()

export default async function blurRoutes(fastify: FastifyInstance) {
  async function ownedScene(sceneId: string, userId: string) {
    const { data } = await fastify.supabase
      .from('scenes')
      .select('id, space_id, raw_image_url, original_raw_image_url, status, properties!inner(user_id)')
      .eq('id', sceneId)
      .eq('properties.user_id', userId)
      .maybeSingle()
    return data as any
  }

  function fail(reply: any, err: any, fallback: string) {
    if (err instanceof RetouchRefused) return reply.code(422).send({ statusMessage: err.message })
    if (err?.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ statusMessage: err.message })
    fastify.log.warn({ err: err?.message }, `[blur] ${fallback}`)
    return reply.code(503).send({ statusMessage: `${fallback} Try again shortly.` })
  }

  async function session(req: any, reply: any): Promise<{ userId: string; scene: any; meta: LightMeta } | null> {
    const userId = req.user.sub
    const params = parseWithSchema(reply, sessionParams, req.params)
    if (!params) return null
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) { reply.code(404).send({ statusMessage: 'Scene not found' }); return null }
    const meta = await readLightMeta(fastify.s3, scene.space_id, scene.id, params.sessionId, 'blur')
    if (!meta || meta.sceneId !== scene.id) { reply.code(404).send({ statusMessage: 'This blur session no longer exists. Start again.' }); return null }
    if (isLightExpired(meta)) { reply.code(410).send({ statusMessage: 'This blur session expired. Start again.' }); return null }
    if (meta.rawImageUrl !== scene.raw_image_url) {
      reply.code(409).send({ statusMessage: 'This photo changed since you started. Start again.' }); return null
    }
    return { userId, scene, meta }
  }

  async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const redis = fastify.redis
    if (!redis) return fn()
    const ok = await redis.set(key, '1', { NX: true, EX: 30 })
    if (!ok) throw Object.assign(new Error('Already saving this photo.'), { statusCode: 409 })
    try { return await fn() } finally { await redis.del(key).catch(() => {}) }
  }

  // 1. Start: a 4096 px copy for the screen, and wake the worker
  fastify.post('/scenes/:sceneId/blur', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    if (!retouchConfigured()) return reply.code(503).send({ statusMessage: 'Blur faces isn’t switched on yet.' })
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParams, (req as any).params)
    if (!params) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!scene.raw_image_url || scene.status !== 'ready') return reply.code(400).send({ statusMessage: 'This photo is still processing. Try again in a minute.' })
    wakeWorker()
    try {
      const { meta, sourceUrl } = await createLightSession({
        s3: fastify.s3, spaceId: scene.space_id, sceneId: scene.id, rawImageUrl: scene.raw_image_url, kind: 'blur',
      })
      return reply.send({ sessionId: meta.sessionId, sourceUrl, width: meta.width, height: meta.height })
    } catch (err: any) {
      return fail(reply, err, 'Couldn’t open this photo.')
    }
  })

  // 2. Find faces in the full-size photo (kept with the session, so a reload is instant)
  fastify.post('/scenes/:sceneId/blur/:sessionId/faces', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const ctx = await session(req, reply)
    if (!ctx) return
    const key = `${blurPrefix(ctx.meta)}/faces.json`
    try {
      const saved = await get(fastify.s3, key).then(b => JSON.parse(b.toString('utf8')) as { faces: Face[] }).catch(() => null)
      if (saved) return reply.send({ faces: saved.faces })
      const { faces, ms } = await callFaces(await download(ctx.meta.rawImageUrl), true)
      await put(fastify.s3, key, Buffer.from(JSON.stringify({ faces, ms })), 'application/json')
      return reply.send({ faces })
    } catch (err: any) {
      return fail(reply, err, 'Couldn’t look for faces this time.')
    }
  })

  // 3. Save into the 360° photo (worker job). Free.
  fastify.post('/scenes/:sceneId/blur/:sessionId/apply', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const ctx = await session(req, reply)
    if (!ctx) return
    const body = parseWithSchema(reply, areasBody, req.body)
    if (!body) return
    if (!fastify.uploadQueue) return reply.code(503).send({ statusMessage: 'Background processing is unavailable right now.' })
    const queue = fastify.uploadQueue
    const areas = normaliseAreas(body.areas)
    const variant = `blur-${ctx.meta.sessionId}-${areasId(areas)}`
    try {
      await withLock(`blur:lock:${ctx.meta.sessionId}`, async () => {
        if (await queue.getJob(variant)) return
        await queue.add('blur-apply', {
          sceneId: ctx.scene.id, spaceId: ctx.scene.space_id, sessionId: ctx.meta.sessionId, areas, variant,
        }, { jobId: variant, attempts: 3, backoff: { type: 'exponential', delay: 5000 } })
      })
      return reply.code(202).send({ variant })
    } catch (err: any) {
      return fail(reply, err, 'Couldn’t save the blur.')
    }
  })
}
