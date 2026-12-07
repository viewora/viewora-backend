export type AutoLinkStage = 'queued' | 'analysing' | 'ready' | 'partial' | 'failed'

export type AutoLinkFailedScene = { sceneId: string; sceneName: string; reason: string }

export type AutoLinkRunStatus = {
  runId: string
  spaceId: string
  userId: string
  stage: AutoLinkStage
  progress: number
  total: number
  completed: number
  failed: number
  currentScene?: string
  message: string
  result?: Record<string, unknown>
  failedScenes?: AutoLinkFailedScene[]
  refunded?: boolean
  appliedAt?: string
  updatedAt: string
}

type AutoLinkRedis = {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options?: any): Promise<string | null>
  setEx(key: string, seconds: number, value: string): Promise<any>
  expire(key: string, seconds: number): Promise<any>
  del(key: string): Promise<any>
}

const STATUS_TTL = 24 * 60 * 60
const ACTIVE_TTL = 6 * 60 * 60

export const autoLinkActiveKey = (spaceId: string) => `auto-link:active:${spaceId}`
export const autoLinkLatestKey = (spaceId: string) => `auto-link:latest:${spaceId}`
export const autoLinkStatusKey = (runId: string) => `auto-link:status:${runId}`
export const autoLinkCheckpointKey = (runId: string) => `auto-link:checkpoint:${runId}`

export async function claimAutoLinkRun(redis: Pick<AutoLinkRedis, 'set' | 'setEx'>, spaceId: string, runId: string) {
  const claimed = await redis.set(autoLinkActiveKey(spaceId), runId, { NX: true, EX: ACTIVE_TTL }) === 'OK'
  if (claimed) await redis.setEx(autoLinkLatestKey(spaceId), STATUS_TTL, runId)
  return claimed
}

export async function readAutoLinkStatus(redis: Pick<AutoLinkRedis, 'get'>, runId: string): Promise<AutoLinkRunStatus | null> {
  const raw = await redis.get(autoLinkStatusKey(runId))
  if (!raw) return null
  try { return JSON.parse(raw) as AutoLinkRunStatus } catch { return null }
}

export async function readLatestAutoLinkStatus(redis: Pick<AutoLinkRedis, 'get'>, spaceId: string) {
  const runId = await redis.get(autoLinkLatestKey(spaceId))
  return runId ? readAutoLinkStatus(redis, runId) : null
}

export async function writeAutoLinkStatus(
  redis: Pick<AutoLinkRedis, 'get' | 'setEx' | 'expire'>,
  runId: string,
  patch: Partial<AutoLinkRunStatus> & Pick<AutoLinkRunStatus, 'spaceId' | 'userId' | 'stage'>,
) {
  const previous = await readAutoLinkStatus(redis, runId)
  const next: AutoLinkRunStatus = {
    runId,
    total: 0,
    completed: 0,
    failed: 0,
    message: '',
    ...previous,
    ...patch,
    progress: Math.max(0, Math.min(100, Math.round(patch.progress ?? previous?.progress ?? 0))),
    updatedAt: new Date().toISOString(),
  }
  await redis.setEx(autoLinkStatusKey(runId), STATUS_TTL, JSON.stringify(next))
  if (next.stage === 'queued' || next.stage === 'analysing') await redis.expire(autoLinkActiveKey(next.spaceId), ACTIVE_TTL)
  return next
}

export async function releaseAutoLinkRun(redis: Pick<AutoLinkRedis, 'get' | 'del'>, spaceId: string, runId: string) {
  if (await redis.get(autoLinkActiveKey(spaceId)) === runId) await redis.del(autoLinkActiveKey(spaceId))
}

export async function readAutoLinkCheckpoint<T>(redis: Pick<AutoLinkRedis, 'get'>, runId: string): Promise<Record<string, T>> {
  const raw = await redis.get(autoLinkCheckpointKey(runId))
  if (!raw) return {}
  try { return JSON.parse(raw) as Record<string, T> } catch { return {} }
}

export async function writeAutoLinkCheckpoint<T>(redis: Pick<AutoLinkRedis, 'setEx'>, runId: string, value: Record<string, T>) {
  await redis.setEx(autoLinkCheckpointKey(runId), STATUS_TTL, JSON.stringify(value))
}
