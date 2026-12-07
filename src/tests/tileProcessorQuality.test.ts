import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { processTileScene } from '../utils/tile-processor.js'

// A 5120×2560 "camera" panorama with EXIF + GPS + XMP, like an Insta360 export.
async function cameraPanorama(): Promise<Buffer> {
  const w = 5120, h = 2560
  const px = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3
    px[i] = (x * 7) & 255; px[i + 1] = (y * 5) & 255; px[i + 2] = ((x ^ y) * 3) & 255
  }
  return sharp(px, { raw: { width: w, height: h, channels: 3 } })
    .jpeg({ quality: 92 })
    .withExif({ IFD0: { Make: 'Insta360', Model: 'X4' }, IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '1/1 17/1 0/1' } })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>')
    .toBuffer()
}

function fakeSupabase(writes: any[]) {
  const chain: any = {
    update(v: any) { writes.push(v); return chain },
    eq() { return chain },
    or() { return chain },
    select() { return chain },
    single() { return Promise.resolve({ data: null, error: null }) },
    then(res: any, rej: any) { return Promise.resolve({ error: null }).then(res, rej) },
  }
  return { from: () => chain }
}

test('enhanced tiles are cut from a lossless intermediate, sized right, and carry no metadata', async () => {
  const jpeg = await cameraPanorama()
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(new Uint8Array(jpeg))) as any
  const uploads = new Map<string, { body: Buffer; type: string }>()
  const s3: any = { send: async (cmd: any) => { uploads.set(cmd.input.Key, { body: cmd.input.Body, type: cmd.input.ContentType }) } }
  const writes: any[] = []
  const statusWrites: any[] = []
  const redisValues = new Map<string, string>([['panorama-quality:active:scene-q', 'quality-test']])
  const redis: any = {
    async get(key: string) { return redisValues.get(key) ?? null },
    async setEx(key: string, _seconds: number, value: string) { redisValues.set(key, value); statusWrites.push(JSON.parse(value)); return 'OK' },
    async expire() { return 1 },
    async del(key: string) { return redisValues.delete(key) ? 1 : 0 },
  }
  try {
    await processTileScene(s3, fakeSupabase(writes), {
      sceneId: 'scene-q', spaceId: 'space-q', rawImageUrl: 'https://media.viewora.software/raw/pano.jpg',
      variant: 'quality-test', qualityLook: 'balanced',
    }, redis)
  } finally {
    globalThis.fetch = realFetch
  }

  const full = [...uploads.keys()].filter(k => k.includes('/tiles/'))
  const medium = [...uploads.keys()].filter(k => k.includes('/tiles_medium/'))
  // 5120 wide → 8×4 full-res grid of 640px tiles; medium 4096×2048 → 8×4 of 512px.
  assert.equal(full.length, 32)
  assert.equal(medium.length, 32)

  const prefix = 'spaces/space-q/scenes/scene-q/v/quality-test'
  const fullTile = await sharp(uploads.get(`${prefix}/tiles/0_0.webp`)!.body).metadata()
  assert.equal(fullTile.format, 'webp')
  assert.deepEqual([fullTile.width, fullTile.height], [640, 640])
  const medTile = await sharp(uploads.get(`${prefix}/tiles_medium/0_0.webp`)!.body).metadata()
  assert.deepEqual([medTile.width, medTile.height], [512, 512])

  for (const [key, { body }] of uploads) {
    const m = await sharp(body).metadata()
    assert.equal(m.exif, undefined, `${key} leaks EXIF`)
    assert.equal(m.xmp, undefined, `${key} leaks XMP`)
  }

  const manifest = writes.find(w => w.tiles_ready)
  assert.deepEqual(
    [manifest.width, manifest.height, manifest.tile_cols, manifest.tile_rows, manifest.tile_medium_cols, manifest.tile_medium_rows],
    [5120, 2560, 8, 4, 8, 4],
  )
  const thumbnailWrites = writes.filter(w => w.thumbnail_url)
  assert.equal(thumbnailWrites.length, 1, 'quality thumbnail must switch only once')
  assert.equal(thumbnailWrites[0].tiles_ready, true, 'thumbnail and complete tile manifests must switch atomically')
  assert.ok(statusWrites.some(status => status.stage === 'preview' && status.previewUrl?.endsWith('/thumbnail.jpg')))
  assert.equal(statusWrites.at(-1)?.stage, 'ready')
  assert.equal(redisValues.has('panorama-quality:active:scene-q'), false, 'ready job releases its duplicate guard')
})

test('a failed optional finish leaves the live scene and media status unchanged', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => { throw new Error('temporary download failure') }) as any
  const writes: any[] = []
  try {
    await assert.rejects(() => processTileScene({ send: async () => {} } as any, fakeSupabase(writes), {
      sceneId: 'scene-safe', spaceId: 'space-safe', rawImageUrl: 'https://media.viewora.software/raw/pano.jpg',
      variant: 'quality-safe', qualityLook: 'balanced',
    }))
  } finally {
    globalThis.fetch = realFetch
  }
  assert.deepEqual(writes, [])
})
