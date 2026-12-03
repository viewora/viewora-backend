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
const ReplaceBody = z.object({ key: z.string().max(300) }).strict()

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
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
      .select('id, space_id, status, properties!inner(user_id)')
      .eq('id', sceneId)
      .eq('properties.user_id', userId)
      .maybeSingle()
    return data as { id: string; space_id: string; status: string } | null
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
    const m = body.key.match(replaceKeyPattern(scene.space_id, scene.id))
    if (!m) return reply.code(400).send({ statusMessage: 'That upload is not for this scene.' })
    if (!fastify.uploadQueue) return reply.code(503).send({ statusMessage: 'Background processing is unavailable right now.' })

    // The photo must really be there (the browser's PUT finished).
    try {
      await fastify.s3.send(new HeadObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: body.key }))
    } catch {
      return reply.code(400).send({ statusMessage: 'The new photo has not finished uploading. Try again.' })
    }

    const media = process.env.MEDIA_DOMAIN || 'https://media.viewora.software'
    const rawImageUrl = `${media}/${body.key}`
    const variant = `replace-${m[1]}`
    const { error } = await fastify.supabase.from('scenes')
      // A different photo: AI-edit undo would bring back the old one, so it's cleared.
      .update({ raw_image_url: rawImageUrl, original_raw_image_url: null })
      .eq('id', scene.id)
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Failed to replace the photo' })
    }
    await fastify.uploadQueue.add('tile-scene', {
      sceneId: scene.id, rawImageUrl, spaceId: scene.space_id, userId, variant,
    }, { attempts: 3, backoff: { type: 'exponential', delay: 5000 } })
    // The editor polls the scene until tile_manifest_url contains this variant.
    return reply.code(202).send({ variant })
  })
}
