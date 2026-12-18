import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {
  buildPanoAssets, encodePreview, mergePanoAssets, panoAssetsEnabled, panoAssetsUsable, panoBaseFormat,
  CACHE_IMMUTABLE, PREVIEW_MAX_BYTES, type PanoAssets,
} from '../utils/panoAssets.js'
import { backfillScene, folderOf, mediumGrid, stitchMedium } from '../utils/panoBackfill.js'
import { processTileScene } from '../utils/tile-processor.js'
import { rewriteTour } from '../selfhost/exportPlan.js'

const CDN = 'https://media.viewora.software'
const SPACE = '11111111-1111-4111-8111-111111111111'
const SCENE = '22222222-2222-4222-8222-222222222222'

/** Busy 2:1 test picture (hard to compress, so the preview ladder is exercised). */
async function picture(w: number, h: number, seed = 1): Promise<Buffer> {
  const px = Buffer.alloc(w * h * 3)
  let s = seed
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3
    s = (s * 1103515245 + 12345) & 0x7fffffff
    px[i] = ((x * 3) ^ (y * 2)) & 255; px[i + 1] = (s >> 16) & 255; px[i + 2] = ((x + y) * 5) & 255
  }
  return sharp(px, { raw: { width: w, height: h, channels: 3 } }).png({ compressionLevel: 1 }).toBuffer()
}

const psnr = async (a: Buffer, b: Buffer) => {
  const [x, y] = await Promise.all([sharp(a).removeAlpha().raw().toBuffer(), sharp(b).removeAlpha().raw().toBuffer()])
  let se = 0
  for (let i = 0; i < x.length; i++) { const d = x[i]! - y[i]!; se += d * d }
  return 10 * Math.log10(255 * 255 / (se / x.length))
}

test('the switch is off unless PANO_ASSETS=1; base format defaults to WebP', () => {
  assert.equal(panoAssetsEnabled({}), false)
  assert.equal(panoAssetsEnabled({ PANO_ASSETS: 'true' }), false)
  assert.equal(panoAssetsEnabled({ PANO_ASSETS: '1' }), true)
  assert.equal(panoBaseFormat({}), 'webp')
  assert.equal(panoBaseFormat({ PANO_BASE_FORMAT: 'jpeg' }), 'jpeg')
})

test('preview stays under the 50 KiB cap even for a noisy scene, and stays 2:1', async () => {
  const p = await encodePreview(await picture(4096, 2048))
  assert.ok(p.buf.length <= PREVIEW_MAX_BYTES, `preview ${p.buf.length} B`)
  assert.equal(p.width, p.height * 2)
  const meta = await sharp(p.buf).metadata()
  assert.equal(meta.format, 'jpeg')
  assert.equal(meta.isProgressive, true)
})

test('buildPanoAssets uploads content-named, immutable-safe files and describes them', async () => {
  const finished = await picture(4096, 2048, 7)
  const puts: Array<{ key: string; type: string; bytes: number }> = []
  const put = async (key: string, body: Buffer, type: string) => { puts.push({ key, type, bytes: body.length }) }
  const folder = `spaces/${SPACE}/scenes/${SCENE}`
  const tiles = `${CDN}/${folder}/tiles`
  const a = await buildPanoAssets({ finished, folder, cdnBase: CDN, tiles, put })

  assert.equal(puts.length, 2)
  assert.match(puts[0]!.key, new RegExp(`^${folder}/pano-v1/preview-\\d+\\.[0-9a-f]{12}\\.jpg$`))
  assert.match(puts[1]!.key, new RegExp(`^${folder}/pano-v1/base-4096\\.[0-9a-f]{12}\\.webp$`))
  assert.deepEqual(puts.map(p => p.type), ['image/jpeg', 'image/webp'])
  assert.equal(a.tiles, tiles)
  assert.deepEqual([a.base.width, a.base.height, a.base.format], [4096, 2048, 'webp'])
  assert.equal(a.base.url, `${CDN}/${puts[1]!.key}`)
  assert.equal(a.base.bytes, puts[1]!.bytes)

  // Same pixels → same names (reruns are idempotent); different pixels → new names.
  const again: string[] = []
  await buildPanoAssets({ finished, folder, cdnBase: CDN, tiles, put: async k => { again.push(k) } })
  assert.deepEqual(again, puts.map(p => p.key))
  const other: string[] = []
  await buildPanoAssets({ finished: await picture(4096, 2048, 8), folder, cdnBase: CDN, tiles, put: async k => { other.push(k) } })
  assert.notEqual(other[1], puts[1]!.key)
})

test('a small panorama is never enlarged', async () => {
  const a = await buildPanoAssets({ finished: await picture(2000, 1000), folder: 'f', cdnBase: CDN, tiles: 't', put: async () => {} })
  assert.deepEqual([a.base.width, a.base.height], [2000, 1000])
})

test('pano_assets count only for the tiles they were built from', () => {
  const assets: PanoAssets = {
    v: 1, tiles: `${CDN}/x/tiles`,
    preview: { url: `${CDN}/x/p.jpg`, width: 1024, height: 512, bytes: 1, format: 'jpeg' },
    base: { url: `${CDN}/x/b.webp`, width: 4096, height: 2048, bytes: 1, format: 'webp' },
  }
  assert.equal(panoAssetsUsable({ tile_manifest_url: `${CDN}/x/tiles`, pano_assets: assets }), true)
  assert.equal(panoAssetsUsable({ tile_manifest_url: `${CDN}/x/v/edit-1/tiles`, pano_assets: assets }), false, 'edited since')
  assert.equal(panoAssetsUsable({ tile_manifest_url: `${CDN}/x/tiles`, pano_assets: null }), false)
  assert.equal(panoAssetsUsable({ tile_manifest_url: `${CDN}/x/tiles`, pano_assets: { ...assets, v: 2 } }), false)
  assert.equal(panoAssetsUsable({ tile_manifest_url: `${CDN}/x/tiles`, pano_assets: { ...assets, base: { ...assets.base, url: 'http://x' } } }), false)
})

function fakeSupabase(writes: any[]) {
  const chain: any = {
    update(v: any) { writes.push(v); return chain },
    eq() { return chain }, or() { return chain }, select() { return chain },
    single() { return Promise.resolve({ data: null, error: null }) },
    then(res: any, rej: any) { return Promise.resolve({ error: null }).then(res, rej) },
  }
  return { from: () => chain }
}

async function runProcessor(env: string | undefined) {
  const jpeg = await sharp(await picture(5120, 2560, 3)).jpeg({ quality: 90 }).toBuffer()
  const realFetch = globalThis.fetch
  const prev = process.env.PANO_ASSETS
  globalThis.fetch = (async () => new Response(new Uint8Array(jpeg))) as any
  if (env === undefined) delete process.env.PANO_ASSETS; else process.env.PANO_ASSETS = env
  const uploads = new Map<string, { body: Buffer; type: string; cache: string }>()
  const s3: any = { send: async (cmd: any) => { uploads.set(cmd.input.Key, { body: cmd.input.Body, type: cmd.input.ContentType, cache: cmd.input.CacheControl }) } }
  const writes: any[] = []
  try {
    await processTileScene(s3, fakeSupabase(writes), {
      sceneId: 'scene-p', spaceId: 'space-p', rawImageUrl: 'https://media.viewora.software/raw/pano.jpg',
    })
  } finally {
    globalThis.fetch = realFetch
    if (prev === undefined) delete process.env.PANO_ASSETS; else process.env.PANO_ASSETS = prev
  }
  return { uploads, manifest: writes.find(w => w.tiles_ready) }
}

test('worker with the switch off: no new files, no pano_assets in the scene update', async () => {
  const { uploads, manifest } = await runProcessor(undefined)
  assert.equal([...uploads.keys()].some(k => k.includes('/pano-v1/')), false)
  assert.equal('pano_assets' in manifest, false)
})

test('worker with PANO_ASSETS=1: files match the medium tiles and switch with the tiles', async () => {
  const { uploads, manifest } = await runProcessor('1')
  const a: PanoAssets = manifest.pano_assets
  assert.ok(a, 'pano_assets written in the same update as the tiles')
  assert.equal(a.tiles, manifest.tile_manifest_url)
  assert.equal(panoAssetsUsable({ tile_manifest_url: manifest.tile_manifest_url, pano_assets: a }), true)
  const baseKey = a.base.url.slice(CDN.length + 1)
  assert.ok(baseKey.startsWith('spaces/space-p/scenes/scene-p/pano-v1/base-4096.'))
  const base = uploads.get(baseKey)!
  assert.equal(base.cache, CACHE_IMMUTABLE)
  assert.equal(base.type, 'image/webp')

  // The base shows the same picture as the 32 medium tiles viewers get today.
  const parts = []
  for (let r = 0; r < 4; r++) for (let c = 0; c < 8; c++) {
    parts.push({ input: uploads.get(`spaces/space-p/scenes/scene-p/tiles_medium/${c}_${r}.webp`)!.body, left: c * 512, top: r * 512 })
  }
  const tiled = await sharp({ create: { width: 4096, height: 2048, channels: 3, background: '#000' } }).composite(parts).png().toBuffer()
  const db = await psnr(tiled, base.body)
  assert.ok(db > 30, `base vs tiles ${db.toFixed(1)} dB`)
})

test('backfill: medium grid, folder and stitching follow tile-processor exactly', async () => {
  assert.deepEqual(mediumGrid({ id: 's', width: 5760, height: 2880, tile_medium_cols: 8, tile_medium_rows: 4 }),
    { mW: 4096, mH: 2048, cols: 8, rows: 4, tileW: 512, tileH: 512 })
  assert.deepEqual(mediumGrid({ id: 's', width: 3000, height: 1500, tile_medium_cols: 8, tile_medium_rows: 4 }),
    { mW: 3000, mH: 1500, cols: 8, rows: 4, tileW: 375, tileH: 375 })
  assert.equal(mediumGrid({ id: 's', width: null, height: 1, tile_medium_cols: 8, tile_medium_rows: 4 }), null)

  assert.equal(folderOf(`${CDN}/spaces/${SPACE}/scenes/${SCENE}/tiles_medium`, CDN), `spaces/${SPACE}/scenes/${SCENE}`)
  assert.equal(folderOf(`${CDN}/spaces/${SPACE}/scenes/${SCENE}/v/edit-9/tiles_medium`, CDN), `spaces/${SPACE}/scenes/${SCENE}/v/edit-9`)
  assert.equal(folderOf(`https://evil.example/spaces/${SPACE}/scenes/${SCENE}/tiles_medium`, CDN), null)
  assert.equal(folderOf(`${CDN}/spaces/${SPACE}/scenes/${SCENE}/../x/tiles_medium`, CDN), null)

  // Stitch 8×4 lossless tiles back into the image they were cut from.
  const src = await picture(4096, 2048, 5)
  const files = new Map<string, Buffer>()
  for (let r = 0; r < 4; r++) for (let c = 0; c < 8; c++) {
    files.set(`${CDN}/m/${c}_${r}.webp`, await sharp(src).extract({ left: c * 512, top: r * 512, width: 512, height: 512 }).webp({ lossless: true }).toBuffer())
  }
  const scene = { id: 's', tiles_ready: true, width: 4096, height: 2048, tile_medium_cols: 8, tile_medium_rows: 4, tile_manifest_url: `${CDN}/t`, tile_medium_manifest_url: `${CDN}/m` }
  const fetchBytes = async (u: string) => { const b = files.get(u); if (!b) throw new Error(`404 ${u}`); return b }
  const stitched = await stitchMedium(scene, fetchBytes)
  assert.ok((await psnr(src, stitched)) > 90, 'lossless tiles stitch back exactly')

  // A tile of the wrong size (another grid) is refused.
  files.set(`${CDN}/m/3_2.webp`, await sharp(src).extract({ left: 0, top: 0, width: 400, height: 512 }).webp().toBuffer())
  await assert.rejects(() => stitchMedium(scene, fetchBytes), /tile 3_2 is 400×512, expected 512×512/)
})

test('backfill: skips, dry runs and failures publish nothing', async () => {
  const folder = `spaces/${SPACE}/scenes/${SCENE}`
  const base = { id: SCENE, tiles_ready: true, width: 4096, height: 2048, tile_medium_cols: 8, tile_medium_rows: 4,
    tile_manifest_url: `${CDN}/${folder}/tiles`, tile_medium_manifest_url: `${CDN}/${folder}/tiles_medium` }
  let puts = 0
  const opts = { cdnBase: CDN, put: async () => { puts++ }, fetchBytes: async () => { throw new Error('404') } }

  assert.equal((await backfillScene({ ...base, tiles_ready: false }, opts)).status, 'skipped')
  assert.equal((await backfillScene({ ...base, tile_medium_manifest_url: 'https://elsewhere.example/tiles_medium' }, opts)).status, 'skipped')
  const dry = await backfillScene(base, { ...opts, dryRun: true })
  assert.equal(dry.status, 'skipped'); assert.match((dry as any).reason, /dry run/)
  const failed = await backfillScene(base, opts)
  assert.equal(failed.status, 'skipped'); assert.match((failed as any).reason, /404/)
  assert.equal(puts, 0)

  const done = { v: 1, tiles: base.tile_manifest_url,
    preview: { url: `${CDN}/p.jpg`, width: 1024, height: 512, bytes: 1, format: 'jpeg' },
    base: { url: `${CDN}/b.webp`, width: 4096, height: 2048, bytes: 1, format: 'webp' } }
  assert.equal((await backfillScene({ ...base, pano_assets: done }, opts)).status, 'already')
})

test('self-host export downloads the single-image files with the tour', () => {
  const folder = `spaces/${SPACE}/scenes/${SCENE}`
  const tour = { scenes: [{
    id: SCENE, tile_manifest_url: `${CDN}/${folder}/tiles`, tile_cols: 1, tile_rows: 1,
    pano_assets: { v: 1, tiles: `${CDN}/${folder}/tiles`,
      preview: { url: `${CDN}/${folder}/pano-v1/preview-1024.aaaaaaaaaaaa.jpg` },
      base: { url: `${CDN}/${folder}/pano-v1/base-4096.bbbbbbbbbbbb.webp` } },
  }] }
  const { tour: out, media } = rewriteTour(tour, [CDN])
  const paths = media.map(m => m.path)
  assert.ok(paths.includes(`media/${folder}/pano-v1/preview-1024.aaaaaaaaaaaa.jpg`))
  assert.ok(paths.includes(`media/${folder}/pano-v1/base-4096.bbbbbbbbbbbb.webp`))
  assert.equal(out.scenes[0].pano_assets.base.url, `media/${folder}/pano-v1/base-4096.bbbbbbbbbbbb.webp`)
  // The `tiles` revision tag is a folder, rewritten like tile_manifest_url, not downloaded.
  assert.equal(out.scenes[0].pano_assets.tiles, out.scenes[0].tile_manifest_url)
})

test('public tour: scenes get `pano` only when usable and naming the tiles in the payload', async () => {
  const good = { v: 1, tiles: `${CDN}/a/tiles`,
    preview: { url: `${CDN}/a/p.jpg`, width: 1024, height: 512, bytes: 30000, format: 'jpeg', secret: 'x' },
    base: { url: `${CDN}/a/b.webp`, width: 4096, height: 2048, bytes: 400000, format: 'webp' } }
  const rows = [
    { id: 'a', tile_manifest_url: `${CDN}/a/tiles`, pano_assets: good },
    { id: 'b', tile_manifest_url: `${CDN}/b/v/edit/tiles`, pano_assets: { ...good, tiles: `${CDN}/b/tiles` } },
    { id: 'c', tile_manifest_url: `${CDN}/c/tiles`, pano_assets: null },
    { id: 'd', tile_manifest_url: `${CDN}/d/v/new/tiles`, pano_assets: { ...good, tiles: `${CDN}/d/v/new/tiles` } },
  ]
  const supabase = { from: () => ({ select: () => ({ eq: async () => ({ data: rows, error: null }) }) }) }
  const scenes: any[] = [
    { id: 'a', tile_manifest_url: `${CDN}/a/tiles` },
    { id: 'b', tile_manifest_url: `${CDN}/b/v/edit/tiles` },
    { id: 'c', tile_manifest_url: `${CDN}/c/tiles` },
    { id: 'd', tile_manifest_url: `${CDN}/d/tiles` }, // cached payload still names the old tiles
  ]
  await mergePanoAssets(supabase, 'space', scenes)
  assert.equal(scenes[0].pano.base.url, `${CDN}/a/b.webp`)
  assert.equal(scenes[0].pano.preview.secret, undefined, 'only public fields')
  assert.equal(scenes[1].pano, undefined, 'built for older tiles')
  assert.equal(scenes[2].pano, undefined)
  assert.equal(scenes[3].pano, undefined, 'payload and assets disagree on the tiles')

  // Before the migration: the column is missing, the tour is served unchanged.
  const missing = { from: () => ({ select: () => ({ eq: async () => ({ data: null, error: { code: '42703' } }) }) }) }
  const s2: any[] = [{ id: 'a', tile_manifest_url: `${CDN}/a/tiles` }]
  await mergePanoAssets(missing, 'space', s2)
  assert.equal(s2[0].pano, undefined)
})
