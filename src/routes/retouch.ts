import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { consumeAi, getAiUsage, AiLimitError } from '../utils/aiUsage.js'
import { get, mediaDomain, put } from '../utils/aiImageEdit.js'
import {
  RETOUCH, RetouchRefused, callErase, createSession, isExpired, mergeAlpha, normaliseMask,
  readMeta, retouchConfigured, sessionPrefix, stepUrl, wakeWorker, writeMeta,
} from '../utils/retouch.js'

// Retouch (erase objects) — see utils/retouch.ts for the flow.
// Counts as one photo edit per apply, from the plan's existing allowance.

const sphericalPoint = z.object({
  yaw:   z.number().min(-Math.PI - 0.01).max(Math.PI + 0.01),
  pitch: z.number().min(-Math.PI / 2).max(Math.PI / 2),
})
const sceneParams   = z.object({ sceneId: z.string().uuid() })
const sessionParams = z.object({ sceneId: z.string().uuid(), sessionId: z.string().uuid() })
const createBody    = z.object({ corners: z.array(sphericalPoint).length(4) })
// A 3072² 1-bit-ish PNG is well under 1 MB; base64 adds a third.
const eraseBody     = z.object({ mask: z.string().min(16).max(6_000_000) })

// Longer than a slow wake (75 s) plus the longest erase, so the lock never lapses mid-erase
const LOCK_TTL_S = Math.ceil((75_000 + RETOUCH.eraseTimeoutMs) / 1000) + 30

export default async function retouchRoutes(fastify: FastifyInstance) {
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
    fastify.log.warn({ err: err?.message }, `[retouch] ${fallback}`)
    return reply.code(503).send({ statusMessage: `${fallback} Try again shortly.` })
  }

  async function session(req: any, reply: any) {
    const userId = req.user.sub
    const params = parseWithSchema(reply, sessionParams, req.params)
    if (!params) return null
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) { reply.code(404).send({ statusMessage: 'Scene not found' }); return null }
    const meta = await readMeta(fastify.s3, scene.space_id, scene.id, params.sessionId)
    if (!meta || meta.sceneId !== scene.id) { reply.code(404).send({ statusMessage: 'This retouch session no longer exists. Start again.' }); return null }
    if (isExpired(meta)) { reply.code(410).send({ statusMessage: 'This retouch session expired. Start again.' }); return null }
    if (meta.rawImageUrl !== scene.raw_image_url) {
      reply.code(409).send({ statusMessage: 'This photo changed since you started. Start again so your edit lines up.' }); return null
    }
    return { userId, scene, meta }
  }

  async function withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const redis = fastify.redis
    if (!redis) return fn()
    const key = `retouch:lock:${sessionId}`
    const ok = await redis.set(key, '1', { NX: true, EX: LOCK_TTL_S })
    if (!ok) throw Object.assign(new Error('Still working on your last stroke.'), { statusCode: 409 })
    try { return await fn() } finally { await redis.del(key).catch(() => {}) }
  }

  const respond = (meta: any, imageUrl?: string) => ({
    sessionId: meta.sessionId,
    size:      meta.view.size,
    region:    meta.region,
    // Where the crop sits, so the editor can show the edit on the 360° view while it saves
    view:      { yaw: meta.view.yaw, pitch: meta.view.pitch, fovDeg: meta.view.fovDeg },
    step:      meta.steps.length,
    imageUrl:  imageUrl ?? stepUrl(mediaDomain(), meta),
  })

  // Is it set up, and may this person save edits this month?
  fastify.get('/retouch/status', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const usage = await getAiUsage(fastify, (req.user as any).sub)
    const { used, limit } = usage.imageEdits
    return reply.send({
      available: retouchConfigured(),
      allowance: { used, limit, planName: usage.planName },
    })
  })

  // 1. Start: cut the flat crop of the drawn box
  fastify.post('/scenes/:sceneId/retouch', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    if (!retouchConfigured()) return reply.code(503).send({ statusMessage: 'Retouch isn’t switched on yet.' })
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParams, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, createBody, req.body)
    if (!body) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!scene.raw_image_url || scene.status !== 'ready') return reply.code(400).send({ statusMessage: 'This photo is still processing. Try again in a minute.' })

    // Say no before they spend time brushing
    const usage = await getAiUsage(fastify, userId)
    const { used, limit } = usage.imageEdits
    if (limit !== null && used >= limit) return fail(reply, new AiLimitError('image_edits', limit, usage.planName), '')

    wakeWorker()   // boots in the background while they brush
    try {
      const { meta, imageUrl } = await createSession({
        s3: fastify.s3, spaceId: scene.space_id, sceneId: scene.id, rawImageUrl: scene.raw_image_url, corners: body.corners,
      })
      return reply.send(respond(meta, imageUrl))
    } catch (err: any) {
      if (/too (large|small)/i.test(err?.message ?? '')) return reply.code(400).send({ statusMessage: err.message })
      return fail(reply, err, 'Couldn’t open that part of the photo.')
    }
  })

  // 2. Erase one brush step
  fastify.post('/scenes/:sceneId/retouch/:sessionId/erase', {
    preHandler: [fastify.authenticate],
    bodyLimit: 8 * 1048576,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const ctx = await session(req, reply)
    if (!ctx) return
    const body = parseWithSchema(reply, eraseBody, req.body)
    if (!body) return
    const { meta } = ctx
    if (meta.steps.length >= RETOUCH.MAX_STEPS) return reply.code(400).send({ statusMessage: `That’s ${RETOUCH.MAX_STEPS} steps. Save this edit, then start a new one.` })

    try {
      return reply.send(await withLock(meta.sessionId, async () => {
        const fresh = (await readMeta(fastify.s3, meta.spaceId, meta.sceneId, meta.sessionId))!
        const prefix = sessionPrefix(fresh.spaceId, fresh.sceneId, fresh.sessionId)
        const last = fresh.steps.at(-1)
        const mask = await normaliseMask(body.mask, fresh.view.size)
        const [current, prevAlpha] = await Promise.all([
          get(fastify.s3, last === undefined ? `${prefix}/before.jpg` : `${prefix}/step-${last}.jpg`),
          last === undefined ? Promise.resolve(null) : get(fastify.s3, `${prefix}/alpha-${last}.png`),
        ])
        const out = await callErase(current, mask)
        const n = fresh.nextStep
        const alpha = await mergeAlpha(prevAlpha, out.alpha, fresh.view.size)
        const [imageUrl] = await Promise.all([
          put(fastify.s3, `${prefix}/step-${n}.jpg`, out.image, 'image/jpeg'),
          put(fastify.s3, `${prefix}/alpha-${n}.png`, alpha, 'image/png'),
        ])
        fresh.steps.push(n)
        fresh.nextStep = n + 1
        await writeMeta(fastify.s3, fresh)
        fastify.log.info({ sessionId: fresh.sessionId, step: n, ms: out.ms, stats: out.stats }, '[retouch] erase')
        return respond(fresh, imageUrl)
      }))
    } catch (err: any) {
      return fail(reply, err, 'Erase didn’t work this time.')
    }
  })

  // Undo the last step / start over (files stay in R2; only the stack changes)
  fastify.post('/scenes/:sceneId/retouch/:sessionId/undo', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const ctx = await session(req, reply)
    if (!ctx) return
    const all = (req.query as any)?.all === '1'
    try {
      return reply.send(await withLock(ctx.meta.sessionId, async () => {
        const fresh = (await readMeta(fastify.s3, ctx.meta.spaceId, ctx.meta.sceneId, ctx.meta.sessionId))!
        if (all) fresh.steps = []
        else fresh.steps.pop()
        await writeMeta(fastify.s3, fresh)
        return respond(fresh)
      }))
    } catch (err: any) {
      return fail(reply, err, 'Couldn’t undo.')
    }
  })

  // 3. Save into the 360° photo (worker job), counts one photo edit
  fastify.post('/scenes/:sceneId/retouch/:sessionId/apply', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const ctx = await session(req, reply)
    if (!ctx) return
    if (!ctx.meta.steps.length) return reply.code(400).send({ statusMessage: 'Erase something first.' })
    if (!fastify.uploadQueue) return reply.code(503).send({ statusMessage: 'Background processing is unavailable right now.' })

    const queue = fastify.uploadQueue
    const variant = `retouch-${ctx.meta.sessionId}`
    let refund: (() => Promise<void>) | null = null
    try {
      // Under the session lock, so a double click can't count twice or queue twice
      await withLock(ctx.meta.sessionId, async () => {
        if (await queue.getJob(variant)) return
        refund = await consumeAi(fastify, ctx.userId, 'image_edits')
        await queue.add('retouch-apply', {
          sceneId: ctx.scene.id, spaceId: ctx.scene.space_id, sessionId: ctx.meta.sessionId, userId: ctx.userId, variant,
        }, { jobId: variant, attempts: 3, backoff: { type: 'exponential', delay: 5000 } })
      })
      return reply.code(202).send({ variant, usage: await getAiUsage(fastify, ctx.userId) })
    } catch (err: any) {
      if (refund) await (refund as () => Promise<void>)().catch(() => {})
      return fail(reply, err, 'Couldn’t save the edit.')
    }
  })
}
