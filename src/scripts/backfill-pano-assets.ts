// Builds scenes.pano_assets for scenes tiled before the worker made them.
// See utils/panoBackfill.ts. Run from the backend folder:
//
//   npx tsx src/scripts/backfill-pano-assets.ts --space <space id> --dry-run
//   npx tsx src/scripts/backfill-pano-assets.ts --space <space id>
//   npx tsx src/scripts/backfill-pano-assets.ts --all --limit 50
//
// Needs SUPABASE_URL, SUPABASE_SERVICE_KEY, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
// R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, and the pano_assets migration.
// Safe to stop and rerun: scenes whose pano_assets match their tiles are skipped,
// files are content-named (a rerun writes the same names), and the metadata is
// only written if the scene still has the tiles it was built from.

import { createClient } from '@supabase/supabase-js'
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3'
import dotenv from 'dotenv'
import { backfillScene, type BackfillScene } from '../utils/panoBackfill.js'
import { CACHE_IMMUTABLE, panoBaseFormat } from '../utils/panoAssets.js'

dotenv.config()

const CDN_BASE = 'https://media.viewora.software'
const PAGE = 200

function args() {
  const a = process.argv.slice(2)
  const val = (k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined }
  const space = val('--space')
  const all = a.includes('--all')
  if (!space && !all) {
    console.error('Give --space <space id> (one tour) or --all. Add --dry-run to only list.')
    process.exit(1)
  }
  if (space && !/^[0-9a-f-]{36}$/i.test(space)) { console.error('--space must be a space id'); process.exit(1) }
  return { space, dryRun: a.includes('--dry-run'), limit: Number(val('--limit')) || Infinity }
}

async function main() {
  const { space, dryRun, limit } = args()
  const need = ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', ...(dryRun ? [] : ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'])]
  const missing = need.filter(k => !process.env[k])
  if (missing.length) { console.error('Missing env:', missing.join(', ')); process.exit(1) }

  const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!)
  const s3 = dryRun ? null : new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID!, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY! },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  const bucket = process.env.R2_BUCKET_NAME!

  const fetchBytes = async (url: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url)
        if (!res.ok) throw new Error(`${res.status} for ${url}`)
        return Buffer.from(await res.arrayBuffer())
      } catch (err) {
        if (attempt >= 2) throw err
        await new Promise(r => setTimeout(r, 1000 * 2 ** attempt))
      }
    }
  }
  const put = async (key: string, body: Buffer, contentType: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        await s3!.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, CacheControl: CACHE_IMMUTABLE }))
        return
      } catch (err) {
        if (attempt >= 2) throw err
        await new Promise(r => setTimeout(r, 1000 * 2 ** attempt))
      }
    }
  }

  const counts = { done: 0, already: 0, skipped: 0, raced: 0 }
  let seen = 0
  for (let from = 0; seen < limit; from += PAGE) {
    let q = supabase.from('scenes')
      .select('id, space_id, tiles_ready, width, height, tile_manifest_url, tile_medium_manifest_url, tile_medium_cols, tile_medium_rows, pano_assets')
      .order('id')
      .range(from, from + PAGE - 1)
    if (space) q = q.eq('space_id', space)
    const { data, error } = await q
    if (error) throw new Error(`list scenes: ${error.message}`)
    if (!data?.length) break
    for (const scene of data as Array<BackfillScene & { space_id: string }>) {
      if (seen >= limit) break
      seen++
      const out = await backfillScene(scene, { cdnBase: CDN_BASE, fetchBytes, put, format: panoBaseFormat(), dryRun })
      if (out.status !== 'done') {
        counts[out.status]++
        console.log(`${out.status.padEnd(7)} ${scene.id}  ${out.reason}`)
        continue
      }
      // Publish only if the scene still shows the tiles these were built from.
      const { data: updated, error: upErr } = await supabase.from('scenes')
        .update({ pano_assets: out.assets })
        .eq('id', scene.id)
        .eq('tile_manifest_url', scene.tile_manifest_url!)
        .select('id')
      if (upErr) throw new Error(`save ${scene.id}: ${upErr.message}`)
      if (!updated?.length) { counts.raced++; console.log(`raced   ${scene.id}  tiles changed meanwhile; not published`); continue }
      counts.done++
      console.log(`done    ${scene.id}  preview ${out.assets.preview.bytes} B (${out.assets.preview.width}w), base ${out.assets.base.bytes} B`)
    }
  }
  console.log(JSON.stringify({ dryRun, ...counts }))
}

main().catch(err => { console.error(err); process.exit(1) })
