import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import type { S3Client } from '@aws-sdk/client-s3'
import { download, get, put, rectFootprint, viewForRegion, type SphericalPoint } from './aiImageEdit.js'
import {
  type ViewSpec, extractFootprint, renderPerspective, sphericalToViewPixel, viewFootprint, writeFootprint,
} from './panoViews.js'

// Retouch: erase things from a 360° photo (sand, a spill, a bin) with our own
// LaMa worker (retouch-worker/), no paid AI.
//
//   1. session — the owner draws a rough box on the 360° view. We render a flat
//      crop of that area at the photo's native resolution and store it in R2.
//   2. erase   — the owner brushes on the flat crop; the worker fills the brush.
//      Steps stack (brush again to refine) and can be undone. The worker returns
//      the alpha it used, and we keep the running maximum of it.
//   3. apply   — a worker job blends the last step into the full panorama using
//      that alpha (so the panorama gets exactly the soft edge the owner saw),
//      saves it as a new file and re-tiles. The original stays in
//      scenes.original_raw_image_url, so "Back to original" still works.

export const RETOUCH = {
  MIN_CROP:     1024,   // never below this: small selections still get room to brush
  MAX_CROP:     3072,   // browser canvas + worker memory ceiling
  JPEG_QUALITY: 95,     // every apply re-encodes the panorama: keep generational loss low
  SESSION_TTL_H: 24,
  MAX_STEPS:    30,
  // A full-size erase is ~15 s per 1024 px pass on 8 vCPU and up to 4x that on 2 vCPU;
  // a view with three far-apart spots runs three passes.
  eraseTimeoutMs: 240_000,
} as const

export type RetouchMeta = {
  sessionId:   string
  sceneId:     string
  spaceId:     string
  rawImageUrl: string        // the panorama the crop was cut from (guards against stale applies)
  view:        ViewSpec
  region:      { x0: number; y0: number; x1: number; y1: number }   // the drawn box, in crop pixels
  createdAt:   string
  steps:       number[]      // step numbers still in the undo stack; files are step-<n>.jpg + alpha-<n>.png
  nextStep:    number
}

export function sessionPrefix(spaceId: string, sceneId: string, sessionId: string) {
  return `spaces/${spaceId}/scenes/${sceneId}/retouch/${sessionId}`
}

/** Crop side that keeps the panorama's own sharpness at the view centre. */
export function nativeCropSize(fullW: number, fovDeg: number): number {
  const px = (fullW / Math.PI) * Math.tan((fovDeg / 2) * Math.PI / 180)
  return Math.round(Math.min(RETOUCH.MAX_CROP, Math.max(RETOUCH.MIN_CROP, px)))
}

/** Camera for the drawn box, at native resolution. */
export function retouchView(corners: SphericalPoint[], fullW: number) {
  const base = viewForRegion(corners)               // 1024 px, with surroundings
  const size = nativeCropSize(fullW, base.view.fovDeg)
  const k = size / base.view.size
  return {
    view:   { ...base.view, size } as ViewSpec,
    region: { x0: base.mask.x0 * k, y0: base.mask.y0 * k, x1: base.mask.x1 * k, y1: base.mask.y1 * k },
  }
}

export async function readMeta(s3: S3Client, spaceId: string, sceneId: string, sessionId: string): Promise<RetouchMeta | null> {
  try {
    return JSON.parse((await get(s3, `${sessionPrefix(spaceId, sceneId, sessionId)}/meta.json`)).toString()) as RetouchMeta
  } catch {
    return null
  }
}

export async function writeMeta(s3: S3Client, meta: RetouchMeta) {
  // meta.json changes on every step: it must never be served from cache
  const key = `${sessionPrefix(meta.spaceId, meta.sceneId, meta.sessionId)}/meta.json`
  await put(s3, key, Buffer.from(JSON.stringify(meta)), 'application/json')
}

export function stepUrl(base: string, meta: RetouchMeta): string {
  const n = meta.steps.at(-1)
  return `${base}/${sessionPrefix(meta.spaceId, meta.sceneId, meta.sessionId)}/${n === undefined ? 'before.jpg' : `step-${n}.jpg`}`
}

export function isExpired(meta: RetouchMeta, now = Date.now()): boolean {
  return now - Date.parse(meta.createdAt) > RETOUCH.SESSION_TTL_H * 3600_000
}

/** Step 1: cut the flat crop and store it. */
export async function createSession(opts: {
  s3: S3Client; spaceId: string; sceneId: string; rawImageUrl: string; corners: SphericalPoint[]
}) {
  const raw  = await download(opts.rawImageUrl)
  const info = await sharp(raw, { limitInputPixels: false }).metadata()
  const fullW = info.width!, fullH = info.height!
  const { view, region } = retouchView(opts.corners, fullW)
  const src    = await extractFootprint(raw, fullW, fullH, viewFootprint(view, fullW, fullH))
  const before = renderPerspective(src, view)
  const jpeg   = await sharp(before, { raw: { width: view.size, height: view.size, channels: 3 } })
    .jpeg({ quality: RETOUCH.JPEG_QUALITY, chromaSubsampling: '4:4:4' }).toBuffer()

  const meta: RetouchMeta = {
    sessionId: randomUUID(), sceneId: opts.sceneId, spaceId: opts.spaceId, rawImageUrl: opts.rawImageUrl,
    view, region, createdAt: new Date().toISOString(), steps: [], nextStep: 1,
  }
  const prefix = sessionPrefix(opts.spaceId, opts.sceneId, meta.sessionId)
  const imageUrl = await put(opts.s3, `${prefix}/before.jpg`, jpeg, 'image/jpeg')
  await writeMeta(opts.s3, meta)
  return { meta, imageUrl }
}

/** Validates a brush mask from the browser: PNG, exact crop size, anything brushed. Returns a 1-channel PNG. */
export async function normaliseMask(b64: string, size: number): Promise<Buffer> {
  const buf = Buffer.from(b64, 'base64')
  let img
  try {
    img = sharp(buf, { limitInputPixels: size * size + 1 })
    const m = await img.metadata()
    if (m.format !== 'png') throw new Error('format')
    if (m.width !== size || m.height !== size) {
      throw Object.assign(new Error(`Brush layer must be ${size}×${size}.`), { statusCode: 400 })
    }
  } catch (err: any) {
    if (err?.statusCode) throw err
    throw Object.assign(new Error('Brush layer could not be read.'), { statusCode: 400 })
  }
  // Brush strokes may be drawn in any colour on transparency: use alpha if present, else luminance
  const m = await sharp(buf).metadata()
  const channel = (m.hasAlpha ? m.channels! - 1 : 0) as 0 | 1 | 2 | 3
  const { data } = await sharp(buf).extractChannel(channel).raw().toBuffer({ resolveWithObject: true })
  let any = false
  for (let i = 0; i < data.length; i++) { if (data[i] > 127) { any = true; break } }
  if (!any) throw Object.assign(new Error('Brush over the area you want to remove first.'), { statusCode: 400 })
  return sharp(data, { raw: { width: size, height: size, channels: 1 } }).toColourspace('b-w').png().toBuffer()
}

/** Running maximum of two 1-channel alpha PNGs. */
export async function mergeAlpha(prev: Buffer | null, next: Buffer, size: number): Promise<Buffer> {
  const b = await sharp(next).extractChannel(0).raw().toBuffer()
  if (prev) {
    const a = await sharp(prev).extractChannel(0).raw().toBuffer()
    for (let i = 0; i < b.length; i++) if (a[i] > b[i]) b[i] = a[i]
  }
  return sharp(b, { raw: { width: size, height: size, channels: 1 } }).toColourspace('b-w').png().toBuffer()
}

// ── Worker client ───────────────────────────────────────────────────────────

export function retouchConfigured(): boolean {
  return !!(process.env.RETOUCH_WORKER_URL && process.env.RETOUCH_SECRET)
}

export function workerUrl(path: string) {
  return `${process.env.RETOUCH_WORKER_URL!.replace(/\/+$/, '')}${path}`
}

/** Nudge a sleeping worker awake (fire and forget): it boots while the owner brushes. */
export function wakeWorker(): void {
  if (!retouchConfigured()) return
  fetch(workerUrl('/health'), { signal: AbortSignal.timeout(5000) }).catch(() => {})
}

/**
 * Waits until the worker answers (a sleeping service takes ~20–40 s to boot).
 * Erase also needs its model loaded; Light doesn't use one.
 */
export async function waitReady(deadlineMs: number, needModel = true) {
  let lastErr = 'no answer'
  while (Date.now() < deadlineMs) {
    try {
      const r = await fetch(workerUrl('/health'), { signal: AbortSignal.timeout(5000) })
      if (r.ok && (!needModel || (await r.json() as any).model)) return
      lastErr = `health ${r.status}`
    } catch (e: any) { lastErr = e?.message ?? String(e) }
    await new Promise(res => setTimeout(res, 2000))
  }
  throw Object.assign(new Error(`Retouch engine did not start (${lastErr}). Try again in a minute.`), { statusCode: 503 })
}

export class RetouchRefused extends Error { statusCode = 422 }

/** Sends one brush step to the worker. Returns the filled crop (JPEG) and the alpha it used (PNG). */
export async function callErase(imageJpeg: Buffer, maskPng: Buffer): Promise<{ image: Buffer; alpha: Buffer; stats: any; ms: number }> {
  await waitReady(Date.now() + 75_000)
  const res = await fetch(workerUrl('/erase'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RETOUCH_SECRET}` },
    body: JSON.stringify({ image: imageJpeg.toString('base64'), mask: maskPng.toString('base64') }),
    signal: AbortSignal.timeout(RETOUCH.eraseTimeoutMs),
  })
  const body = await res.json().catch(() => ({})) as any
  if (res.status === 422) throw new RetouchRefused(body.error || 'That area could not be erased.')
  if (!res.ok || !body.image || !body.alpha) throw new Error(`retouch worker ${res.status}: ${body.error ?? 'no image'}`)
  return { image: Buffer.from(body.image, 'base64'), alpha: Buffer.from(body.alpha, 'base64'), stats: body.stats, ms: body.ms }
}

// ── Apply ───────────────────────────────────────────────────────────────────

/** Where apply stores the new panorama (deterministic, so a retried job is idempotent). */
export function retouchPanoramaKey(meta: Pick<RetouchMeta, 'spaceId' | 'sceneId' | 'sessionId'>) {
  return `${sessionPrefix(meta.spaceId, meta.sceneId, meta.sessionId)}/panorama.jpg`
}

/**
 * Blends an edited crop into the full panorama, weighted by `alpha` (0–255 per crop
 * pixel, bilinear). Panorama pixels whose alpha is 0 keep their decoded value.
 */
export async function compositeWithAlpha(raw: Buffer, view: ViewSpec, editedJpeg: Buffer, alphaPng: Buffer): Promise<Buffer> {
  const S = view.size
  const info  = await sharp(raw, { limitInputPixels: false }).metadata()
  const fullW = info.width!, fullH = info.height!
  const edited = await sharp(editedJpeg).resize(S, S, { fit: 'fill' }).removeAlpha().raw().toBuffer()
  const alpha  = await sharp(alphaPng).extractChannel(0).resize(S, S, { fit: 'fill', kernel: 'nearest' }).raw().toBuffer()

  // Bounding box of everything that changes, in crop pixels
  let x0 = S, y0 = S, x1 = -1, y1 = -1
  for (let v = 0; v < S; v++) for (let u = 0; u < S; u++) {
    if (alpha[v * S + u]) { if (u < x0) x0 = u; if (u > x1) x1 = u; if (v < y0) y0 = v; if (v > y1) y1 = v }
  }
  if (x1 < 0) throw new Error('Nothing to apply')
  const box = { x0: Math.max(0, x0 - 2), y0: Math.max(0, y0 - 2), x1: Math.min(S, x1 + 3), y1: Math.min(S, y1 + 3) }
  const patch = await extractFootprint(raw, fullW, fullH, rectFootprint(view, box, fullW, fullH))

  const { data, width: W, height: H, x0: px0, y0: py0 } = patch
  const at = (buf: Buffer, ch: number, u: number, v: number, c: number) => buf[(v * S + u) * ch + c]
  for (let py = 0; py < H; py++) {
    const pitch = (0.5 - (py0 + py + 0.5) / fullH) * Math.PI
    for (let px = 0; px < W; px++) {
      const yaw = ((((px0 + px) % fullW) + 0.5) / fullW - 0.5) * 2 * Math.PI
      const p = sphericalToViewPixel(view, yaw, pitch)
      if (!p || p.u < box.x0 || p.u > box.x1 || p.v < box.y0 || p.v > box.y1) continue
      const u = Math.min(S - 1.001, Math.max(0, p.u - 0.5)), v = Math.min(S - 1.001, Math.max(0, p.v - 0.5))
      const ua = Math.floor(u), va = Math.floor(v), fu = u - ua, fv = v - va
      const bil = (buf: Buffer, ch: number, c: number) =>
        (at(buf, ch, ua, va, c) * (1 - fu) + at(buf, ch, ua + 1, va, c) * fu) * (1 - fv) +
        (at(buf, ch, ua, va + 1, c) * (1 - fu) + at(buf, ch, ua + 1, va + 1, c) * fu) * fv
      const w = bil(alpha, 1, 0) / 255
      if (w <= 0) continue
      const o = (py * W + px) * 3
      for (let c = 0; c < 3; c++) data[o + c] = Math.round(data[o + c] * (1 - w) + bil(edited, 3, c) * w)
    }
  }
  return writeFootprint(raw, patch, RETOUCH.JPEG_QUALITY)
}

/** Worker job body: composite the session's last step into the panorama it was cut from. */
export async function applySession(s3: S3Client, meta: RetouchMeta): Promise<string> {
  const n = meta.steps.at(-1)
  if (n === undefined) throw new Error('Nothing to apply')
  const prefix = sessionPrefix(meta.spaceId, meta.sceneId, meta.sessionId)
  const [raw, edited, alpha] = await Promise.all([
    download(meta.rawImageUrl), get(s3, `${prefix}/step-${n}.jpg`), get(s3, `${prefix}/alpha-${n}.png`),
  ])
  const jpeg = await compositeWithAlpha(raw, meta.view, edited, alpha)
  return put(s3, retouchPanoramaKey(meta), jpeg, 'image/jpeg')
}
