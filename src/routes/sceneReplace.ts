import { FastifyInstance } from 'fastify'
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { checkFileSizeLimit, checkStorageQuota, checkUserQuota } from '../utils/quotas.js'

// Replace a scene's photo, keeping everything attached to the scene: its id,
// name, hotspots (navigation, info, land), spotlights, guided-visit steps,
// floor-plan pin and settings all stay. Same path as the AI photo edit: the
// scene points at the new image and is re-tiled into a fresh folder (variant),
// so viewers switch over once the new tiles are ready.
//
//   1. POST /scenes/:sceneId/replace-image/upload-url  → a presigned PUT
//   2. the browser PUTs the photo
//   3. POST /scenes/:sceneId/replace-image { key }      → re-tile, 202 { variant }

const sceneParams = z.object({ sceneId: z.string().uuid() })
const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as const
const UploadBody = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  fileSize: z.number().int().positive(),
}).strict()
const ReplaceBody = z.union([
  z.object({ key: z.string().max(300) }).strict(),
  // Undo / redo: go back to a photo this scene had before (and its AI-edit original).
  z.object({ restore: z.object({ raw: z.string().url().max(600), original: z.string().url().max(600).nullable().optional() }).strict() }).strict(),
])

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
/** The storage key of a media URL, or null for any other host. */
export function mediaKey(url: string): string | null {
  const media = process.env.MEDIA_DOMAIN || 'https://media.viewora.software'
  return url.startsWith(media + '/') ? decodeURIComponent(url.slice(media.length + 1)).split('?')[0] : null
}

/** The only keys step 3 accepts: this scene's own replace folder. */
export function replaceKeyPattern(spaceId: string, sceneId: string): RegExp {
  return new RegExp(`^spaces/${spaceId}/scenes/${sceneId}/replace/(${UUID})\\.(jpg|png|webp)$`)
}

export default async function sceneReplaceRoutes(
  fastify: FastifyInstance,
  opts: { sign?: (cmd: PutObjectCommand) => Promise<string> } = {},
) {
  const sign = opts.sign ?? ((cmd: PutObjectCommand) => getSignedUrl(fastify.s3, cmd, { expiresIn: 900 }))

  async function ownedScene(sceneId: string, userId: string) {
    const { data } = await fastify.supabase
      .from('scenes')
      .select('id, space_id, status, raw_image_url, properties!inner(user_id)')
      .eq('id', sceneId)
      .eq('properties.user_id', userId)
      .maybeSingle()
    return data as { id: string; space_id: string; status: string; raw_image_url: string | null } | null
  }

  fastify.post('/scenes/:sceneId/replace-image/upload-url', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParams, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, UploadBody, req.body ?? {})
    if (!body) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })

    const { plan, canWrite, isGrace } = await checkUserQuota(fastify, userId)
    if (isGrace) return reply.code(403).send({ statusMessage: 'Uploads are disabled during the grace period. Please renew your subscription.' })
    if (!canWrite) return reply.code(403).send({ statusMessage: 'Your subscription is not active. Please check your billing status.' })
    if (!checkFileSizeLimit(plan, body.fileSize)) return reply.code(413).send({ statusMessage: 'That photo is larger than your plan allows for one upload.' })
    if (!(await checkStorageQuota(fastify, userId, body.fileSize, plan))) {
      return reply.code(403).send({ statusMessage: 'Your storage is full. Remove some photos or upgrade your plan.' })
    }

    const bucket = process.env.R2_BUCKET_NAME
    if (!bucket) return reply.code(500).send({ statusMessage: 'Storage configuration error' })
    const key = `spaces/${scene.space_id}/scenes/${scene.id}/replace/${randomUUID()}.${TYPES[body.contentType]}`
    try {
      const uploadUrl = await sign(new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: body.contentType }))
      return reply.send({ uploadUrl, key })
    } catch (err) {
      fastify.log.error(err)
      return reply.code(500).send({ statusMessage: 'Failed to generate upload URL' })
    }
  })

  fastify.post('/scenes/:sceneId/replace-image', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const userId = (req.user as any).sub
    const params = parseWithSchema(reply, sceneParams, (req as any).params)
    if (!params) return
    const body = parseWithSchema(reply, ReplaceBody, req.body ?? {})
    if (!body) return
    const scene = await ownedScene(params.sceneId, userId)
    if (!scene) return reply.code(404).send({ statusMessage: 'Scene not found' })
    if (!fastify.uploadQueue) return reply.code(503).send({ statusMessage: 'Background processing is unavailable right now.' })
    let size = 0
    const exists = async (key: string) => {
      try {
        const head: any = await fastify.s3.send(new HeadObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: key }))
        size = Number(head?.ContentLength ?? 0)
        return true
      } catch { return false }
    }
    let newUpload = false

    let rawImageUrl: string
    let original: string | null = null
    let variant: string
    if ('key' in body) {
      const m = body.key.match(replaceKeyPattern(scene.space_id, scene.id))
      if (!m) return reply.code(400).send({ statusMessage: 'That upload is not for this scene.' })
      // The photo must really be there (the browser's PUT finished).
      if (!(await exists(body.key))) return reply.code(400).send({ statusMessage: 'The new photo has not finished uploading. Try again.' })
      rawImageUrl = `${process.env.MEDIA_DOMAIN || 'https://media.viewora.software'}/${body.key}`
      variant = `replace-${m[1]}`
      newUpload = scene.raw_image_url !== rawImageUrl
    } else {
      // Only a photo of this scene: in its own folder, or the tour's own upload.
      const ok = async (url: string) => {
        const key = mediaKey(url)
        if (!key || key.includes('..')) return false
        if (!key.startsWith(`spaces/${scene.space_id}/scenes/${scene.id}/`)) {
          const { data: media } = await fastify.supabase.from('property_media')
            .select('id').eq('property_id', scene.space_id).eq('public_url', url).maybeSingle()
          if (!media) return false
        }
        return exists(key)
      }
      if (!(await ok(body.restore.raw))) return reply.code(400).send({ statusMessage: 'That photo is no longer available for this scene.' })
      if (body.restore.original && !(await ok(body.restore.original))) return reply.code(400).send({ statusMessage: 'That photo is no longer available for this scene.' })
      rawImageUrl = body.restore.raw
      original = body.restore.original ?? null
      variant = `restore-${randomUUID()}`
    }

    const { error } = await fastify.supabase.from('scenes')
      // A new photo: AI-edit undo would bring back the old one, so it's cleared.
      // Going back to an earlier photo brings back its AI-edit original too.
      .update({ raw_image_url: rawImageUrl, original_raw_image_url: original })
      .eq('id', scene.id)
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to replace the photo' })
    }
    // The scene no longer shows the photo it was made from: a re-upload of
    // that photo must not be skipped as already here. Best effort (the
    // column only exists once migration-scene-source-hash.sql has run).
    await fastify.supabase.from('scenes').update({ source_hash: null }).eq('id', scene.id)
      .then(({ error: e }: any) => { if (e && !/42703|PGRST204|source_hash/i.test(`${e.code} ${e.message}`)) fastify.log.warn({ err: e.message }, 'replace-image: fingerprint not cleared') }, () => {})
    // A new photo counts toward storage (freed when the scene is deleted).
    if (newUpload && size > 0) {
      await fastify.supabase.rpc('increment_storage_usage', { u_id: userId, bytes: size })
        .then(({ error }: any) => { if (error) fastify.log.warn({ err: error.message }, 'replace-image: storage not counted') })
      await (fastify as any).redis?.del(`billing:status:${userId}`).catch(() => {})
    }
    await fastify.uploadQueue.add('tile-scene', {
      sceneId: scene.id, rawImageUrl, spaceId: scene.space_id, userId, variant,
    }, { attempts: 3, backoff: { type: 'exponential', delay: 5000 } })
    // The editor polls the scene until tile_manifest_url contains this variant.
    return reply.code(202).send({ variant })
  })
}
