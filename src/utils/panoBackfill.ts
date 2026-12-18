// Backfill of scenes.pano_assets for scenes tiled before panoAssets.ts existed.
// The finished 4096 image is rebuilt from the scene's own medium tiles: the exact
// pixels viewers see today (look and sharpening already applied), so no second look
// or sharpening pass. Every tile's size is checked against the grid tile-processor
// cuts; anything missing or inconsistent is skipped and reported, never published.

import sharp from 'sharp'
import { buildPanoAssets, panoAssetsUsable, type PanoAssets, type PanoFormat, type PutObject } from './panoAssets.js'

export const MEDIUM_MAX_WIDTH = 4096
export const MEDIUM_MAX_HEIGHT = 2048

export interface BackfillScene {
  id: string
  tiles_ready?: boolean | null
  width?: number | null
  height?: number | null
  tile_manifest_url?: string | null
  tile_medium_manifest_url?: string | null
  tile_medium_cols?: number | null
  tile_medium_rows?: number | null
  pano_assets?: unknown
}

export type BackfillOutcome =
  | { id: string; status: 'done'; assets: PanoAssets }
  | { id: string; status: 'already' | 'skipped'; reason: string }

/** The medium image size and tile grid, exactly as tile-processor computed them. */
export function mediumGrid(scene: BackfillScene): { mW: number; mH: number; cols: number; rows: number; tileW: number; tileH: number } | null {
  const w = scene.width, h = scene.height, cols = scene.tile_medium_cols, rows = scene.tile_medium_rows
  if (!w || !h || !cols || !rows || cols > 64 || rows > 64) return null
  // sharp resize with fit 'fill' + withoutEnlargement: each side capped on its own.
  const mW = Math.min(w, MEDIUM_MAX_WIDTH)
  const mH = Math.min(h, MEDIUM_MAX_HEIGHT)
  return { mW, mH, cols, rows, tileW: Math.ceil(mW / cols), tileH: Math.ceil(mH / rows) }
}

const SCENE_FOLDER = /^\/(spaces\/[0-9a-f-]{36}\/scenes\/[0-9a-f-]{36}(?:\/v\/[A-Za-z0-9._-]+)?)\/tiles_medium\/?$/i

/** spaces/<space>/scenes/<scene>[/v/<variant>] of the medium tile folder, or null. */
export function folderOf(mediumManifestUrl: string, cdnBase: string): string | null {
  if (!mediumManifestUrl.startsWith(cdnBase + '/')) return null
  const m = SCENE_FOLDER.exec(mediumManifestUrl.slice(cdnBase.length))
  return m ? m[1] : null
}

export type FetchBytes = (url: string) => Promise<Buffer>

/** Rebuild the finished medium image (lossless PNG) from its tiles. */
export async function stitchMedium(scene: BackfillScene, fetchBytes: FetchBytes): Promise<Buffer> {
  const g = mediumGrid(scene)
  if (!g || !scene.tile_medium_manifest_url) throw new Error('no usable medium grid')
  const base = scene.tile_medium_manifest_url.replace(/\/+$/, '')
  const parts: Array<{ input: Buffer; left: number; top: number }> = []
  for (let row = 0; row < g.rows; row++) {
    for (let col = 0; col < g.cols; col++) {
      const left = col * g.tileW, top = row * g.tileH
      const w = Math.min(g.tileW, g.mW - left), h = Math.min(g.tileH, g.mH - top)
      if (w <= 0 || h <= 0) continue // power-of-two grids can have empty edge cells
      const bytes = await fetchBytes(`${base}/${col}_${row}.webp`)
      const meta = await sharp(bytes).metadata()
      if (meta.width !== w || meta.height !== h) {
        throw new Error(`tile ${col}_${row} is ${meta.width}×${meta.height}, expected ${w}×${h}`)
      }
      parts.push({ input: await sharp(bytes).removeAlpha().png({ compressionLevel: 1 }).toBuffer(), left, top })
    }
  }
  return sharp({ create: { width: g.mW, height: g.mH, channels: 3, background: '#000' } })
    .composite(parts)
    .png({ compressionLevel: 1 })
    .toBuffer()
}

/** One scene: skip, or build + upload files. The caller publishes the metadata. */
export async function backfillScene(scene: BackfillScene, opts: {
  cdnBase: string
  fetchBytes: FetchBytes
  put: PutObject
  format?: PanoFormat
  dryRun?: boolean
}): Promise<BackfillOutcome> {
  if (panoAssetsUsable(scene)) return { id: scene.id, status: 'already', reason: 'up to date' }
  if (!scene.tiles_ready) return { id: scene.id, status: 'skipped', reason: 'tiles not ready' }
  if (!scene.tile_manifest_url || !scene.tile_medium_manifest_url) return { id: scene.id, status: 'skipped', reason: 'no tile folders' }
  if (!mediumGrid(scene)) return { id: scene.id, status: 'skipped', reason: 'no medium grid / size' }
  const folder = folderOf(scene.tile_medium_manifest_url, opts.cdnBase)
  if (!folder) return { id: scene.id, status: 'skipped', reason: 'medium tiles not in a scene folder on our CDN' }
  if (opts.dryRun) return { id: scene.id, status: 'skipped', reason: `dry run: would build into ${folder}/pano-v1/` }
  try {
    const finished = await stitchMedium(scene, opts.fetchBytes)
    const assets = await buildPanoAssets({ finished, folder, cdnBase: opts.cdnBase, tiles: scene.tile_manifest_url, put: opts.put, format: opts.format })
    return { id: scene.id, status: 'done', assets }
  } catch (err: any) {
    return { id: scene.id, status: 'skipped', reason: String(err?.message ?? err) }
  }
}
