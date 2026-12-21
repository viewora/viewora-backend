import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { invalidateSpaceCache, invalidateTourCache, purgeSceneTiles } from '../utils/cache.js'
import { checkUserQuota, canCreateScene, quotaLimitMessage } from '../utils/quotas.js'
import { recoverStuckScenes } from '../utils/sceneRecovery.js'
import { saveSceneOrder } from '../utils/sceneOrder.js'
import { PURGE_SCENE_JOB, TRASH_GRACE_MS, purgeDeletedScene, purgeJobId, restoreSceneRows, snapshotScene, type PurgeSceneData } from '../utils/sceneTrash.js'

// ── Param schemas ─────────────────────────────────────────────
const sceneParamsSchema = z.object({ sceneId: z.string().uuid() })
const spaceParamsSchema = z.object({ spaceId: z.string().uuid() })

// ── Body schemas ─────────────────────────────────────────────
const CreateSceneBodySchema = z.object({
  name: z.string().min(1).max(100).default('Untitled Scene'),
  order_index: z.number().int().min(0).optional(),
  raw_image_url: z.string().url('Invalid image URL'),
  initial_yaw: z.number().min(-180).max(180).default(0),
  initial_pitch: z.number().min(-90).max(90).default(0),
  // SHA-256 (hex) of the photo the owner picked, so a re-upload can skip it.
  source_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})

/** The scenes.source_hash column isn't there yet (migration-scene-source-hash.sql not run). */
const missingSourceHash = (error: any) =>
  !!error && /42703|PGRST204|source_hash/i.test(`${error.code ?? ''} ${error.message ?? ''}`)

// Explicit update schema.
// raw_image_url excluded: changing it without re-tiling corrupts state.
// status excluded: only the tile worker may change it.
const UpdateSceneBodySchema = z.object({
  name:          z.string().min(1).max(100).optional(),
  order_index:   z.number().int().min(0).optional(),
  initial_yaw:   z.number().min(-180).max(180).optional(),
  initial_pitch: z.number().min(-90).max(90).optional(),
  position_x:    z.number().optional(),
  // Category ("Kitchen", "Phase 2 plots"…). Empty string / null clears it.
  group_name:    z.string().trim().max(40).transform(v => (v ? v : null)).nullable().optional(),
  position_y:    z.number().optional(),
  // Floor-plan pin. x/y are fractions of the plan image; null unplaces the scene.
  floor_plan_id: z.string().uuid().nullable().optional(),
  plan_x:        z.number().min(0).max(1).nullable().optional(),
  plan_y:        z.number().min(0).max(1).nullable().optional(),
  north_offset:  z.number().min(-180).max(180).nullable().optional(),
})

const BulkCategoryBodySchema = z.object({
  scene_ids:  z.array(z.string().uuid()).min(1).max(500),
  // Same rules as group_name above: empty string / null clears the category.
  group_name: z.string().trim().max(40).transform(v => (v ? v : null)).nullable(),
})

const SceneOrderBodySchema = z.object({
  scene_ids: z.array(z.string().uuid()).min(1).max(1000),
})

export default async function scenesRoutes(fastify: FastifyInstance) {

  // ── REORDER SCENES ─────────────────────────────────────────
  // One request for the whole dock order. The editor used to send one PATCH
  // per scene on every drop, which went over the per-user rate limit (100/min)
  // on large tours, and parallel PATCHes could collide on the unique
  // (space_id, order_index) constraint while two scenes swapped places.
  // Here the moved scenes first go to free indexes above every current one,
  // then to their final ones, so no update ever lands on an index still held.
  fastify.put('/spaces/:spaceId/scenes/order', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, SceneOrderBodySchema, req.body)
    if (!body) return

    const { data: space } = await fastify.supabase
      .from('properties').select('id').eq('id', params.spaceId).eq('user_id', userId).maybeSingle()
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found' })

    let updated = 0
    try {
      updated = await saveSceneOrder(fastify, params.spaceId, body.scene_ids)
    } catch (err) {
      fastify.log.error(err)
      return reply.code(500).send({ statusMessage: 'Failed to save scene order' })
    } finally {
      await invalidateSpaceCache(fastify, params.spaceId)
    }

    return reply.send({ updated })
  })

  // ── LIST SCENES FOR A SPACE ────────────────────────────────
  fastify.get('/spaces/:spaceId/scenes', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return

    // Run ownership check and scene fetch in parallel — halves DB round-trip time
    const [{ data: space }, { data: scenes, error }] = await Promise.all([
      fastify.supabase.from('properties').select('id').eq('id', params.spaceId).eq('user_id', userId).maybeSingle(),
      fastify.supabase.from('scenes').select('*, hotspots!scene_id(*)').eq('space_id', params.spaceId).order('order_index', { ascending: true }),
    ])

    if (!space) return reply.code(404).send({ statusMessage: 'Space not found' })
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to fetch scenes' })
    }
    return reply.send({ scenes: scenes ?? [] })
  })

  // ── WHAT PHOTOS ARE ALREADY SCENES ─────────────────────────
  // For a re-upload of the same folder: the editor fingerprints each picked
  // file and skips those already here. Scenes made before fingerprints
  // existed (source_hash null) are matched by name and file size instead.
  fastify.get('/spaces/:spaceId/scenes/fingerprints', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return

    const listScenes = (cols: string) => fastify.supabase.from('scenes').select(cols).eq('space_id', params.spaceId)
    const [{ data: space }, first, { data: media }] = await Promise.all([
      fastify.supabase.from('properties').select('id').eq('id', params.spaceId).eq('user_id', userId).maybeSingle(),
      listScenes('id, name, status, raw_image_url, source_hash'),
      fastify.supabase.from('property_media').select('public_url, file_size_bytes').eq('property_id', params.spaceId).eq('media_type', 'panorama'),
    ])
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found' })
    let { data: scenes, error } = first as { data: any[] | null; error: any }
    if (missingSourceHash(error)) ({ data: scenes, error } = await listScenes('id, name, status, raw_image_url') as any)
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to fetch scenes' })
    }

    const sizeByUrl = new Map((media ?? []).map((m: any) => [m.public_url, Number(m.file_size_bytes) || null]))
    return reply.send({
      scenes: (scenes ?? []).map((s: any) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        source_hash: s.source_hash ?? null,
        file_size: sizeByUrl.get(s.raw_image_url) ?? null,
      })),
    })
  })

  // ── CREATE SCENE ──────────────────────────────────────────
  fastify.post('/spaces/:spaceId/scenes', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, CreateSceneBodySchema, req.body)
    if (!body) return

    const { data: space } = await fastify.supabase
      .from('properties')
      .select('id')
      .eq('id', params.spaceId)
      .eq('user_id', userId)
      .single()

    if (!space) return reply.code(404).send({ statusMessage: 'Space not found' })

    // Subscription + scenes-per-tour quota check
    const quotaCtx = await checkUserQuota(fastify, userId)
    if (quotaCtx.isGrace) {
      return reply.code(403).send({ statusMessage: 'Scene creation is disabled during the grace period. Please renew your subscription.' })
    }
    if (!quotaCtx.canWrite) {
      return reply.code(403).send({ statusMessage: 'Your subscription is not active. Please check your billing status.' })
    }
    const allowed = await canCreateScene(fastify, params.spaceId, quotaCtx.plan)
    if (!allowed) {
      return reply.code(403).send({
        statusMessage: quotaLimitMessage(quotaCtx.plan, 'scenes'),
        code: 'SCENE_LIMIT_REACHED',
        limit: quotaCtx.plan.max_scenes_per_tour,
        plan: quotaCtx.plan.name,
      })
    }

    // Auto-assign next order_index if not supplied.
    // Fetch the current max and insert; if a concurrent create produces a duplicate
    // order_index (23505 on the unique constraint), retry once with a fresh max.
    const getNextOrderIndex = async () => {
      const { data: last } = await fastify.supabase
        .from('scenes')
        .select('order_index')
        .eq('space_id', params.spaceId)
        .order('order_index', { ascending: false })
        .limit(1)
        .maybeSingle()
      return (last?.order_index ?? -1) + 1
    }

    let orderIndex = body.order_index ?? await getNextOrderIndex()

    let scene: any
    let insertError: any
    let withHash = !!body.source_hash
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await fastify.supabase
        .from('scenes')
        .insert({
          space_id:   params.spaceId,
          name:       body.name,
          order_index: orderIndex,
          raw_image_url: body.raw_image_url,
          initial_yaw:   body.initial_yaw,
          initial_pitch: body.initial_pitch,
          status:        'pending',
          position_x:    orderIndex * 3.0,
          position_y:    0,
          ...(withHash ? { source_hash: body.source_hash } : {}),
        })
        .select()
        .single()
      scene = result.data
      insertError = result.error
      if (withHash && missingSourceHash(insertError)) { withHash = false; continue }
      if (!insertError || insertError.code !== '23505') break
      // order_index collision — recalculate and retry
      orderIndex = await getNextOrderIndex()
    }

    if (insertError) {
      fastify.log.error(insertError)
      return reply.code(500).send({ statusMessage: 'Failed to create scene' })
    }

    // Enqueue tiling job on the existing uploadQueue
    if (fastify.uploadQueue) {
      await fastify.uploadQueue.add('tile-scene', {
        sceneId: scene.id,
        rawImageUrl: body.raw_image_url,
        spaceId: params.spaceId,
        userId,
      }, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      })
    }

    // Refresh the public cache — spaceId is already in scope, skip the extra scene→space lookup
    await invalidateSpaceCache(fastify, params.spaceId)

    return reply.code(201).send({ scene })
  })

  // ── GET SINGLE SCENE WITH HOTSPOTS ────────────────────────
  fastify.get('/scenes/:sceneId', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return

    // Single query — ownership and scene data in one round-trip
    const { data: scene } = await fastify.supabase
      .from('scenes')
      .select('*, hotspots!scene_id(*), properties!inner(user_id)')
      .eq('id', params.sceneId)
      .eq('properties.user_id', userId)
      .single()

    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })

    return reply.send({ scene })
  })

  // ── UPDATE SCENE ──────────────────────────────────────────
  fastify.patch('/scenes/:sceneId', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, UpdateSceneBodySchema, req.body)
    if (!body) return

    const { data: scene } = await fastify.supabase
      .from('scenes')
      .select('id, space_id, properties!inner(user_id, slug)')
      .eq('id', params.sceneId)
      .eq('properties.user_id', userId)
      .single()

    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })

    // A scene can only be pinned on a floor plan of its own space.
    if (body.floor_plan_id) {
      const { data: floorPlan } = await fastify.supabase
        .from('floor_plans')
        .select('id')
        .eq('id', body.floor_plan_id)
        .eq('space_id', (scene as any).space_id)
        .maybeSingle()
      if (!floorPlan) return reply.code(400).send({ statusMessage: 'Floor plan not found for this space' })
    }

    const { data: updated, error: updateError } = await fastify.supabase
      .from('scenes')
      .update(body)
      .eq('id', params.sceneId)
      .select()
      .single()

    if (updateError) {
      fastify.log.error(updateError)
      return reply.code(500).send({ statusMessage: 'Failed to update scene' })
    }

    // Invalidate public cache only after confirmed success. Space id and slug
    // are already known from the ownership check — no extra lookups.
    const property = Array.isArray((scene as any).properties) ? (scene as any).properties[0] : (scene as any).properties
    await invalidateTourCache(fastify, (scene as any).space_id, property?.slug ?? null)
    return reply.send({ scene: updated })
  })

  // ── SET CATEGORY FOR MANY SCENES ─────────────────────────
  // The editor's Organize tab categorises 100+ photos at once; one request
  // instead of one PATCH per scene keeps it well under the per-user rate limit.
  // Only scenes in this space are touched; ids from elsewhere are ignored.
  fastify.patch('/spaces/:spaceId/scenes/category', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, BulkCategoryBodySchema, req.body)
    if (!body) return

    const { data: space } = await fastify.supabase
      .from('properties')
      .select('id')
      .eq('id', params.spaceId)
      .eq('user_id', userId)
      .maybeSingle()
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found' })

    const { data: updated, error } = await fastify.supabase
      .from('scenes')
      .update({ group_name: body.group_name })
      .in('id', [...new Set(body.scene_ids)])
      .eq('space_id', params.spaceId)
      .select('id')
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to update categories' })
    }

    await invalidateSpaceCache(fastify, params.spaceId)
    const ids = (updated ?? []).map((s: any) => s.id)
    return reply.send({ updated: ids.length, scene_ids: ids, group_name: body.group_name })
  })

  // ── DELETE SCENE ──────────────────────────────────────────
  // CASCADE removes: (1) hotspots inside the scene, (2) nav arrows in OTHER scenes
  // that pointed to this scene (via hotspots_target_scene_id_fkey ON DELETE CASCADE).
  fastify.delete('/scenes/:sceneId', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return

    const { data: scene } = await fastify.supabase
      .from('scenes')
      .select('id, space_id, raw_image_url, original_raw_image_url, thumbnail_url, tile_manifest_url, tile_medium_manifest_url, properties!inner(user_id)')
      .eq('id', params.sceneId)
      .eq('properties.user_id', userId)
      .single()

    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })

    // Find the associated property_media record before deleting so we can free storage.
    // After an AI photo edit raw_image_url points at the edited copy — the upload is the original.
    // Both lookups run in parallel: they're independent and each is a network round trip.
    const uploadedUrl = scene.original_raw_image_url ?? scene.raw_image_url
    const [{ data: mediaRecord }, { count: removedLinks }] = await Promise.all([
      uploadedUrl
        ? fastify.supabase
            .from('property_media')
            .select('id, storage_key, file_size_bytes')
            .eq('property_id', scene.space_id)
            .eq('public_url', uploadedUrl)
            .maybeSingle()
        : Promise.resolve({ data: null as any }),
      // Count cross-scene nav arrows that will be removed by the CASCADE before deleting
      fastify.supabase
        .from('hotspots')
        .select('id', { count: 'exact', head: true })
        .eq('target_scene_id', params.sceneId),
    ])

    // Read before the cascade removes it, so the delete can be undone.
    const snapshot = fastify.uploadQueue ? await snapshotScene(fastify.supabase, params.sceneId).catch(() => null) : null
    const { error: deleteError } = await fastify.supabase.from('scenes').delete().eq('id', params.sceneId)
    if (deleteError) {
      fastify.log.error(deleteError, 'Failed to delete scene')
      return reply.code(500).send({ statusMessage: 'Failed to delete scene from database' })
    }

    // The scene row is gone — that's all the editor needs to know. Everything
    // below is cleanup (storage accounting, R2 objects, caches) that used to
    // hold the response for ~2s and block deleting the next scene. It runs
    // after the reply; each step is best-effort and logs its own failure.
    //
    // order_index is deliberately NOT resequenced here: every reader sorts by
    // it, so gaps are harmless, and renumbering from overlapping deletes raced
    // on the unique (space_id, order_index) constraint. Reorder/repair compact it.
    const spaceId = scene.space_id as string
    const sceneId = params.sceneId
    const purge: PurgeSceneData = {
      sceneId, spaceId, userId, uploadedUrl: uploadedUrl ?? null,
      mediaRecord: mediaRecord ? { id: mediaRecord.id, storage_key: mediaRecord.storage_key ?? null, file_size_bytes: mediaRecord.file_size_bytes ?? null } : null,
      storage: {
        raw_image_url: scene.raw_image_url, original_raw_image_url: scene.original_raw_image_url,
        thumbnail_url: scene.thumbnail_url, tile_manifest_url: scene.tile_manifest_url, tile_medium_manifest_url: scene.tile_medium_manifest_url,
      },
      snapshot,
    }
    // Undo: the files stay for TRASH_GRACE_MS and the rows ride in the job, so
    // POST /scenes/:id/restore can bring it all back until then.
    let undoable = false
    if (fastify.uploadQueue && snapshot) {
      try {
        await fastify.uploadQueue.add(PURGE_SCENE_JOB, purge, {
          jobId: purgeJobId(sceneId), delay: TRASH_GRACE_MS, attempts: 3,
          backoff: { type: 'exponential', delay: 60_000 }, removeOnComplete: true,
        })
        undoable = true
      } catch (err) {
        fastify.log.warn(err, `Could not queue the delayed clean-up of scene ${sceneId}; cleaning up now`)
      }
    }

    // The scene row is gone — that's all the editor needs to know. Everything
    // below is cleanup (caches, and without the queue the files) that used to
    // hold the response for ~2s and block deleting the next scene. It runs
    // after the reply; each step is best-effort and logs its own failure.
    //
    // order_index is deliberately NOT resequenced here: every reader sorts by
    // it, so gaps are harmless, and renumbering from overlapping deletes raced
    // on the unique (space_id, order_index) constraint. Reorder/repair compact it.
    reply.send({ removedLinks: removedLinks ?? 0, undoable, undoMinutes: undoable ? TRASH_GRACE_MS / 60_000 : 0 })

    void (async () => {
      // Public tour cache first: it's what visitors see.
      await invalidateSpaceCache(fastify, spaceId).catch(() => {})
      await purgeSceneTiles(fastify, sceneId)
      if (undoable) return
      await purgeDeletedScene({
        supabase: fastify.supabase, s3: fastify.s3, log: fastify.log,
        delCache: (fastify as any).redis ? (k: string) => (fastify as any).redis.del(k) : undefined,
      }, purge)
    })().catch(err => fastify.log.error(err, `Scene ${sceneId} post-delete cleanup failed`))

    return reply
  })

  // ── UNDO A SCENE DELETE ───────────────────────────────────
  // Within TRASH_GRACE_MS of the delete: takes the delayed clean-up job off the
  // queue and puts the scene, its hotspots, the arrows that led to it and its
  // highlights back, with their own ids.
  fastify.post('/scenes/:sceneId/restore', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParamsSchema, (req as any).params)
    if (!params) return
    const gone = () => reply.code(410).send({ statusMessage: 'This scene can no longer be brought back.' })
    if (!fastify.uploadQueue) return gone()
    const job: any = await fastify.uploadQueue.getJob(purgeJobId(params.sceneId))
    const data = job?.data as PurgeSceneData | undefined
    if (!job || !data?.snapshot) return gone()
    if (data.userId !== userId) return reply.code(404).send({ statusMessage: 'Scene not found' })
    const state = await job.getState()
    if (state !== 'delayed' && state !== 'waiting') return gone()
    const { data: space } = await fastify.supabase.from('properties').select('id').eq('id', data.spaceId).eq('user_id', userId).maybeSingle()
    if (!space) return gone()
    try {
      await job.remove()
    } catch {
      return gone() // the clean-up has just started
    }
    try {
      const scene = await restoreSceneRows(fastify.supabase, data.snapshot, fastify.log)
      await invalidateSpaceCache(fastify, data.spaceId).catch(() => {})
      return reply.send({ scene })
    } catch (err) {
      fastify.log.error(err, `Could not restore scene ${params.sceneId}`)
      // Put the clean-up back so the files aren't left behind for ever.
      await fastify.uploadQueue.add(PURGE_SCENE_JOB, data, {
        jobId: purgeJobId(params.sceneId), delay: 60_000, attempts: 3,
        backoff: { type: 'exponential', delay: 60_000 }, removeOnComplete: true,
      }).catch(() => {})
      return reply.code(500).send({ statusMessage: 'The scene could not be brought back.' })
    }
  })

  // ── REPAIR SPACE ──────────────────────────────────────────
  // Cleans up leftover inconsistencies without requiring a full re-upload:
  //   • orphaned scene_link hotspots (target_scene_id IS NULL — legacy SET NULL artifacts)
  //   • gaps in order_index after bulk deletions
  //   • scenes stuck in pending/processing for >15 minutes (tile worker crash)
  fastify.post('/spaces/:spaceId/repair', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return

    const { data: space } = await fastify.supabase
      .from('properties')
      .select('id')
      .eq('id', params.spaceId)
      .eq('user_id', userId)
      .single()
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found.' })

    // Fetch all scene IDs for this space
    const { data: sceneRows } = await fastify.supabase
      .from('scenes')
      .select('id, space_id, order_index, status, updated_at, created_at, raw_image_url')
      .eq('space_id', params.spaceId)
      .order('order_index', { ascending: true })

    const sceneIds = (sceneRows ?? []).map(s => s.id)
    let orphansRemoved = 0
    let reordered = 0
    let stuckReset = 0
    let stuckRequeued = 0
    let stuckFailed = 0

    if (sceneIds.length) {
      // 1. Remove orphaned scene_link hotspots (target_scene_id IS NULL)
      const { count } = await fastify.supabase
        .from('hotspots')
        .delete({ count: 'exact' })
        .in('scene_id', sceneIds)
        .eq('type', 'scene_link')
        .is('target_scene_id', null)
      orphansRemoved = count ?? 0

      // 2. Normalize order_index (fill gaps left by deletions)
      await Promise.all(
        (sceneRows ?? []).map((s, i) =>
          s.order_index !== i
            ? fastify.supabase.from('scenes').update({ order_index: i }).eq('id', s.id).then(() => { reordered++ })
            : Promise.resolve()
        )
      )

      // 3. Scenes stuck in pending/processing (an outage or restart cut their
      // job short): put them back on the tile queue; give up after a few tries.
      const recovery = await recoverStuckScenes(sceneRows as any[] ?? [], { [params.spaceId]: userId }, {
        supabase: fastify.supabase, queue: fastify.uploadQueue, redis: fastify.redis as any, log: fastify.log,
      })
      stuckRequeued = recovery.requeued
      stuckFailed = recovery.failed
      stuckReset = stuckRequeued + stuckFailed
    }

    if (orphansRemoved || reordered || stuckReset) {
      await invalidateSpaceCache(fastify, params.spaceId)
    }

    fastify.log.info({ spaceId: params.spaceId, orphansRemoved, reordered, stuckReset }, '[repair] complete')
    return reply.send({ orphansRemoved, reordered, stuckReset, stuckRequeued, stuckFailed })
  })

  // ── REPROCESS SCENES ─────────────────────────────────────
  // Re-queues tile-scene jobs for scenes in a space.
  // Default: only picks up failed/stuck scenes (status = failed/pending/processing).
  // With ?ktx2=true: also includes ready scenes that are missing KTX2 tiles —
  // use this to backfill KTX2 after deploying a worker build that has basisu.
  fastify.post('/spaces/:spaceId/reprocess', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, spaceParamsSchema, (req as any).params)
    if (!params) return

    const ktx2Mode = (req.query as any).ktx2 === 'true'

    const { data: space } = await fastify.supabase
      .from('properties')
      .select('id')
      .eq('id', params.spaceId)
      .eq('user_id', userId)
      .single()
    if (!space) return reply.code(404).send({ statusMessage: 'Space not found.' })

    if (!fastify.uploadQueue) {
      return reply.code(503).send({ statusMessage: 'Worker queue unavailable — ensure REDIS_URL is set and the worker service is deployed.' })
    }

    let query = fastify.supabase
      .from('scenes')
      .select('id, space_id, raw_image_url')
      .eq('space_id', params.spaceId)
      .not('raw_image_url', 'is', null)

    if (ktx2Mode) {
      // KTX2 backfill: pick up ready scenes missing KTX2, plus any stuck scenes
      query = query.or('status.in.(failed,pending,processing),tile_medium_ktx2_manifest_url.is.null')
    } else {
      query = query.in('status', ['failed', 'pending', 'processing'])
    }

    const { data: scenesToProcess } = await query

    if (!scenesToProcess?.length) {
      return reply.send({ requeued: 0, message: ktx2Mode ? 'All scenes already have KTX2 tiles.' : 'No scenes need reprocessing.' })
    }

    await fastify.supabase
      .from('scenes')
      .update({ status: 'pending', updated_at: new Date().toISOString() })
      .in('id', scenesToProcess.map(s => s.id))

    let requeued = 0
    for (const scene of scenesToProcess) {
      try {
        await purgeSceneTiles(fastify, scene.id)
        await fastify.uploadQueue.add('tile-scene', {
          sceneId: scene.id,
          rawImageUrl: scene.raw_image_url,
          spaceId: scene.space_id,
          userId,
        }, {
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
        })
        requeued++
      } catch (err: any) {
        fastify.log.error({ sceneId: scene.id, error: err?.message }, 'reprocess: failed to re-queue')
      }
    }

    await invalidateSpaceCache(fastify, params.spaceId)
    fastify.log.info({ spaceId: params.spaceId, requeued, ktx2Mode }, '[reprocess] scenes re-queued')
    return reply.send({ requeued, message: `${requeued} scene(s) queued for reprocessing.` })
  })
}
