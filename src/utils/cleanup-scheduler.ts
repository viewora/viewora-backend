import { FastifyInstance } from 'fastify'
import { createUploadQueue } from '../queues/upload.queue.js'
import { recoverStuckScenes, STUCK_AFTER_MS } from './sceneRecovery.js'
import {
  recordCleanupDeletedItems,
  recordCleanupFailure,
  recordCleanupJobCompletion,
} from './metrics.js'

/**
 * Scheduled Cleanup Jobs
 *
 * Runs periodically to:
 * - Clean up failed media (> 7 days)
 * - Remove orphan records
 * - Archive old unused assets
 */

export type CleanupTask = {
  name: string
  schedule: string // cron format or ISO duration
  execute: (fastify: FastifyInstance) => Promise<void>
}

/**
 * Daily cleanup of failed media
 * Runs at 2:00 AM UTC daily
 */
export const failedMediaCleanupTask: CleanupTask = {
  name: 'cleanup-failed-media',
  schedule: '0 2 * * *', // 2 AM UTC every day
  execute: async (fastify: FastifyInstance) => {
    fastify.log.info('Starting cleanup: failed media')

    try {
      // Find media that:
      // - Status is 'failed'
      // - Has been marked for cleanup (marked_for_cleanup = true)
      // - Was marked > 7 days ago

      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()

      const { data: failedMedia, error: queryErr } = await fastify.supabase
        .from('property_media')
        .select('id, storage_key, file_size_bytes, property_id, properties!inner(user_id)')
        .eq('processing_status', 'failed')
        .eq('marked_for_cleanup', true)
        .lt('marked_for_cleanup_at', sevenDaysAgo)

      if (queryErr) {
        recordCleanupFailure(failedMediaCleanupTask.name, 'query')
        fastify.log.error({ error: queryErr }, 'Failed to query failed media for cleanup')
        return
      }

      if (!failedMedia || failedMedia.length === 0) {
        fastify.log.info('No failed media to clean up')
        return
      }

      fastify.log.info({ count: failedMedia.length }, 'Found failed media to clean up')

      let deletedCount = 0
      let errorCount = 0
      let freedBytes = 0

      for (const media of failedMedia) {
        try {
          const userId = (media.properties as any)?.user_id

          // Safety guard: skip cleanup if property ownership cannot be verified.
          // !inner join already filters orphan media, but guard defensively.
          if (!userId) {
            errorCount++
            recordCleanupFailure(failedMediaCleanupTask.name, 'safety')
            fastify.log.error({ mediaId: media.id }, 'Skipped cleanup: could not verify property ownership')
            continue
          }

          // 1. Delete from R2
          if (media.storage_key) {
            try {
              const { DeleteObjectCommand } = await import('@aws-sdk/client-s3')
              const command = new DeleteObjectCommand({
                Bucket: process.env.R2_BUCKET_NAME!,
                Key: media.storage_key,
              })
              await (fastify as any).s3.send(command)
            } catch (error: any) {
              fastify.log.warn({ mediaId: media.id, error: error?.message }, 'Failed to delete from R2')
              // Continue anyway — DB cleanup is still important
            }
          }

          // 2. Delete DB record
          await fastify.supabase.from('property_media').delete().eq('id', media.id)

          // 3. Decrement storage counter
          if (media.file_size_bytes) {
            await fastify.supabase.rpc('decrement_storage_usage', {
              u_id: userId,
              bytes: media.file_size_bytes,
            })
            freedBytes += Number(media.file_size_bytes)
          }

          deletedCount++
        } catch (error: any) {
          errorCount++
          recordCleanupFailure(failedMediaCleanupTask.name, 'item')
          fastify.log.error({ mediaId: media.id, error: error?.message }, 'Failed to clean up media')
        }
      }

      recordCleanupDeletedItems(failedMediaCleanupTask.name, deletedCount)

      fastify.log.info(
        { deletedCount, errorCount, total: failedMedia.length, freedBytes },
        'Failed-media cleanup complete',
      )
    } catch (error: any) {
      recordCleanupFailure(failedMediaCleanupTask.name, 'task')
      fastify.log.error({ error: error?.message }, 'Cleanup task failed')
    }
  },
}

/**
 * Cleanup orphan media (media with no parent property)
 * Runs weekly
 */
export const orphanMediaCleanupTask: CleanupTask = {
  name: 'cleanup-orphan-media',
  schedule: '0 3 * * 0', // 3 AM UTC every Sunday
  execute: async (fastify: FastifyInstance) => {
    fastify.log.info('Starting cleanup: orphan media')

    try {
      // Find media where property_id doesn't exist in properties table
      const { data: orphanMedia, error: queryErr } = await fastify.supabase
        .rpc('find_orphan_media')

      if (queryErr) {
        recordCleanupFailure(orphanMediaCleanupTask.name, 'query')
        fastify.log.warn({ error: queryErr }, 'Could not query orphan media (RPC may not exist)')
        return
      }

      if (!orphanMedia || orphanMedia.length === 0) {
        fastify.log.info('No orphan media to clean up')
        return
      }

      fastify.log.info({ count: orphanMedia.length }, 'Found orphan media to clean up')

      let deletedCount = 0
      let freedBytes = 0

      for (const media of orphanMedia) {
        try {
          // Delete from R2 if storage_key exists
          if (media.storage_key) {
            try {
              const { DeleteObjectCommand } = await import('@aws-sdk/client-s3')
              const command = new DeleteObjectCommand({
                Bucket: process.env.R2_BUCKET_NAME!,
                Key: media.storage_key,
              })
              await (fastify as any).s3.send(command)
            } catch (error: any) {
              fastify.log.warn({ mediaId: media.id, error: error?.message }, 'Failed to delete orphan from R2')
            }
          }

          // Delete DB record
          await fastify.supabase.from('property_media').delete().eq('id', media.id)
          if (media.file_size_bytes) freedBytes += Number(media.file_size_bytes)
          deletedCount++
        } catch (error: any) {
          recordCleanupFailure(orphanMediaCleanupTask.name, 'item')
          fastify.log.error({ mediaId: media.id, error: error?.message }, 'Failed to delete orphan media')
        }
      }

      recordCleanupDeletedItems(orphanMediaCleanupTask.name, deletedCount)

      fastify.log.info({ deletedCount, freedBytes, total: orphanMedia.length }, 'Orphan media cleanup completed')
    } catch (error: any) {
      recordCleanupFailure(orphanMediaCleanupTask.name, 'task')
      fastify.log.error({ error: error?.message }, 'Orphan media cleanup failed')
    }
  },
}

/**
 * Execute cleanup task with a distributed Redis lock so only one instance
 * runs each task at a time. lockTtlSeconds should be slightly less than the
 * task's repeat interval so the lock expires before the next scheduled run.
 */
export async function executeCleanupTask(
  fastify: FastifyInstance,
  task: CleanupTask,
  lockTtlSeconds = 82800,  // default 23h — safe for a daily task
): Promise<void> {
  // Acquire distributed lock — prevents duplicate runs across Railway instances
  if (fastify.redis) {
    const lockKey = `cleanup:lock:${task.name}`
    const acquired = await fastify.redis
      .set(lockKey, '1', { NX: true, EX: lockTtlSeconds })
      .catch(() => null)
    if (!acquired) {
      fastify.log.info({ task: task.name }, 'Cleanup skipped — lock held by another instance')
      return
    }
  }

  const startedAt = Date.now()
  try {
    await task.execute(fastify)
    recordCleanupJobCompletion(task.name, 'success', Date.now() - startedAt)
  } catch (error: any) {
    recordCleanupFailure(task.name, 'task')
    recordCleanupJobCompletion(task.name, 'failed', Date.now() - startedAt)
    fastify.log.error({ task: task.name, error: error?.message }, 'Cleanup task execution failed')
  }
}

/**
 * Sweep R2 objects that were presigned but never completed (/uploads/complete never called).
 * These rows have processing_status = 'pending_upload' and are older than 2 hours.
 * Runs every 6 hours.
 */
export const stalePendingUploadCleanupTask: CleanupTask = {
  name: 'cleanup-stale-pending-uploads',
  schedule: '0 */6 * * *', // every 6 hours
  execute: async (fastify: FastifyInstance) => {
    fastify.log.info('Starting cleanup: stale pending_upload rows')

    try {
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

      const { data: staleRows, error: queryErr } = await fastify.supabase
        .from('property_media')
        .select('id, storage_key, file_size_bytes, properties!inner(user_id)')
        .eq('processing_status', 'pending_upload')
        .lt('created_at', twoHoursAgo)

      if (queryErr) {
        recordCleanupFailure(stalePendingUploadCleanupTask.name, 'query')
        fastify.log.error({ error: queryErr }, 'Failed to query stale pending_upload rows')
        return
      }

      if (!staleRows || staleRows.length === 0) {
        fastify.log.info('No stale pending_upload rows to clean up')
        return
      }

      fastify.log.info({ count: staleRows.length }, 'Found stale pending_upload rows')

      let deletedCount = 0

      for (const row of staleRows) {
        try {
          // Delete the R2 object (the file was uploaded but the user never completed the flow)
          if (row.storage_key && process.env.R2_BUCKET_NAME) {
            try {
              const { DeleteObjectCommand } = await import('@aws-sdk/client-s3')
              await (fastify as any).s3.send(new DeleteObjectCommand({
                Bucket: process.env.R2_BUCKET_NAME,
                Key: row.storage_key,
              }))
            } catch (r2Err: any) {
              fastify.log.warn({ id: row.id, error: r2Err?.message }, 'R2 delete failed for stale pending_upload')
            }
          }

          // Delete the placeholder DB row
          await fastify.supabase.from('property_media').delete().eq('id', row.id)
          deletedCount++
        } catch (err: any) {
          recordCleanupFailure(stalePendingUploadCleanupTask.name, 'item')
          fastify.log.error({ id: row.id, error: err?.message }, 'Failed to clean stale pending_upload row')
        }
      }

      recordCleanupDeletedItems(stalePendingUploadCleanupTask.name, deletedCount)
      fastify.log.info({ deletedCount, total: staleRows.length }, 'Stale pending_upload cleanup complete')
    } catch (err: any) {
      recordCleanupFailure(stalePendingUploadCleanupTask.name, 'task')
      fastify.log.error({ error: err?.message }, 'Stale pending_upload cleanup task failed')
    }
  },
}

/**
 * Re-queue process-media jobs for property_media stuck in 'pending' for >10 minutes.
 * Covers worker crashes where the EXIF-strip job was lost from the queue.
 * Runs every 10 minutes.
 */
export const stuckMediaRecoveryTask: CleanupTask = {
  name: 'recover-stuck-media',
  schedule: '*/10 * * * *',
  execute: async (fastify: FastifyInstance) => {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()

    const { data: stuckMedia, error } = await fastify.supabase
      .from('property_media')
      .select('id, storage_key, property_id, properties!inner(user_id)')
      .eq('processing_status', 'pending')
      .lt('updated_at', tenMinutesAgo)
      .not('storage_key', 'is', null)

    if (error) {
      fastify.log.error({ error: error.message }, 'recover-stuck-media: query failed')
      return
    }

    if (!stuckMedia?.length) return

    fastify.log.warn({ count: stuckMedia.length }, 'recover-stuck-media: re-queuing stuck process-media jobs')

    const uploadQueue = (fastify as any).uploadQueue
    if (!uploadQueue) {
      fastify.log.error('recover-stuck-media: uploadQueue not available')
      return
    }

    for (const media of stuckMedia) {
      const userId = (media.properties as any)?.user_id
      try {
        await uploadQueue.add('process-media', {
          mediaId: media.id,
          spaceId: media.property_id,
          userId,
          objectKey: media.storage_key,
        })
        fastify.log.info({ mediaId: media.id }, 'recover-stuck-media: re-queued process-media job')
      } catch (err: any) {
        fastify.log.error({ mediaId: media.id, error: err?.message }, 'recover-stuck-media: failed to re-queue')
      }
    }
  },
}

/**
 * Re-queue tile-scene jobs for scenes stuck in pending/processing for >10
 * minutes (worker crash, lost job, or a database outage that swallowed the
 * job's "ready" write). Each scene is retried a few times, then marked failed.
 * Runs every 10 minutes.
 */
export const stuckSceneRecoveryTask: CleanupTask = {
  name: 'recover-stuck-scenes',
  schedule: '*/10 * * * *',
  execute: async (fastify: FastifyInstance) => {
    const cutoff = new Date(Date.now() - STUCK_AFTER_MS).toISOString()

    const { data: stuckScenes, error } = await fastify.supabase
      .from('scenes')
      .select('id, space_id, raw_image_url, status, updated_at, created_at, properties!inner(user_id)')
      .in('status', ['pending', 'processing'])
      .lt('updated_at', cutoff)
      .limit(200)

    if (error) {
      fastify.log.error({ error: error.message }, 'recover-stuck-scenes: query failed')
      return
    }
    if (!stuckScenes?.length) return

    fastify.log.warn({ count: stuckScenes.length }, 'recover-stuck-scenes: recovering stuck scenes')
    const userIdBySpace: Record<string, string | undefined> = {}
    for (const s of stuckScenes as any[]) userIdBySpace[s.space_id] = (s.properties as any)?.user_id

    const result = await recoverStuckScenes(stuckScenes as any[], userIdBySpace, {
      supabase: fastify.supabase,
      queue: (fastify as any).uploadQueue,
      redis: (fastify as any).redis,
      log: fastify.log,
    })
    fastify.log.info(result, 'recover-stuck-scenes: done')
  },
}

/**
 * All cleanup tasks
 */
/**
 * Quote deposits still waiting: asks Paystack about checkouts the webhook
 * and the return page missed. Every 10 minutes; does nothing unless the
 * quote engine and its Paystack key are set.
 */
export const quotePaymentRecheckTask: CleanupTask = {
  name: 'quote-payment-recheck',
  schedule: '*/10 * * * *',
  execute: async (fastify: FastifyInstance) => {
    if (process.env.QUOTE_ENGINE_ENABLED !== '1' || !process.env.QUOTE_PAYSTACK_SECRET_KEY) return
    const { recheckPayments, paymentDeps } = await import('../quote/payments.js')
    const { supabaseJobStore } = await import('../quote/jobStore.js')
    const { supabaseDeskStore } = await import('../quote/deskStore.js')
    const { supabaseStore } = await import('../quote/supabaseStore.js')
    const deps = paymentDeps({
      jobs: supabaseJobStore(fastify.supabase), desk: supabaseDeskStore(fastify.supabase),
      store: supabaseStore(fastify.supabase), log: fastify.log,
    })
    const { checked, paid } = await recheckPayments(deps)
    if (checked) fastify.log.info({ checked, paid }, 'quote payments rechecked')
  },
}

/**
 * Quote follow-ups: sends the reminder steps that are due (unfinished
 * form, quote nudges, expiry, after delivery). Every 5 minutes, so the
 * 15-minute reminder goes within 15-20 minutes. Does nothing unless the
 * quote engine is on.
 */
export const quoteFollowupsTask: CleanupTask = {
  name: 'quote-followups',
  schedule: '*/5 * * * *',
  execute: async (fastify: FastifyInstance) => {
    if (process.env.QUOTE_ENGINE_ENABLED !== '1') return
    const { runFollowups, messagingDeps } = await import('../quote/messaging.js')
    const { supabaseFollowupStore } = await import('../quote/followupStore.js')
    const { supabaseJobStore } = await import('../quote/jobStore.js')
    const { supabaseDeskStore } = await import('../quote/deskStore.js')
    const { supabaseStore } = await import('../quote/supabaseStore.js')
    const { alertConfigFromEnv } = await import('../quote/alerts.js')
    const { sendPlainEmail } = await import('../email/index.js')
    const deps = messagingDeps({
      store: supabaseStore(fastify.supabase), desk: supabaseDeskStore(fastify.supabase), jobs: supabaseJobStore(fastify.supabase),
      followups: supabaseFollowupStore(fastify.supabase), alerts: alertConfigFromEnv(sendPlainEmail), log: fastify.log,
    })
    const result = await runFollowups(deps)
    if (result.ran || result.expired) fastify.log.info(result, 'quote follow-ups ran')
  },
}

/**
 * Retention clean-up: deletes the details of leads who never booked, once
 * they pass the confirmed period (qe_settings 'retention': 90 days for an
 * unfinished form, 12 months for a quote never booked). Booked leads are
 * never touched. 00:30 UTC is 03:30 in Nairobi. Only when the quote engine is on.
 */
export const quoteRetentionTask: CleanupTask = {
  name: 'quote-retention',
  schedule: '30 0 * * *',
  execute: async (fastify: FastifyInstance) => {
    if (process.env.QUOTE_ENGINE_ENABLED !== '1') return
    const { runRetention, supabasePrivacyStore } = await import('../quote/privacyStore.js')
    const result = await runRetention(supabasePrivacyStore(fastify.supabase), new Date(), fastify.log)
    fastify.log.info(result, 'quote retention clean-up ran')
  },
}

export const cleanupTasks: CleanupTask[] = [
  failedMediaCleanupTask,
  orphanMediaCleanupTask,
  stalePendingUploadCleanupTask,
  stuckMediaRecoveryTask,
  stuckSceneRecoveryTask,
  quotePaymentRecheckTask,
  quoteFollowupsTask,
  quoteRetentionTask,
]
