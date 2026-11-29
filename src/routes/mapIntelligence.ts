import { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { isMapIntelligenceConfigured } from '../utils/mapIntelligence.js'

const SpaceParams = z.object({ spaceId: z.string().uuid() })
const SceneParams = z.object({ spaceId: z.string().uuid(), sceneId: z.string().uuid() })
const ReviewBody = z.object({ review_status: z.enum(['accepted', 'rejected']) })
const AnalyseBody = z.object({
  // A retry is deliberately limited to scenes the editor has already seen.
  // This keeps one difficult panorama from repeating a whole tour run.
  scene_ids: z.array(z.string().uuid()).min(1).max(40).optional(),
}).strict()
const MapPlanBody = z.object({
  scope: z.enum(['single_property', 'multi_floor_building', 'multi_building']),
  connect_buildings: z.boolean().optional(),
}).superRefine((value, ctx) => {
  if (value.scope === 'multi_building' && value.connect_buildings === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['connect_buildings'], message: 'Choose whether visitors can move between buildings.' })
  }
})
const MAX_SCENES_PER_RUN = 40

/**
 * Private, owner-only map-intelligence review data. This deliberately has no
 * public route: an inference result is always a draft until an editor uses it.
 */
export default async function mapIntelligenceRoutes(fastify: FastifyInstance) {
  async function ownsSpace(spaceId: string, userId: string) {
    const { data } = await fastify.supabase
      .from('properties').select('id').eq('id', spaceId).eq('user_id', userId).maybeSingle()
    return !!data
  }

  fastify.get('/spaces/:spaceId/map-intelligence', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, SpaceParams, (req as any).params)
    if (!params) return
    if (!(await ownsSpace(params.spaceId, userId))) return reply.code(404).send({ statusMessage: 'Space not found' })

    const [{ data, error }, { data: plan, error: planError }] = await Promise.all([
      fastify.supabase
        .from('scene_map_intelligence')
        .select('scene_id, status, review_status, analysis, model_version, error_message, updated_at, reviewed_at, scenes!inner(id, name, thumbnail_url, order_index)')
        .eq('space_id', params.spaceId)
        .order('order_index', { foreignTable: 'scenes', ascending: true }),
      fastify.supabase
        .from('map_intelligence_plans')
        .select('scope, connect_buildings, updated_at')
        .eq('space_id', params.spaceId)
        .maybeSingle(),
    ])
    if (error || planError) {
      const pending = /scene_map_intelligence|map_intelligence_plans|relation|table/i.test(error?.message || planError?.message || '')
      return reply.code(pending ? 503 : 500).send({ statusMessage: pending ? 'Map intelligence is not set up yet. Run both map-intelligence migrations first.' : 'Could not load map intelligence.' })
    }
    return reply.send({ analyses: data ?? [], plan: plan ?? null, configured: isMapIntelligenceConfigured() })
  })

  fastify.put('/spaces/:spaceId/map-intelligence/plan', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, SpaceParams, (req as any).params)
    const body = parseWithSchema(reply, MapPlanBody, req.body)
    if (!params || !body) return
    if (!(await ownsSpace(params.spaceId, userId))) return reply.code(404).send({ statusMessage: 'Space not found' })

    const row = {
      space_id: params.spaceId,
      scope: body.scope,
      connect_buildings: body.scope === 'multi_building' ? body.connect_buildings : null,
      updated_at: new Date().toISOString(),
    }
    const { data, error } = await fastify.supabase.from('map_intelligence_plans')
      .upsert(row, { onConflict: 'space_id' })
      .select('scope, connect_buildings, updated_at').single()
    if (error) return reply.code(503).send({ statusMessage: 'Map setup is not available yet. Run both map-intelligence migrations first.' })
    return reply.send({ plan: data })
  })

  fastify.post('/spaces/:spaceId/map-intelligence/analyse', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 2, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, SpaceParams, (req as any).params)
    const body = parseWithSchema(reply, AnalyseBody, req.body ?? {})
    if (!params || !body) return
    if (!isMapIntelligenceConfigured()) return reply.code(503).send({ statusMessage: 'Map intelligence is not configured yet.' })
    if (!fastify.uploadQueue) return reply.code(503).send({ statusMessage: 'Background processing is unavailable right now.' })
    if (!(await ownsSpace(params.spaceId, userId))) return reply.code(404).send({ statusMessage: 'Space not found' })

    const { data: plan, error: planError } = await fastify.supabase.from('map_intelligence_plans')
      .select('scope').eq('space_id', params.spaceId).maybeSingle()
    if (planError) return reply.code(503).send({ statusMessage: 'Map setup is not available yet. Run both map-intelligence migrations first.' })
    if (!plan) return reply.code(400).send({ statusMessage: 'Tell us what this tour covers before running analysis.' })

    let scenesQuery = fastify.supabase
      .from('scenes').select('id').eq('space_id', params.spaceId).eq('status', 'ready').not('thumbnail_url', 'is', null)
      .order('order_index', { ascending: true }).limit(MAX_SCENES_PER_RUN)
    if (body.scene_ids?.length) scenesQuery = scenesQuery.in('id', body.scene_ids)
    const { data: scenes, error: sceneError } = await scenesQuery
    if (sceneError) return reply.code(500).send({ statusMessage: 'Could not prepare scenes for analysis.' })
    if (!scenes?.length) return reply.code(400).send({ statusMessage: 'Add at least one ready 360° scene first.' })

    const runId = randomUUID()
    const rows = scenes.map(scene => ({
      space_id: params.spaceId, scene_id: scene.id, status: 'queued', review_status: 'pending', reviewed_at: null,
      run_id: runId, analysis: null, model_version: null, error_message: null,
    }))
    const { error: upsertError } = await fastify.supabase
      .from('scene_map_intelligence').upsert(rows, { onConflict: 'scene_id' })
    if (upsertError) return reply.code(503).send({ statusMessage: 'Map intelligence is not set up yet. Run migration-add-map-intelligence.sql first.' })

    await Promise.all(scenes.map(scene => fastify.uploadQueue!.add('analyse-map-scene', {
      sceneId: scene.id, spaceId: params.spaceId, runId,
    }, { jobId: `map-intelligence:${scene.id}:${runId}`, attempts: 3, backoff: { type: 'exponential', delay: 5000 } })))

    return reply.code(202).send({ queued: scenes.length, retrying: !!body.scene_ids?.length })
  })

  fastify.patch('/spaces/:spaceId/map-intelligence/:sceneId/review', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, SceneParams, (req as any).params)
    const body = parseWithSchema(reply, ReviewBody, req.body)
    if (!params || !body) return
    if (!(await ownsSpace(params.spaceId, userId))) return reply.code(404).send({ statusMessage: 'Space not found' })
    const { data, error } = await fastify.supabase.from('scene_map_intelligence')
      .update({ review_status: body.review_status, reviewed_at: new Date().toISOString() })
      .eq('space_id', params.spaceId).eq('scene_id', params.sceneId).eq('status', 'ready')
      .select('scene_id, review_status, reviewed_at').maybeSingle()
    if (error) return reply.code(500).send({ statusMessage: 'Could not save the review.' })
    if (!data) return reply.code(404).send({ statusMessage: 'Analysis not found or not ready.' })
    return reply.send({ analysis: data })
  })
}
