import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { consumeAi, getAiUsage, AiLimitError } from '../utils/aiUsage.js'
import { get } from '../utils/aiImageEdit.js'
import { RetouchRefused, retouchConfigured, wakeWorker } from '../utils/retouch.js'
import {
  LIGHT, callLight, createLightSession, isIdentity, isLightExpired, lightPrefix, paramsId, readLightMeta, roundParams,
  type LightMeta,
} from '../utils/light.js'

// Light (brighten dark photos, tone down glare) — see utils/light.ts for the flow.
// Runs on the retouch worker; counts as one photo edit per save, like Retouch.

const sceneParams   = z.object({ sceneId: z.string().uuid() })
const sessionParams = z.object({ sceneId: z.string().uuid(), sessionId: z.string().uuid() })
const settings = z.object({
  exposure:   z.number().finite().min(-1).max(1.5),
  shadows:    z.number().finite().min(0).max(1),
  highlights: z.number().finite().min(0).max(1),
})
const previewBody = z.union([z.object({ auto: z.literal(true) }), settings])

// A few recent preview sources stay in memory, so dragging a slider doesn't re-read R2 each time
const SOURCE_CACHE_MAX = 6
const sourceCache = new Map<string, Buffer>()

export default async function lightRoutes(fastify: FastifyInstance) {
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
    if (err instanceof AiLimitError) return reply.code(429).send({ statusMessage: err.message, code: 'ai_limit' })
    if (err instanceof RetouchRefused) return reply.code(422).send({ statusMessage: err.message })
    if (err?.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ statusMessage: err.message })
    if (err?.statusCode === 503) return reply.code(503).send({ statusMessage: err.message })
    fastify.log.warn({ err: err?.message }, `[light] ${fallback}`)
    return reply.code(503).send({ statusMessage: `${fallback} Try again shortly.` })
  }

  async function session(req: any, reply: any): Promise<{ userId: string; scene: any; meta: LightMeta } | null> {
    const userId = req.user.sub
    const params = parseWithSchema(reply, sessionParams, req.params)
    if (!params) return null
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) { reply.code(404).send({ statusMessage: 'Scene not found' }); return null }
    const meta = await readLightMeta(fastify.s3, scene.space_id, scene.id, params.sessionId)
    if (!meta || meta.sceneId !== scene.id) { reply.code(404).send({ statusMessage: 'This light session no longer exists. Start again.' }); return null }
    if (isLightExpired(meta)) { reply.code(410).send({ statusMessage: 'This light session expired. Start again.' }); return null }
    if (meta.rawImageUrl !== scene.raw_image_url) {
      reply.code(409).send({ statusMessage: 'This photo changed since you started. Start again.' }); return null
    }
    return { userId, scene, meta }
  }

  async function withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const redis = fastify.redis
    if (!redis) return fn()
    const key = `light:lock:${sessionId}`
    const ok = await redis.set(key, '1', { NX: true, EX: 30 })
    if (!ok) throw Object.assign(new Error('Already saving this photo.'), { statusCode: 409 })
    try { return await fn() } finally { await redis.del(key).catch(() => {}) }
  }

  async function source(meta: LightMeta): Promise<Buffer> {
    const hit = sourceCache.get(meta.sessionId)
    if (hit) return hit
    const buf = await get(fastify.s3, `${lightPrefix(meta.spaceId, meta.sceneId, meta.sessionId)}/source.jpg`)
    sourceCache.set(meta.sessionId, buf)
    while (sourceCache.size > SOURCE_CACHE_MAX) sourceCache.delete(sourceCache.keys().next().value!)
    return buf
  }

  // 1. Start: keep a 4096 px copy for previews, and wake the worker
  fastify.post('/scenes/:sceneId/light', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    if (!retouchConfigured()) return reply.code(503).send({ statusMessage: 'Light isn’t switched on yet.' })
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParams, (req as any).params)
    if (!params) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!scene.raw_image_url || scene.status !== 'ready') return reply.code(400).send({ statusMessage: 'This photo is still processing. Try again in a minute.' })

    const usage = await getAiUsage(fastify, userId)
    const { used, limit } = usage.imageEdits
    if (limit !== null && used >= limit) return fail(reply, new AiLimitError('image_edits', limit, usage.planName), '')

    wakeWorker()
    try {
      const { meta, sourceUrl } = await createLightSession({
        s3: fastify.s3, spaceId: scene.space_id, sceneId: scene.id, rawImageUrl: scene.raw_image_url,
      })
      return reply.send({ sessionId: meta.sessionId, sourceUrl, width: meta.width, height: meta.height })
    } catch (err: any) {
      return fail(reply, err, 'Couldn’t open this photo.')
    }
  })

  // 2. Preview one set of settings (or Auto). Nothing is stored.
  fastify.post('/scenes/:sceneId/light/:sessionId/preview', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 90, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const ctx = await session(req, reply)
    if (!ctx) return
    const body = parseWithSchema(reply, previewBody, req.body)
    if (!body) return
    try {
      const out = await callLight(await source(ctx.meta), 'auto' in body ? 'auto' : roundParams(body), {
        pano: true, outSide: LIGHT.PREVIEW_SIDE, timeoutMs: LIGHT.previewTimeoutMs,
      })
      return reply.send({ image: `data:image/jpeg;base64,${out.image.toString('base64')}`, params: out.params, ms: out.ms })
    } catch (err: any) {
      return fail(reply, err, 'The preview didn’t work this time.')
    }
  })

  // 3. Save into the 360° photo (worker job), counts one photo edit
  fastify.post('/scenes/:sceneId/light/:sessionId/apply', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const ctx = await session(req, reply)
    if (!ctx) return
    const body = parseWithSchema(reply, settings, req.body)
    if (!body) return
    const params = roundParams(body)
    if (isIdentity(params)) return reply.code(400).send({ statusMessage: 'Nothing to change yet. Move a slider or press Auto first.' })
    if (!fastify.uploadQueue) return reply.code(503).send({ statusMessage: 'Background processing is unavailable right now.' })

    const queue = fastify.uploadQueue
    const variant = `light-${ctx.meta.sessionId}-${paramsId(params)}`
    let refund: (() => Promise<void>) | null = null
    try {
      // Under the session lock, and keyed by the settings: a double click can't count or queue twice
      await withLock(ctx.meta.sessionId, async () => {
        if (await queue.getJob(variant)) return
        refund = await consumeAi(fastify, ctx.userId, 'image_edits')
        await queue.add('light-apply', {
          sceneId: ctx.scene.id, spaceId: ctx.scene.space_id, sessionId: ctx.meta.sessionId, userId: ctx.userId, params, variant,
        }, { jobId: variant, attempts: 3, backoff: { type: 'exponential', delay: 5000 } })
      })
      return reply.code(202).send({ variant, usage: await getAiUsage(fastify, ctx.userId) })
    } catch (err: any) {
      if (refund) await (refund as () => Promise<void>)().catch(() => {})
      return fail(reply, err, 'Couldn’t save the light change.')
    }
  })
}
