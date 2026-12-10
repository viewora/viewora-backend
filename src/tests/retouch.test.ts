import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'

import {
  RETOUCH, compositeWithAlpha, isExpired, mergeAlpha, nativeCropSize, normaliseMask, retouchView, type RetouchMeta,
} from '../utils/retouch.js'
import { sphericalToViewPixel, type ViewSpec } from '../utils/panoViews.js'

const W = 2048, H = 1024

/** A panorama whose colour encodes position, so a misplaced patch is easy to spot. */
async function gradientPano(): Promise<Buffer> {
  const px = Buffer.alloc(W * H * 3)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 3
    px[o] = Math.round(x / W * 255); px[o + 1] = Math.round(y / H * 255); px[o + 2] = 90
  }
  return sharp(px, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer()
}

async function rgb(jpeg: Buffer) {
  return sharp(jpeg).removeAlpha().raw().toBuffer()
}

/** A square crop filled with one colour, and an alpha with a solid disc. */
async function editInputs(S: number, r: number) {
  const edited = await sharp({ create: { width: S, height: S, channels: 3, background: { r: 250, g: 0, b: 250 } } }).jpeg({ quality: 95 }).toBuffer()
  const a = Buffer.alloc(S * S)
  for (let v = 0; v < S; v++) for (let u = 0; u < S; u++) if (Math.hypot(u - S / 2, v - S / 2) <= r) a[v * S + u] = 255
  const alpha = await sharp(a, { raw: { width: S, height: S, channels: 1 } }).png().toBuffer()
  return { edited, alpha }
}

const pixel = (buf: Buffer, x: number, y: number) => [...buf.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)]
const yawPitchToXY = (yaw: number, pitch: number) => [
  Math.floor((yaw / (2 * Math.PI) + 0.5) * W), Math.floor((0.5 - pitch / Math.PI) * H),
]

test('crop size follows the panorama’s own resolution, within limits', () => {
  // 90° view of a 12k panorama: 12000/π·tan(45°) ≈ 3820 → capped
  assert.equal(nativeCropSize(12000, 90), RETOUCH.MAX_CROP)
  // 40° view of an 8k panorama ≈ 927 → raised to the minimum
  assert.equal(nativeCropSize(8000, 40), RETOUCH.MIN_CROP)
  // 60° view of a 6k panorama ≈ 1103, kept
  assert.equal(nativeCropSize(6000, 60), 1103)
})

test('retouchView scales the drawn box with the crop', () => {
  const d = 0.15
  const { view, region } = retouchView([
    { yaw: -d, pitch: d }, { yaw: d, pitch: d }, { yaw: d, pitch: -d }, { yaw: -d, pitch: -d },
  ], 12000)
  assert.ok(view.size > 1024)
  assert.ok(region.x0 < view.size / 2 && region.x1 > view.size / 2, 'box is around the crop centre')
  assert.ok(Math.abs((region.x0 + region.x1) / 2 - view.size / 2) < 2)
})

test('composite paints exactly where the view looks and leaves the rest alone', async () => {
  const pano = await gradientPano()
  const view: ViewSpec = { yaw: 0.8, pitch: -0.3, fovDeg: 60, size: 1024 }
  const { edited, alpha } = await editInputs(1024, 120)
  const before = await rgb(pano)
  const after  = await rgb(await compositeWithAlpha(pano, view, edited, alpha))

  const [cx, cy] = yawPitchToXY(view.yaw, view.pitch)
  const c = pixel(after, cx, cy)
  assert.ok(c[0] > 235 && c[1] < 20 && c[2] > 235, `centre should be the edit colour, got ${c}`)

  // Far away (opposite side) the panorama is unchanged apart from JPEG re-encode noise
  for (const [x, y] of [[50, 500], [1900, 100], [1024, 1000], [cx + 600, cy]]) {
    const d = pixel(after, x, y).map((v, i) => Math.abs(v - pixel(before, x, y)[i]))
    assert.ok(Math.max(...d) <= 3, `pixel ${x},${y} changed by ${d}`)
  }

  // Every changed pixel maps inside the alpha disc (+ 1 px for bilinear edges)
  let outside = 0
  for (let y = 0; y < H; y += 3) for (let x = 0; x < W; x += 3) {
    const d = pixel(after, x, y).map((v, i) => Math.abs(v - pixel(before, x, y)[i]))
    if (Math.max(...d) <= 12) continue
    const yaw = ((x + 0.5) / W - 0.5) * 2 * Math.PI, pitch = (0.5 - (y + 0.5) / H) * Math.PI
    const p = sphericalToViewPixel(view, yaw, pitch)
    // JPEG re-encoding rings up to one 8×8 block (~3 crop px per panorama px here) past a hard edge
    if (!p || Math.hypot(p.u - 512, p.v - 512) > 120 + 8 * 3) outside++
  }
  assert.equal(outside, 0, 'pixels changed outside the brushed area')
})

test('composite across the left/right seam of the panorama', async () => {
  const pano = await gradientPano()
  const view: ViewSpec = { yaw: Math.PI - 0.02, pitch: 0, fovDeg: 50, size: 1024 }
  const { edited, alpha } = await editInputs(1024, 200)
  const after = await rgb(await compositeWithAlpha(pano, view, edited, alpha))
  for (const x of [2, W - 3]) {
    const c = pixel(after, x, H / 2)
    assert.ok(c[0] > 235 && c[1] < 20, `seam pixel ${x} should be edited, got ${c}`)
  }
})

test('composite looking straight down (floor / nadir)', async () => {
  const pano = await gradientPano()
  const view: ViewSpec = { yaw: 0, pitch: -Math.PI / 2 + 0.05, fovDeg: 70, size: 1024 }
  const { edited, alpha } = await editInputs(1024, 150)
  const after = await rgb(await compositeWithAlpha(pano, view, edited, alpha))
  const c = pixel(after, 300, H - 4)
  assert.ok(c[0] > 235 && c[1] < 20, `bottom row should be edited, got ${c}`)
})

test('brush mask: exact size, PNG, something brushed; alpha channel is used', async () => {
  const S = 64
  const empty = await sharp({ create: { width: S, height: S, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer()
  await assert.rejects(normaliseMask(empty.toString('base64'), S), /Brush over/)
  await assert.rejects(normaliseMask(empty.toString('base64'), S + 1), /must be 65×65/)
  const jpg = await sharp({ create: { width: S, height: S, channels: 3, background: '#fff' } }).jpeg().toBuffer()
  await assert.rejects(normaliseMask(jpg.toString('base64'), S), /could not be read/)
  await assert.rejects(normaliseMask('not an image', S), /could not be read/)

  // Red strokes on transparency: the alpha channel is the brush, not the colour
  const rgba = Buffer.alloc(S * S * 4)
  for (let i = 0; i < 10; i++) { rgba[i * 4] = 255; rgba[i * 4 + 3] = 255 }
  const stroke = await sharp(rgba, { raw: { width: S, height: S, channels: 4 } }).png().toBuffer()
  const mask = await normaliseMask(stroke.toString('base64'), S)
  assert.equal((await sharp(mask).metadata()).channels, 1, 'stored as a 1-channel PNG')
  const data = await sharp(mask).extractChannel(0).raw().toBuffer()
  assert.equal(data[0], 255)
  assert.equal(data[S * S - 1], 0)
})

test('steps keep the strongest alpha seen so far', async () => {
  const S = 2
  const png = (vals: number[]) => sharp(Buffer.from(vals), { raw: { width: S, height: S, channels: 1 } }).png().toBuffer()
  const merged = await mergeAlpha(await png([255, 0, 100, 0]), await png([0, 255, 50, 0]), S)
  assert.deepEqual([...await sharp(merged).extractChannel(0).raw().toBuffer()], [255, 255, 100, 0])
  const first = await mergeAlpha(null, await png([1, 2, 3, 4]), S)
  assert.deepEqual([...await sharp(first).extractChannel(0).raw().toBuffer()], [1, 2, 3, 4])
})

test('sessions expire after a day', () => {
  const meta = { createdAt: new Date(Date.now() - 25 * 3600_000).toISOString() } as RetouchMeta
  assert.equal(isExpired(meta), true)
  assert.equal(isExpired({ ...meta, createdAt: new Date().toISOString() }), false)
})
