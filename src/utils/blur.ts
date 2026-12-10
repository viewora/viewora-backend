import { createHash } from 'node:crypto'
import type { S3Client } from '@aws-sdk/client-s3'
import { download, put } from './aiImageEdit.js'
import { RetouchRefused, waitReady, workerUrl } from './retouch.js'
import { lightPrefix, type LightMeta } from './light.js'

// Blur faces: find faces in a 360° photo (YuNet on the retouch worker) and blur
// the ones the owner keeps ticked, plus any areas they add (number plates,
// name badges). Free on every plan: it protects people's privacy.
//
//   1. session — a 4096 px copy for the screen (same as Light, under blur/). The
//                browser previews the blur itself; the worker does the real one.
//   2. detect  — the worker scans the full-size photo; faces come back as shares
//                of the photo's width / height, so they fit any display size.
//   3. apply   — a worker job blurs the chosen areas in the full photo, saves it
//                as a new file and re-tiles. The original stays in
//                scenes.original_raw_image_url ("Back to original").

export const BLUR = {
  MAX_AREAS:       300,
  detectTimeoutMs: 180_000,   // a 70 MP photo: ~10 s on 8 vCPU, up to ~45 s on 2
  applyTimeoutMs:  300_000,
  wakeMs:          75_000,
} as const

/** u, v: top-left corner; w, h: size. All as shares of the photo's width / height. */
export type Area = { u: number; v: number; w: number; h: number }
export type Face = Area & { score: number }

export const blurPrefix = (m: Pick<LightMeta, 'spaceId' | 'sceneId' | 'sessionId'>) =>
  lightPrefix(m.spaceId, m.sceneId, m.sessionId, 'blur')

const r6 = (v: number) => Math.round(v * 1e6) / 1e6

/** Areas in a fixed order and precision, so the same choice always gives the same id. */
export function normaliseAreas(areas: Area[]): Area[] {
  return areas
    .map(a => ({ u: r6(a.u), v: r6(a.v), w: r6(a.w), h: r6(a.h) }))
    .sort((a, b) => a.v - b.v || a.u - b.u || a.w - b.w || a.h - b.h)
}

export function areasId(areas: Area[]): string {
  return createHash('sha256').update(JSON.stringify(normaliseAreas(areas))).digest('hex').slice(0, 12)
}

/** Where apply stores the new panorama (deterministic, so a retried job is idempotent). */
export function blurPanoramaKey(meta: Pick<LightMeta, 'spaceId' | 'sceneId' | 'sessionId'>, areas: Area[]) {
  return `${blurPrefix(meta)}/panorama-${areasId(areas)}.jpg`
}

async function post(path: '/faces' | '/blur', jpeg: Buffer, headerName: string, header: object, timeoutMs: number, wakeMs: number) {
  await waitReady(Date.now() + wakeMs, false)
  const res = await fetch(workerUrl(path), {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      Authorization:  `Bearer ${process.env.RETOUCH_SECRET}`,
      [headerName]:   JSON.stringify(header),
    },
    body: new Uint8Array(jpeg),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as any
    if (res.status === 422) throw new RetouchRefused(body.error || 'That photo could not be processed.')
    throw new Error(`worker ${path} ${res.status}: ${body.error ?? 'failed'}`)
  }
  return res
}

/** Faces in a photo, as shares of its size (u, v = top-left). */
export async function callFaces(jpeg: Buffer, pano: boolean, wakeMs: number = BLUR.wakeMs): Promise<{ faces: Face[]; ms: number }> {
  const res = await post('/faces', jpeg, 'X-Faces', { pano }, BLUR.detectTimeoutMs, wakeMs)
  const body = await res.json() as any
  if (!Array.isArray(body.faces)) throw new Error('worker /faces: no faces list')
  return { faces: body.faces, ms: body.ms }
}

/** The photo with the given areas blurred (full size unless outSide is set). */
export async function callBlur(jpeg: Buffer, areas: Area[], opts: { pano: boolean; outSide?: number; timeoutMs: number; wakeMs?: number }): Promise<Buffer> {
  const header = { pano: opts.pano, boxes: normaliseAreas(areas), ...(opts.outSide ? { out_side: opts.outSide } : {}) }
  const res = await post('/blur', jpeg, 'X-Blur', header, opts.timeoutMs, opts.wakeMs ?? BLUR.wakeMs)
  const image = Buffer.from(await res.arrayBuffer())
  if (!image.length) throw new Error('worker /blur: empty image')
  return image
}

/** Worker job: the full panorama with the chosen areas blurred, saved under a deterministic key. */
export async function applyBlur(s3: S3Client, meta: LightMeta, areas: Area[]): Promise<string> {
  const raw = await download(meta.rawImageUrl)
  const out = await callBlur(raw, areas, { pano: true, timeoutMs: BLUR.applyTimeoutMs, wakeMs: 120_000 })
  return put(s3, blurPanoramaKey(meta, areas), out, 'image/jpeg')
}
