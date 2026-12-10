import { type ViewSpec, sphericalToViewPixel, viewPixelToSpherical } from './panoViews.js'

// Geometry for AI photo-edit areas on a 360° panorama. An area is a quad of
// four yaw/pitch corners, clockwise from top-left (TL, TR, BR, BL) — the order
// both the editor's box tool and the assistant's boxes use.
//
// One image-model edit works on a flat crop of at most ~100°, with surroundings
// around the area so the model can blend it in. A bigger area is cut into
// overlapping parts that are edited one after another, each seeing the parts
// before it (see aiImageEdit.ts).

export type SphericalPoint = { yaw: number; pitch: number }
type Vec = [number, number, number]

/**
 * How the area's edges run between its corners.
 * - 'view':    straight lines on screen (great circles) — a box drawn in the normal 3D view.
 * - 'latlong': constant yaw and constant pitch — a box drawn on the flat, whole-photo picture.
 */
export type AreaShape = 'view' | 'latlong'

const DEG = Math.PI / 180

/** Areas up to this size (either side) are edited in one go. */
export const SINGLE_MAX_DEG = 60
/** Target size of each part when an area is split. */
export const PART_DEG       = 50
/** How much neighbouring parts overlap, so each continues the one before. */
export const OVERLAP_DEG    = 8
/** More parts than this is too slow and costly for one edit: the owner makes the area smaller. */
export const MAX_PARTS      = 12
/** Flat-photo areas stop this short of straight up / down (a wall never needs the zenith or the tripod spot). */
const POLE_MARGIN_DEG = 8
/** Widest overview the owner is shown (rectilinear views stretch badly past this). */
const OVERVIEW_MAX_FOV_DEG  = 140
const OVERVIEW_MARGIN       = 1.15

export function toVec(p: SphericalPoint): Vec {
  return [Math.cos(p.pitch) * Math.sin(p.yaw), Math.sin(p.pitch), Math.cos(p.pitch) * Math.cos(p.yaw)]
}

function fromVec(v: Vec): SphericalPoint {
  const len = Math.hypot(v[0], v[1], v[2]) || 1
  return { yaw: Math.atan2(v[0], v[2]), pitch: Math.asin(Math.max(-1, Math.min(1, v[1] / len))) }
}

function angle(a: SphericalPoint, b: SphericalPoint): number {
  const u = toVec(a), v = toVec(b)
  return Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1] + u[2] * v[2])))
}

/** Width and height of an area in degrees (the longer of each pair of opposite edges). */
export function regionSizeDeg(c: SphericalPoint[], shape: AreaShape = 'view') {
  if (shape === 'latlong') {
    const { span, top, bottom } = latlong(c)
    // Widest along the row nearest the horizon
    const nearest = top >= 0 && bottom <= 0 ? 0 : Math.min(Math.abs(top), Math.abs(bottom))
    return { widthDeg: span * Math.cos(nearest) / DEG, heightDeg: Math.abs(top - bottom) / DEG }
  }
  // Through the middle as well as along the edges: a wide box bulges, so it
  // is wider across its middle than along its top and bottom
  const k = [0, 0.5, 1]
  return {
    widthDeg:  Math.max(...k.map(t => angle(at(c, 0, t), at(c, 1, t)))) / DEG,
    heightDeg: Math.max(...k.map(s => angle(at(c, s, 0), at(c, s, 1)))) / DEG,
  }
}

/** Evenly along the great circle from a to b (s ∈ [0,1]). */
function slerp(a: Vec, b: Vec, s: number): Vec {
  const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))
  const om = Math.acos(dot)
  if (om < 1e-6) return a
  const ka = Math.sin((1 - s) * om) / Math.sin(om), kb = Math.sin(s * om) / Math.sin(om)
  return [ka * a[0] + kb * b[0], ka * a[1] + kb * b[1], ka * a[2] + kb * b[2]]
}

/**
 * Point at (s, t) ∈ [0,1]² inside the quad: along the top and bottom edges,
 * then between them, on great circles. The edges of a box drawn on screen are
 * great circles, so this follows the drawn box exactly and spaces parts evenly.
 */
function at(c: SphericalPoint[], s: number, t: number, shape: AreaShape = 'view'): SphericalPoint {
  if (shape === 'latlong') {
    const { yaw0, span, top, bottom } = latlong(c)
    return { yaw: wrap(yaw0 + span * s), pitch: top + (bottom - top) * t }
  }
  const [tl, tr, br, bl] = c.map(toVec)
  return fromVec(slerp(slerp(tl, tr, s), slerp(bl, br, s), t))
}

function wrap(a: number): number {
  let r = a % (2 * Math.PI)
  if (r > Math.PI) r -= 2 * Math.PI
  if (r < -Math.PI) r += 2 * Math.PI
  return r
}

/** A flat-picture box: left yaw, how far right it spans (crossing the seam is fine), top and bottom pitch. */
function latlong(c: SphericalPoint[]) {
  const yaw0 = c[0].yaw
  const span = ((c[1].yaw - yaw0) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI)
  return { yaw0, span, top: c[0].pitch, bottom: c[3].pitch }
}

/**
 * Points that bound the area, for framing a crop around it: the corners for a
 * screen box (its edges are straight in any flat view), edge samples for a
 * flat-picture box (its top and bottom curve in a flat view).
 */
export function regionPoints(corners: SphericalPoint[], shape: AreaShape = 'view'): SphericalPoint[] {
  return shape === 'view' ? corners : areaOutline(corners, 4, shape)
}

/** How many pieces a side of `deg` needs so each is ≤ PART_DEG with OVERLAP_DEG shared. */
function piecesFor(deg: number): number {
  if (deg <= SINGLE_MAX_DEG) return 1
  return Math.max(2, Math.ceil((deg - OVERLAP_DEG) / (PART_DEG - OVERLAP_DEG)))
}

/** [start, end] parameter ranges for n overlapping pieces along a side of `deg`. */
function ranges(n: number, deg: number): Array<[number, number]> {
  if (n === 1) return [[0, 1]]
  const o = Math.min(0.3, OVERLAP_DEG / Math.max(deg, 1)) / 2
  return Array.from({ length: n }, (_, i) => [Math.max(0, i / n - o), Math.min(1, (i + 1) / n + o)] as [number, number])
}

export type AreaPlan = { parts: SphericalPoint[][]; cols: number; rows: number; widthDeg: number; heightDeg: number; tooLarge: boolean }

/**
 * Cuts an area into overlapping parts, row by row from the top-left, so each
 * part fits one image-model edit. One part when the area is small enough.
 */
export function planArea(corners: SphericalPoint[], shape: AreaShape = 'view'): AreaPlan {
  if (shape === 'latlong') return planLatLong(corners)
  const { widthDeg, heightDeg } = regionSizeDeg(corners, shape)
  const cols = piecesFor(widthDeg), rows = piecesFor(heightDeg)
  const tooLarge = cols * rows > MAX_PARTS || widthDeg > 170 || heightDeg > 170
  if (cols === 1 && rows === 1) return { parts: [corners], cols, rows, widthDeg, heightDeg, tooLarge }
  const parts: SphericalPoint[][] = []
  for (const [t0, t1] of ranges(rows, heightDeg)) {
    for (const [s0, s1] of ranges(cols, widthDeg)) {
      parts.push([at(corners, s0, t0, shape), at(corners, s1, t0, shape), at(corners, s1, t1, shape), at(corners, s0, t1, shape)])
    }
  }
  return { parts, cols, rows, widthDeg, heightDeg, tooLarge }
}

/**
 * A flat-photo area: rows top to bottom, each with only as many columns as
 * its own width needs. Rows near the floor or ceiling are narrower in reality
 * (the picture stretches them), so they take fewer parts.
 */
function planLatLong(input: SphericalPoint[]): AreaPlan {
  const corners = clampPoles(input)
  const { widthDeg, heightDeg } = regionSizeDeg(corners, 'latlong')
  const rows = piecesFor(heightDeg)
  const { yaw0, span } = latlong(corners)
  const parts: SphericalPoint[][] = []
  let cols = 1
  for (const [t0, t1] of ranges(rows, heightDeg)) {
    const top = at(corners, 0, t0, 'latlong').pitch, bottom = at(corners, 0, t1, 'latlong').pitch
    const rowW = regionSizeDeg([
      { yaw: yaw0, pitch: top }, { yaw: wrap(yaw0 + span), pitch: top },
      { yaw: wrap(yaw0 + span), pitch: bottom }, { yaw: yaw0, pitch: bottom },
    ], 'latlong').widthDeg
    const n = piecesFor(rowW)
    cols = Math.max(cols, n)
    for (const [s0, s1] of ranges(n, rowW)) {
      parts.push([at(corners, s0, t0, 'latlong'), at(corners, s1, t0, 'latlong'), at(corners, s1, t1, 'latlong'), at(corners, s0, t1, 'latlong')])
    }
  }
  const tooLarge = parts.length > MAX_PARTS || span / DEG > 170
  return { parts: parts.length > 1 ? parts : [corners], cols, rows, widthDeg, heightDeg, tooLarge }
}

function clampPoles(c: SphericalPoint[]): SphericalPoint[] {
  const lim = (90 - POLE_MARGIN_DEG) * DEG
  return c.map(p => ({ yaw: p.yaw, pitch: Math.max(-lim, Math.min(lim, p.pitch)) }))
}

/** A camera that shows the whole area with a little margin (for the owner to look at). */
export function overviewView(corners: SphericalPoint[], size: number, shape: AreaShape = 'view'): ViewSpec {
  // Points all round the edge: for wide areas the edge middles stick out further than the corners
  const pts = areaOutline(corners, 4, shape)
  const sum = pts.map(toVec).reduce((a, v) => [a[0] + v[0], a[1] + v[1], a[2] + v[2]] as Vec, [0, 0, 0] as Vec)
  const centre = fromVec(sum)
  const c = toVec(centre)
  const maxAngle = Math.max(...pts.map(p => { const v = toVec(p); return Math.acos(Math.max(-1, Math.min(1, v[0] * c[0] + v[1] * c[1] + v[2] * c[2]))) }))
  const fovDeg = Math.min(OVERVIEW_MAX_FOV_DEG, Math.max(30, 2 * maxAngle * OVERVIEW_MARGIN / DEG))
  return { ...centre, fovDeg, size }
}

/** Grows (> 1) or shrinks (< 1) an area about its centre, as seen from the panorama centre. */
export function scaleArea(corners: SphericalPoint[], factor: number, shape: AreaShape = 'view'): SphericalPoint[] {
  const f = Math.max(0.5, Math.min(2, factor))
  if (shape === 'latlong') {
    const { yaw0, span, top, bottom } = latlong(corners)
    const mid = yaw0 + span / 2, half = Math.min(Math.PI * 0.95, span * f) / 2
    const pc = (top + bottom) / 2, ph = Math.abs(top - bottom) * f / 2
    const lim = Math.PI / 2 - 0.01
    const t = Math.min(lim, pc + ph), b = Math.max(-lim, pc - ph)
    const l = wrap(mid - half), r = wrap(mid + half)
    return [{ yaw: l, pitch: t }, { yaw: r, pitch: t }, { yaw: r, pitch: b }, { yaw: l, pitch: b }]
  }
  // Work in a wide flat view centred on the area, where scaling is a plain zoom
  const view = { ...overviewView(corners, 1000), fovDeg: 150 }
  const px = corners.map(p => sphericalToViewPixel(view, p.yaw, p.pitch))
  if (px.some(p => !p)) return corners
  const cx = px.reduce((a, p) => a + p!.u, 0) / 4, cy = px.reduce((a, p) => a + p!.v, 0) / 4
  return px.map(p => viewPixelToSpherical(view, cx + (p!.u - cx) * f, cy + (p!.v - cy) * f))
}

/** Points along the quad's edges, for drawing its outline. */
export function areaOutline(corners: SphericalPoint[], perEdge = 64, shape: AreaShape = 'view'): SphericalPoint[] {
  const out: SphericalPoint[] = []
  const edges: Array<[number, number, number, number]> = [[0, 0, 1, 0], [1, 0, 1, 1], [1, 1, 0, 1], [0, 1, 0, 0]]
  for (const [s0, t0, s1, t1] of edges) {
    for (let i = 0; i < perEdge; i++) {
      const k = i / perEdge
      out.push(at(corners, s0 + (s1 - s0) * k, t0 + (t1 - t0) * k, shape))
    }
  }
  return out
}

/**
 * The smallest horizontal span (pixels, may wrap the seam) and vertical span
 * covering every footprint — the one patch an edit made of several parts needs.
 */
export function unionFootprint(fps: Array<{ x0: number; width: number; y0: number; height: number }>, fullW: number) {
  const y0 = Math.min(...fps.map(f => f.y0))
  const y1 = Math.max(...fps.map(f => f.y0 + f.height))
  if (fps.some(f => f.width >= fullW)) return { x0: 0, width: fullW, y0, height: y1 - y0 }

  // Covered column intervals on [0, fullW), then the biggest uncovered gap on the circle
  const iv: Array<[number, number]> = []
  for (const f of fps) {
    const a = ((f.x0 % fullW) + fullW) % fullW, b = a + f.width
    if (b <= fullW) iv.push([a, b])
    else { iv.push([a, fullW]); iv.push([0, b - fullW]) }
  }
  iv.sort((p, q) => p[0] - q[0])
  const merged: Array<[number, number]> = []
  for (const [a, b] of iv) {
    const last = merged[merged.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else merged.push([a, b])
  }
  let gapStart = merged[merged.length - 1][1], gapLen = merged[0][0] + fullW - gapStart   // gap across the seam
  for (let i = 1; i < merged.length; i++) {
    const g = merged[i][0] - merged[i - 1][1]
    if (g > gapLen) { gapLen = g; gapStart = merged[i - 1][1] }
  }
  if (gapLen <= 0) return { x0: 0, width: fullW, y0, height: y1 - y0 }
  const x0 = (gapStart + gapLen) % fullW
  return { x0, width: fullW - gapLen, y0, height: y1 - y0 }
}
