import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'

import { planArea, regionPoints, regionSizeDeg, scaleArea, unionFootprint, overviewView, MAX_PARTS, PART_DEG, type SphericalPoint } from '../utils/aiEditArea.js'
import { compositeParts, renderAreaCheck, viewForRegion } from '../utils/aiImageEdit.js'

const D = Math.PI / 180
/** A box spanning yaw [y0,y1] and pitch [p0,p1] degrees, clockwise from top-left. */
const box = (y0: number, y1: number, p0: number, p1: number): SphericalPoint[] => [
  { yaw: y0 * D, pitch: p1 * D }, { yaw: y1 * D, pitch: p1 * D }, { yaw: y1 * D, pitch: p0 * D }, { yaw: y0 * D, pitch: p0 * D },
]

test('a small area is one part, unchanged', () => {
  const c = box(-20, 20, -15, 15)
  const plan = planArea(c)
  assert.equal(plan.parts.length, 1)
  assert.deepEqual(plan.parts[0], c)
  assert.equal(plan.tooLarge, false)
})

test('a wide area is split into overlapping parts that each fit one edit', () => {
  const plan = planArea(box(-60, 60, -10, 10))           // 120° wide, one row
  assert.equal(plan.rows, 1)
  assert.equal(plan.cols, 3)
  for (const part of plan.parts) {
    const { widthDeg, heightDeg } = regionSizeDeg(part)
    assert.ok(widthDeg <= PART_DEG + 4, `part ${widthDeg.toFixed(1)}° wide`)
    assert.ok(heightDeg <= 41)
    assert.doesNotThrow(() => viewForRegion(part))      // each part makes a valid crop
  }
  // left to right, neighbours overlap
  const yaws = plan.parts.map(p => [p[0].yaw / D, p[1].yaw / D])
  assert.ok(Math.abs(yaws[0][0] + 60) < 0.5 && Math.abs(yaws[2][1] - 60) < 0.5, 'parts reach both ends')
  assert.ok(yaws[0][1] > yaws[1][0] && yaws[1][1] > yaws[2][0], 'neighbouring parts overlap')
})

test('a tall and wide area is split into a grid, top-left first; huge areas are refused', () => {
  const plan = planArea(box(-45, 45, -40, 40))            // 90° × 80°
  assert.equal(plan.parts.length, plan.cols * plan.rows)
  assert.ok(plan.rows >= 2 && plan.cols >= 2)
  assert.ok(plan.parts[0][0].pitch > plan.parts[plan.parts.length - 1][0].pitch, 'starts at the top')
  assert.ok(plan.parts.length <= MAX_PARTS)
  assert.equal(planArea(box(-85, 85, -60, 60)).tooLarge, true)
})

test('scaleArea grows and shrinks about the centre', () => {
  const c = box(-20, 20, -10, 10)
  const bigger = regionSizeDeg(scaleArea(c, 1.25)), smaller = regionSizeDeg(scaleArea(c, 0.8)), now = regionSizeDeg(c)
  assert.ok(bigger.widthDeg > now.widthDeg * 1.15 && bigger.heightDeg > now.heightDeg * 1.15)
  assert.ok(smaller.widthDeg < now.widthDeg * 0.85)
  const centre = overviewView(c, 100), centre2 = overviewView(scaleArea(c, 1.25), 100)
  assert.ok(Math.abs(centre.yaw - centre2.yaw) < 1e-6 && Math.abs(centre.pitch - centre2.pitch) < 0.01)
})

test('unionFootprint covers every piece, across the seam too', () => {
  const W = 1000
  assert.deepEqual(unionFootprint([{ x0: 100, width: 100, y0: 10, height: 50 }, { x0: 150, width: 100, y0: 5, height: 20 }], W), { x0: 100, width: 150, y0: 5, height: 55 })
  // one piece straddles the seam (negative x0), another sits just right of it
  const u = unionFootprint([{ x0: -50, width: 100, y0: 0, height: 10 }, { x0: 40, width: 60, y0: 0, height: 10 }], W)
  assert.equal(u.x0, 950)
  assert.equal(u.width, 150)
  assert.equal(unionFootprint([{ x0: 0, width: W, y0: 0, height: 10 }], W).width, W)
})

test('compositeParts blends every part into the panorama and leaves the rest alone', async () => {
  const W = 1440, H = 720
  const raw = await sharp({ create: { width: W, height: H, channels: 3, background: { r: 120, g: 120, b: 120 } } }).jpeg().toBuffer()
  const plan = planArea(box(-55, 55, -15, 15))
  assert.ok(plan.parts.length > 1)
  const parts = plan.parts.map(c => viewForRegion(c))
  const red = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: { r: 230, g: 20, b: 20 } } }).jpeg().toBuffer()
  const out = await compositeParts(raw, parts, parts.map(() => red))
  const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true })
  const px = (yawDeg: number, pitchDeg: number) => {
    const x = Math.round((yawDeg / 360 + 0.5) * W), y = Math.round((0.5 - pitchDeg / 180) * H)
    return [...data.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)]
  }
  for (const yaw of [-50, -20, 0, 20, 50]) assert.ok(px(yaw, 0)[0] > 200, `edited at yaw ${yaw}`)
  assert.ok(Math.abs(px(150, 0)[0] - 120) < 10, 'far side untouched')
  assert.ok(Math.abs(px(0, 50)[0] - 120) < 10, 'above the area untouched')
})

test('renderAreaCheck returns an outlined preview and the plan', async () => {
  const raw = await sharp({ create: { width: 1440, height: 720, channels: 3, background: { r: 90, g: 90, b: 90 } } }).jpeg().toBuffer()
  const { jpeg, plan } = await renderAreaCheck(raw, box(-60, 60, -10, 10))
  assert.equal(plan.parts.length, 3)
  const meta = await sharp(jpeg).metadata()
  assert.equal(meta.format, 'jpeg')
  const { data } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true })
  let reds = 0
  for (let i = 0; i < data.length; i += 3) if (data[i] > 200 && data[i + 1] < 90) reds++
  assert.ok(reds > 500, 'red outline drawn')
})

// ── Areas drawn on the flat whole-photo picture ('latlong') ─────────────────

test('a flat-picture area is measured along its rows and columns, across the seam too', () => {
  const s = regionSizeDeg(box(-60, 60, -10, 10), 'latlong')
  assert.ok(Math.abs(s.widthDeg - 120) < 0.5 && Math.abs(s.heightDeg - 20) < 0.5)
  // high up, a row of the same yaw span is shorter
  assert.ok(regionSizeDeg(box(-60, 60, 50, 70), 'latlong').widthDeg < 80)
  // crossing the back seam: 160° → -160° is a 40° span, not 320°
  const seam = regionSizeDeg(box(160, -160, -10, 10), 'latlong')
  assert.ok(Math.abs(seam.widthDeg - 40) < 0.5)
})

test('a tall flat-picture area (a wall from ceiling to floor) splits into rows', () => {
  const plan = planArea(box(-20, 20, -70, 60), 'latlong')
  assert.equal(plan.cols, 1)
  assert.ok(plan.rows >= 3 && !plan.tooLarge)
  for (const part of plan.parts) {
    assert.ok(regionSizeDeg(part, 'latlong').heightDeg <= PART_DEG + 4)
    assert.doesNotThrow(() => viewForRegion(regionPoints(part, 'latlong')))
  }
})

test('Bigger / Smaller on a flat-picture area keeps its centre', () => {
  const c = box(-20, 20, -10, 10)
  const big = scaleArea(c, 1.5, 'latlong')
  assert.ok(Math.abs(big[0].yaw / D + 30) < 0.01 && Math.abs(big[1].yaw / D - 30) < 0.01)
  assert.ok(Math.abs(big[0].pitch / D - 15) < 0.01 && Math.abs(big[3].pitch / D + 15) < 0.01)
})

test('an edit of a flat-picture area lands inside it, not above its top row', async () => {
  const W = 1440, H = 720
  const raw = await sharp({ create: { width: W, height: H, channels: 3, background: { r: 120, g: 120, b: 120 } } }).jpeg().toBuffer()
  const plan = planArea(box(-60, 60, 30, 50), 'latlong')
  const parts = plan.parts.map(c => viewForRegion(regionPoints(c, 'latlong')))
  const red = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: { r: 230, g: 20, b: 20 } } }).jpeg().toBuffer()
  const out = await compositeParts(raw, parts, parts.map(() => red))
  const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true })
  const px = (yawDeg: number, pitchDeg: number) => {
    const x = Math.round((yawDeg / 360 + 0.5) * W), y = Math.round((0.5 - pitchDeg / 180) * H)
    return data[(y * W + x) * 3]
  }
  for (const [yaw, pitch] of [[0, 40], [-55, 32], [55, 48], [0, 31]]) assert.ok(px(yaw, pitch) > 200, `edited at ${yaw},${pitch}`)
  assert.ok(Math.abs(px(0, 62) - 120) < 10, 'above the top row untouched')
  assert.ok(Math.abs(px(0, 15) - 120) < 10, 'below the bottom row untouched')
})

test('a floor-to-ceiling wall on the flat photo fits, with fewer parts near floor and ceiling', () => {
  const plan = planArea(box(-45, 45, 90, -90), 'latlong')
  assert.ok(!plan.tooLarge, `${plan.parts.length} parts`)
  assert.ok(plan.parts.length <= 8)
  for (const part of plan.parts) {
    for (const p of part) assert.ok(Math.abs(p.pitch / D) <= 82.01)
    assert.doesNotThrow(() => viewForRegion(regionPoints(part, 'latlong')))
  }
  // a 150°-wide wall: the top and bottom rows take fewer columns than the middle
  const wide = planArea(box(-75, 75, 82, -82), 'latlong')
  assert.ok(wide.parts.length < wide.cols * wide.rows, `${wide.parts.length} vs ${wide.cols}x${wide.rows}`)
})
