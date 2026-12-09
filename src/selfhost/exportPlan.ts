// Turns a public tour (the same payload GET /p/:slug serves) into an export plan: the tour
// with every media address made relative to the export folder, plus the list of files to
// download. The plan is packaged on the CLIENT's side (dashboard download or the sync
// script), straight from the media CDN, whose egress is free. Viewora stores no zips.

import { createHash } from 'node:crypto'

export interface PlanFile {
  /** Where the file goes, relative to the export folder: media/<object key> */
  path: string
  url: string
}

export interface PlayerRelease {
  version: string
  built_on: string
  /** Public keys this player can check (release.json). Missing on hand-made test releases. */
  key_ids?: string[]
  files: Array<{ path: string; size: number; sha256: string }>
}

export interface ExportPlan {
  format: 'viewora-export-plan'
  v: 1
  export: {
    id: string
    number: number
    created_at: string
    license: string
    space_id: string
    slug: string
    title: string
  }
  player: { version: string; built_on: string; base_url: string; files: PlayerRelease['files']; covered: boolean }
  tour: any
  tour_sha256: string
  license: unknown
  config: { leads: { mode: 'client' | 'email' | 'off'; endpoint: string; email: string }; shareUrl: string }
  media: PlanFile[]
  /** Addresses the tour still uses outside the folder (videos on YouTube, social links...). */
  external: string[]
}

const SAFE_SEGMENT = /^[A-Za-z0-9._~%+=@,-]+$/

/** media/<key> for a URL on one of our media origins, or null. Never lets a path climb out. */
export function localPathFor(url: string, mediaOrigins: string[]): string | null {
  const origin = mediaOrigins.find(o => url.startsWith(o + '/'))
  if (!origin) return null
  const key = url.slice(origin.length + 1).split(/[?#]/)[0]
  const parts = key.split('/')
  if (!parts.length || parts.some(p => !p || p === '.' || p === '..' || !SAFE_SEGMENT.test(p))) return null
  return `media/${parts.join('/')}`
}

const grid = (base: string, cols: number, rows: number, ext: string) => {
  const out: string[] = []
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push(`${base}/${c}_${r}.${ext}`)
  return out
}

const posInt = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 64 ? n : 0)

export function tileUrls(scene: any): string[] {
  const out: string[] = []
  if (typeof scene?.tile_medium_manifest_url === 'string' && posInt(scene.tile_medium_cols) && posInt(scene.tile_medium_rows)) {
    out.push(...grid(scene.tile_medium_manifest_url, scene.tile_medium_cols, scene.tile_medium_rows, 'webp'))
    if (typeof scene.tile_medium_ktx2_manifest_url === 'string') {
      out.push(...grid(scene.tile_medium_ktx2_manifest_url, scene.tile_medium_cols, scene.tile_medium_rows, 'ktx2'))
    }
  }
  if (typeof scene?.tile_manifest_url === 'string' && posInt(scene.tile_cols) && posInt(scene.tile_rows)) {
    out.push(...grid(scene.tile_manifest_url, scene.tile_cols, scene.tile_rows, 'webp'))
  }
  return out
}

export interface RewriteResult { tour: any; media: PlanFile[]; external: string[] }

/** Deep copy of the tour with media addresses rewritten; collects every file it needs. */
export function rewriteTour(input: any, mediaOrigins: string[]): RewriteResult {
  const origins = mediaOrigins.map(o => o.replace(/\/+$/, '')).filter(Boolean)
  const files = new Map<string, string>()
  const external = new Set<string>()
  const add = (url: string) => {
    const p = localPathFor(url, origins)
    if (p && !files.has(p)) files.set(p, url.split('#')[0])
    return p
  }
  const tour = structuredClone(input)

  // Scenes: the viewer streams tiles from the base folders, so list every tile. The
  // full-size original (40–50 MB) is only a fallback when there is no thumbnail.
  const folders = new Set<string>()
  for (const scene of Array.isArray(tour?.scenes) ? tour.scenes : []) {
    for (const k of ['tile_manifest_url', 'tile_medium_manifest_url', 'tile_medium_ktx2_manifest_url']) {
      if (typeof scene[k] === 'string') folders.add(scene[k].replace(/\/+$/, ''))
    }
    for (const u of tileUrls(scene)) add(u)
    if (scene.thumbnail_url && scene.raw_image_url) scene.raw_image_url = null
  }
  // Nothing private rides along: the owner's account id is never in the public tour,
  // and the link-preview picture is only for social crawlers on Viewora's own pages.
  delete tour.share_image
  // The owner's profile photo is often a Google or Facebook picture: personal, and it would
  // need the internet. Kept only when it is one of our own media files.
  if (tour.seller && typeof tour.seller.avatar_url === 'string' && !origins.some(o => tour.seller.avatar_url.startsWith(o + '/'))) {
    tour.seller.avatar_url = null
  }

  const urlInText = new RegExp(`(${origins.map(o => o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})/[^\\s"'<>()\\\\]+`, 'g')
  const walk = (v: any): any => {
    if (typeof v === 'string') {
      if (!origins.length) return v
      // A tile folder (tile_manifest_url) is not a file: rewrite it, but download its tiles instead.
      const s = v.replace(urlInText, (u) => (folders.has(u.replace(/\/+$/, '')) ? localPathFor(u, origins) : add(u)) ?? u)
      for (const m of s.matchAll(/https?:\/\/[^\s"'<>()/]+/g)) external.add(m[0].toLowerCase())
      return s
    }
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) v[k] = walk(v[k])
      return v
    }
    return v
  }
  walk(tour)
  return {
    tour,
    media: [...files].map(([path, url]) => ({ path, url })).sort((a, b) => a.path.localeCompare(b.path)),
    external: [...external].sort(),
  }
}

export function sha256Json(v: unknown): string {
  return createHash('sha256').update(JSON.stringify(v)).digest('hex')
}

/**
 * The newest player release a license covers: made on or before its updates_until.
 * A license whose update period ended keeps the release it had, white-label included.
 */
export function pickRelease<T extends { version: string; built_on: string }>(releases: T[], updatesUntil: string): { release: T; covered: boolean } | null {
  if (!releases.length) return null
  const byNewest = [...releases].sort((a, b) => b.built_on.localeCompare(a.built_on) || b.version.localeCompare(a.version, undefined, { numeric: true }))
  const covered = byNewest.find(r => r.built_on <= updatesUntil)
  return covered ? { release: covered, covered: true } : { release: byNewest[byNewest.length - 1], covered: false }
}
