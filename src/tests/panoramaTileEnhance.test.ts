import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { QUALITY_FULL_SHARPEN, seamSafeSharpenedTile } from '../utils/panoramaTileEnhance.js'

async function periodicPanorama(width: number, height: number): Promise<Buffer> {
  const pixels = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 3
    // A periodic signal whose seam is a normal continuation, not a duplicate
    // edge pixel. It also contains flat and detailed areas.
    pixels[i] = Math.round(110 + 70 * Math.sin(2 * Math.PI * x / width))
    pixels[i + 1] = (x * 17 + y * 3) & 255
    pixels[i + 2] = y < height / 2 ? 90 : (x * 29) & 255
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer()
}

async function rawTile(
  source: Buffer,
  width: number,
  height: number,
  left: number,
  top: number,
  tileWidth: number,
  tileHeight: number,
) {
  return (await seamSafeSharpenedTile(
    source,
    width,
    height,
    { left, top, width: tileWidth, height: tileHeight },
    QUALITY_FULL_SHARPEN,
  )).raw().toBuffer()
}

test('separate enhanced tiles equal one enhanced panorama at every boundary', async () => {
  const width = 64, height = 24
  const source = await periodicPanorama(width, height)
  const whole = await rawTile(source, width, height, 0, 0, width, height)
  const tiles = await Promise.all([
    rawTile(source, width, height, 0, 0, width / 2, height / 2),
    rawTile(source, width, height, width / 2, 0, width / 2, height / 2),
    rawTile(source, width, height, 0, height / 2, width / 2, height / 2),
    rawTile(source, width, height, width / 2, height / 2, width / 2, height / 2),
  ])

  const joined = Buffer.alloc(whole.length)
  for (let index = 0; index < tiles.length; index++) {
    const tileLeft = index % 2 * width / 2
    const tileTop = Math.floor(index / 2) * height / 2
    for (let y = 0; y < height / 2; y++) {
      tiles[index].copy(
        joined,
        ((tileTop + y) * width + tileLeft) * 3,
        y * width / 2 * 3,
        (y + 1) * width / 2 * 3,
      )
    }
  }
  assert.deepEqual(joined, whole)
})

test('flat areas receive less sharpening than detailed edges', () => {
  assert.ok(QUALITY_FULL_SHARPEN.m1 < QUALITY_FULL_SHARPEN.m2)
  assert.ok(QUALITY_FULL_SHARPEN.y2 <= 10)
  assert.ok(QUALITY_FULL_SHARPEN.y3 <= 14)
})

test('enhancement increases real edge definition without changing pixel dimensions', async () => {
  const width = 64, height = 24
  const raw = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const value = x < width / 2 ? 70 : 180
    raw.fill(value, (y * width + x) * 3, (y * width + x + 1) * 3)
  }
  const source = await sharp(raw, { raw: { width, height, channels: 3 } })
    .blur(1.2)
    .png()
    .toBuffer()
  const before = await sharp(source).raw().toBuffer()
  const enhanced = await rawTile(source, width, height, 0, 0, width, height)

  const edgeEnergy = (pixels: Buffer) => {
    let total = 0
    for (let y = 0; y < height; y++) for (let x = 1; x < width - 1; x++) {
      const i = (y * width + x) * 3
      total += Math.abs(2 * pixels[i] - pixels[i - 3] - pixels[i + 3])
    }
    return total
  }

  assert.equal(enhanced.length, before.length)
  assert.ok(edgeEnergy(enhanced) > edgeEnergy(before), 'real edges should become more defined')
})
