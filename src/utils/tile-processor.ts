import sharp from 'sharp'
import { execFile } from 'child_process'
import { promisify } from 'util'
const execFileAsync = promisify(execFile)
// Disable sharp cache to prevent OOM on large panoramas
sharp.cache(false)
// Limit sharp to 1 CPU thread to save memory overhead per tile
sharp.concurrency(1)
import path from 'path'
import fs from 'fs/promises'
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3'
import { TILE_SIZE, fullResGrid } from './tileGrid.js'
import {
  applyPanoramaQuality,
  measurePanoramaQuality,
  planPanoramaQuality,
  type PanoramaQualityLook,
} from './panoramaQuality.js'
import {
  QUALITY_FULL_SHARPEN,
  QUALITY_MEDIUM_SHARPEN,
  seamSafeSharpenedTile,
} from './panoramaTileEnhance.js'
import {
  releasePanoramaQuality,
  writePanoramaQualityStatus,
} from './panoramaQualityJob.js'
import { buildPanoAssets, CACHE_IMMUTABLE, panoAssetsEnabled, panoBaseFormat, type PanoAssets } from './panoAssets.js'

const MEDIUM_MAX_WIDTH = 4096
const MEDIUM_MAX_HEIGHT = 2048
const TEMP_DIR         = process.env.TEMP_DIR ?? '/tmp/viewora-tiles'
const BATCH            = 10
const MAX_WIDTH        = 12288
const MAX_HEIGHT       = 6144

// Each tile is lossy-encoded exactly once, straight from a lossless intermediate.
// The old chain (JPEG 95 → JPEG 95 → WebP 88, and JPEG 88 → WebP 85 for the
// medium set) re-compressed every pixel 2–3 times, softening detail and colour.
// smartSubsample keeps red/blue edges (signage, painted lines) from bleeding.
// Medium stays at q85: phones on mobile data load the whole set (+9% vs the old
// chain on an X4 72 MP photo; q90 was +49%). Full-res tiles load only on
// desktop, and only the ones on screen.
export const FULL_TILE_WEBP   = { quality: 90, effort: 4, smartSubsample: true } as const
export const MEDIUM_TILE_WEBP = { quality: 85, effort: 4, smartSubsample: true } as const
// Light unsharp mask after the Lanczos downscale to 4096: the medium set is what
// phones and the zoomed-out view show, and downscaling softens fine edges.
export const MEDIUM_SHARPEN   = { sigma: 0.6, m1: 0.5, m2: 1.5 } as const
// Lossless, tiled TIFF intermediate: random access for the per-tile extracts and
// no generation loss. Metadata (EXIF/GPS) is dropped because sharp omits it by default.
const LOSSLESS = { compression: 'lzw', predictor: 'horizontal', tile: true, tileWidth: 512, tileHeight: 512 } as const

function nextPowerOfTwo(n: number): number {
  if (n <= 1) return 1
  return Math.pow(2, Math.ceil(Math.log2(n)))
}

// Pull DateTimeOriginal from raw EXIF bytes without an external parser.
// Camera EXIF embeds dates as ASCII "YYYY:MM:DD HH:MM:SS" — a regex scan is
// reliable enough for all major 360 cameras (Insta360, GoPro, Ricoh Theta).
function parseExifCaptureDate(exifBuf: Buffer): Date | null {
  try {
    const str = exifBuf.toString('binary')
    const match = str.match(/(\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2})/)
    if (!match) return null
    const [datePart, timePart] = match[1].split(' ')
    const d = new Date(`${datePart.replace(/:/g, '-')}T${timePart}Z`)
    return isNaN(d.getTime()) ? null : d
  } catch { return null }
}

/**
 * supabase-js reports a failed write in `error` instead of throwing. A status
 * write lost to a database outage used to let the job "succeed" and leave the
 * scene stuck in pending forever; throwing makes BullMQ retry the job instead.
 */
function mustWrite(res: { error?: { message?: string } | null } | null | undefined, what: string) {
  if (res?.error) throw new Error(`${what}: ${res.error.message || 'database write failed'}`)
}

export async function processTileScene(
  s3: S3Client,
  supabase: any,
  // variant: set when re-tiling an existing scene (AI photo edit / revert). Tiles are cached
  // as immutable, so a new version must live at new URLs or viewers keep the old image.
  job: { sceneId: string; rawImageUrl: string; spaceId: string; variant?: string; qualityLook?: PanoramaQualityLook },
  redis?: {
    get: (key: string) => Promise<string | null>
    setEx: (key: string, seconds: number, value: string) => Promise<any>
    expire: (key: string, seconds: number) => Promise<any>
    del: (key: string) => Promise<any>
  } | null,
) {
  const { sceneId, rawImageUrl, spaceId, variant, qualityLook } = job
  const sceneKey = `spaces/${spaceId}/scenes/${sceneId}${variant ? `/v/${variant}` : ''}`
  const tempDir       = path.join(TEMP_DIR, sceneId)
  const inputPath     = path.join(tempDir, 'input.jpg')
  const processedPath = path.join(tempDir, 'input.processed.tif')
  const mediumPath    = path.join(tempDir, 'input.medium.tif')
  const thumbPath     = path.join(tempDir, 'thumbnail.jpg')
  const thumbSourcePath = path.join(tempDir, 'thumbnail.source.tif')

  const reportQuality = async (
    stage: 'analysing' | 'enhancing' | 'preview' | 'uploading' | 'ready',
    progress: number,
    extra: Record<string, unknown> = {},
  ) => {
    if (!qualityLook || !variant || !redis) return
    await writePanoramaQualityStatus(redis, sceneId, variant, {
      look: qualityLook, stage, progress, ...extra,
    } as any).catch(() => {})
  }

  const bucket  = process.env.R2_BUCKET_NAME!
  // Ensure we use the custom domain for public URLs
  const cdnBase = 'https://media.viewora.software'

  // SSRF guard — only allow fetches from our own domains
  const rawUrlHost  = new URL(rawImageUrl).hostname

  const isAllowed = 
    rawUrlHost === 'media.viewora.software' || 
    rawUrlHost === 'viewora.software' ||
    rawUrlHost.endsWith('.r2.dev') ||
    rawUrlHost.endsWith('.cloudflare.com')

  if (!isAllowed) {
    throw new Error(`SSRF rejected: rawImageUrl hostname '${rawUrlHost}' is not an authorized Viewora or R2 domain.`)
  }

  try {
    console.log(`[TILE] >>> STEP 1: Starting scene ${sceneId}`);
    await fs.mkdir(tempDir, { recursive: true })

    // 1. Download raw image (60s timeout)
    const dlController = new AbortController()
    const dlTimeout = setTimeout(() => dlController.abort(), 120_000)
    try {
      console.log(`[TILE] >>> STEP 2: Downloading raw image from ${rawImageUrl}`);
      const res = await fetch(rawImageUrl, { signal: dlController.signal })
      if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`)
      await fs.writeFile(inputPath, Buffer.from(await res.arrayBuffer()))
      console.log(`[TILE] >>> STEP 3: Download complete (${(await fs.stat(inputPath)).size} bytes)`);
    } finally {
      clearTimeout(dlTimeout)
    }

    // 2. Read EXIF capture date BEFORE stripping (it's gone afterwards)
    const rawMeta = await sharp(inputPath).metadata()
    const capturedAt = rawMeta.exif ? parseExifCaptureDate(rawMeta.exif) : null
    if (capturedAt) console.log(`[TILE] Capture date from EXIF: ${capturedAt.toISOString()}`)

    // 3. Strip EXIF/GPS metadata and, for an owner-selected quality finish,
    // apply one conservative global grade. Point-wise operations are identical
    // at x=0 and x=width, so they cannot create a panorama seam.
    console.log(`[TILE] >>> STEP 4: Stripping metadata + tone-mapping (lossless)...`);
    let processed = sharp(inputPath, { limitInputPixels: false })
    if (qualityLook) {
      const qualityPlan = planPanoramaQuality(await measurePanoramaQuality(inputPath), qualityLook)
      processed = applyPanoramaQuality(processed, qualityPlan)
      console.log('[TILE] Panorama quality plan', {
        sceneId,
        look: qualityPlan.look,
        mean: Math.round(qualityPlan.measured.mean),
        low: qualityPlan.measured.low,
        high: qualityPlan.measured.high,
        gain: qualityPlan.gain,
      })
    } else {
      // Preserve the existing upload look until the owner chooses a finish.
      processed = processed.modulate({ saturation: 1.04 })
    }
    await processed.tiff(LOSSLESS).toFile(processedPath)
    await reportQuality('enhancing', 22, { message: 'Balancing light and colour…' })
    console.log(`[TILE] >>> STEP 5: Processed image ready`);

    // 3c. Thumbnail 2048×1024 — used as PSV baseUrl (visible during tile loading)
    console.log(`[TILE] >>> STEP 6: Generating thumbnail...`);
    if (qualityLook) {
      await sharp(processedPath)
        .resize(2048, 1024, { fit: 'cover', withoutEnlargement: true, kernel: 'lanczos3' })
        .tiff(LOSSLESS)
        .toFile(thumbSourcePath)
      const thumbMeta = await sharp(thumbSourcePath).metadata()
      const thumbW = thumbMeta.width!
      const thumbH = thumbMeta.height!
      const crispPreview = await seamSafeSharpenedTile(
        thumbSourcePath,
        thumbW,
        thumbH,
        { left: 0, top: 0, width: thumbW, height: thumbH },
        QUALITY_MEDIUM_SHARPEN,
      )
      await crispPreview.jpeg({ quality: 93, progressive: true, chromaSubsampling: '4:4:4' }).toFile(thumbPath)
    } else {
      await sharp(processedPath)
        .resize(2048, 1024, { fit: 'cover', withoutEnlargement: true })
        .jpeg({ quality: 92, progressive: true })
        .toFile(thumbPath)
    }
    console.log(`[TILE] >>> STEP 7: Thumbnail generated`);

    const thumbKey = `${sceneKey}/thumbnail.jpg`
    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: thumbKey,
      Body: await fs.readFile(thumbPath),
      ContentType: 'image/jpeg',
      CacheControl: 'public, max-age=86400',
    }))

    const thumbUrl = `${cdnBase}/${thumbKey}`
    if (qualityLook) {
      // Preview is review-only. Do not mix it with the live scene's old tiles;
      // the scene row switches once, after every new tile is safely uploaded.
      await reportQuality('preview', 35, {
        previewUrl: thumbUrl,
        message: 'Preview ready. Building full-resolution tiles…',
      })
    } else {
      // New uploads can become visible as soon as their thumbnail exists.
      mustWrite(await supabase.from('scenes').update({
        status: 'ready',
        thumbnail_url: thumbUrl,
        ...(capturedAt ? { captured_at: capturedAt.toISOString() } : {}),
      }).eq('id', sceneId), 'mark scene ready (thumbnail)')

      await supabase.from('properties')
        .update({ cover_image_url: thumbUrl, has_360: true })
        .eq('id', spaceId)
        .or('cover_image_url.is.null,cover_image_url.eq.""')
    }

    console.log(`[TILE] Thumbnail ready for scene ${sceneId}`)

    // 4. Read dimensions once, then build PSV grid tile jobs
    const meta = await sharp(processedPath).metadata()
    const imgW = meta.width  ?? 12288
    const imgH = meta.height ?? 6144

    // Reject images that are too small to produce a usable 360° sphere.
    // A 2:1 equirectangular under 2000px wide renders as a blurry blur at any
    // zoom level. Fail early with a clear status rather than silently uploading
    // a 2×1 grid that looks broken in the viewer.
    const MIN_WIDTH = 200
    if (imgW < MIN_WIDTH) {
      console.warn(`[TILE] Scene ${sceneId} rejected: source image is ${imgW}×${imgH}px (minimum width ${MIN_WIDTH}px for a usable 360° panorama)`)
      if (qualityLook) throw new Error(`Source panorama is only ${imgW}px wide; at least ${MIN_WIDTH}px is required.`)
      const storageKey = new URL(rawImageUrl).pathname.replace(/^\//, '')
      await Promise.all([
        supabase.from('scenes').update({ status: 'failed' }).eq('id', sceneId),
        storageKey
          ? supabase.from('property_media').update({ processing_status: 'failed' }).eq('storage_key', storageKey)
          : Promise.resolve(),
      ])
      return
    }

    if (imgW > MAX_WIDTH || imgH > MAX_HEIGHT) {
      console.warn(`[TILE] Scene ${sceneId} rejected: image ${imgW}×${imgH}px exceeds max ${MAX_WIDTH}×${MAX_HEIGHT}px`)
      if (qualityLook) throw new Error(`Source panorama ${imgW}×${imgH}px exceeds the supported ${MAX_WIDTH}×${MAX_HEIGHT}px size.`)
      const storageKey = new URL(rawImageUrl).pathname.replace(/^\//, '')
      await Promise.all([
        supabase.from('scenes').update({ status: 'failed' }).eq('id', sceneId),
        storageKey
          ? supabase.from('property_media').update({ processing_status: 'failed' }).eq('storage_key', storageKey)
          : Promise.resolve(),
      ])
      return
    }

    // Grid rule lives in tileGrid.ts (shared with the re-tile backfill). Tile
    // dimensions are rounded up so every tile fits without fractional pixels.
    const { cols, rows } = fullResGrid(imgW, imgH)
    const tileW = Math.ceil(imgW / cols)
    const tileH = Math.ceil(imgH / rows)

    // Load image once — each job clones to avoid re-reading the file
    const image = sharp(processedPath)

    const tileJobs: Array<() => Promise<void>> = []
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const left = col * tileW
        const top  = row * tileH
        const w    = Math.min(tileW, imgW - left)
        const h    = Math.min(tileH, imgH - top)
        const key  = `${sceneKey}/tiles/${col}_${row}.webp`

        tileJobs.push(async () => {
          const tile = qualityLook
            ? await seamSafeSharpenedTile(processedPath, imgW, imgH, { left, top, width: w, height: h }, QUALITY_FULL_SHARPEN)
            : image.clone().extract({ left, top, width: w, height: h })
          const buf = await tile.webp(FULL_TILE_WEBP).toBuffer()
          // Retry up to 3 times with exponential backoff so a single R2 blip
          // doesn't force a full re-tile of all 72+ tiles.
          let lastErr: unknown
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await s3.send(new PutObjectCommand({
                Bucket: bucket,
                Key: key,
                Body: buf,
                ContentType: 'image/webp',
                CacheControl: 'public, max-age=31536000, immutable',
              }))
              return
            } catch (err) {
              lastErr = err
              if (attempt < 2) await new Promise(r => setTimeout(r, 500 * 2 ** attempt))
            }
          }
          throw lastErr
        })
      }
    }

    // 5. Upload tiles in parallel batches of BATCH
    console.log(`[TILE] Uploading ${tileJobs.length} tiles (${cols}×${rows} grid, ${tileW}×${tileH}px each) for scene ${sceneId}`)
    for (let i = 0; i < tileJobs.length; i += BATCH) {
      await Promise.all(tileJobs.slice(i, i + BATCH).map(fn => fn()))
      await reportQuality('uploading', 35 + 35 * Math.min(tileJobs.length, i + BATCH) / tileJobs.length, {
        message: 'Uploading crisp full-resolution tiles…',
      })
    }

    // 5b. Generate medium-resolution tile set (≤4096×2048) for lite/mobile viewers.
    // These are served instead of the full tile set on constrained devices, trading
    // some sharpness for dramatically reduced bandwidth and VRAM usage.
    const mMaxW = Math.min(imgW, MEDIUM_MAX_WIDTH)
    const mMaxH = Math.min(imgH, MEDIUM_MAX_HEIGHT)
    let medium = sharp(processedPath)
      .resize(mMaxW, mMaxH, { fit: 'fill', withoutEnlargement: true, kernel: 'lanczos3' })
    // Enhanced variants sharpen with wrapped per-tile context below. Existing
    // uploads retain their established whole-medium behaviour unchanged.
    if (!qualityLook) medium = medium.sharpen(MEDIUM_SHARPEN)
    await medium.tiff(LOSSLESS).toFile(mediumPath)

    const mediumMeta = await sharp(mediumPath).metadata()
    const mW = mediumMeta.width  ?? mMaxW
    const mH = mediumMeta.height ?? mMaxH
    const mCols  = nextPowerOfTwo(Math.ceil(mW / TILE_SIZE))
    const mRows  = nextPowerOfTwo(Math.ceil(mH / TILE_SIZE))
    const mTileW = Math.ceil(mW / mCols)
    const mTileH = Math.ceil(mH / mRows)

    const mediumImage = sharp(mediumPath)
    const mediumJobs: Array<() => Promise<void>> = []
    for (let row = 0; row < mRows; row++) {
      for (let col = 0; col < mCols; col++) {
        const left = col * mTileW
        const top  = row * mTileH
        const w    = Math.min(mTileW, mW - left)
        const h    = Math.min(mTileH, mH - top)
        const key  = `${sceneKey}/tiles_medium/${col}_${row}.webp`
        mediumJobs.push(async () => {
          const tile = qualityLook
            ? await seamSafeSharpenedTile(mediumPath, mW, mH, { left, top, width: w, height: h }, QUALITY_MEDIUM_SHARPEN)
            : mediumImage.clone().extract({ left, top, width: w, height: h })
          const buf = await tile.webp(MEDIUM_TILE_WEBP).toBuffer()
          let lastErr: unknown
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await s3.send(new PutObjectCommand({
                Bucket: bucket,
                Key: key,
                Body: buf,
                ContentType: 'image/webp',
                CacheControl: 'public, max-age=31536000, immutable',
              }))
              return
            } catch (err) {
              lastErr = err
              if (attempt < 2) await new Promise(r => setTimeout(r, 500 * 2 ** attempt))
            }
          }
          throw lastErr
        })
      }
    }

    console.log(`[TILE] Uploading ${mediumJobs.length} medium tiles (${mCols}×${mRows}) for scene ${sceneId}`)
    for (let i = 0; i < mediumJobs.length; i += BATCH) {
      await Promise.all(mediumJobs.slice(i, i + BATCH).map(fn => fn()))
      await reportQuality('uploading', 70 + 24 * Math.min(mediumJobs.length, i + BATCH) / mediumJobs.length, {
        message: 'Preparing the fast mobile version…',
      })
    }

    const tileBase = `${cdnBase}/${sceneKey}/tiles`
    const mediumTileBase = `${cdnBase}/${sceneKey}/tiles_medium`

    // 5c. Generate KTX2 tiles (GPU-compressed) from the medium WebP tiles.
    // Requires the 'basisu' CLI on PATH. Gracefully skipped if not available.
    let ktx2TileBase: string | null = null
    try {
      await execFileAsync('basisu', ['--version'])
      const ktx2Dir = path.join(tempDir, 'tiles_medium_ktx2')
      await fs.mkdir(ktx2Dir, { recursive: true })

      const ktx2Jobs: Array<() => Promise<void>> = []
      for (let row = 0; row < mRows; row++) {
        for (let col = 0; col < mCols; col++) {
          const left = col * mTileW
          const top  = row * mTileH
          const w    = Math.min(mTileW, mW - left)
          const h    = Math.min(mTileH, mH - top)
          const tmpPng  = path.join(ktx2Dir, `${col}_${row}.png`)
          const tmpKtx2 = path.join(ktx2Dir, `${col}_${row}.ktx2`)
          const r2Key   = `${sceneKey}/tiles_medium_ktx2/${col}_${row}.ktx2`

          ktx2Jobs.push(async () => {
            const tile = qualityLook
              ? await seamSafeSharpenedTile(mediumPath, mW, mH, { left, top, width: w, height: h }, QUALITY_MEDIUM_SHARPEN)
              : mediumImage.clone().extract({ left, top, width: w, height: h })
            await tile.png().toFile(tmpPng)
            await execFileAsync('basisu', [
              '-ktx2', '-uastc', '-uastc_level', '2',
              '-file', tmpPng, '-output_file', tmpKtx2,
            ])
            const buf = await fs.readFile(tmpKtx2)
            await s3.send(new PutObjectCommand({
              Bucket: bucket,
              Key: r2Key,
              Body: buf,
              ContentType: 'image/ktx2',
              CacheControl: 'public, max-age=31536000, immutable',
            }))
            await fs.rm(tmpPng, { force: true })
            await fs.rm(tmpKtx2, { force: true })
          })
        }
      }

      console.log(`[TILE] Generating ${ktx2Jobs.length} KTX2 tiles for scene ${sceneId}`)
      for (let i = 0; i < ktx2Jobs.length; i += BATCH) {
        await Promise.all(ktx2Jobs.slice(i, i + BATCH).map(fn => fn()))
      }
      ktx2TileBase = `${cdnBase}/${sceneKey}/tiles_medium_ktx2`
      console.log(`[TILE] KTX2 tiles ready for scene ${sceneId}`)
    } catch (ktx2Err: any) {
      if (ktx2Err.code === 'ENOENT') {
        console.warn(`[TILE] basisu not found — skipping KTX2 generation for scene ${sceneId}. Install basisu to enable.`)
      } else {
        console.warn(`[TILE] KTX2 generation failed for scene ${sceneId}: ${ktx2Err.message}`)
      }
    }

    // 5d. Single-image versions for the low-draw viewer (panoAssets.ts), from the
    // same finished medium pixels. Optional: off unless PANO_ASSETS=1 (after the
    // pano_assets migration), and a failure here never fails the scene.
    let panoAssets: PanoAssets | null = null
    if (panoAssetsEnabled()) {
      try {
        const finished = qualityLook
          ? await (await seamSafeSharpenedTile(mediumPath, mW, mH, { left: 0, top: 0, width: mW, height: mH }, QUALITY_MEDIUM_SHARPEN))
              .png({ compressionLevel: 1 }).toBuffer()
          : await fs.readFile(mediumPath)
        panoAssets = await buildPanoAssets({
          finished,
          folder: sceneKey,
          cdnBase,
          tiles: tileBase,
          format: panoBaseFormat(),
          put: async (key, body, contentType) => {
            let lastErr: unknown
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, CacheControl: CACHE_IMMUTABLE }))
                return
              } catch (err) {
                lastErr = err
                if (attempt < 2) await new Promise(r => setTimeout(r, 500 * 2 ** attempt))
              }
            }
            throw lastErr
          },
        })
        console.log(`[TILE] Single-image versions ready for scene ${sceneId}: preview ${panoAssets.preview.bytes} B, base ${panoAssets.base.bytes} B`)
      } catch (panoErr: any) {
        console.warn(`[TILE] Single-image versions skipped for scene ${sceneId}: ${panoErr.message}`)
      }
    }

    // 6. Update BOTH tables to unlock publishing
    const [sceneWrite, mediaWrite] = await Promise.all([
      // Update the scene itself
      supabase.from('scenes').update({
        ...(qualityLook ? {
          thumbnail_url: thumbUrl,
          ...(capturedAt ? { captured_at: capturedAt.toISOString() } : {}),
        } : {}),
        tile_manifest_url:              tileBase,
        width:                          imgW,
        height:                         imgH,
        tile_cols:                      cols,
        tile_rows:                      rows,
        tile_medium_manifest_url:       mediumTileBase,
        tile_medium_cols:               mCols,
        tile_medium_rows:               mRows,
        // A re-tiled scene must not keep KTX2 tiles of the previous image
        ...(ktx2TileBase ? { tile_medium_ktx2_manifest_url: ktx2TileBase } : variant ? { tile_medium_ktx2_manifest_url: null } : {}),
        // Only written when made; older ones name the old tile folder, so viewers ignore them.
        ...(panoAssets ? { pano_assets: panoAssets } : {}),
        tiles_ready:                    true,
        status:                         'ready'
      }).eq('id', sceneId),

      // Update the media record so the 'Publish' button is unlocked
      // Extract just the path portion (after the domain) regardless of which domain is used
      supabase.from('property_media').update({
        processing_status: 'complete',
        processed_at:      new Date().toISOString()
      }).eq('storage_key', new URL(rawImageUrl).pathname.replace(/^\//, ''))
    ])
    mustWrite(sceneWrite, 'save tile manifest')
    mustWrite(mediaWrite, 'mark media complete')

    if (qualityLook) {
      await supabase.from('properties')
        .update({ cover_image_url: thumbUrl, has_360: true })
        .eq('id', spaceId)
        .or('cover_image_url.is.null,cover_image_url.eq.""')
    }
    
    // Invalidate the public cache so the viewer switches to tiled mode immediately
    if (redis) {
      const { data: prop } = await supabase.from('properties').select('slug').eq('id', spaceId).single()
      if (prop?.slug) {
        await Promise.all([
          redis.del(`tour:${prop.slug}`).catch(() => {}),
          redis.del(`tour:assembled:v1:${prop.slug}`).catch(() => {}),
        ])
      }
    }
    await reportQuality('ready', 100, { message: 'Enhanced panorama is ready.' })
    if (qualityLook && variant && redis) await releasePanoramaQuality(redis, sceneId, variant).catch(() => {})
    console.log(`[TILE] All tiles ready for scene ${sceneId} (${cols}×${rows})`)

  } catch (err: any) {
    console.error(`[TILE] !!! CRITICAL ERROR on scene ${sceneId}: ${err.message}`);
    console.error(`[TILE] STACK: ${err.stack}`);
    // An optional quality finish is staged under immutable variant URLs. If it
    // fails, leave the existing live scene and upload record untouched so the
    // tour never disappears or mixes old/new assets.
    if (!qualityLook) {
      const storageKey = new URL(rawImageUrl).pathname.replace(/^\//, '')
      await Promise.all([
        supabase.from('scenes').update({ status: 'failed' }).eq('id', sceneId),
        storageKey
          ? supabase.from('property_media').update({ processing_status: 'failed' }).eq('storage_key', storageKey)
          : Promise.resolve(),
      ])
    }
    throw err
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}
