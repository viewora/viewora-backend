// Single-image versions of a scene, for the low-draw viewer (one texture instead of
// ~514 tile draws per frame; see the app's singleImageAdapter.ts):
//   preview: about 1024×512 progressive JPEG, at most 50 KiB, shown first on any connection
//   base:    the scene at 4096×2048 WebP, the same finished pixels and encoder settings as the medium tiles
// Both are made from the finished medium image (look + sharpening already applied),
// so they match today's tiles. File names carry a hash of their bytes, so they can be
// cached as immutable and a changed image can never be served under an old name.
// Stored on scenes.pano_assets together with the tile folder they were built from;
// a viewer must ignore them when that folder is not the scene's current one.

import sharp from 'sharp'
import { createHash } from 'node:crypto'

export const PANO_ASSETS_VERSION = 1

export type PanoFormat = 'jpeg' | 'webp'

export interface PanoAsset {
  url: string
  width: number
  height: number
  bytes: number
  format: PanoFormat
}

export interface PanoAssets {
  v: typeof PANO_ASSETS_VERSION
  /** tile_manifest_url these were built with: the scene revision they belong to. */
  tiles: string
  preview: PanoAsset
  base: PanoAsset
}

export const PREVIEW_TARGET_BYTES = 40 * 1024
export const PREVIEW_MAX_BYTES = 50 * 1024
/** Tried in order: the first that fits 40 KiB wins, else the first that fits 50 KiB. */
export const PREVIEW_LADDER = [
  { width: 1024, quality: 72 },
  { width: 1024, quality: 65 },
  { width: 768, quality: 65 },
  { width: 512, quality: 65 },
] as const

// Default is WebP with the medium tiles' exact settings: same quality as today by
// construction, and on five real scenes within -3%..+2% of the bytes of the 32
// tiles it replaces. Progressive JPEG q82 saved bytes only on busy scenes, where it
// was clearly softer (33 vs 39 dB), so it stays an opt-in (PANO_BASE_FORMAT=jpeg).
export const BASE_JPEG = { quality: 82, progressive: true, mozjpeg: true, chromaSubsampling: '4:2:0' } as const
export const BASE_WEBP = { quality: 85, effort: 4, smartSubsample: true } as const
/** Progressive so a slow line shows a rough picture early; 4:2:0 like CloudPano's. */
const PREVIEW_JPEG = (quality: number) => ({ quality, progressive: true, mozjpeg: true, chromaSubsampling: '4:2:0' }) as const

export const BASE_MAX_WIDTH = 4096
export const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable'

export type PutObject = (key: string, body: Buffer, contentType: string) => Promise<void>

/** Worker switch. Off by default; turn on only after migration-add-pano-assets.sql has run. */
export function panoAssetsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PANO_ASSETS === '1'
}

export function panoBaseFormat(env: NodeJS.ProcessEnv = process.env): PanoFormat {
  return env.PANO_BASE_FORMAT === 'jpeg' ? 'jpeg' : 'webp'
}

const shortHash = (buf: Buffer) => createHash('sha256').update(buf).digest('hex').slice(0, 12)
const EXT: Record<PanoFormat, string> = { jpeg: 'jpg', webp: 'webp' }
const MIME: Record<PanoFormat, string> = { jpeg: 'image/jpeg', webp: 'image/webp' }

/** Decode the bytes back and check they are what we meant to publish. */
async function verify(buf: Buffer, format: PanoFormat, width: number, height: number): Promise<void> {
  const meta = await sharp(buf).metadata()
  if (meta.format !== format) throw new Error(`pano asset: expected ${format}, got ${meta.format}`)
  if (meta.width !== width || meta.height !== height) {
    throw new Error(`pano asset: expected ${width}×${height}, got ${meta.width}×${meta.height}`)
  }
  // Every pixel must decode (a truncated upload source would fail here).
  await sharp(buf).raw().toBuffer()
}

export async function encodePreview(finished: Buffer): Promise<{ buf: Buffer; width: number; height: number }> {
  let fallback: { buf: Buffer; width: number; height: number } | null = null
  for (const step of PREVIEW_LADDER) {
    const buf = await sharp(finished)
      .resize(step.width, step.width / 2, { fit: 'fill', kernel: 'lanczos3' })
      .jpeg(PREVIEW_JPEG(step.quality))
      .toBuffer()
    const out = { buf, width: step.width, height: step.width / 2 }
    if (buf.length <= PREVIEW_TARGET_BYTES) return out
    if (!fallback && buf.length <= PREVIEW_MAX_BYTES) fallback = out
  }
  if (fallback) return fallback
  throw new Error(`pano preview: no step fits ${PREVIEW_MAX_BYTES} bytes`)
}

export async function encodeBase(finished: Buffer, format: PanoFormat): Promise<{ buf: Buffer; width: number; height: number }> {
  const meta = await sharp(finished).metadata()
  const srcW = meta.width ?? 0
  const srcH = meta.height ?? 0
  if (!srcW || !srcH) throw new Error('pano base: unreadable source')
  // Never enlarge: a small upload stays its own size (still 2:1).
  const width = Math.min(BASE_MAX_WIDTH, srcW)
  const height = Math.round(width * srcH / srcW)
  let img = sharp(finished)
  if (width !== srcW || height !== srcH) img = img.resize(width, height, { fit: 'fill', kernel: 'lanczos3' })
  const buf = format === 'webp' ? await img.webp(BASE_WEBP).toBuffer() : await img.jpeg(BASE_JPEG).toBuffer()
  return { buf, width, height }
}

/**
 * Encode, verify and upload both files under `<folder>/pano-v1/`.
 * `finished` is the scene's finished medium image (lossless), `folder` the scene's
 * media folder (spaces/<space>/scenes/<scene>[/v/<variant>]), `tiles` the
 * tile_manifest_url of the same revision. Throws on any failure; the caller decides
 * whether to go on without them.
 */
export async function buildPanoAssets(opts: {
  finished: Buffer
  folder: string
  cdnBase: string
  tiles: string
  put: PutObject
  format?: PanoFormat
}): Promise<PanoAssets> {
  const format = opts.format ?? 'webp'
  const folder = opts.folder.replace(/^\/+|\/+$/g, '')
  const preview = await encodePreview(opts.finished)
  const base = await encodeBase(opts.finished, format)
  await verify(preview.buf, 'jpeg', preview.width, preview.height)
  await verify(base.buf, format, base.width, base.height)

  const previewKey = `${folder}/pano-v${PANO_ASSETS_VERSION}/preview-${preview.width}.${shortHash(preview.buf)}.jpg`
  const baseKey = `${folder}/pano-v${PANO_ASSETS_VERSION}/base-${base.width}.${shortHash(base.buf)}.${EXT[format]}`
  // Files first, metadata last (by the caller): a half-finished run publishes nothing.
  await opts.put(previewKey, preview.buf, 'image/jpeg')
  await opts.put(baseKey, base.buf, MIME[format])

  return {
    v: PANO_ASSETS_VERSION,
    tiles: opts.tiles,
    preview: { url: `${opts.cdnBase}/${previewKey}`, width: preview.width, height: preview.height, bytes: preview.buf.length, format: 'jpeg' },
    base: { url: `${opts.cdnBase}/${baseKey}`, width: base.width, height: base.height, bytes: base.buf.length, format },
  }
}

/** True when a scene row's pano_assets belong to its current tiles and look well-formed. */
export function panoAssetsUsable(scene: { tile_manifest_url?: string | null; pano_assets?: unknown }): boolean {
  const a = scene.pano_assets as Partial<PanoAssets> | null | undefined
  if (!a || a.v !== PANO_ASSETS_VERSION || !scene.tile_manifest_url || a.tiles !== scene.tile_manifest_url) return false
  const ok = (x: any) => x && typeof x.url === 'string' && /^https:\/\//.test(x.url)
    && Number.isInteger(x.width) && Number.isInteger(x.height) && x.width > 0 && x.height > 0
  return ok(a.preview) && ok(a.base)
}

/** What the public tour sends for a scene: only when usable, only public fields. */
export function publicPanoAssets(scene: { tile_manifest_url?: string | null; pano_assets?: unknown }) {
  if (!panoAssetsUsable(scene)) return null
  const a = scene.pano_assets as PanoAssets
  const pick = (x: PanoAsset) => ({ url: x.url, width: x.width, height: x.height, bytes: x.bytes, format: x.format })
  return { v: a.v, tiles: a.tiles, preview: pick(a.preview), base: pick(a.base) }
}

/**
 * Adds `pano` to each scene of a public tour (fresh, not part of the cached RPC
 * blob). Skipped quietly before migration-add-pano-assets.sql has run.
 */
export async function mergePanoAssets(
  supabase: { from: (t: string) => any },
  spaceId: string,
  scenes: any[] | null | undefined,
): Promise<void> {
  if (!Array.isArray(scenes) || !scenes.length) return
  const { data, error } = await supabase.from('scenes').select('id, tile_manifest_url, pano_assets').eq('space_id', spaceId)
  if (error || !Array.isArray(data)) return
  const byId = new Map(data.map((r: any) => [r.id, publicPanoAssets(r)]))
  for (const s of scenes) {
    const pano = byId.get(s.id)
    // Only for the tiles this payload actually names (the RPC blob may be cached).
    if (pano && pano.tiles === s.tile_manifest_url) s.pano = pano
  }
}
