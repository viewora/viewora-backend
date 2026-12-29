import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { resolveHotspotPatch } from '../utils/hotspotType.js'
import { parseWithSchema } from '../utils/validation.js'
import { invalidateTourCache } from '../utils/cache.js'

// ── Param schemas ─────────────────────────────────────────────
const hotspotParamsSchema = z.object({ hotspotId: z.string().uuid() })
const sceneParamsSchema   = z.object({ sceneId:   z.string().uuid() })

const safeUrl = z.string().url().refine(u => /^https?:\/\//i.test(u), { message: 'URL must use http or https' })

// Hotspot links may also be phone/email — the editor's "Call" and "Email"
// shortcuts produce tel:/mailto: values, which safeUrl rejected, so those
// hotspots failed to save. javascript:/data: etc. stay blocked.
const linkUrl = z.string().max(2000).refine(u => {
  if (/^https?:\/\//i.test(u)) { try { new URL(u); return true } catch { return false } }
  return /^(tel:\+?[0-9\s\-()]{3,}|mailto:[^\s@]+@[^\s@]+)$/i.test(u)
}, { message: 'Link must be an http(s), tel: or mailto: URL' })

const sphericalPoint = z.object({ yaw: z.number(), pitch: z.number() })

// ── Screens ── a picture, video or live map fitted to 4 corners in a scene.
// Only these normalised addresses are accepted (the app normalises what the
// owner pastes: shared/screens/sources.ts), so a screen can never frame an
// arbitrary website. Pictures and video files are https links (uploads).
const SCREEN_SRC: Record<string, RegExp> = {
  youtube: /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}(&t=\d{1,5})?$/,
  vimeo: /^https:\/\/player\.vimeo\.com\/video\/\d{5,12}(\?h=[0-9a-f]{6,20})?$/,
  maps: /^(https:\/\/www\.google\.com\/maps\/embed\?pb=[\w!.%*\-:,+]{10,4000}|https:\/\/maps\.google\.com\/maps\?q=[^\s"'<>&]{1,400}(&z=\d{1,2})?(&t=k)?&output=embed)$/,
  image: /^https:\/\/[^\s"'<>]{4,2000}$/,
  video: /^https:\/\/[^\s"'<>]{4,2000}$/,
}

// Exported for tests (src/tests/hotspotContent.test.ts).
export const ScreenSchema = z.object({
  source: z.enum(['image', 'video', 'youtube', 'vimeo', 'maps']),
  src: z.string().max(4100),
  fit: z.enum(['cover', 'contain']).optional(),
  frame: z.enum(['none', 'bezel', 'mat']).optional(),
  play: z.enum(['tap', 'auto']).optional(),
}).refine(s => SCREEN_SRC[s.source]!.test(s.src) && (s.source !== 'image' && s.source !== 'video' ? true : (() => { try { new URL(s.src); return true } catch { return false } })()), {
  message: 'That link is not one a screen can show',
  path: ['src'],
})

// Shared by create + update. Land listings reuse the `info` hotspot type and
// put their shape in `content.kind`, so no DB constraint or RPC change is
// needed — get_tour_data() already passes `content` through untouched.
const shortText = (max: number) => z.string().trim().min(1).max(max)

// Exported for tests (src/tests/hotspotContent.test.ts).
export const HotspotContentSchema = z.object({
  text: z.string().max(500).optional(),
  image_url: safeUrl.optional(),
  url: linkUrl.optional(),
  icon: z.string().max(40).optional(),
  label_color: z.string().max(20).optional(),
  label_bold: z.boolean().optional(),
  scale: z.number().min(0.1).max(5).optional(),
  hoverScale: z.number().min(1).max(5).optional(),
  strokeScale: z.number().min(0.1).max(5).optional(),
  corners: z.array(sphericalPoint).length(4).optional(),
  button_label: z.string().max(40).optional(),
  // scene_link drawn as a "See interior" badge on an object (a car in a
  // showroom) instead of a floor chevron; the viewer offers a way back out.
  // 'door': drawn as the door itself (its traced content.corners), walked through;
  // content.view is where the visitor arrives facing in the next room.
  // 'versions': the target is this same spot in another version (at night, without
  // people…); a two-sided switch, never an arrow. content.view faces, there, what
  // the link sits on here.
  link_style: z.enum(['interior', 'door', 'versions']).optional(),
  // link_style 'versions' only: the names of this scene and the target on the switch.
  versions: z.tuple([shortText(20), shortText(20)]).optional(),
  // scene_link colour: a named swatch (the app maps it to its fill + ink),
  // so a hotspot can't carry arbitrary CSS into the viewer.
  nav_color: z.enum(['red', 'white', 'charcoal', 'blue', 'green', 'amber']).optional(),
  // Floor a lift/stairs/escalator hotspot goes to, shown as a badge ("G", "1", "LG", "B2").
  floor_label: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,3}$/).optional(),
  // info only: one of the animated card looks (app: shared/utils/viewerAdapters/cardStyles.ts)
  // and its accent, a named swatch like nav_color.
  card_style: z.enum(['reveal', 'bubble', 'note', 'flip', 'tip']).optional(),
  // One of the six named colours, or any #rrggbb.
  card_color: z.union([z.enum(['red', 'white', 'charcoal', 'blue', 'green', 'amber']), z.string().regex(/^#[0-9a-fA-F]{6}$/)]).optional(),
  card_icon_color: z.union([z.literal('dark'), z.string().regex(/^#[0-9a-fA-F]{6}$/)]).optional(),
  // info only: a YouTube video played full screen from the card (never autoplayed in the scene).
  video_url: z.string().max(300).regex(/^https:\/\/(www\.|m\.)?(youtube\.com\/(watch\?(.*&)?v=|embed\/|shorts\/)|youtu\.be\/)[\w-]{11}/, 'a YouTube link').optional(),
  // ── Land ──
  // zone = estate/phase outline; road may carry a 2+ point path drawn as a ground arrow.
  // ── Highlights ── object / area: an outlined thing in the scene that opens
  // as a spotlight (tag, panel, Ask about this, Focus). Same `points`.
  // screen: a picture, video or map on 4 traced corners (`corners`, `screen`).
  kind: z.enum(['plot', 'beacon', 'road', 'zone', 'object', 'area', 'screen']).optional(),
  /** kind 'screen' only: what it shows. Left out until the owner chooses (not shown to visitors). */
  screen: ScreenSchema.optional(),
  points: z.array(sphericalPoint).min(2).max(64).optional(),
  arrow_width: z.number().min(0.1).max(5).optional(),
  plot_status: z.enum(['available', 'reserved', 'sold']).optional(),
  plot_price: z.string().max(40).optional(),
  plot_size: z.string().max(40).optional(),
  // Highlights only (ignored for other kinds).
  /** tag: a labelled tag on it; outline: the shape always shows too; focus: dims the rest when open. */
  display: z.enum(['tag', 'outline', 'focus']).optional(),
  /** Short word over the title in the panel, e.g. "Seating". */
  tag: z.string().max(30).optional(),
  /** False hides "Ask about this" for this highlight. */
  ask: z.boolean().optional(),
  /** Where the camera lands when it opens (radians; zoom 0-100). */
  view: z.object({ yaw: z.number(), pitch: z.number(), zoom: z.number().min(0).max(100) }).optional(),
  /** Owner-typed rows, e.g. Capacity | 6 cars. */
  facts: z.array(z.object({ label: shortText(40), value: shortText(60) })).max(8).optional(),
  /** Place in the scene's highlight list (the order a guided visit shows them). */
  order: z.number().int().min(0).max(999).optional(),
  /** Kept in the editor but not shown to visitors. */
  hidden: z.boolean().optional(),
}).refine(c => (c.kind !== 'plot' && c.kind !== 'zone' && c.kind !== 'object' && c.kind !== 'area') || (c.points?.length ?? 0) >= 3, {
  message: 'A plot, estate outline or highlight needs at least 3 points',
  path: ['points'],
}).refine(c => c.link_style !== 'door' || c.corners?.length === 4, {
  message: 'A door needs its 4 traced corners',
  path: ['corners'],
}).refine(c => c.link_style !== 'versions' || (!!c.versions && c.versions[0].toLowerCase() !== c.versions[1].toLowerCase()), {
  message: 'Both versions need a name, and not the same one',
  path: ['versions'],
}).refine(c => c.kind !== 'screen' || c.corners?.length === 4, {
  message: 'A screen needs its 4 corners',
  path: ['corners'],
}).refine(c => !c.screen || c.kind === 'screen', {
  message: 'Only a screen has screen settings',
  path: ['screen'],
})

const HotspotTypeSchema = z.enum(['info', 'scene_link', 'url', 'video', 'youtube'])

export const CreateHotspotBodySchema = z.object({
  type: HotspotTypeSchema,
  yaw: z.number().min(-180).max(180),
  pitch: z.number().min(-90).max(90),
  label: z.string().max(60).optional(),
  target_scene_id: z.string().uuid().optional().nullable(),
  content: HotspotContentSchema.optional(),
  // Request-only key used by long-running editor tools. It is kept in Redis,
  // never written into the public hotspot content.
  idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{12,180}$/).optional(),
}).refine(data => {
  if (data.type === 'scene_link' && !data.target_scene_id) return false
  if (data.type === 'url' && !data.content?.url) return false
  if (data.type === 'video' && !data.content?.url) return false
  if (data.type === 'youtube' && !data.content?.url) return false
  return true
}, { message: 'scene_link requires target_scene_id; url/video/youtube type requires content.url' })

// Standalone partial schema — avoids inheriting the .refine() from CreateHotspotBodySchema
// which would force scene_link/url constraints even on unrelated partial updates.
const UpdateHotspotBodySchema = z.object({
  type: HotspotTypeSchema.optional(),
  yaw: z.number().min(-180).max(180).optional(),
  pitch: z.number().min(-90).max(90).optional(),
  label: z.string().max(60).optional().nullable(),
  target_scene_id: z.string().uuid().optional().nullable(),
  content: HotspotContentSchema.optional().nullable(),
})

// Grid tool: one block split into many plots is saved in a single request and
// a single INSERT (instead of N round trips + N cache invalidations).
const BatchCreateHotspotsBodySchema = z.object({
  hotspots: z.array(CreateHotspotBodySchema).min(1).max(200),
}).refine(b => b.hotspots.every(h => h.type !== 'scene_link'), {
  message: 'Batch create does not support scene links',
})

export default async function hotspotsRoutes(fastify: FastifyInstance) {

  // Single atomic query — verifies scene exists AND caller owns its parent space.
  // Also returns the space's slug so cache invalidation needs no extra lookups.
  async function verifySceneOwnership(sceneId: string, userId: string) {
    const { data: scene } = await fastify.supabase
      .from('scenes')
      .select('id, space_id, properties!inner(user_id, slug)')
      .eq('id', sceneId)
      .eq('properties.user_id', userId)
      .single()
    return scene ?? null
  }

  // PATCH/DELETE ownership: hotspot → its scene → scene's space owner.
  // Deliberately two queries: `hotspots` has TWO foreign keys to `scenes`
  // (scene_id and target_scene_id), so a single embedded
  // `scenes!inner(...)` select is ambiguous — PostgREST errors and every
  // edit/move/delete 404'd. Non-owners also get 404.
  async function verifyHotspotOwnership(hotspotId: string, userId: string) {
    const { data: hotspot } = await fastify.supabase
      .from('hotspots')
      .select('scene_id, type, target_scene_id, content')
      .eq('id', hotspotId)
      .single()
    if (!hotspot?.scene_id) return null
    const scene = await verifySceneOwnership(hotspot.scene_id, userId)
    if (!scene) return null
    return { sceneId: hotspot.scene_id as string, spaceId: (scene as any).space_id as string, slug: slugOf(scene), current: hotspot as any }
  }

  function slugOf(scene: any): string | null {
    const property = Array.isArray(scene?.properties) ? scene.properties[0] : scene?.properties
    return property?.slug ?? null
  }

  // ── LIST HOTSPOTS FOR A SCENE ──────────────────────────────
  fastify.get('/scenes/:sceneId/hotspots', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    const scene = await verifySceneOwnership(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    const { data: hotspots } = await fastify.supabase
      .from('hotspots')
      .select('*')
      .eq('scene_id', params.sceneId)
      .order('created_at', { ascending: true })
    return reply.send({ hotspots: hotspots ?? [] })
  })

  // ── CREATE HOTSPOT ────────────────────────────────────────
  fastify.post('/scenes/:sceneId/hotspots', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, CreateHotspotBodySchema, req.body)
    if (!body) return
    const scene = await verifySceneOwnership(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })

    const { idempotency_key: idempotencyKey, ...hotspotBody } = body
    const idempotencyCacheKey = idempotencyKey ? `hotspot-create:${userId}:${idempotencyKey}` : null
    if (idempotencyCacheKey && fastify.redis) {
      const existingId = await fastify.redis.get(idempotencyCacheKey)
      if (existingId) {
        const { data: existing } = await fastify.supabase.from('hotspots').select('*').eq('id', existingId).maybeSingle()
        if (existing?.scene_id === params.sceneId) return reply.code(200).send({ hotspot: existing, idempotent: true })
      }
    }

    // For scene_link: verify target belongs to the same space
    if (hotspotBody.type === 'scene_link' && hotspotBody.target_scene_id) {
      const { data: targetScene } = await fastify.supabase
        .from('scenes')
        .select('space_id')
        .eq('id', hotspotBody.target_scene_id)
        .single()
      if (!targetScene || targetScene.space_id !== scene.space_id) {
        return reply.code(400).send({ statusMessage: 'Target scene must be in the same space' })
      }
      if (idempotencyKey) {
        const { data: existingLink } = await fastify.supabase.from('hotspots').select('*')
          .eq('scene_id', params.sceneId).eq('type', 'scene_link')
          .eq('target_scene_id', hotspotBody.target_scene_id).maybeSingle()
        if (existingLink) {
          if (idempotencyCacheKey && fastify.redis) await fastify.redis.setEx(idempotencyCacheKey, 24 * 60 * 60, existingLink.id)
          return reply.code(200).send({ hotspot: existingLink, idempotent: true })
        }
      }
    }

    const { data: hotspot, error } = await fastify.supabase
      .from('hotspots')
      .insert({ scene_id: params.sceneId, ...hotspotBody })
      .select()
      .single()
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to create hotspot' })
    }
    if (idempotencyCacheKey && fastify.redis) await fastify.redis.setEx(idempotencyCacheKey, 24 * 60 * 60, hotspot.id).catch(() => {})
    
    // Invalidate public cache
    await invalidateTourCache(fastify, scene.space_id, slugOf(scene))

    return reply.code(201).send({ hotspot })
  })

  // ── BATCH CREATE HOTSPOTS (land plot grids) ─────────────
  fastify.post('/scenes/:sceneId/hotspots/batch', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, BatchCreateHotspotsBodySchema, req.body)
    if (!body) return
    const scene = await verifySceneOwnership(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })

    const rows = body.hotspots.map(({ idempotency_key: _requestOnly, ...h }) => ({ scene_id: params.sceneId, ...h }))
    const { data: hotspots, error } = await fastify.supabase
      .from('hotspots')
      .insert(rows)
      .select()
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to create plots' })
    }

    await invalidateTourCache(fastify, scene.space_id, slugOf(scene))
    return reply.code(201).send({ hotspots: hotspots ?? [] })
  })

  // ── UPDATE HOTSPOT ────────────────────────────────────────
  fastify.patch('/hotspots/:hotspotId', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, hotspotParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, UpdateHotspotBodySchema, req.body)
    if (!body) return

    const owned = await verifyHotspotOwnership(params.hotspotId, userId)
    if (!owned) return reply.code(404).send({ statusMessage: 'Hotspot not found' })

    // The type can change (Move ⇄ Info ⇄ Media ⇄ Link): check the hotspot as it will be.
    const resolved = resolveHotspotPatch(owned.current, body)
    if ('error' in resolved) return reply.code(400).send({ statusMessage: resolved.error })
    const update = resolved.patch

    // Mirror the CREATE check: if target_scene_id is being set, verify it's in the same space
    if ((body.type ?? owned.current.type) === 'scene_link' && body.target_scene_id) {
      const { data: targetScene } = await fastify.supabase
        .from('scenes').select('space_id').eq('id', body.target_scene_id).single()
      if (!targetScene || targetScene.space_id !== owned.spaceId) {
        return reply.code(400).send({ statusMessage: 'Target scene must be in the same space' })
      }
    }

    const { data: updated, error } = await fastify.supabase
      .from('hotspots')
      .update(update)
      .eq('id', params.hotspotId)
      .select()
      .single()
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to update hotspot' })
    }

    // Invalidate public cache
    await invalidateTourCache(fastify, owned.spaceId, owned.slug)

    return reply.send({ hotspot: updated })
  })

  // ── DELETE HOTSPOT ────────────────────────────────────────
  fastify.delete('/hotspots/:hotspotId', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, hotspotParamsSchema, (req as any).params)
    if (!params) return

    const owned = await verifyHotspotOwnership(params.hotspotId, userId)
    if (!owned) return reply.code(404).send({ statusMessage: 'Hotspot not found' })

    const { error: deleteErr } = await fastify.supabase.from('hotspots').delete().eq('id', params.hotspotId)
    if (deleteErr) return reply.code(500).send({ statusMessage: 'Failed to delete hotspot' })
    
    // Invalidate public cache
    await invalidateTourCache(fastify, owned.spaceId, owned.slug)

    return reply.code(204).send()
  })
}
