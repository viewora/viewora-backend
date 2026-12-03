import { DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3'
import { sceneStoragePrefixes, filesStillUsed } from './sceneStorage.js'

// Deleting a scene can be undone for a while. The rows go at once (the tour
// shows it gone), but a copy of them rides in a delayed queue job, and the
// files and storage accounting are only freed when that job runs. Restoring
// removes the job and puts the rows back with their own ids, so links,
// hotspots and highlights come back exactly as they were.

export const PURGE_SCENE_JOB = 'purge-deleted-scene'
export const TRASH_GRACE_MS = 30 * 60 * 1000
export const purgeJobId = (sceneId: string) => `purge-scene-${sceneId}`

export interface SceneSnapshot {
  scene: Record<string, any>
  /** The scene's own hotspots. */
  hotspots: Record<string, any>[]
  /** Arrows in other scenes that led here (the CASCADE removes them too). */
  incoming: Record<string, any>[]
  spotlights: Record<string, any>[]
  spotlightFiles: Record<string, any>[]
  mapIntelligence: Record<string, any>[]
}

export interface PurgeSceneData {
  sceneId: string
  spaceId: string
  userId: string
  uploadedUrl: string | null
  mediaRecord: { id: string; storage_key: string | null; file_size_bytes: number | null } | null
  /** Storage folders of the scene (see sceneStoragePrefixes). */
  storage: { raw_image_url?: string | null; original_raw_image_url?: string | null; thumbnail_url?: string | null; tile_manifest_url?: string | null; tile_medium_manifest_url?: string | null }
  snapshot: SceneSnapshot | null
}

type Db = any

/** A photo uploaded with "Replace photo" (counted in storage when it arrived). */
export function isReplacedPhotoKey(key: string, sceneId: string): boolean {
  return key.includes(`/scenes/${sceneId}/replace/`)
}
type Log = { info: (...a: any[]) => void; warn: (...a: any[]) => void; error: (...a: any[]) => void }

/** Everything the delete cascade removes, read just before the delete. */
export async function snapshotScene(db: Db, sceneId: string): Promise<SceneSnapshot | null> {
  const [scene, own, incoming, spot, files, intel] = await Promise.all([
    db.from('scenes').select('*').eq('id', sceneId).maybeSingle(),
    db.from('hotspots').select('*').eq('scene_id', sceneId),
    db.from('hotspots').select('*').eq('target_scene_id', sceneId),
    db.from('scene_spotlights').select('*').eq('scene_id', sceneId),
    db.from('scene_spotlight_files').select('*').eq('scene_id', sceneId),
    db.from('scene_map_intelligence').select('*').eq('scene_id', sceneId),
  ])
  if (!scene?.data) return null
  return {
    scene: scene.data,
    hotspots: own?.data ?? [],
    incoming: (incoming?.data ?? []).filter((h: any) => h.scene_id !== sceneId),
    spotlights: spot?.data ?? [],
    spotlightFiles: files?.data ?? [],
    mapIntelligence: intel?.data ?? [],
  }
}

/**
 * Puts a deleted scene back. Its place in the order may have been taken
 * meanwhile, then it goes last. Arrows from scenes that are gone themselves
 * are skipped. Returns the scene row, or throws when the scene row can't go back.
 */
export async function restoreSceneRows(db: Db, snap: SceneSnapshot, log?: Log): Promise<Record<string, any>> {
  let row = { ...snap.scene }
  let ins = await db.from('scenes').insert(row).select().single()
  if (ins.error?.code === '23505') {
    const { data: last } = await db.from('scenes').select('order_index')
      .eq('space_id', row.space_id).order('order_index', { ascending: false }).limit(1).maybeSingle()
    row = { ...row, order_index: Number(last?.order_index ?? -1) + 1 }
    ins = await db.from('scenes').insert(row).select().single()
  }
  if (ins.error || !ins.data) throw new Error(ins.error?.message || 'Could not put the scene back')

  const optional = async (table: string, rows: any[]) => {
    if (!rows.length) return
    const { error } = await db.from(table).insert(rows)
    if (error) log?.warn({ table, err: error.message, sceneId: row.id }, '[restore-scene] some rows did not come back')
  }
  await optional('hotspots', snap.hotspots)
  if (snap.incoming.length) {
    const from = [...new Set(snap.incoming.map(h => h.scene_id))]
    const { data: still } = await db.from('scenes').select('id').in('id', from)
    const alive = new Set((still ?? []).map((s: any) => s.id))
    await optional('hotspots', snap.incoming.filter(h => alive.has(h.scene_id)))
  }
  await optional('scene_spotlights', snap.spotlights)
  await optional('scene_spotlight_files', snap.spotlightFiles)
  await optional('scene_map_intelligence', snap.mapIntelligence)
  return ins.data
}

/**
 * Frees what a deleted scene used: its upload row and storage count, and its
 * files in R2. Skipped when the scene was restored meanwhile.
 */
export async function purgeDeletedScene(
  deps: { supabase: Db; s3: S3Client; log: Log; delCache?: (key: string) => Promise<unknown> },
  data: PurgeSceneData,
): Promise<'purged' | 'restored'> {
  const { supabase, s3, log } = deps
  const { sceneId, spaceId, userId, uploadedUrl, mediaRecord } = data
  const { data: back } = await supabase.from('scenes').select('id').eq('id', sceneId).maybeSingle()
  if (back) return 'restored'

  // A copy of this scene in another tour ("Add to existing tour") shares its files.
  const prefixes = sceneStoragePrefixes(spaceId, { ...data.storage, id: sceneId })
  const shared = await filesStillUsed(
    supabase, prefixes,
    mediaRecord?.storage_key ? [mediaRecord.storage_key] : [],
    mediaRecord ? [mediaRecord.id] : [], log as any,
  )
  const keepUpload = !!mediaRecord?.storage_key && shared.has(mediaRecord.storage_key)

  if (mediaRecord && keepUpload && uploadedUrl) {
    // Hand the upload row to a tour that still shows it, so storage stays counted
    // and deleting that copy later frees the file.
    try {
      const { data: heir } = await supabase
        .from('scenes').select('space_id')
        .or(`raw_image_url.eq."${uploadedUrl}",original_raw_image_url.eq."${uploadedUrl}"`)
        .limit(1).maybeSingle()
      if (heir?.space_id) {
        await supabase.from('property_media').update({ property_id: heir.space_id }).eq('id', mediaRecord.id)
      }
    } catch (err) {
      log.warn(err, `Could not hand over the upload of scene ${sceneId}`)
    }
  } else if (mediaRecord) {
    try {
      await supabase.from('property_media').delete().eq('id', mediaRecord.id)
      if (mediaRecord.file_size_bytes) {
        await supabase.rpc('decrement_storage_usage', { u_id: userId, bytes: Number(mediaRecord.file_size_bytes) })
      }
    } catch (err) {
      log.error(err, `Failed to release storage for scene ${sceneId}`)
    }
  }

  // Bust billing cache so next quota check sees the freed storage
  await deps.delCache?.(`billing:status:${userId}`)?.catch?.(() => {})

  // Clean up R2: tiles directory + original panorama
  const bucketName = process.env.R2_BUCKET_NAME
  if (!bucketName) return 'purged'
  // Photos put in with "Replace photo" were counted when they arrived (replace/ folder).
  let replacedBytes = 0
  // A scene moved from another tour keeps its files in that tour's folder.
  for (const tilesPrefix of prefixes) {
    if (shared.has(tilesPrefix)) continue
    try {
      // Paged: AI-edited scenes keep one tile set per version, easily >1000 objects
      let token: string | undefined
      do {
        const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucketName, Prefix: tilesPrefix, ContinuationToken: token }))
        const objects = (listed.Contents ?? []).filter(o => o.Key).map(o => ({ Key: o.Key as string }))
        for (const o of listed.Contents ?? []) if (o.Key && isReplacedPhotoKey(o.Key, sceneId)) replacedBytes += Number(o.Size ?? 0)
        if (objects.length > 0) {
          await s3.send(new DeleteObjectsCommand({ Bucket: bucketName, Delete: { Objects: objects } }))
        }
        token = listed.IsTruncated ? listed.NextContinuationToken : undefined
      } while (token)
    } catch (err) {
      log.error(err, `Failed to delete R2 tiles for scene ${sceneId}`)
    }
  }
  if (replacedBytes > 0) {
    try {
      await supabase.rpc('decrement_storage_usage', { u_id: userId, bytes: replacedBytes })
      await deps.delCache?.(`billing:status:${userId}`)?.catch?.(() => {})
    } catch (err) {
      log.error(err, `Failed to release replaced-photo storage for scene ${sceneId}`)
    }
  }
  if (mediaRecord?.storage_key && !keepUpload) {
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucketName, Key: mediaRecord.storage_key }))
    } catch (err) {
      log.error(err, `Failed to delete R2 panorama for scene ${sceneId}`)
    }
  }
  return 'purged'
}
