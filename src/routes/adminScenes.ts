import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireAdmin, auditLog } from './admin.js'
import { staffGuard } from '../utils/staffRoles.js'
import { parseWithSchema } from '../utils/validation.js'
import { invalidateSpaceCache, invalidateTourCache, purgeSceneTiles } from '../utils/cache.js'
import { checkUserQuota, quotaLimitMessage } from '../utils/quotas.js'
import { saveSceneOrder } from '../utils/sceneOrder.js'

/**
 * Scene management for staff (registered under /admin, admin secret required).
 *
 * Copy and move reuse the owner's database function add_scenes_to_tour
 * (utils/migration-add-scenes-to-tour.sql): one transaction, hotspots and arrows
 * handled, files never copied or deleted. It works between tours of the SAME
 * owner only. Moving scenes to another customer would hand them that owner's
 * files, so staff transfer the whole tour instead (POST /admin/spaces/:id/transfer).
 */
const idParams = z.object({ id: z.string().uuid() })
const sceneParams = z.object({ sceneId: z.string().uuid() })
const orderBody = z.object({ scene_ids: z.array(z.string().uuid()).min(1).max(1000) })
const renameBody = z.object({ name: z.string().trim().min(1).max(100) })
const transferBody = z.object({
  target_id: z.string().uuid(),
  scene_ids: z.array(z.string().uuid()).min(1).max(500),
  copy: z.boolean(),
})
const startBody = z.object({ scene_id: z.string().uuid().nullable() })
function startOf(options: any, sceneIds: string[]): string | null {
  const chosen = options && typeof options === 'object' ? options.start_scene_id : null
  return chosen && sceneIds.includes(chosen) ? chosen : (sceneIds[0] ?? null)
}
const toursQuery = z.object({ search: z.string().trim().max(100).optional() })

export default async function adminScenesRoutes(fastify: FastifyInstance) {
  const guard = staffGuard(fastify)
  fastify.addHook('preHandler', async (request, reply) => {
    await requireAdmin(fastify, request, reply)
    if (reply.sent) return
    await guard(request, reply)
  })

  // Scenes of a tour, in order, with what links to what
  fastify.get('/spaces/:id/scenes', async (request, reply) => {
    const params = parseWithSchema(reply, idParams, request.params)
    if (!params) return
    const [{ data: space }, { data: scenes, error }, { data: settings }] = await Promise.all([
      fastify.supabase.from('properties').select('id, title, slug, user_id, is_published').eq('id', params.id).maybeSingle(),
      fastify.supabase.from('scenes')
        .select('id, name, order_index, thumbnail_url, group_name, created_at, hotspots!scene_id(id, target_scene_id)')
        .eq('space_id', params.id)
        .order('order_index', { ascending: true }),
      fastify.supabase.from('property_360_settings').select('viewer_options').eq('property_id', params.id).maybeSingle(),
    ])
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found' })
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to load scenes' })
    }
    const ids = new Set((scenes ?? []).map((s: any) => s.id))
    const linkedTo = new Map<string, number>()
    for (const s of scenes ?? []) for (const h of (s as any).hotspots ?? []) {
      if (h.target_scene_id && ids.has(h.target_scene_id)) linkedTo.set(h.target_scene_id, (linkedTo.get(h.target_scene_id) ?? 0) + 1)
    }
    return reply.send({
      success: true,
      data: {
        space,
        // The scene visitors land on: the owner's choice if it is still in the tour, else the first
        start_scene_id: startOf((settings as any)?.viewer_options, (scenes ?? []).map((s: any) => s.id)),
        start_chosen: !!(settings as any)?.viewer_options?.start_scene_id && ids.has((settings as any).viewer_options.start_scene_id),
        scenes: (scenes ?? []).map((s: any) => {
          const hs = s.hotspots ?? []
          return {
            id: s.id,
            name: s.name,
            order_index: s.order_index,
            thumbnail_url: s.thumbnail_url,
            group_name: s.group_name,
            created_at: s.created_at,
            arrows_out: hs.filter((h: any) => h.target_scene_id).length,
            info_points: hs.filter((h: any) => !h.target_scene_id).length,
            arrows_in: linkedTo.get(s.id) ?? 0,
            arrows_to: hs.filter((h: any) => h.target_scene_id).map((h: any) => h.target_scene_id),
          }
        }),
      },
    })
  })

  // The owner's other tours: where scenes can be copied or moved to
  fastify.get('/spaces/:id/sibling-tours', async (request, reply) => {
    const params = parseWithSchema(reply, idParams, request.params)
    if (!params) return
    const query = parseWithSchema(reply, toursQuery, request.query)
    if (!query) return
    const { data: source } = await fastify.supabase.from('properties').select('id, user_id').eq('id', params.id).maybeSingle()
    if (!source) return reply.code(404).send({ statusMessage: 'Space not found' })

    let q = fastify.supabase.from('properties')
      .select('id, title, slug, is_published, cover_image_url, updated_at')
      .eq('user_id', (source as any).user_id)
      .neq('id', params.id)
      .order('updated_at', { ascending: false })
      .limit(30)
    if (query.search) q = q.ilike('title', `%${query.search.replace(/[%_,()]/g, ' ')}%`)
    const { data: tours, error } = await q
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to load tours' })
    }
    const tourIds = (tours ?? []).map((t: any) => t.id)
    const counts = new Map<string, number>()
    if (tourIds.length) {
      const { data: rows } = await fastify.supabase.from('scenes').select('space_id').in('space_id', tourIds)
      for (const r of rows ?? []) counts.set((r as any).space_id, (counts.get((r as any).space_id) ?? 0) + 1)
    }
    return reply.send({
      success: true,
      data: { tours: (tours ?? []).map((t: any) => ({ ...t, scene_count: counts.get(t.id) ?? 0 })) },
    })
  })

  fastify.put('/spaces/:id/scenes/order', async (request, reply) => {
    const params = parseWithSchema(reply, idParams, request.params)
    if (!params) return
    const body = parseWithSchema(reply, orderBody, request.body)
    if (!body) return
    const { data: space } = await fastify.supabase.from('properties').select('id').eq('id', params.id).maybeSingle()
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found' })
    try {
      const updated = await saveSceneOrder(fastify, params.id, body.scene_ids)
      await auditLog(fastify, request, 'reorder_scenes', 'space', params.id, { updated, first_scene: body.scene_ids[0] })
      return reply.send({ success: true, data: { updated } })
    } catch (err) {
      fastify.log.error(err)
      return reply.code(500).send({ statusMessage: 'Could not save the new order. Nothing else changed.' })
    } finally {
      await invalidateSpaceCache(fastify, params.id)
    }
  })

  // Choose the scene visitors land on (null = the first scene)
  fastify.put('/spaces/:id/start-scene', async (request, reply) => {
    const params = parseWithSchema(reply, idParams, request.params)
    if (!params) return
    const body = parseWithSchema(reply, startBody, request.body)
    if (!body) return
    const [{ data: space }, { data: settings }] = await Promise.all([
      fastify.supabase.from('properties').select('id, slug').eq('id', params.id).maybeSingle(),
      fastify.supabase.from('property_360_settings').select('viewer_options').eq('property_id', params.id).maybeSingle(),
    ])
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found' })
    if (body.scene_id) {
      const { data: scene } = await fastify.supabase.from('scenes').select('id').eq('id', body.scene_id).eq('space_id', params.id).maybeSingle()
      if (!scene) return reply.code(400).send({ statusMessage: 'That scene is not in this tour.' })
    }
    // Keep every other viewer option the owner set
    const current = (settings as any)?.viewer_options
    const viewer_options = { ...(current && typeof current === 'object' ? current : {}), start_scene_id: body.scene_id }
    const { error } = await fastify.supabase.from('property_360_settings')
      .upsert({ property_id: params.id, viewer_options }, { onConflict: 'property_id' })
    if (error) {
      fastify.log.error(error)
      if ((error as any).code === '42703' || (error as any).code === 'PGRST204') {
        return reply.code(503).send({ statusMessage: 'Choosing a starting scene needs a database update first (migration-viewer-options.sql).' })
      }
      return reply.code(500).send({ statusMessage: 'Could not set the starting scene' })
    }
    await Promise.all([
      invalidateTourCache(fastify, params.id, (space as any).slug ?? null),
      auditLog(fastify, request, 'set_start_scene', 'space', params.id, { scene_id: body.scene_id }),
    ])
    return reply.send({ success: true, data: { start_scene_id: body.scene_id } })
  })

  fastify.patch('/scenes/:sceneId', async (request, reply) => {
    const params = parseWithSchema(reply, sceneParams, request.params)
    if (!params) return
    const body = parseWithSchema(reply, renameBody, request.body)
    if (!body) return
    const { data: scene } = await fastify.supabase.from('scenes')
      .select('id, name, space_id, properties!inner(slug)').eq('id', params.sceneId).maybeSingle()
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    const { error } = await fastify.supabase.from('scenes').update({ name: body.name }).eq('id', params.sceneId)
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Could not rename the scene' })
    }
    const prop = Array.isArray((scene as any).properties) ? (scene as any).properties[0] : (scene as any).properties
    await Promise.all([
      invalidateTourCache(fastify, (scene as any).space_id, prop?.slug ?? null),
      auditLog(fastify, request, 'rename_scene', 'scene', params.sceneId, { from: (scene as any).name, to: body.name }),
    ])
    return reply.send({ success: true, data: { id: params.sceneId, name: body.name } })
  })

  // Copy or move scenes into another tour of the same owner
  fastify.post('/spaces/:id/scenes/transfer', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const params = parseWithSchema(reply, idParams, request.params)
    if (!params) return
    const body = parseWithSchema(reply, transferBody, request.body)
    if (!body) return
    if (body.target_id === params.id) return reply.code(400).send({ statusMessage: 'Pick a different tour.' })

    const { data: tours } = await fastify.supabase.from('properties')
      .select('id, slug, title, user_id').in('id', [params.id, body.target_id])
    const source = (tours ?? []).find((t: any) => t.id === params.id) as any
    const target = (tours ?? []).find((t: any) => t.id === body.target_id) as any
    if (!source) return reply.code(404).send({ statusMessage: 'Tour not found' })
    if (!target) return reply.code(404).send({ statusMessage: 'The other tour was not found.' })
    if (source.user_id !== target.user_id) {
      return reply.code(400).send({
        code: 'DIFFERENT_OWNERS',
        statusMessage: 'Both tours must belong to the same account. To give scenes to another customer, transfer the whole tour to them first.',
      })
    }

    // The receiving tour's scene limit comes from the owner's plan
    const quota = await checkUserQuota(fastify, source.user_id)
    const max = quota.plan.max_scenes_per_tour
    const adding = new Set(body.scene_ids).size
    if (max !== null && max !== undefined) {
      const { count } = await fastify.supabase.from('scenes').select('id', { count: 'exact', head: true }).eq('space_id', target.id)
      if ((count ?? 0) + adding > max) {
        return reply.code(403).send({
          code: 'SCENE_LIMIT_REACHED',
          statusMessage: `${quotaLimitMessage(quota.plan, 'scenes')} “${target.title}” already has ${count ?? 0} scenes, so ${adding} more would go over.`,
        })
      }
    }

    const { data, error } = await fastify.supabase.rpc('add_scenes_to_tour', {
      p_user: source.user_id,
      p_source: source.id,
      p_target: target.id,
      p_scene_ids: body.scene_ids,
      p_photo_ids: [],
      p_copy: body.copy,
    })
    if (error) {
      const msg = error.message ?? ''
      if (error.code === 'PGRST202' || error.code === '42883') {
        return reply.code(503).send({ statusMessage: 'Copying scenes between tours is not switched on yet: run migration-add-scenes-to-tour.sql.' })
      }
      if (msg.includes('MOVE_SCENE_NOT_IN_TOUR')) return reply.code(409).send({ statusMessage: 'Some of these scenes changed meanwhile. Reload and try again. Nothing was changed.' })
      if (msg.includes('MOVE_NO_SCENES')) return reply.code(400).send({ statusMessage: 'Pick at least one scene.' })
      if (msg.includes('NOT_FOUND')) return reply.code(404).send({ statusMessage: 'Tour not found' })
      fastify.log.error({ dbMessage: error.message, code: error.code }, 'admin add_scenes_to_tour failed')
      return reply.code(500).send({ statusMessage: 'Could not copy or move the scenes. Nothing was changed.' })
    }

    const result = data as { scenes: number; links_removed: number; copied: boolean; scene_ids?: string[] }
    await Promise.all([
      invalidateTourCache(fastify, source.id, source.slug),
      invalidateTourCache(fastify, target.id, target.slug),
      ...(body.copy ? [] : body.scene_ids.map(id => purgeSceneTiles(fastify, id))),
      fastify.redis ? fastify.redis.del(`billing:status:${source.user_id}`).catch(() => {}) : Promise.resolve(),
      auditLog(fastify, request, body.copy ? 'copy_scenes' : 'move_scenes', 'space', source.id, {
        target: target.id, scene_ids: body.scene_ids, scenes: result.scenes, links_removed: result.links_removed,
      }),
    ])
    return reply.send({
      success: true,
      data: {
        target: { id: target.id, title: target.title, slug: target.slug },
        copied: !!result.copied,
        scenes: result.scenes,
        links_removed: result.links_removed ?? 0,
        scene_ids: result.scene_ids ?? [],
      },
    })
  })
}
