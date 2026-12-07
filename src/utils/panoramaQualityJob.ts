import type { PanoramaQualityLook } from './panoramaQuality.js'

export type PanoramaQualityStage = 'queued' | 'analysing' | 'enhancing' | 'preview' | 'uploading' | 'ready' | 'failed'

export type PanoramaQualityStatus = {
  sceneId: string
  variant: string
  look: PanoramaQualityLook
  stage: PanoramaQualityStage
  progress: number
  beforeUrl?: string | null
  previewUrl?: string
  message?: string
  updatedAt: string
}

type QualityRedis = {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options?: any): Promise<string | null>
  setEx(key: string, seconds: number, value: string): Promise<any>
  expire(key: string, seconds: number): Promise<any>
  del(key: string): Promise<any>
}

const STATUS_TTL_SECONDS = 24 * 60 * 60
// A large whole-tour request can wait behind many panoramas on a single worker.
// Keep the duplicate guard longer than that queue window; each progress update
// refreshes it, and completion/final failure releases it immediately.
const ACTIVE_TTL_SECONDS = 6 * 60 * 60

export const panoramaQualityActiveKey = (sceneId: string) => `panorama-quality:active:${sceneId}`
export const panoramaQualityStatusKey = (sceneId: string, variant: string) => `panorama-quality:status:${sceneId}:${variant}`

export async function readPanoramaQualityStatus(
  redis: Pick<QualityRedis, 'get'>,
  sceneId: string,
  variant: string,
): Promise<PanoramaQualityStatus | null> {
  const raw = await redis.get(panoramaQualityStatusKey(sceneId, variant))
  if (!raw) return null
  try { return JSON.parse(raw) as PanoramaQualityStatus } catch { return null }
}

/** Atomically allows only one panorama finish per scene at a time. */
export async function claimPanoramaQuality(
  redis: Pick<QualityRedis, 'set'>,
  sceneId: string,
  variant: string,
): Promise<boolean> {
  return await redis.set(panoramaQualityActiveKey(sceneId), variant, { NX: true, EX: ACTIVE_TTL_SECONDS }) === 'OK'
}

export async function writePanoramaQualityStatus(
  redis: Pick<QualityRedis, 'get' | 'setEx' | 'expire'>,
  sceneId: string,
  variant: string,
  patch: Partial<PanoramaQualityStatus> & Pick<PanoramaQualityStatus, 'look' | 'stage' | 'progress'>,
): Promise<PanoramaQualityStatus> {
  const previous = await readPanoramaQualityStatus(redis, sceneId, variant)
  const next: PanoramaQualityStatus = {
    ...previous,
    ...patch,
    sceneId,
    variant,
    progress: Math.max(0, Math.min(100, Math.round(patch.progress))),
    updatedAt: new Date().toISOString(),
  }
  await redis.setEx(panoramaQualityStatusKey(sceneId, variant), STATUS_TTL_SECONDS, JSON.stringify(next))
  if (next.stage !== 'ready' && next.stage !== 'failed') {
    await redis.expire(panoramaQualityActiveKey(sceneId), ACTIVE_TTL_SECONDS)
  }
  return next
}

/** Releases the lock only when it still belongs to this exact variant. */
export async function releasePanoramaQuality(
  redis: Pick<QualityRedis, 'get' | 'del'>,
  sceneId: string,
  variant: string,
): Promise<void> {
  if (await redis.get(panoramaQualityActiveKey(sceneId)) === variant) {
    await redis.del(panoramaQualityActiveKey(sceneId))
  }
}
