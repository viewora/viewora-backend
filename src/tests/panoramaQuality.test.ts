import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { applyPanoramaQuality, planPanoramaQuality } from '../utils/panoramaQuality.js'

test('camera colour is an exact identity plan', () => {
  const stats = { mean: 90, low: 12, high: 248, grey: [100, 112, 94] as [number, number, number] }
  const p = planPanoramaQuality(stats, 'original')
  assert.deepEqual(p.gain, [1, 1, 1])
  assert.deepEqual(p.offset, [0, 0, 0])
  assert.equal(p.saturation, 1)
})

test('dark panoramas lift conservatively and bright panoramas are not crushed', () => {
  const dark = planPanoramaQuality({ mean: 60, low: 10, high: 245, grey: null }, 'balanced')
  assert.deepEqual(dark.gain, [1.1, 1.1, 1.1], 'balanced exposure is capped at +10%')
  assert.ok(dark.offset[0] >= -4)

  const bright = planPanoramaQuality({ mean: 190, low: 2, high: 255, grey: null }, 'balanced')
  assert.deepEqual(bright.gain, [0.94, 0.94, 0.94], 'bright scenes are held gently, not dramatically darkened')
})

test('white balance is partial and capped so intentional warm light survives', () => {
  const p = planPanoramaQuality({ mean: 120, low: 5, high: 250, grey: [60, 120, 180] }, 'bright')
  const exposure = 142 / 120
  for (let c = 0; c < 3; c++) {
    assert.ok(p.gain[c] >= 0.93 * Math.min(1.14, exposure) - 0.001)
    assert.ok(p.gain[c] <= 1.07 * Math.min(1.14, exposure) + 0.001)
  }
})

test('point-wise grading keeps matching panorama seam pixels matching', async () => {
  const width = 4, height = 2
  const row = Buffer.from([
    80, 90, 100,
    30, 40, 50,
    180, 170, 160,
    80, 90, 100,
  ])
  const input = Buffer.concat([row, row])
  const plan = planPanoramaQuality({ mean: 95, low: 8, high: 240, grey: [80, 90, 100] }, 'balanced')
  const { data } = await applyPanoramaQuality(sharp(input, { raw: { width, height, channels: 3 } }), plan)
    .raw()
    .toBuffer({ resolveWithObject: true })
  for (let y = 0; y < height; y++) {
    const left = y * width * 3
    const right = left + (width - 1) * 3
    assert.deepEqual([...data.subarray(left, left + 3)], [...data.subarray(right, right + 3)])
  }
})

