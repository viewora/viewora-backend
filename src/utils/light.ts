import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import type { S3Client } from '@aws-sdk/client-s3'
import { download, get, put } from './aiImageEdit.js'
import { RetouchRefused, waitReady, workerUrl } from './retouch.js'

// Light: brighten a dark 360° photo and tone down glare, with the retouch
// worker's /light (local tone mapping, no AI model, no paid service).
//
//   1. session — we store a 4096 px copy of the panorama in R2 (source.jpg).
//   2. preview — each slider change sends that copy to the worker and returns a
//      2560 px result straight to the browser (nothing stored per preview).
//   3. apply   — a worker job sends the full panorama with the same settings,
//      saves the result as a new file and re-tiles. The worker computes its
//      brightness map at 4096 px for both, so the saved photo matches the preview.
//      The original stays in scenes.original_raw_image_url ("Back to original").

export const LIGHT = {
  SOURCE_SIDE:      4096,     // preview source (and the worker's gain-map size)
  PREVIEW_SIDE:     2560,     // what the browser gets back
  SESSION_TTL_H:    24,
  previewTimeoutMs: 60_000,   // one preview: ~1–3 s once awake
  applyTimeoutMs:   300_000,  // a 70 MP panorama: ~10 s on 8 vCPU, up to ~1 min on 2
  wakeMs:           75_000,
} as const

export type LightParams = { exposure: number; shadows: number; highlights: number }

export type LightMeta = {
  sessionId:   string
  sceneId:     string
  spaceId:     string
  rawImageUrl: string   // the panorama the session was opened on (guards against stale applies)
  width:       number   // source.jpg size
  height:      number
  createdAt:   string
}

/** Whole-photo tools that share this session shape (a 4096 px copy for the screen). */
export type PhotoTool = 'light' | 'blur'

export function lightPrefix(spaceId: string, sceneId: string, sessionId: string, kind: PhotoTool = 'light') {
  return `spaces/${spaceId}/scenes/${sceneId}/${kind}/${sessionId}`
}

export async function readLightMeta(s3: S3Client, spaceId: string, sceneId: string, sessionId: string, kind: PhotoTool = 'light'): Promise<LightMeta | null> {
  try {
    return JSON.parse((await get(s3, `${lightPrefix(spaceId, sceneId, sessionId, kind)}/meta.json`)).toString('utf8'))
  } catch {
    return null
  }
}

export function isLightExpired(meta: LightMeta, now = Date.now()): boolean {
  return now - Date.parse(meta.createdAt) > LIGHT.SESSION_TTL_H * 3_600_000
}

export function isIdentity(p: LightParams): boolean {
  return p.exposure === 0 && p.shadows === 0 && p.highlights === 0
}

/** Settings rounded the way the worker rounds them (so equal settings give equal keys). */
export function roundParams(p: LightParams): LightParams {
  const r = (v: number) => Math.round(v * 1000) / 1000
  return { exposure: r(p.exposure), shadows: r(p.shadows), highlights: r(p.highlights) }
}

/** Short, stable id for a set of settings: the same settings always save to the same file. */
export function paramsId(p: LightParams): string {
  const q = roundParams(p)
  return createHash('sha256').update(`${q.exposure}|${q.shadows}|${q.highlights}`).digest('hex').slice(0, 12)
}

/** Where apply stores the new panorama (deterministic, so a retried job is idempotent). */
export function lightPanoramaKey(meta: Pick<LightMeta, 'spaceId' | 'sceneId' | 'sessionId'>, p: LightParams) {
  return `${lightPrefix(meta.spaceId, meta.sceneId, meta.sessionId)}/panorama-${paramsId(p)}.jpg`
}

/** Opens a Light session: stores a 4096 px copy of the panorama for previews. */
export async function createLightSession(opts: {
  s3: S3Client; spaceId: string; sceneId: string; rawImageUrl: string; kind?: PhotoTool
}): Promise<{ meta: LightMeta; sourceUrl: string }> {
  const raw = await download(opts.rawImageUrl)
  const source = await sharp(raw, { limitInputPixels: false })
    .rotate()
    .resize(LIGHT.SOURCE_SIDE, LIGHT.SOURCE_SIDE, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
    .toBuffer({ resolveWithObject: true })
  const meta: LightMeta = {
    sessionId:   randomUUID(),
    sceneId:     opts.sceneId,
    spaceId:     opts.spaceId,
    rawImageUrl: opts.rawImageUrl,
    width:       source.info.width,
    height:      source.info.height,
    createdAt:   new Date().toISOString(),
  }
  const prefix = lightPrefix(meta.spaceId, meta.sceneId, meta.sessionId, opts.kind)
  const sourceUrl = await put(opts.s3, `${prefix}/source.jpg`, source.data, 'image/jpeg')
  await put(opts.s3, `${prefix}/meta.json`, Buffer.from(JSON.stringify(meta)), 'application/json')
  return { meta, sourceUrl }
}

export type LightResult = { image: Buffer; params: LightParams; ms: number; width: number; height: number }

/** Sends a photo to the worker's /light. params = 'auto' lets the worker choose. */
export async function callLight(
  jpeg: Buffer,
  params: LightParams | 'auto',
  opts: { pano: boolean; outSide?: number; timeoutMs: number; wakeMs?: number },
): Promise<LightResult> {
  await waitReady(Date.now() + (opts.wakeMs ?? LIGHT.wakeMs), false)
  const header = { ...(params === 'auto' ? { auto: true } : params), pano: opts.pano, ...(opts.outSide ? { out_side: opts.outSide } : {}) }
  const res = await fetch(workerUrl('/light'), {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      Authorization:  `Bearer ${process.env.RETOUCH_SECRET}`,
      'X-Light':      JSON.stringify(header),
    },
    body: new Uint8Array(jpeg),
    signal: AbortSignal.timeout(opts.timeoutMs),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as any
    if (res.status === 422) throw new RetouchRefused(body.error || 'That photo could not be adjusted.')
    throw new Error(`light worker ${res.status}: ${body.error ?? 'failed'}`)
  }
  let result: any
  try { result = JSON.parse(res.headers.get('x-light-result') || '') } catch { throw new Error('light worker: missing result header') }
  const image = Buffer.from(await res.arrayBuffer())
  if (!image.length) throw new Error('light worker: empty image')
  return { image, params: roundParams(result.params), ms: result.ms, width: result.width, height: result.height }
}

/** Worker job: the full panorama with the chosen settings, saved under a deterministic key. */
export async function applyLight(s3: S3Client, meta: LightMeta, params: LightParams): Promise<string> {
  const raw = await download(meta.rawImageUrl)
  const out = await callLight(raw, params, { pano: true, timeoutMs: LIGHT.applyTimeoutMs, wakeMs: 120_000 })
  return put(s3, lightPanoramaKey(meta, params), out.image, 'image/jpeg')
}
