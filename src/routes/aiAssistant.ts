import { randomUUID } from 'node:crypto'
import { FastifyInstance } from 'fastify'
import sharp from 'sharp'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { generateGemini, parseGeminiJson, failureReason, type GeminiPart } from '../utils/gemini.js'
import { industryBrief } from '../utils/industry.js'
import { consumeAi, getAiUsage, AiLimitError } from '../utils/aiUsage.js'
import {
  appliedEdits, finishGroupEdit, groupPartDone, matchReferences, previewEdit, previewGroupPart, readPlan,
  renderAreaCheck, renderRegionPreview, startGroupEdit, type EditReference,
} from '../utils/aiImageEdit.js'
import { planArea, scaleArea } from '../utils/aiEditArea.js'
import { decodeEquirect, renderPanoViews, rgbToJpeg, yawPitchToViewPoint, VIEW_YAWS_DEG } from '../utils/panoViews.js'
import { clean, toProposals, MAX_ACTIONS, type Ctx } from '../utils/aiProposals.js'
import { checkUserQuota } from '../utils/quotas.js'
import {
  PANORAMA_QUALITY_LOOKS,
  PANORAMA_QUALITY_VERSION,
  type PanoramaQualityLook,
} from '../utils/panoramaQuality.js'
import {
  claimPanoramaQuality,
  panoramaQualityActiveKey,
  panoramaQualityStatusKey,
  readPanoramaQualityStatus,
  releasePanoramaQuality,
  writePanoramaQualityStatus,
} from '../utils/panoramaQualityJob.js'

// AI assistant: the owner types what they want — for the whole tour, the scene
// they're looking at, or an area they drew on the photo — and gets back a list
// of proposed edits to review (hotspots, scene settings, listing text, photo
// edits). Nothing is written here: the editor applies the ticked proposals
// through the normal endpoints, exactly like auto-link.
//
// Billing: every assistant prompt counts against plans.ai_prompts_per_month;
// photo edits (paid image model) against ai_image_edits_per_month and only run
// when the owner presses "Preview edit" on a proposal.

const MAX_SCENES   = 20
const TOUR_IMAGE_W = 768
const MAX_QUALITY_SCENES = 60

const sphericalPoint = z.object({ yaw: z.number().min(-Math.PI - 0.01).max(Math.PI + 0.01), pitch: z.number().min(-Math.PI / 2).max(Math.PI / 2) })
const regionSchema   = z.object({ corners: z.array(sphericalPoint).length(4) })

const assistantBodySchema = z.object({
  prompt:  z.string().trim().min(2).max(1000),
  scope:   z.enum(['tour', 'scene', 'region']),
  sceneId: z.string().uuid().optional(),
  region:  regionSchema.optional(),
}).refine(b => b.scope === 'tour' || !!b.sceneId, { message: 'sceneId is required for scene and area prompts' })
  .refine(b => b.scope !== 'region' || !!b.region, { message: 'region is required for area prompts' })

// Same limit as the editor's text box, so anything the owner can type is accepted
const MAX_INSTRUCTION = 1000

const imageEditBodySchema = z.object({
  instruction:  z.string().trim().min(3).max(MAX_INSTRUCTION),
  corners:      z.array(sphericalPoint).length(4),
  // Another scene of the same tour whose applied edits this one must match
  matchSceneId: z.string().uuid().optional(),
  // 'latlong' = drawn on the flat whole-photo picture (see aiEditArea.ts)
  shape:        z.enum(['view', 'latlong']).optional(),
})
const qualityBodySchema = z.object({
  look: z.enum(PANORAMA_QUALITY_LOOKS as [PanoramaQualityLook, ...PanoramaQualityLook[]]),
})
const qualityVariantSchema = z.string().max(120).regex(/^quality-v\d+-(balanced|bright|original)-[0-9a-f-]{36}$/)
const qualityStatusParamsSchema = z.object({ sceneId: z.string().uuid(), variant: qualityVariantSchema })
const qualityBatchStatusSchema = z.object({
  jobs: z.array(z.object({ sceneId: z.string().uuid(), variant: qualityVariantSchema })).min(1).max(MAX_QUALITY_SCENES),
})

const areaCheckBodySchema = z.object({
  corners: z.array(sphericalPoint).length(4),
  shape:   z.enum(['view', 'latlong']).optional(),
  // Bigger / Smaller: grow or shrink the area about its centre first
  scale:   z.number().min(0.5).max(2).optional(),
})

const partParamsSchema = z.object({ sceneId: z.string().uuid(), editId: z.string().uuid(), index: z.coerce.number().int().min(0).max(20) })

const spaceParamsSchema = z.object({ spaceId: z.string().uuid() })
const sceneParamsSchema = z.object({ sceneId: z.string().uuid() })
const editParamsSchema  = z.object({ sceneId: z.string().uuid(), editId: z.string().uuid() })


// ── Prompt ───────────────────────────────────────────────────────────────────
const SYSTEM = `You are the AI editor inside Viewora, a 360° virtual tour builder used by many industries
(homes, hotels, restaurants, schools, offices, shops, car dealerships, land, gyms, churches, clinics…).
The owner tells you what they want; you turn it into precise edits they can review and apply.

WHAT YOU CAN PROPOSE (actions):
• create_hotspot — kind "info" (label + description), "scene_link" (navigation arrow to another scene; needs target),
  "url" / "youtube" / "video" (ONLY with a URL the owner literally typed in their message — never invent links).
• update_hotspot — change label, description, position, size, category/icon, label colour of an existing hotspot.
• delete_hotspot — remove an existing hotspot.
• update_scene — rename a scene, set its category (group), set the direction it opens facing (start_view).
• update_listing — rewrite the public listing description (max 2000 chars) and/or title (max 120 chars).
• edit_image — change the PHOTO itself: remove an object, person, clutter, a car, the tripod; add an object
  (furniture, plant, books, décor). Only in scene or area mode, and only if photo_edits_available is true.

POSITIONS ("at"):
• Scene/area mode: {"view":<1-${VIEW_YAWS_DEG.length}>,"box_2d":[ymin,xmin,ymax,xmax]} — box 0-1000 in that view; the hotspot goes at the box centre.
  For edit_image the box is the area to change — make it hug the object with a little margin.
• Area mode: "area" = the centre of the owner's red-outlined area; {"area_box":[ymin,xmin,ymax,xmax]} = a box inside the AREA image.
• Tour mode: {"point":[y,x]} on that scene's panorama image, 0-1000 (x: full 360°, left and right edges meet; y: top to bottom).

RULES:
1. Do what the owner asked — nothing more. A vague request ("make this better") gets a focused, sensible set.
2. Be precise: positions must sit exactly on the object/doorway. If you can't find what they mean, say so in reply and propose nothing for it.
3. Honesty: never hide or invent permanent features or condition — no removing cracks, damp, stains, damage,
   power lines, neighbouring buildings or bad views; no adding windows, rooms or views that aren't there; no fake facts
   in text. Removing temporary things (people, clutter, cars, bins, the tripod) and adding staging décor is fine —
   when you add objects, remind the owner in reply to mention the photo is virtually staged.
   If asked for a dishonest edit, decline politely in reply and explain why.
4. Labels: 2-4 words, Title Case. Descriptions: 1-2 natural sentences, max 25 words, written for this tour's viewers
   (see <industry>), no hype words (stunning, luxurious, boasts, nestled).
5. Every action has a short "why" (max 15 words) the owner will read.
6. edit_image "instruction": a precise visual instruction for an image model, e.g. "Remove the blue plastic bin and
   fill in the tiled floor and wall behind it naturally." or "Place a neat stack of three hardcover books on the table".
7. Max ${MAX_ACTIONS} actions. Refer to scenes and hotspots ONLY by their ids (S1, H3…).

OUTPUT — only valid compact JSON:
{"reply":"<friendly 1-3 sentence answer to the owner>","actions":[
 {"type":"create_hotspot","scene":"S1","kind":"info","at":<at>,"label":"","description":"","category":"feature|view|highlight","size":"small|medium|large","target":"S2","url":"","label_color":"#RRGGBB","why":""},
 {"type":"update_hotspot","hotspot":"H3","label":"","description":"","at":<at>,"category":"","size":"","label_color":"","why":""},
 {"type":"delete_hotspot","hotspot":"H2","why":""},
 {"type":"update_scene","scene":"S1","name":"","group":"","start_view":<at>,"why":""},
 {"type":"update_listing","description":"","title":"","why":""},
 {"type":"edit_image","scene":"S1","at":<at>,"instruction":"","why":""}]}
Omit optional fields you don't change.`

async function fetchJpegB64(url: string, width: number): Promise<string | null> {
  try {
    const res = await fetch(url)
    if (!res.ok) return null
    const buf = await sharp(Buffer.from(await res.arrayBuffer())).resize(width, width / 2, { fit: 'fill' }).jpeg({ quality: 80 }).toBuffer()
    return buf.toString('base64')
  } catch {
    return null
  }
}

function sendAiError(reply: any, err: any) {
  if (err instanceof AiLimitError) return reply.code(429).send({ statusMessage: err.message, code: 'ai_limit', kind: err.kind })
  if (err?.statusCode === 409) return reply.code(409).send({ statusMessage: err.message })
  if (/too (large|small)/i.test(err?.message ?? '')) return reply.code(400).send({ statusMessage: err.message })
  return null
}

// The area check is run again on every Bigger / Smaller click; keep the last
// few panoramas for a couple of minutes so each click doesn't re-download one.
const PANO_CACHE_MS = 2 * 60_000
const panoCache = new Map<string, { at: number; buf: Promise<Buffer> }>()
function cachedPanorama(url: string): Promise<Buffer> {
  const now = Date.now()
  for (const [k, v] of panoCache) if (now - v.at > PANO_CACHE_MS) panoCache.delete(k)
  const hit = panoCache.get(url)
  if (hit) return hit.buf
  const buf = fetch(url).then(async r => {
    if (!r.ok) throw new Error(`Panorama download failed (${r.status})`)
    return Buffer.from(await r.arrayBuffer())
  })
  buf.catch(() => panoCache.delete(url))
  panoCache.set(url, { at: now, buf })
  while (panoCache.size > 3) panoCache.delete(panoCache.keys().next().value!)
  return buf
}

// ── Routes ───────────────────────────────────────────────────────────────────
export default async function aiAssistantRoutes(fastify: FastifyInstance) {
  async function ownedScene(sceneId: string, userId: string) {
    const { data } = await fastify.supabase
      .from('scenes')
      .select('id, space_id, name, raw_image_url, original_raw_image_url, thumbnail_url, status, properties!inner(user_id, property_type)')
      .eq('id', sceneId)
      .eq('properties.user_id', userId)
      .single()
    return data as any
  }

  async function queueQualityScene(scene: any, userId: string, look: PanoramaQualityLook) {
    if (!fastify.uploadQueue || !fastify.redis) throw new Error('quality_unavailable')
    const redis = fastify.redis
    const variant = `quality-v${PANORAMA_QUALITY_VERSION}-${look}-${randomUUID()}`
    if (!await claimPanoramaQuality(redis, scene.id, variant)) {
      const activeVariant = await redis.get(panoramaQualityActiveKey(scene.id))
      if (activeVariant) {
        const active = await readPanoramaQualityStatus(redis, scene.id, activeVariant)
        if (active) return { sceneId: scene.id, variant: activeVariant, look: active.look, alreadyRunning: true }
      }
      throw new Error('quality_busy')
    }

    try {
      await writePanoramaQualityStatus(redis, scene.id, variant, {
        look,
        stage: 'queued',
        progress: 0,
        beforeUrl: scene.thumbnail_url ?? null,
        message: 'Enhancement queued…',
      })
      await fastify.uploadQueue.add('tile-scene', {
        sceneId: scene.id,
        rawImageUrl: scene.raw_image_url,
        spaceId: scene.space_id,
        userId,
        variant,
        qualityLook: look,
      }, {
        jobId: `panorama-quality-${scene.id}-${variant}`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      })
    } catch (err) {
      await Promise.all([
        releasePanoramaQuality(redis, scene.id, variant),
        redis.del(panoramaQualityStatusKey(scene.id, variant)),
      ]).catch(() => {})
      throw err
    }
    return { sceneId: scene.id, variant, look, alreadyRunning: false }
  }

  /**
   * Matching another scene: its applied edits become references for the image
   * model. Sends the error and returns null when the pick isn't usable.
   */
  async function loadReferences(reply: any, userId: string, scene: any, matchSceneId?: string): Promise<{ references: EditReference[] } | null> {
    if (!matchSceneId) return { references: [] }
    if (matchSceneId === scene.id) { reply.code(400).send({ statusMessage: 'Pick a different scene to match — this is the scene you are editing.' }); return null }
    const match = await ownedScene(matchSceneId, userId)
    if (!match || match.space_id !== scene.space_id) { reply.code(404).send({ statusMessage: 'The scene to match was not found in this tour.' }); return null }
    let references: EditReference[]
    try {
      references = await matchReferences(fastify.s3, match.space_id, match.id, match.raw_image_url)
    } catch (err: any) {
      fastify.log.warn({ err: err.message, sceneId: match.id }, '[ai-image-edit] match references failed')
      reply.code(503).send({ statusMessage: 'Could not load the edits to match — try again shortly. This edit wasn’t counted.' })
      return null
    }
    if (!references.length) { reply.code(400).send({ statusMessage: `“${match.name || 'That scene'}” has no applied AI edits to match yet. Apply an edit there first.` }); return null }
    return { references }
  }

  // Monthly allowance + what's used, for the editor's usage meter
  fastify.get('/ai/usage', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    return reply.send(await getAiUsage(fastify, (req.user as any).sub))
  })

  // ── Deterministic panorama finish: no generative model and no AI credits ──
  fastify.post('/scenes/:sceneId/ai/quality', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 8, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, qualityBodySchema, req.body)
    if (!body) return

    const quota = await checkUserQuota(fastify, userId)
    if (!quota.canWrite) return reply.code(403).send({ statusMessage: 'Your plan does not allow changes right now. Please renew to continue.' })
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!scene.raw_image_url || scene.status !== 'ready') return reply.code(400).send({ statusMessage: 'This scene is still processing. Try again when it is ready.' })
    if (!fastify.uploadQueue || !fastify.redis) return reply.code(503).send({ statusMessage: 'Photo finishing is unavailable right now.' })

    try {
      return reply.code(202).send(await queueQualityScene(scene, userId, body.look))
    } catch (err: any) {
      if (err?.message === 'quality_busy') return reply.code(409).send({ statusMessage: 'This scene already has an enhancement in progress. Try again shortly.' })
      fastify.log.error({ err, sceneId: scene.id }, 'Could not queue panorama enhancement')
      return reply.code(503).send({ statusMessage: 'Could not start the enhancement. Your panorama was not changed.' })
    }
  })

  fastify.get('/scenes/:sceneId/ai/quality/:variant', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const params = parseWithSchema(reply, qualityStatusParamsSchema, (req as any).params)
    if (!params) return
    const scene = await ownedScene(params.sceneId, (req.user as any).sub)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found.' })
    if (!fastify.redis) return reply.code(503).send({ statusMessage: 'Enhancement status is unavailable right now.' })
    const status = await readPanoramaQualityStatus(fastify.redis, params.sceneId, params.variant)
    if (!status) return reply.code(404).send({ statusMessage: 'Enhancement status expired or was not found.' })
    return reply.send(status)
  })

  fastify.post('/spaces/:spaceId/ai/quality', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, qualityBodySchema, req.body)
    if (!body) return

    const quota = await checkUserQuota(fastify, userId)
    if (!quota.canWrite) return reply.code(403).send({ statusMessage: 'Your plan does not allow changes right now. Please renew to continue.' })
    const { data: space } = await fastify.supabase.from('properties').select('id').eq('id', params.spaceId).eq('user_id', userId).maybeSingle()
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found.' })
    if (!fastify.uploadQueue || !fastify.redis) return reply.code(503).send({ statusMessage: 'Photo finishing is unavailable right now.' })

    const { data: scenes, error: scenesError } = await fastify.supabase
      .from('scenes')
      .select('id, space_id, raw_image_url, thumbnail_url')
      .eq('space_id', params.spaceId)
      .eq('status', 'ready')
      .not('raw_image_url', 'is', null)
      .order('order_index', { ascending: true })
      .limit(MAX_QUALITY_SCENES + 1)
    if (scenesError) return reply.code(500).send({ statusMessage: 'Could not load the tour scenes.' })
    if (!scenes?.length) return reply.code(400).send({ statusMessage: 'This tour has no ready scenes to finish.' })
    if (scenes.length > MAX_QUALITY_SCENES) {
      return reply.code(400).send({ statusMessage: `A whole-tour finish supports up to ${MAX_QUALITY_SCENES} scenes at once. Finish smaller groups scene by scene.` })
    }

    const queued = await Promise.allSettled(scenes.map(scene => queueQualityScene(scene, userId, body.look)))
    const jobs = queued.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    const failedToQueue = queued.length - jobs.length
    if (!jobs.length) return reply.code(503).send({ statusMessage: 'Could not start the tour enhancement. No panoramas were changed.' })
    return reply.code(202).send({
      queued: jobs.filter(job => !job.alreadyRunning).length,
      skipped: jobs.filter(job => job.alreadyRunning).length,
      failedToQueue,
      jobs,
      look: body.look,
    })
  })

  fastify.post('/spaces/:spaceId/ai/quality/status', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, qualityBatchStatusSchema, req.body)
    if (!body) return
    const { data: space } = await fastify.supabase.from('properties').select('id').eq('id', params.spaceId).eq('user_id', userId).maybeSingle()
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found.' })
    if (!fastify.redis) return reply.code(503).send({ statusMessage: 'Enhancement status is unavailable right now.' })
    const { data: ownedScenes } = await fastify.supabase.from('scenes').select('id').eq('space_id', params.spaceId).in('id', body.jobs.map(job => job.sceneId))
    const owned = new Set((ownedScenes ?? []).map(scene => scene.id))
    if (owned.size !== new Set(body.jobs.map(job => job.sceneId)).size) return reply.code(400).send({ statusMessage: 'One or more scenes do not belong to this tour.' })
    const statuses = await Promise.all(body.jobs.map(job => readPanoramaQualityStatus(fastify.redis!, job.sceneId, job.variant)))
    return reply.send({ statuses: statuses.filter(Boolean) })
  })

  fastify.post('/spaces/:spaceId/ai/assistant', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, assistantBodySchema, req.body)
    if (!body) return

    const apiKey = process.env.GEMINI_API_KEY
    if (!apiKey) return reply.code(503).send({ statusMessage: 'AI assistant requires GEMINI_API_KEY to be configured on the server.' })

    const { data: space } = await fastify.supabase
      .from('properties')
      .select('id, title, property_type, location_text, description')
      .eq('id', params.spaceId)
      .eq('user_id', userId)
      .single()
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found.' })

    const { data: firstScenes } = await fastify.supabase
      .from('scenes')
      .select('id, name, group_name, thumbnail_url, initial_yaw, initial_pitch')
      .eq('space_id', params.spaceId)
      .eq('status', 'ready')
      .order('order_index', { ascending: true })
      .limit(MAX_SCENES)
    let scenes = firstScenes ?? []

    // Scene and area prompts work on one scene. The list above stops at
    // MAX_SCENES, so a scene further down a big tour must be fetched on its own;
    // otherwise it looks "not ready" when it is fine.
    let focus = body.sceneId ? scenes.find(s => s.id === body.sceneId) ?? null : null
    if (body.scope !== 'tour' && body.sceneId && !focus) {
      const { data: own } = await fastify.supabase
        .from('scenes')
        .select('id, name, group_name, thumbnail_url, initial_yaw, initial_pitch, status')
        .eq('id', body.sceneId)
        .eq('space_id', params.spaceId)
        .maybeSingle()
      if (!own) return reply.code(404).send({ statusMessage: "That scene isn't in this tour any more. Reload the editor and try again." })
      if (own.status !== 'ready') return reply.code(400).send({ statusMessage: 'That scene is still being processed. Try again when it has finished.' })
      const { status: _status, ...row } = own as any
      focus = row
      scenes = [...scenes.slice(0, MAX_SCENES - 1), row]
    }
    if (!scenes.length) return reply.code(400).send({ statusMessage: 'Add at least one ready 360° scene first.' })
    if (body.scope !== 'tour' && !focus?.thumbnail_url) {
      return reply.code(400).send({ statusMessage: "That scene has no preview picture yet, so the AI can't see it. Re-process the scene, then try again." })
    }

    const { data: hotspots } = await fastify.supabase
      .from('hotspots')
      .select('id, scene_id, type, label, yaw, pitch, target_scene_id, content')
      .in('scene_id', scenes.map(s => s.id))

    let refund: () => Promise<void>
    let usage: Awaited<ReturnType<typeof getAiUsage>>
    try {
      usage  = await getAiUsage(fastify, userId)
      refund = await consumeAi(fastify, userId, 'prompts')
    } catch (err: any) {
      return sendAiError(reply, err) ?? reply.code(500).send({ statusMessage: 'Could not check your AI allowance.' })
    }
    const canEditImages = usage.imageEdits.limit === null || usage.imageEdits.limit > usage.imageEdits.used

    try {
      // ── References the model uses instead of UUIDs ────────────────────────
      const sceneRef   = new Map<string, any>()
      const hotspotRef = new Map<string, any>()
      const sceneKey   = new Map<string, string>()
      scenes.forEach((s, i) => { sceneRef.set(`S${i + 1}`, s); sceneKey.set(s.id, `S${i + 1}`) })
      ;(hotspots ?? []).forEach((h, i) => hotspotRef.set(`H${i + 1}`, h))
      const hKey = new Map([...hotspotRef.entries()].map(([k, h]) => [h.id, k]))

      const ctx: Ctx = { scope: body.scope, focusId: focus?.id ?? null, sceneRef, hotspotRef, prompt: body.prompt }

      // ── Inventory ─────────────────────────────────────────────────────────
      const where = (h: any, sceneId: string) => {
        const yaw = Number(h.yaw || 0), pitch = Number(h.pitch || 0)
        if (body.scope !== 'tour' && sceneId === focus?.id) {
          const p = yawPitchToViewPoint(yaw, pitch)
          return p ? `view ${p.view + 1} x:${p.x} y:${p.y}` : 'outside views'
        }
        return `point [${Math.round((0.5 - pitch / Math.PI) * 1000)},${Math.round((yaw / (2 * Math.PI) + 0.5) * 1000)}]`
      }
      const inv: string[] = ['<tour_inventory>']
      inv.push(`Listing title: "${space.title || ''}"${space.location_text ? ` | location: ${space.location_text}` : ''}`)
      inv.push(`Listing description: ${space.description ? `"${space.description.slice(0, 1200)}"` : '(none yet)'}`)
      for (const s of scenes) {
        inv.push(`${sceneKey.get(s.id)} "${s.name || 'Untitled'}"${s.group_name ? ` [category: ${s.group_name}]` : ''}${s.id === focus?.id ? '  ← CURRENT SCENE' : ''}`)
        for (const h of (hotspots ?? []).filter(x => x.scene_id === s.id)) {
          const target = h.target_scene_id ? ` → ${sceneKey.get(h.target_scene_id) ?? '?'}` : ''
          const text = h.content?.text ? ` "${String(h.content.text).slice(0, 80)}"` : ''
          inv.push(`   ${hKey.get(h.id)} ${h.type}${target} "${h.label || ''}"${text} at ${where(h, s.id)}`)
        }
      }
      inv.push('</tour_inventory>')

      const modeLine = body.scope === 'tour'
        ? 'MODE: tour — the owner\'s request is about the whole tour. Each scene\'s panorama is attached. Use {"point":[y,x]} positions. Photo edits are not possible in this mode (tell the owner to open the scene).'
        : body.scope === 'scene'
          ? `MODE: scene — the request is about ${sceneKey.get(focus!.id)} "${focus!.name}". Its 6 views are attached. Use view/box positions for this scene.`
          : `MODE: area — the owner drew a red box on ${sceneKey.get(focus!.id)} "${focus!.name}". The AREA image shows it with surroundings; the 6 views show the whole scene. "this", "here", "it" mean the outlined area.`

      const parts: GeminiPart[] = [
        { text: industryBrief(space.property_type, space.title) },
        { text: inv.join('\n') },
        { text: `${modeLine}\nphoto_edits_available: ${canEditImages}${canEditImages ? '' : ` (plan "${usage.planName}" has no photo edits left — explain that photo editing needs a plan upgrade or next month)`}` },
      ]

      if (body.scope === 'tour') {
        const imgs = await Promise.all(scenes.map(s => s.thumbnail_url ? fetchJpegB64(s.thumbnail_url, TOUR_IMAGE_W) : Promise.resolve(null)))
        scenes.forEach((s, i) => {
          if (!imgs[i]) return
          parts.push({ text: `${sceneKey.get(s.id)} panorama:` })
          parts.push({ inline_data: { mime_type: 'image/jpeg', data: imgs[i]! } })
        })
      } else {
        const views = await renderPanoViews(focus!.thumbnail_url)
        for (const v of views) {
          parts.push({ text: `View ${v.index + 1}:` })
          parts.push({ inline_data: { mime_type: 'image/jpeg', data: v.jpegB64 } })
        }
        if (body.scope === 'region') {
          const res = await fetch(focus!.thumbnail_url)
          const src = await decodeEquirect(Buffer.from(await res.arrayBuffer()))
          const area = renderRegionPreview(src, body.region!.corners)
          ctx.areaView = { view: area.view, mask: area.mask }
          ctx.region   = body.region!.corners
          parts.push({ text: 'AREA (owner\'s selection outlined in red):' })
          parts.push({ inline_data: { mime_type: 'image/jpeg', data: (await rgbToJpeg(area.rgb, area.view.size)).toString('base64') } })
        }
      }

      parts.push({ text: `OWNER'S REQUEST:\n${body.prompt}` })

      const text   = await generateGemini({ apiKey, systemText: SYSTEM, parts, json: true })
      const parsed = parseGeminiJson(text)
      const proposals = toProposals(Array.isArray(parsed.actions) ? parsed.actions : [], ctx, canEditImages)

      return reply.send({
        reply:     clean(parsed.reply, 600) || (proposals.length ? 'Here’s what I suggest.' : 'I couldn’t find anything to change for that request.'),
        proposals,
        usage:     await getAiUsage(fastify, userId),
      })
    } catch (err: any) {
      await refund().catch(() => {})
      fastify.log.warn({ err: err.message, spaceId: params.spaceId }, '[ai-assistant] failed')
      return sendAiError(reply, err) ?? reply.code(503).send({ reason: failureReason(err), statusMessage: 'The AI assistant couldn’t answer right now — try again shortly. This request wasn’t counted.' })
    }
  })

  // ── Photo edit: preview (billed) ──────────────────────────────────────────
  fastify.post('/scenes/:sceneId/ai/image-edit', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    // A plain message the editor can show, instead of "Request validation failed"
    const typed = String((req.body as any)?.instruction ?? '').trim()
    if (typed.length > MAX_INSTRUCTION) {
      return reply.code(400).send({ statusMessage: `The instruction is too long (${typed.length} characters). Keep it under ${MAX_INSTRUCTION}.` })
    }
    const body = parseWithSchema(reply, imageEditBodySchema, req.body)
    if (!body) return

    const apiKey = process.env.GEMINI_API_KEY
    if (!apiKey) return reply.code(503).send({ statusMessage: 'Photo editing requires GEMINI_API_KEY to be configured on the server.' })

    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!scene.raw_image_url || scene.status !== 'ready') return reply.code(400).send({ statusMessage: 'This photo is still processing — try again in a minute.' })

    // Checked before billing, so a bad pick costs nothing
    const refs = await loadReferences(reply, userId, scene, body.matchSceneId)
    if (!refs) return
    const references = refs.references

    // A large area is edited in overlapping parts, one request per part
    const plan = planArea(body.corners, body.shape)
    if (plan.tooLarge) return reply.code(400).send({ statusMessage: 'This area is too large to edit in one go, even in parts. Make it smaller or split it into two edits.' })
    if (plan.parts.length > 1) {
      try {
        const usage = await getAiUsage(fastify, userId)
        const left = usage.imageEdits.limit === null ? Infinity : usage.imageEdits.limit - usage.imageEdits.used
        if (left < plan.parts.length) {
          return reply.code(429).send({ code: 'ai_limit', kind: 'image_edits', statusMessage: `This area needs ${plan.parts.length} photo edits (it is done in ${plan.parts.length} parts) and you have ${Math.max(0, left)} left this month. Make the area smaller.` })
        }
        const group = await startGroupEdit({
          s3: fastify.s3, spaceId: scene.space_id, sceneId: scene.id, rawImageUrl: scene.raw_image_url,
          corners: body.corners, shape: body.shape, plan, instruction: body.instruction, matchSceneId: body.matchSceneId,
        })
        return reply.send({ group })
      } catch (err: any) {
        fastify.log.warn({ err: err.message, sceneId: scene.id }, '[ai-image-edit] group start failed')
        return reply.code(503).send({ statusMessage: 'Could not start the edit — try again shortly. Nothing was counted.' })
      }
    }

    let refund: () => Promise<void>
    try {
      refund = await consumeAi(fastify, userId, 'image_edits')
    } catch (err: any) {
      return sendAiError(reply, err) ?? reply.code(500).send({ statusMessage: 'Could not check your AI allowance.' })
    }

    try {
      const result = await previewEdit({
        s3: fastify.s3, apiKey,
        spaceId: scene.space_id, sceneId: scene.id, spaceType: scene.properties?.property_type ?? null,
        rawImageUrl: scene.raw_image_url, corners: body.corners, shape: body.shape, instruction: body.instruction,
        references, matchSceneId: body.matchSceneId,
      })
      return reply.send({ ...result, usage: await getAiUsage(fastify, userId) })
    } catch (err: any) {
      await refund().catch(() => {})
      fastify.log.warn({ err: err.message, sceneId: scene.id }, '[ai-image-edit] preview failed')
      if (/declined/i.test(err.message)) return reply.code(422).send({ statusMessage: 'The image model couldn’t make that edit — try describing it differently. This edit wasn’t counted.' })
      return sendAiError(reply, err) ?? reply.code(503).send({ reason: failureReason(err), statusMessage: 'Photo edit failed — try again shortly. This edit wasn’t counted.' })
    }
  })

  // ── Photo edit, large area: one part (billed as one photo edit) ───────────
  fastify.post('/scenes/:sceneId/ai/image-edit/:editId/part/:index', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, partParamsSchema, (req as any).params)
    if (!params) return
    const apiKey = process.env.GEMINI_API_KEY
    if (!apiKey) return reply.code(503).send({ statusMessage: 'Photo editing requires GEMINI_API_KEY to be configured on the server.' })
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })

    let plan
    try { plan = await readPlan(fastify.s3, scene.space_id, scene.id, params.editId) } catch { return reply.code(404).send({ statusMessage: 'That edit was not found — start it again.' }) }
    if (params.index >= plan.parts.length) return reply.code(400).send({ statusMessage: 'No such part.' })
    if (plan.rawImageUrl !== scene.raw_image_url) return reply.code(409).send({ statusMessage: 'This photo has changed since the edit started — start it again.' })
    const n = plan.parts.length
    // A retry of a part that already finished costs nothing
    if (await groupPartDone(fastify.s3, scene.space_id, scene.id, plan.editId, params.index)) {
      return reply.send({ done: params.index + 1, parts: n, usage: await getAiUsage(fastify, userId) })
    }
    if (params.index > 0 && !(await groupPartDone(fastify.s3, scene.space_id, scene.id, plan.editId, params.index - 1))) {
      return reply.code(409).send({ statusMessage: 'The parts must be edited in order.' })
    }

    const refs = await loadReferences(reply, userId, scene, plan.matchSceneId)
    if (!refs) return

    let refund: () => Promise<void>
    try {
      refund = await consumeAi(fastify, userId, 'image_edits')
    } catch (err: any) {
      return sendAiError(reply, err) ?? reply.code(500).send({ statusMessage: 'Could not check your AI allowance.' })
    }
    try {
      await previewGroupPart({
        s3: fastify.s3, apiKey, spaceId: scene.space_id, sceneId: scene.id,
        spaceType: scene.properties?.property_type ?? null, plan, index: params.index, references: refs.references,
      })
      return reply.send({ done: params.index + 1, parts: n, usage: await getAiUsage(fastify, userId) })
    } catch (err: any) {
      await refund().catch(() => {})
      fastify.log.warn({ err: err.message, sceneId: scene.id, part: params.index }, '[ai-image-edit] part failed')
      if (/declined/i.test(err.message)) return reply.code(422).send({ statusMessage: `The image model couldn’t make part ${params.index + 1} of ${n} — try describing it differently. This part wasn’t counted.` })
      return sendAiError(reply, err) ?? reply.code(503).send({ reason: failureReason(err), statusMessage: `Part ${params.index + 1} of ${n} failed — press Continue to retry it. This part wasn’t counted.` })
    }
  })

  // ── Photo edit, large area: every part done → before/after to approve ─────
  fastify.post('/scenes/:sceneId/ai/image-edit/:editId/finish', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, editParamsSchema, (req as any).params)
    if (!params) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    let plan
    try { plan = await readPlan(fastify.s3, scene.space_id, scene.id, params.editId) } catch { return reply.code(404).send({ statusMessage: 'That edit was not found — start it again.' }) }
    const done = await Promise.all(plan.parts.map((_, i) => groupPartDone(fastify.s3, scene.space_id, scene.id, plan.editId, i)))
    if (done.some(d => !d)) return reply.code(409).send({ statusMessage: 'Some parts are not done yet — press Continue.' })
    try {
      return reply.send({ ...(await finishGroupEdit({ s3: fastify.s3, spaceId: scene.space_id, sceneId: scene.id, plan })), usage: await getAiUsage(fastify, userId) })
    } catch (err: any) {
      fastify.log.warn({ err: err.message, sceneId: scene.id }, '[ai-image-edit] finish failed')
      return reply.code(503).send({ statusMessage: 'Could not put the parts together — press Continue to try again. Nothing more is counted.' })
    }
  })

  // ── Area check (free, no AI): the area outlined, and how it will be edited ─
  // Lets the owner confirm, grow or shrink an area before spending a photo edit.
  fastify.post('/scenes/:sceneId/ai/area-check', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, areaCheckBodySchema, req.body)
    if (!body) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!scene.raw_image_url) return reply.code(400).send({ statusMessage: 'This photo is still processing.' })
    const corners = body.scale ? scaleArea(body.corners, body.scale, body.shape) : body.corners
    try {
      const { jpeg, plan } = await renderAreaCheck(await cachedPanorama(scene.raw_image_url), corners, body.shape)
      return reply.send({
        corners, parts: plan.parts.length, tooLarge: plan.tooLarge,
        widthDeg: Math.round(plan.widthDeg), heightDeg: Math.round(plan.heightDeg),
        previewUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
      })
    } catch (err: any) {
      fastify.log.warn({ err: err.message, sceneId: scene.id }, '[ai-image-edit] area check failed')
      return reply.code(503).send({ statusMessage: 'Could not show the area right now.' })
    }
  })

  // ── Photo edit: the edits currently applied to a scene (newest first) ─────
  // Used by "Match the look from…": shows the owner what will be copied.
  fastify.get('/scenes/:sceneId/ai/image-edits', {
    preHandler: [fastify.authenticate],
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!scene.original_raw_image_url) return reply.send({ edits: [] })
    try {
      return reply.send({ edits: await appliedEdits(fastify.s3, scene.space_id, scene.id, scene.raw_image_url) })
    } catch (err: any) {
      fastify.log.warn({ err: err.message, sceneId: scene.id }, '[ai-image-edit] list failed')
      return reply.code(503).send({ statusMessage: 'Could not load this scene’s edits right now.' })
    }
  })

  // ── Photo edit: apply (free — the preview was already billed) ─────────────
  fastify.post('/scenes/:sceneId/ai/image-edit/:editId/apply', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, editParamsSchema, (req as any).params)
    if (!params) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!fastify.uploadQueue) return reply.code(503).send({ statusMessage: 'Background processing is unavailable right now.' })

    await fastify.uploadQueue.add('ai-apply-edit', { sceneId: scene.id, spaceId: scene.space_id, editId: params.editId }, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
    })
    // The editor polls the scene until tile_manifest_url contains this variant
    return reply.code(202).send({ variant: params.editId })
  })

  // ── Photo edit: back to the original photo ────────────────────────────────
  fastify.post('/scenes/:sceneId/ai/revert-image', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!scene.original_raw_image_url) return reply.code(400).send({ statusMessage: 'This photo has no AI edits to undo.' })
    if (!fastify.uploadQueue) return reply.code(503).send({ statusMessage: 'Background processing is unavailable right now.' })

    const variant = `original-${randomUUID()}`
    await fastify.supabase.from('scenes')
      .update({ raw_image_url: scene.original_raw_image_url, original_raw_image_url: null })
      .eq('id', scene.id)
    await fastify.uploadQueue.add('tile-scene', {
      sceneId: scene.id, rawImageUrl: scene.original_raw_image_url, spaceId: scene.space_id, userId, variant,
    }, { attempts: 3, backoff: { type: 'exponential', delay: 5000 } })
    return reply.code(202).send({ variant })
  })
}
