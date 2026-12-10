import dotenv from 'dotenv'
import fs from 'fs/promises'
import path from 'path'
import { createUploadWorker, createUploadQueue, createUploadQueueEvents, type ProcessMediaJob } from './queues/upload.queue.js'
import { createClient } from 'redis'
import Fastify from 'fastify'
import supabasePlugin from './plugins/supabase.js'
import s3Plugin from './plugins/s3.js'
import { processMedia } from './utils/media-processor.js'
import { updateUploadStatus } from './utils/uploads.js'
import { processTileScene } from './utils/tile-processor.js'
import { queueRetileScenes } from './utils/retile.js'
import { applyEdit, editPanoramaUrl } from './utils/aiImageEdit.js'
import { applySession, readMeta, retouchPanoramaKey } from './utils/retouch.js'
import { applyLight, lightPanoramaKey, readLightMeta, type LightParams } from './utils/light.js'
import { applyBlur, blurPanoramaKey, type Area as BlurArea } from './utils/blur.js'
import { mediaDomain } from './utils/aiImageEdit.js'
import { processSpinLook, queueSpinLookBackfill, r2HasCopies, SPIN_LOOK_JOB, type SpinLookJob } from './utils/spinLookJob.js'
import {
  recordJobSuccess,
  recordJobFailure,
  recordJobRetry,
  recordJobDeadLetter,
  recordJobStalled,
  updateQueueMetrics,
} from './utils/metrics.js'
import { expireStaleSubscriptions } from './utils/subscription-expiry.js'
import { initSentry } from './utils/sentry.js'
import { analyseMapScene } from './utils/mapIntelligence.js'
import { PURGE_SCENE_JOB, purgeDeletedScene, type PurgeSceneData } from './utils/sceneTrash.js'
import { runAutoLinkAnalysis, type AutoLinkAnalysisRow } from './routes/autolink.js'
import {
  readAutoLinkCheckpoint,
  readAutoLinkStatus,
  releaseAutoLinkRun,
  writeAutoLinkCheckpoint,
  writeAutoLinkStatus,
} from './utils/autoLinkJob.js'
import { refundAiUsage } from './utils/aiUsage.js'
import {
  readPanoramaQualityStatus,
  releasePanoramaQuality,
  writePanoramaQualityStatus,
} from './utils/panoramaQualityJob.js'

dotenv.config()
void initSentry()

// Validate required environment variables
const REQUIRED_ENV = [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_KEY',
  'REDIS_URL',
]
const missing = REQUIRED_ENV.filter(k => !process.env[k])
if (missing.length) {
  console.error(`Missing required environment variables: ${missing.join(', ')}`)
  process.exit(1)
}

// Create a minimal Fastify instance for database and S3 access
const fastify = Fastify({ logger: true })
await fastify.register(supabasePlugin)
await fastify.register(s3Plugin)

// Health check route for Railway
fastify.get('/health', async () => {
  return { status: 'ok', service: 'Viewora Worker' }
})

fastify.get('/', async () => {
  return { service: 'Viewora Worker', status: 'online' }
})

// Create Redis client for cache invalidation (tile-processor uses this to bust the tour cache)
const redis = createClient({
  url: process.env.REDIS_URL,
})
redis.on('error', (err) => console.error('Redis client error:', err))
await redis.connect()

// Sweep orphaned /tmp/viewora-tiles/ dirs left by hard kills (SIGKILL, OOM).
// Only removes dirs older than 2 hours so any in-flight job on another instance is safe.
const TEMP_BASE = process.env.TEMP_DIR ?? '/tmp/viewora-tiles'
try {
  const entries = await fs.readdir(TEMP_BASE).catch(() => [] as string[])
  const cutoff = Date.now() - 2 * 60 * 60 * 1000
  for (const entry of entries) {
    const full = path.join(TEMP_BASE, entry)
    const stat = await fs.stat(full).catch(() => null)
    if (stat && stat.mtimeMs < cutoff) {
      await fs.rm(full, { recursive: true, force: true }).catch(() => {})
      console.log(`[WORKER] Cleaned orphaned tmp dir: ${full}`)
    }
  }
} catch {
  // non-fatal — best effort cleanup
}

// Create queue events listener
const queueEvents = createUploadQueueEvents()

// Job processor function
async function processUploadJob(job: any) {
  if (job.name === 'expire-subscriptions') {
    const expired = await expireStaleSubscriptions(fastify.supabase)
    fastify.log.info({ expired }, 'Subscription expiry sweep complete')
    return
  }

  // A deleted scene whose undo time ran out: free its files and storage.
  if (job.name === PURGE_SCENE_JOB) {
    const result = await purgeDeletedScene({
      supabase: fastify.supabase, s3: fastify.s3, log: fastify.log, delCache: (k: string) => redis.del(k),
    }, job.data as PurgeSceneData)
    fastify.log.info({ sceneId: job.data?.sceneId, result }, '[purge-scene] done')
    return
  }

  // Route tile-scene jobs to the tile processor
  if (job.name === 'tile-scene') {
    const { sceneId, rawImageUrl, spaceId, variant, qualityLook } = job.data
    if (!qualityLook || !variant) {
      await processTileScene(fastify.s3, fastify.supabase, { sceneId, rawImageUrl, spaceId, variant, qualityLook }, redis)
      return
    }

    const current = await readPanoramaQualityStatus(redis, sceneId, variant)
    await writePanoramaQualityStatus(redis, sceneId, variant, {
      look: qualityLook,
      stage: 'analysing',
      progress: Math.max(5, current?.progress ?? 0),
      message: 'Checking exposure and panorama detail…',
    })
    try {
      await processTileScene(fastify.s3, fastify.supabase, { sceneId, rawImageUrl, spaceId, variant, qualityLook }, redis)
    } catch (err: any) {
      const finalAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1)
      const latest = await readPanoramaQualityStatus(redis, sceneId, variant)
      await writePanoramaQualityStatus(redis, sceneId, variant, {
        look: qualityLook,
        stage: finalAttempt ? 'failed' : 'queued',
        progress: latest?.progress ?? 0,
        message: finalAttempt
          ? 'Enhancement failed. Your original panorama is still live; try again.'
          : 'A processing step failed. Retrying automatically…',
      }).catch(() => {})
      if (finalAttempt) await releasePanoramaQuality(redis, sceneId, variant).catch(() => {})
      throw err
    }
    return
  }

  if (job.name === 'auto-link-tour') {
    const { runId, spaceId, userId, onlySceneIds } = job.data as {
      runId: string; spaceId: string; userId: string; onlySceneIds?: string[]
    }
    const apiKey = process.env.GEMINI_API_KEY
    const current = await readAutoLinkStatus(redis, runId)
    if (!current || current.spaceId !== spaceId || current.userId !== userId) return
    const finalAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1)
    if (!apiKey) {
      if (current.completed === 0 && !current.refunded) await refundAiUsage(fastify, userId, 'prompts').catch(() => {})
      await writeAutoLinkStatus(redis, runId, {
        spaceId, userId, stage: 'failed', refunded: current.completed === 0 || current.refunded,
        message: 'Gemini is not configured on the worker.',
      })
      await releaseAutoLinkRun(redis, spaceId, runId)
      return
    }

    let latestScene = current.currentScene
    try {
      await writeAutoLinkStatus(redis, runId, {
        spaceId, userId, stage: 'analysing', message: onlySceneIds?.length
          ? `Retrying ${onlySceneIds.length} failed scene${onlySceneIds.length === 1 ? '' : 's'}…`
          : 'Starting doorway analysis…',
      })
      const previous = await readAutoLinkCheckpoint<AutoLinkAnalysisRow>(redis, runId)
      const output = await runAutoLinkAnalysis(fastify, {
        spaceId, apiKey, previous, onlySceneIds,
        onProgress: async value => {
          latestScene = value.sceneName
          await writeAutoLinkStatus(redis, runId, {
            spaceId, userId, stage: 'analysing', total: value.total,
            completed: value.completed, failed: value.failed,
            progress: ((value.completed + value.failed) / Math.max(1, value.total)) * 100,
            currentScene: value.sceneName,
            message: `Analysing scene ${value.sceneIndex} of ${value.total} — ${value.sceneName}`,
          })
        },
        onCheckpoint: async analyses => {
          await writeAutoLinkCheckpoint(redis, runId, analyses)
          const rows = Object.values(analyses)
          const completed = rows.filter(row => row.model_used !== 'error' && row.model_used !== 'none').length
          const retrying = new Set(onlySceneIds ?? [])
          const failed = rows.filter(row =>
            (row.model_used === 'error' || row.model_used === 'none') && !retrying.has(row.sceneId)).length
          await writeAutoLinkStatus(redis, runId, {
            spaceId, userId, stage: 'analysing', total: current.total,
            completed, failed, progress: ((completed + failed) / Math.max(1, current.total)) * 100,
            currentScene: latestScene,
            message: `${completed} of ${current.total} scenes analysed${failed ? ` · ${failed} need retry` : ''}`,
          })
        },
      })
      const successful = output.sceneCount - output.failedScenes.length
      let refunded = current.refunded
      if (successful === 0 && !refunded) {
        await refundAiUsage(fastify, userId, 'prompts').catch(() => {})
        refunded = true
      }
      await writeAutoLinkStatus(redis, runId, {
        spaceId, userId,
        stage: successful === 0 ? 'failed' : output.failedScenes.length ? 'partial' : 'ready',
        total: output.sceneCount, completed: successful, failed: output.failedScenes.length,
        progress: 100, currentScene: undefined, result: output.result,
        failedScenes: output.failedScenes, refunded,
        message: successful === 0
          ? 'No scenes could be analysed. Your AI request was returned.'
          : output.failedScenes.length
            ? `${successful} scenes are ready; ${output.failedScenes.length} need retry.`
            : `All ${successful} scenes are analysed and ready to review.`,
      })
      await releaseAutoLinkRun(redis, spaceId, runId)
    } catch (err: any) {
      if (finalAttempt) {
        const latest = await readAutoLinkStatus(redis, runId)
        const shouldRefund = (latest?.completed ?? current.completed) === 0 && !latest?.refunded
        if (shouldRefund) await refundAiUsage(fastify, userId, 'prompts').catch(() => {})
        await writeAutoLinkStatus(redis, runId, {
          spaceId, userId, stage: 'failed', refunded: shouldRefund || latest?.refunded,
          message: shouldRefund
            ? 'Auto Link stopped unexpectedly. Your AI request was returned; try again.'
            : 'Retry stopped unexpectedly. Your earlier suggestions are still saved.',
        }).catch(() => {})
        await releaseAutoLinkRun(redis, spaceId, runId).catch(() => {})
      } else {
        await writeAutoLinkStatus(redis, runId, {
          spaceId, userId, stage: 'queued', message: 'Auto Link was interrupted and will retry automatically…',
        }).catch(() => {})
      }
      throw err
    }
    return
  }

  // AI photo edit approved by the owner: blend it into the full-resolution
  // panorama, point the scene at the new image (keeping the original for undo)
  // and re-tile into a fresh folder. Runs here, not in the API, because the
  // full-size panorama needs ~1 GB of memory to re-encode.
  if (job.name === 'ai-apply-edit') {
    const { sceneId, spaceId, editId } = job.data as { sceneId: string; spaceId: string; editId: string }
    const { data: scene } = await fastify.supabase
      .from('scenes').select('raw_image_url, original_raw_image_url').eq('id', sceneId).single()
    if (!scene) return   // scene deleted meanwhile

    // Idempotent on retry: the composite may already be uploaded and saved
    let newRaw = editPanoramaUrl(spaceId, sceneId, editId)
    if (scene.raw_image_url !== newRaw) {
      newRaw = await applyEdit({ s3: fastify.s3, spaceId, sceneId, editId, currentRaw: scene.raw_image_url })
      await fastify.supabase.from('scenes').update({
        raw_image_url:          newRaw,
        original_raw_image_url: scene.original_raw_image_url ?? scene.raw_image_url,
      }).eq('id', sceneId)
    }
    await processTileScene(fastify.s3, fastify.supabase, { sceneId, rawImageUrl: newRaw, spaceId, variant: editId }, redis)
    return
  }

  // Retouch saved by the owner: blend the erased crop into the full panorama
  // with the alpha they previewed, point the scene at it (original kept for
  // undo) and re-tile into a fresh folder. Idempotent on retry.
  if (job.name === 'retouch-apply') {
    const { sceneId, spaceId, sessionId, userId, variant } =
      job.data as { sceneId: string; spaceId: string; sessionId: string; userId: string; variant: string }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1)
    try {
      const { data: scene } = await fastify.supabase
        .from('scenes').select('raw_image_url, original_raw_image_url').eq('id', sceneId).single()
      if (!scene) return   // scene deleted meanwhile
      const meta = await readMeta(fastify.s3, spaceId, sceneId, sessionId)
      if (!meta) throw new Error('retouch session missing')

      const newRaw = `${mediaDomain()}/${retouchPanoramaKey(meta)}`
      if (scene.raw_image_url !== newRaw) {
        if (scene.raw_image_url !== meta.rawImageUrl) {
          // The photo changed after the owner pressed Save: don't paste an edit onto a different image
          await refundAiUsage(fastify, userId, 'image_edits').catch(() => {})
          fastify.log.warn({ sceneId, sessionId }, '[retouch] photo changed before apply; dropped and refunded')
          return
        }
        await applySession(fastify.s3, meta)
        await fastify.supabase.from('scenes').update({
          raw_image_url:          newRaw,
          original_raw_image_url: scene.original_raw_image_url ?? scene.raw_image_url,
        }).eq('id', sceneId)
      }
      await processTileScene(fastify.s3, fastify.supabase, { sceneId, rawImageUrl: newRaw, spaceId, variant }, redis)
    } catch (err) {
      if (finalAttempt) await refundAiUsage(fastify, userId, 'image_edits').catch(() => {})
      throw err
    }
    return
  }

  // Light: the full panorama with the owner's brightness settings, then re-tile.
  if (job.name === 'light-apply') {
    const { sceneId, spaceId, sessionId, userId, params, variant } =
      job.data as { sceneId: string; spaceId: string; sessionId: string; userId: string; params: LightParams; variant: string }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1)
    try {
      const { data: scene } = await fastify.supabase
        .from('scenes').select('raw_image_url, original_raw_image_url').eq('id', sceneId).single()
      if (!scene) return   // scene deleted meanwhile
      const meta = await readLightMeta(fastify.s3, spaceId, sceneId, sessionId)
      if (!meta) throw new Error('light session missing')

      const newRaw = `${mediaDomain()}/${lightPanoramaKey(meta, params)}`
      if (scene.raw_image_url !== newRaw) {
        if (scene.raw_image_url !== meta.rawImageUrl) {
          // The photo changed after the owner pressed Save: don't apply to a different image
          await refundAiUsage(fastify, userId, 'image_edits').catch(() => {})
          fastify.log.warn({ sceneId, sessionId }, '[light] photo changed before apply; dropped and refunded')
          return
        }
        await applyLight(fastify.s3, meta, params)
        await fastify.supabase.from('scenes').update({
          raw_image_url:          newRaw,
          original_raw_image_url: scene.original_raw_image_url ?? scene.raw_image_url,
        }).eq('id', sceneId)
      }
      await processTileScene(fastify.s3, fastify.supabase, { sceneId, rawImageUrl: newRaw, spaceId, variant }, redis)
    } catch (err) {
      if (finalAttempt) await refundAiUsage(fastify, userId, 'image_edits').catch(() => {})
      throw err
    }
    return
  }

  // Blur faces: the chosen areas blurred in the full photo, saved as a new file, re-tiled. Free.
  if (job.name === 'blur-apply') {
    const { sceneId, spaceId, sessionId, areas, variant } =
      job.data as { sceneId: string; spaceId: string; sessionId: string; areas: BlurArea[]; variant: string }
    const { data: scene } = await fastify.supabase
      .from('scenes').select('raw_image_url, original_raw_image_url').eq('id', sceneId).single()
    if (!scene) return
    const meta = await readLightMeta(fastify.s3, spaceId, sceneId, sessionId, 'blur')
    if (!meta) throw new Error('blur session missing')
    const newRaw = `${mediaDomain()}/${blurPanoramaKey(meta, areas)}`
    if (scene.raw_image_url !== newRaw) {
      if (scene.raw_image_url !== meta.rawImageUrl) {
        fastify.log.warn({ sceneId, sessionId }, '[blur] photo changed before apply; dropped')
        return
      }
      await applyBlur(fastify.s3, meta, areas)
      await fastify.supabase.from('scenes').update({
        raw_image_url:          newRaw,
        original_raw_image_url: scene.original_raw_image_url ?? scene.raw_image_url,
      }).eq('id', sceneId)
    }
    await processTileScene(fastify.s3, fastify.supabase, { sceneId, rawImageUrl: newRaw, spaceId, variant }, redis)
    return
  }

  // Studio finish for a car spin: grade every frame, then switch the spin over at once.
  if (job.name === SPIN_LOOK_JOB) {
    const finalAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1)
    await processSpinLook(fastify, redis, job.data as SpinLookJob, finalAttempt)
    return
  }

  // A scene is analysed independently so retrying one difficult panorama does
  // not repeat an entire tour. The result remains private and review-only.
  if (job.name === 'analyse-map-scene') {
    const { sceneId, spaceId, runId } = job.data as { sceneId: string; spaceId: string; runId: string }
    const { data: scene } = await fastify.supabase
      .from('scenes').select('id, thumbnail_url, status').eq('id', sceneId).eq('space_id', spaceId).maybeSingle()
    if (!scene || scene.status !== 'ready' || !scene.thumbnail_url) return

    const { data: claimed } = await fastify.supabase.from('scene_map_intelligence')
      .update({ status: 'processing', error_message: null, updated_at: new Date().toISOString() })
      .eq('scene_id', sceneId).eq('run_id', runId).select('scene_id').maybeSingle()
    // A newer request already replaced this job. Never let an older model
    // response overwrite the editor's latest review run.
    if (!claimed) return
    try {
      const analysis = await analyseMapScene(sceneId, scene.thumbnail_url)
      await fastify.supabase.from('scene_map_intelligence').update({
        status: 'ready', review_status: 'pending', reviewed_at: null, analysis, model_version: analysis.model_version, error_message: null, updated_at: new Date().toISOString(),
      }).eq('scene_id', sceneId).eq('run_id', runId)
    } catch (err: any) {
      const message = String(err?.message ?? 'Analysis failed').replace(/\s+/g, ' ').slice(0, 280)
      await fastify.supabase.from('scene_map_intelligence').update({
        status: 'failed', error_message: message, updated_at: new Date().toISOString(),
      }).eq('scene_id', sceneId).eq('run_id', runId)
      throw err
    }
    return
  }

  // The auto-generated floor plan was removed (floor plans are now uploaded per
  // floor). Jobs already sitting in the queue are acknowledged and dropped.
  if (job.name === 'generate-floor-plan') return

  // Cleanup moved from BullMQ repeatables to setInterval tasks in the API
  // (utils/cleanup-scheduler.ts). Old schedulers left in Redis still fire
  // 'cleanup-cleanup-*' jobs; acknowledge them so they stop landing in Failed.
  if (typeof job.name === 'string' && job.name.startsWith('cleanup-')) return

  if (job.name !== 'process-media') {
    throw new Error(`Unknown job type '${job.name}' — add a handler in worker.ts`)
  }

  const { mediaId, spaceId, userId, objectKey } = job.data as ProcessMediaJob
  const jobId = job.id
  const attempt = job.attemptsMade + 1
  const maxAttempts = 5
  const startTime = Date.now()

  fastify.log.info(
    { 
      jobId,
      mediaId, 
      spaceId, 
      userId, 
      objectKey, 
      attempt, 
      maxAttempts,
    },
    `Processing upload job (attempt ${attempt}/${maxAttempts})`,
  )

  try {
    // Mark job as processing
    await updateUploadStatus(fastify, mediaId, 'processing')

    // Process the media file
    await processMedia(fastify, mediaId, objectKey, userId)

    const durationMs = Date.now() - startTime
    fastify.log.info(
      { 
        jobId,
        mediaId, 
        durationMs,
        attempt,
      }, 
      'Media processing job completed successfully',
    )

    // Record metrics
    recordJobSuccess(durationMs)
  } catch (error: any) {
    const durationMs = Date.now() - startTime
    const isLastAttempt = attempt === maxAttempts
    const failureReason = error?.message || error?.code || 'Unknown error'

    fastify.log.error(
      { 
        jobId,
        mediaId, 
        attempt, 
        maxAttempts, 
        isLastAttempt,
        durationMs,
        failureReason,
      },
      'Media processing job failed',
    )

    // Record metrics
    if (isLastAttempt) {
      recordJobFailure(durationMs)
      recordJobDeadLetter()
    } else {
      recordJobRetry()
    }

    // If this is the last attempt, mark as permanently failed
    if (isLastAttempt) {
      await updateUploadStatus(
        fastify,
        mediaId,
        'failed',
        `Failed after ${maxAttempts} attempts: ${failureReason}`,
      )
      fastify.log.warn(
        { 
          jobId,
          mediaId,
          failureReason,
        }, 
        'Media processing moved to dead-letter (permanent failure)',
      )
    }

    // Re-throw to let BullMQ handle retry
    throw error
  }
}

// Create the worker
const worker = createUploadWorker(processUploadJob)

// Reuse a single queue instance for metric polling — never close it inside the interval
const metricsQueue = createUploadQueue()

// Register daily subscription expiry sweep (idempotent — BullMQ deduplicates by jobId)
await metricsQueue.add('expire-subscriptions', {} as any, {
  repeat: { pattern: '5 0 * * *' }, // 00:05 UTC daily
  jobId: 'expire-subscriptions-cron',
})

// Remove the legacy cleanup schedulers (see the 'cleanup-' guard above) so they
// stop creating jobs at all. Safe to run on every boot.
try {
  const legacy = (await metricsQueue.getRepeatableJobs()).filter(r => r.name.startsWith('cleanup-'))
  for (const r of legacy) await metricsQueue.removeRepeatableByKey(r.key)
  if (legacy.length) fastify.log.info({ removed: legacy.map(r => r.name) }, 'Removed legacy cleanup schedulers')
} catch (err: any) {
  fastify.log.warn({ error: err?.message }, 'Could not remove legacy cleanup schedulers')
}

// One-off backfill: with RETILE_ON_BOOT=true, queue every scene still on the old
// full-res grid (see utils/retile.ts). Idempotent, so leaving the flag on across
// restarts only costs a DB query — but unset it once the backfill is done.
if (process.env.RETILE_ON_BOOT === 'true') {
  queueRetileScenes(fastify.supabase, metricsQueue)
    .then(({ matching, queued }) => fastify.log.info({ matching, queued }, '[RETILE] Queued scenes for re-tiling'))
    .catch((err: any) => fastify.log.error({ error: err?.message }, '[RETILE] Failed to queue scenes'))
}

// One-off: give every car still on its original frames the studio finish (runs once, flag in Redis;
// set SPIN_LOOK_BACKFILL=off to skip). Low priority, so uploads and owners' own requests go first.
if (process.env.SPIN_LOOK_BACKFILL !== 'off') {
  queueSpinLookBackfill(fastify, redis as any, metricsQueue, { hasCopies: r2HasCopies(fastify) })
    .catch((err: any) => fastify.log.error({ error: err?.message }, 'Studio finish back-fill failed'))
}

// BullMQ emits 'error' for Redis connection issues; without a listener
// Node.js converts them to uncaughtException which kills the process.
worker.on('error', (err) => console.error('BullMQ worker error:', err))
metricsQueue.on('error', (err) => console.error('BullMQ metricsQueue error:', err))
queueEvents.on('error', (err) => console.error('BullMQ queueEvents error:', err))

// Monitor queue events for better observability
worker.on('failed', (job, err) => {
  console.error(`[WORKER] !!! JOB FAILED: ${job?.id} (${job?.name})`);
  console.error(`[WORKER] REASON: ${job?.failedReason}`);
  if (err) console.error(`[WORKER] STACK: ${err.stack}`);
  
  fastify.log.error(
    { 
      jobId: job?.id, 
      name: job?.name,
      failedReason: job?.failedReason,
      stack: err?.stack 
    }, 
    'Job failed with error'
  )
})

worker.on('completed', (job) => {
  fastify.log.info({ jobId: job.id, name: job.name }, 'Job completed successfully')
})

queueEvents.on('stalled', (data: any) => {
  const { jobId } = data
  fastify.log.warn({ jobId }, 'Job stalled (may indicate timeout or hang)')
  recordJobStalled()
})

// Periodic queue health update — reuses single metricsQueue connection
const metricsInterval = setInterval(async () => {
  try {
    const [waitingCount, activeCount, failedJobs] = await Promise.all([
      metricsQueue.count(),
      metricsQueue.getActiveCount(),
      metricsQueue.getFailed(),
    ])
    await updateQueueMetrics(waitingCount, activeCount, failedJobs.length)
  } catch (error: any) {
    fastify.log.error({ error: error?.message }, 'Failed to update queue metrics')
  }
}, 10000)

// Graceful shutdown
const shutdown = async (signal: string) => {
  fastify.log.info(`Received ${signal}, shutting down gracefully...`)

  try {
    clearInterval(metricsInterval)
    await worker.close()
    await queueEvents.close()
    await metricsQueue.close()
    if (redis.isReady) await redis.quit()
    await fastify.close()
    fastify.log.info('Worker shutdown complete')
    process.exit(0)
  } catch (error: any) {
    fastify.log.error({ error: error?.message }, 'Error during shutdown')
    process.exit(1)
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

const port = parseInt(process.env.PORT || '3001')
fastify.listen({ port, host: '0.0.0.0' }).then(() => {
  fastify.log.info(`Worker health check server listening on port ${port}`)
}).catch((err) => {
  fastify.log.error({ err }, 'Failed to start worker health check server')
})

fastify.log.info('Upload worker started, listening for jobs...')
