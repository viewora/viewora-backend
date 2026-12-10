import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { generateGeminiImage } from './gemini.js'
import { industryFor } from './industry.js'
import { areaOutline, overviewView, planArea, regionPoints, unionFootprint, type AreaPlan, type AreaShape } from './aiEditArea.js'
import {
  type EquirectSource, type ViewSpec,
  extractFootprint, renderPerspective, rgbToJpeg, sphericalToViewPixel,
  viewFootprint, viewPixelToSpherical, writeFootprint,
} from './panoViews.js'

// AI photo edits on a 360° panorama ("remove the bin", "add a stack of books here").
//
// The image model can't edit an equirectangular image without bending it, so:
//   1. preview — render a flat perspective crop around the area the owner drew
//      (at the panorama's native resolution), send it to the image model, and
//      store before/after crops in R2. This is the billed step.
//   2. apply   — project the edited crop back onto the full-resolution panorama,
//      blending ONLY inside the drawn area (feathered edge), upload it as a new
//      panorama and re-tile into a fresh tile folder (tiles are cached as immutable).
//      The original panorama is kept in scenes.original_raw_image_url for undo.

const CROP_SIZE       = 1024
const MIN_FOV_DEG     = 20
const MAX_FOV_DEG     = 100
const CONTEXT_FACTOR  = 1.8    // crop shows ~1.8× the drawn area so the model sees surroundings
const FEATHER_FRAC    = 0.06   // soft edge, as a fraction of the drawn area's size

export type SphericalPoint = { yaw: number; pitch: number }

export type EditMeta = {
  editId:      string
  sceneId:     string
  rawImageUrl: string
  view:        ViewSpec
  mask:        { x0: number; y0: number; x1: number; y1: number }   // crop pixels
  instruction: string
  createdAt:   string
  /** Set when the edit copied the look of another scene's edits (see matchReferences). */
  matchSceneId?: string
  /** A large area edited in overlapping parts: applied in this order, from part-<i>.jpg. */
  parts?: Array<{ view: ViewSpec; mask: EditMeta['mask'] }>
}

/** A large area being edited part by part (plan.json until every part is done). */
export type GroupPlan = {
  editId:        string
  sceneId:       string
  rawImageUrl:   string
  instruction:   string
  createdAt:     string
  matchSceneId?: string
  corners:       SphericalPoint[]
  shape?:        AreaShape
  parts:         Array<{ corners: SphericalPoint[]; view: ViewSpec; mask: EditMeta['mask'] }>
}

/** An earlier, applied edit whose result a new edit should match. */
export type EditReference = { jpeg: Buffer; instruction: string }

/** At most this many earlier edits are sent as references (newest first). */
export const MAX_REFERENCES = 3

export function mediaDomain(): string {
  return process.env.MEDIA_DOMAIN || `https://pub-${process.env.R2_ACCOUNT_ID}.r2.dev`
}

function editPrefix(spaceId: string, sceneId: string, editId: string): string {
  return `spaces/${spaceId}/scenes/${sceneId}/ai-edits/${editId}`
}

/** Where applyEdit stores the edited full panorama (deterministic so the worker job can retry safely). */
export function editPanoramaUrl(spaceId: string, sceneId: string, editId: string): string {
  return `${mediaDomain()}/${editPrefix(spaceId, sceneId, editId)}/panorama.jpg`
}

export async function put(s3: S3Client, key: string, body: Buffer, contentType: string) {
  await s3.send(new PutObjectCommand({
    Bucket:       process.env.R2_BUCKET_NAME!,
    Key:          key,
    Body:         body,
    ContentType:  contentType,
    CacheControl: 'public, max-age=31536000, immutable',
  }))
  return `${mediaDomain()}/${key}`
}

export async function get(s3: S3Client, key: string): Promise<Buffer> {
  const res = await s3.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME!, Key: key }))
  return Buffer.from(await res.Body!.transformToByteArray())
}

export async function download(url: string): Promise<Buffer> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Panorama download failed (${res.status})`)
  return Buffer.from(await res.arrayBuffer())
}

function toVec(p: SphericalPoint): [number, number, number] {
  return [Math.cos(p.pitch) * Math.sin(p.yaw), Math.sin(p.pitch), Math.cos(p.pitch) * Math.cos(p.yaw)]
}

/** Camera that looks at the drawn area with some surroundings, and where the area sits in it. */
export function viewForRegion(corners: SphericalPoint[]) {
  const vs  = corners.map(toVec)
  const sum = vs.reduce((a, v) => [a[0] + v[0], a[1] + v[1], a[2] + v[2]], [0, 0, 0])
  const len = Math.hypot(...sum) || 1
  const c   = sum.map(n => n / len)
  const centre = { yaw: Math.atan2(c[0], c[2]), pitch: Math.asin(Math.max(-1, Math.min(1, c[1]))) }

  const maxAngle = Math.max(...vs.map(v => Math.acos(Math.max(-1, Math.min(1, v[0] * c[0] + v[1] * c[1] + v[2] * c[2])))))
  const fovDeg   = Math.min(MAX_FOV_DEG, Math.max(MIN_FOV_DEG, (2 * maxAngle * CONTEXT_FACTOR) * 180 / Math.PI))
  const view: ViewSpec = { ...centre, fovDeg, size: CROP_SIZE }

  const px = corners.map(p => sphericalToViewPixel(view, p.yaw, p.pitch)).filter(Boolean) as Array<{ u: number; v: number }>
  if (px.length < corners.length) throw new Error('Selected area is too large — draw a smaller box')
  const clamp = (n: number) => Math.max(0, Math.min(CROP_SIZE, n))
  const mask = {
    x0: clamp(Math.min(...px.map(p => p.u))), x1: clamp(Math.max(...px.map(p => p.u))),
    y0: clamp(Math.min(...px.map(p => p.v))), y1: clamp(Math.max(...px.map(p => p.v))),
  }
  if (mask.x1 - mask.x0 < 8 || mask.y1 - mask.y0 < 8) throw new Error('Selected area is too small')
  return { view, mask }
}

function outlined(rgb: Buffer, mask: EditMeta['mask']): Buffer {
  const out = Buffer.from(rgb)
  const t = 4
  const paint = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= CROP_SIZE || y >= CROP_SIZE) return
    const o = (y * CROP_SIZE + x) * 3
    out[o] = 255; out[o + 1] = 0; out[o + 2] = 0
  }
  const [x0, y0, x1, y1] = [mask.x0, mask.y0, mask.x1, mask.y1].map(Math.round)
  for (let k = 0; k < t; k++) {
    for (let x = x0; x <= x1; x++) { paint(x, y0 - k); paint(x, y1 + k) }
    for (let y = y0; y <= y1; y++) { paint(x0 - k, y); paint(x1 + k, y) }
  }
  return out
}

/** The drawn area with surroundings and a red outline — what the assistant model is shown. */
export function renderRegionPreview(src: EquirectSource, corners: SphericalPoint[]) {
  const { view, mask } = viewForRegion(corners)
  return { view, mask, rgb: outlined(renderPerspective(src, view), mask) }
}

/**
 * One image-model edit of a flat crop: `before` is the crop (RGB, CROP_SIZE²),
 * `mask` the rectangle to change. Returns the crop as JPEG before and after.
 */
async function editCrop(opts: {
  apiKey:      string
  spaceType:   string | null
  before:      Buffer
  mask:        EditMeta['mask']
  instruction: string
  references?: EditReference[]
  partNote?:   string
}) {
  const beforeJpeg = await rgbToJpeg(opts.before, CROP_SIZE, 92)
  const refJpeg    = await rgbToJpeg(outlined(opts.before, opts.mask), CROP_SIZE, 85)
  const industry = industryFor(opts.spaceType).label
  const refs = (opts.references ?? []).slice(0, MAX_REFERENCES)
  const editedRaw = await generateGeminiImage({
    apiKey: opts.apiKey,
    parts: [
      { text: [
        `This is a flat crop from a 360° virtual tour photo of a ${industry}.`,
        'IMAGE 1 is the photo to edit. IMAGE 2 is the same photo with a red rectangle marking the area to change.',
        `Edit IMAGE 1: ${opts.instruction}`,
        'Change ONLY what is inside the red rectangle. Everything outside it must stay exactly as it is — same framing, perspective, lighting, colours and grain.',
        'The result must be photorealistic and match the room\'s lighting and camera perspective. Do NOT draw the red rectangle in the output.',
        ...(opts.partNote ? [opts.partNote] : []),
        ...matchPrompt(refs),
        'Return one image, the same framing as IMAGE 1.',
      ].join('\n') },
      { text: 'IMAGE 1:' },
      { inline_data: { mime_type: 'image/jpeg', data: beforeJpeg.toString('base64') } },
      { text: 'IMAGE 2:' },
      { inline_data: { mime_type: 'image/jpeg', data: refJpeg.toString('base64') } },
      ...refs.flatMap((r, i) => [
        { text: `REFERENCE ${i + 1} (made with: "${r.instruction.slice(0, 300)}"):` },
        { inline_data: { mime_type: 'image/jpeg', data: r.jpeg.toString('base64') } },
      ]),
    ],
  })
  // Models may return a different size — normalise to the crop grid
  const afterJpeg = await sharp(editedRaw).resize(CROP_SIZE, CROP_SIZE, { fit: 'fill' }).jpeg({ quality: 92 }).toBuffer()
  return { beforeJpeg, afterJpeg }
}

export async function previewEdit(opts: {
  s3:          S3Client
  apiKey:      string
  spaceId:     string
  sceneId:     string
  spaceType:   string | null
  rawImageUrl: string
  corners:     SphericalPoint[]
  shape?:      AreaShape
  instruction: string
  references?:   EditReference[]
  matchSceneId?: string
}) {
  const raw  = await download(opts.rawImageUrl)
  const meta = await sharp(raw, { limitInputPixels: false }).metadata()
  const fullW = meta.width!, fullH = meta.height!
  const { view, mask } = viewForRegion(regionPoints(opts.corners, opts.shape))

  const src    = await extractFootprint(raw, fullW, fullH, viewFootprint(view, fullW, fullH))
  const { beforeJpeg, afterJpeg } = await editCrop({
    apiKey: opts.apiKey, spaceType: opts.spaceType, before: renderPerspective(src, view), mask,
    instruction: opts.instruction, references: opts.references,
  })

  const editId = randomUUID()
  const prefix = editPrefix(opts.spaceId, opts.sceneId, editId)
  const editMeta: EditMeta = {
    editId, sceneId: opts.sceneId, rawImageUrl: opts.rawImageUrl, view, mask,
    instruction: opts.instruction, createdAt: new Date().toISOString(),
    ...(opts.matchSceneId ? { matchSceneId: opts.matchSceneId } : {}),
  }
  const [beforeUrl, afterUrl] = await Promise.all([
    put(opts.s3, `${prefix}/before.jpg`, beforeJpeg, 'image/jpeg'),
    put(opts.s3, `${prefix}/after.jpg`,  afterJpeg,  'image/jpeg'),
    put(opts.s3, `${prefix}/meta.json`,  Buffer.from(JSON.stringify(editMeta)), 'application/json'),
  ])
  return { editId, beforeUrl, afterUrl }
}

// ── Large areas: edited in overlapping parts ─────────────────────────────────
// planArea (aiEditArea.ts) cuts the area; each part is a normal crop edit, but
// its crop is rendered from the panorama with the parts before it already
// blended in, so it continues them. Each part is its own request (billed as one
// photo edit) so no request runs for minutes; plan.json + part-<i>.jpg in R2
// hold the progress, and a failed part can be retried without redoing the rest.

function featherFor(mask: EditMeta['mask']): number {
  return Math.max(4, FEATHER_FRAC * Math.max(mask.x1 - mask.x0, mask.y1 - mask.y0))
}

async function decodeCrop(jpeg: Buffer, size: number): Promise<Buffer> {
  const { data } = await sharp(jpeg).resize(size, size, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  return data
}

/** Blends one edited crop into a patch, only where that crop's area (plus feather) can reach. */
function blendPart(patch: EquirectSource, edited: Buffer, view: ViewSpec, mask: EditMeta['mask']) {
  const feather = featherFor(mask)
  const fp = rectFootprint(view, { x0: mask.x0 - feather, y0: mask.y0 - feather, x1: mask.x1 + feather, y1: mask.y1 + feather }, patch.fullW, patch.fullH)
  blendInto(patch, edited, view, mask, feather, fp)
}

export function readPlan(s3: S3Client, spaceId: string, sceneId: string, editId: string): Promise<GroupPlan> {
  return get(s3, `${editPrefix(spaceId, sceneId, editId)}/plan.json`).then(b => JSON.parse(b.toString()) as GroupPlan)
}

async function exists(s3: S3Client, key: string): Promise<boolean> {
  try { await get(s3, key); return true } catch { return false }
}

/** Starts a part-by-part edit. Nothing is generated (or billed) yet. */
export async function startGroupEdit(opts: {
  s3: S3Client; spaceId: string; sceneId: string; rawImageUrl: string
  corners: SphericalPoint[]; shape?: AreaShape; plan: AreaPlan; instruction: string; matchSceneId?: string
}) {
  const editId = randomUUID()
  const plan: GroupPlan = {
    editId, sceneId: opts.sceneId, rawImageUrl: opts.rawImageUrl, instruction: opts.instruction,
    createdAt: new Date().toISOString(), corners: opts.corners, shape: opts.shape ?? 'view',
    ...(opts.matchSceneId ? { matchSceneId: opts.matchSceneId } : {}),
    parts: opts.plan.parts.map(corners => ({ corners, ...viewForRegion(regionPoints(corners, opts.shape)) })),
  }
  await put(opts.s3, `${editPrefix(opts.spaceId, opts.sceneId, editId)}/plan.json`, Buffer.from(JSON.stringify(plan)), 'application/json')
  return { editId, parts: plan.parts.length }
}

/** True when part `index` is already done (a retried request then costs nothing). */
export function groupPartDone(s3: S3Client, spaceId: string, sceneId: string, editId: string, index: number) {
  return exists(s3, `${editPrefix(spaceId, sceneId, editId)}/part-${index}.jpg`)
}

/** Edits part `index` of a started group; earlier parts must be done. */
export async function previewGroupPart(opts: {
  s3: S3Client; apiKey: string; spaceId: string; sceneId: string; spaceType: string | null
  plan: GroupPlan; index: number; references?: EditReference[]
}) {
  const { plan, index } = opts
  const prefix = editPrefix(opts.spaceId, opts.sceneId, plan.editId)
  const earlier = await Promise.all(plan.parts.slice(0, index).map((_, j) => get(opts.s3, `${prefix}/part-${j}.jpg`)))

  const raw  = await download(plan.rawImageUrl)
  const info = await sharp(raw, { limitInputPixels: false }).metadata()
  const fullW = info.width!, fullH = info.height!
  const part = plan.parts[index]
  const patch = await extractFootprint(raw, fullW, fullH, viewFootprint(part.view, fullW, fullH))
  for (let j = 0; j < earlier.length; j++) {
    blendPart(patch, await decodeCrop(earlier[j], plan.parts[j].view.size), plan.parts[j].view, plan.parts[j].mask)
  }

  const n = plan.parts.length
  const { afterJpeg } = await editCrop({
    apiKey: opts.apiKey, spaceType: opts.spaceType, before: renderPerspective(patch, part.view), mask: part.mask,
    instruction: plan.instruction, references: opts.references,
    partNote: `This large area is being edited in ${n} overlapping parts, one after another; this is part ${index + 1} of ${n}. ` +
      'Parts already done may show around or partly inside the red rectangle: continue them seamlessly so the whole area looks like one consistent edit.',
  })
  await put(opts.s3, `${prefix}/part-${index}.jpg`, afterJpeg, 'image/jpeg')
}

/** Once every part is done: the overview before/after the owner approves, and meta.json for apply. */
export async function finishGroupEdit(opts: { s3: S3Client; spaceId: string; sceneId: string; plan: GroupPlan }) {
  const { plan } = opts
  const prefix = editPrefix(opts.spaceId, opts.sceneId, plan.editId)
  const afters = await Promise.all(plan.parts.map((_, j) => get(opts.s3, `${prefix}/part-${j}.jpg`)))

  const raw  = await download(plan.rawImageUrl)
  const info = await sharp(raw, { limitInputPixels: false }).metadata()
  const fullW = info.width!, fullH = info.height!
  const view  = overviewView(plan.corners, CROP_SIZE, plan.shape)
  const patch = await extractFootprint(raw, fullW, fullH, viewFootprint(view, fullW, fullH))
  const beforeJpeg = await rgbToJpeg(renderPerspective(patch, view), CROP_SIZE, 92)
  for (let j = 0; j < afters.length; j++) {
    blendPart(patch, await decodeCrop(afters[j], plan.parts[j].view.size), plan.parts[j].view, plan.parts[j].mask)
  }
  const afterJpeg = await rgbToJpeg(renderPerspective(patch, view), CROP_SIZE, 92)

  const px = areaOutline(plan.corners, 8, plan.shape).map(p => sphericalToViewPixel(view, p.yaw, p.pitch)).filter(Boolean) as Array<{ u: number; v: number }>
  const clamp = (n: number) => Math.max(0, Math.min(CROP_SIZE, n))
  const meta: EditMeta = {
    editId: plan.editId, sceneId: plan.sceneId, rawImageUrl: plan.rawImageUrl, view,
    mask: { x0: clamp(Math.min(...px.map(p => p.u))), x1: clamp(Math.max(...px.map(p => p.u))), y0: clamp(Math.min(...px.map(p => p.v))), y1: clamp(Math.max(...px.map(p => p.v))) },
    instruction: plan.instruction, createdAt: new Date().toISOString(),
    ...(plan.matchSceneId ? { matchSceneId: plan.matchSceneId } : {}),
    parts: plan.parts.map(p => ({ view: p.view, mask: p.mask })),
  }
  const [beforeUrl, afterUrl] = await Promise.all([
    put(opts.s3, `${prefix}/before.jpg`, beforeJpeg, 'image/jpeg'),
    put(opts.s3, `${prefix}/after.jpg`,  afterJpeg,  'image/jpeg'),
    put(opts.s3, `${prefix}/meta.json`,  Buffer.from(JSON.stringify(meta)), 'application/json'),
  ])
  return { editId: plan.editId, beforeUrl, afterUrl }
}

// ── Area check: what the owner sees before spending an edit ──────────────────

const AREA_PREVIEW_SIZE = 640

/** The area outlined in red on a flat view (part boundaries dashed white), and how it will be edited. */
export async function renderAreaCheck(raw: Buffer, corners: SphericalPoint[], shape: AreaShape = 'view') {
  const plan = planArea(corners, shape)
  const info = await sharp(raw, { limitInputPixels: false }).metadata()
  const fullW = info.width!, fullH = info.height!
  const S = AREA_PREVIEW_SIZE
  const view = overviewView(corners, S, shape)
  const patch = await extractFootprint(raw, fullW, fullH, viewFootprint(view, fullW, fullH))
  const rgb = renderPerspective(patch, view)

  const dot = (p: { yaw: number; pitch: number }, r: number, col: [number, number, number]) => {
    const q = sphericalToViewPixel(view, p.yaw, p.pitch)
    if (!q) return
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const x = Math.round(q.u + dx), y = Math.round(q.v + dy)
      if (x < 0 || y < 0 || x >= S || y >= S) continue
      const o = (y * S + x) * 3
      rgb[o] = col[0]; rgb[o + 1] = col[1]; rgb[o + 2] = col[2]
    }
  }
  if (plan.parts.length > 1) {
    for (const part of plan.parts) areaOutline(part, 96, shape).forEach((p, i) => { if (i % 6 < 3) dot(p, 1, [255, 255, 255]) })
  }
  for (const p of areaOutline(corners, 160, shape)) dot(p, 1, [255, 40, 40])

  const jpeg = await sharp(rgb, { raw: { width: S, height: S, channels: 3 } }).jpeg({ quality: 80 }).toBuffer()
  return { jpeg, plan }
}

/**
 * Prompt lines for an edit that must match earlier edits made in another scene
 * of the same place (e.g. trees planted in front of a building, seen from two
 * spots). The references are the earlier edits' results, so the model copies
 * what was added: the real objects, re-seen from this photo's own camera.
 */
export function matchPrompt(refs: Array<Pick<EditReference, 'instruction'>>): string[] {
  if (!refs.length) return []
  const n = refs.length === 1 ? 'The REFERENCE image shows' : `The ${refs.length} REFERENCE images show`
  return [
    `${n} edits already made to ANOTHER photo of the same place, taken from a different camera position.`,
    'Whatever you add or change inside the red rectangle must look like the SAME real things seen from this photo\'s position:',
    'the same kinds of trees, plants and objects, with the same trunks and bark, leaf colour, density and height, the same ground finish and materials.',
    'Do NOT copy the reference framing, angle or composition. Keep IMAGE 1\'s camera, perspective and lighting; only the look of what is added must match.',
  ]
}

/** R2 key of an edited panorama, or null when the URL isn't one (e.g. the original upload). */
export function editIdFromPanoramaUrl(url: string | null | undefined): string | null {
  const m = /\/ai-edits\/([0-9a-f-]{36})\/panorama\.jpg$/i.exec(url ?? '')
  return m ? m[1] : null
}

export type AppliedEdit = { editId: string; instruction: string; afterUrl: string; beforeUrl: string; createdAt: string }

/**
 * The edits currently baked into a scene's photo, newest first. Each applied
 * edit's photo is `…/ai-edits/<id>/panorama.jpg`, and its meta.json records the
 * photo it was made on, so the chain is walked back to the original upload —
 * nothing extra is stored. A restore to the original empties the list.
 */
export async function appliedEdits(s3: S3Client, spaceId: string, sceneId: string, rawImageUrl: string | null, max = 8): Promise<AppliedEdit[]> {
  const out: AppliedEdit[] = []
  let url = rawImageUrl
  const seen = new Set<string>()
  while (out.length < max) {
    const editId = editIdFromPanoramaUrl(url)
    if (!editId || seen.has(editId)) break
    seen.add(editId)
    const prefix = editPrefix(spaceId, sceneId, editId)
    let meta: EditMeta
    try {
      meta = JSON.parse((await get(s3, `${prefix}/meta.json`)).toString()) as EditMeta
    } catch {
      break   // meta missing: stop rather than guess
    }
    out.push({
      editId, instruction: meta.instruction, createdAt: meta.createdAt,
      afterUrl: `${mediaDomain()}/${prefix}/after.jpg`, beforeUrl: `${mediaDomain()}/${prefix}/before.jpg`,
    })
    url = meta.rawImageUrl
  }
  return out
}

/** The newest applied edits of a scene, as references for matching them in another scene. */
export async function matchReferences(s3: S3Client, spaceId: string, sceneId: string, rawImageUrl: string | null): Promise<EditReference[]> {
  const edits = await appliedEdits(s3, spaceId, sceneId, rawImageUrl, MAX_REFERENCES)
  return Promise.all(edits.map(async e => ({
    instruction: e.instruction,
    jpeg: await get(s3, `${editPrefix(spaceId, sceneId, e.editId)}/after.jpg`),
  })))
}

/** Projects an approved edit onto the full panorama. Returns the new panorama's public URL. */
export async function applyEdit(opts: {
  s3:          S3Client
  spaceId:     string
  sceneId:     string
  editId:      string
  currentRaw:  string
}): Promise<string> {
  const prefix = editPrefix(opts.spaceId, opts.sceneId, opts.editId)
  const meta = JSON.parse((await get(opts.s3, `${prefix}/meta.json`)).toString()) as EditMeta
  if (meta.rawImageUrl !== opts.currentRaw) {
    throw Object.assign(new Error('This photo has changed since the preview was made — create the edit again.'), { statusCode: 409 })
  }

  let newJpeg: Buffer
  if (meta.parts?.length) {
    const [raw, ...afters] = await Promise.all([
      download(meta.rawImageUrl),
      ...meta.parts.map((_, j) => get(opts.s3, `${prefix}/part-${j}.jpg`)),
    ])
    newJpeg = await compositeParts(raw, meta.parts, afters)
  } else {
    const [raw, afterJpeg] = await Promise.all([download(meta.rawImageUrl), get(opts.s3, `${prefix}/after.jpg`)])
    newJpeg = await compositeEdit(raw, meta, afterJpeg)
  }
  return put(opts.s3, `${prefix}/panorama.jpg`, newJpeg, 'image/jpeg')
}

/** Pure step of applyEdit: blends the edited crop into the full panorama, only under the drawn area. */
export async function compositeEdit(raw: Buffer, meta: Pick<EditMeta, 'view' | 'mask'>, editedJpeg: Buffer): Promise<Buffer> {
  const info  = await sharp(raw, { limitInputPixels: false }).metadata()
  const fullW = info.width!, fullH = info.height!
  const { data: edited } = await sharp(editedJpeg)
    .resize(meta.view.size, meta.view.size, { fit: 'fill' })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true })

  const { view, mask } = meta
  const feather = Math.max(4, FEATHER_FRAC * Math.max(mask.x1 - mask.x0, mask.y1 - mask.y0))
  const fp = rectFootprint(view, {
    x0: mask.x0 - feather, y0: mask.y0 - feather, x1: mask.x1 + feather, y1: mask.y1 + feather,
  }, fullW, fullH)
  const patch = await extractFootprint(raw, fullW, fullH, fp)
  blendInto(patch, edited, view, mask, feather)
  return writeFootprint(raw, patch, 92)
}

/** Pure step of applyEdit for a part-by-part edit: every part blended, in order, in one patch. */
export async function compositeParts(raw: Buffer, parts: NonNullable<EditMeta['parts']>, editedJpegs: Buffer[]): Promise<Buffer> {
  const info  = await sharp(raw, { limitInputPixels: false }).metadata()
  const fullW = info.width!, fullH = info.height!
  const fps = parts.map(({ view, mask }) => {
    const f = featherFor(mask)
    return rectFootprint(view, { x0: mask.x0 - f, y0: mask.y0 - f, x1: mask.x1 + f, y1: mask.y1 + f }, fullW, fullH)
  })
  const patch = await extractFootprint(raw, fullW, fullH, unionFootprint(fps, fullW))
  for (let j = 0; j < parts.length; j++) {
    blendPart(patch, await decodeCrop(editedJpegs[j], parts[j].view.size), parts[j].view, parts[j].mask)
  }
  return writeFootprint(raw, patch, 92)
}

/** Panorama pixels covered by a rectangle of a view (edges sampled; poles handled). */
export function rectFootprint(view: ViewSpec, r: EditMeta['mask'], fullW: number, fullH: number) {
  const pts: SphericalPoint[] = []
  for (let t = 0; t <= 32; t++) {
    const u = r.x0 + (r.x1 - r.x0) * t / 32, v = r.y0 + (r.y1 - r.y0) * t / 32
    pts.push(
      viewPixelToSpherical(view, u, r.y0), viewPixelToSpherical(view, u, r.y1),
      viewPixelToSpherical(view, r.x0, v), viewPixelToSpherical(view, r.x1, v),
    )
  }
  const inRect = (p: { u: number; v: number } | null) => !!p && p.u >= r.x0 && p.u <= r.x1 && p.v >= r.y0 && p.v <= r.y1
  const poleUp   = inRect(sphericalToViewPixel(view, 0,  Math.PI / 2 - 1e-6))
  const poleDown = inRect(sphericalToViewPixel(view, 0, -Math.PI / 2 + 1e-6))

  const pMax = poleUp   ?  Math.PI / 2 : Math.max(...pts.map(p => p.pitch))
  const pMin = poleDown ? -Math.PI / 2 : Math.min(...pts.map(p => p.pitch))
  const y0 = Math.max(0, Math.floor((0.5 - pMax / Math.PI) * fullH) - 4)
  const y1 = Math.min(fullH, Math.ceil((0.5 - pMin / Math.PI) * fullH) + 4)
  if (poleUp || poleDown) return { x0: 0, width: fullW, y0, height: y1 - y0 }

  const ds = pts.map(p => Math.atan2(Math.sin(p.yaw - view.yaw), Math.cos(p.yaw - view.yaw)))
  const x0 = Math.floor(((view.yaw + Math.min(...ds)) / (2 * Math.PI) + 0.5) * fullW) - 4
  const x1 = Math.ceil(((view.yaw + Math.max(...ds)) / (2 * Math.PI) + 0.5) * fullW) + 4
  return { x0, width: Math.min(fullW, x1 - x0), y0, height: y1 - y0 }
}

/** Blends the edited crop into the panorama patch, weight 1 inside the mask fading to 0 over `feather` px. */
function blendInto(
  patch: EquirectSource, edited: Buffer, view: ViewSpec, mask: EditMeta['mask'], feather: number,
  within?: { x0: number; width: number; y0: number; height: number },
) {
  const { data, width: W, height: H, fullW, fullH, x0, y0 } = patch
  const S = view.size
  // Only the patch pixels the edit can reach (a part covers a small piece of a big patch)
  let colFrom = 0, colTo = W, rowFrom = 0, rowTo = H
  if (within && within.width < fullW) {
    const dx = (((within.x0 - x0) % fullW) + fullW) % fullW
    if (dx < W) { colFrom = dx; colTo = Math.min(W, dx + within.width) }
    rowFrom = Math.max(0, within.y0 - y0); rowTo = Math.min(H, within.y0 + within.height - y0)
  }
  for (let py = rowFrom; py < rowTo; py++) {
    const pitch = (0.5 - (y0 + py + 0.5) / fullH) * Math.PI
    for (let px = colFrom; px < colTo; px++) {
      const yaw = ((((x0 + px) % fullW) + 0.5) / fullW - 0.5) * 2 * Math.PI
      const p = sphericalToViewPixel(view, yaw, pitch)
      if (!p) continue
      // Distance outside the mask rectangle (0 inside)
      const dx = Math.max(mask.x0 - p.u, 0, p.u - mask.x1)
      const dy = Math.max(mask.y0 - p.v, 0, p.v - mask.y1)
      const d  = Math.hypot(dx, dy)
      if (d >= feather) continue
      const t = 1 - d / feather
      const w = t * t * (3 - 2 * t)   // smoothstep

      const u = Math.min(S - 1.001, Math.max(0, p.u - 0.5)), v = Math.min(S - 1.001, Math.max(0, p.v - 0.5))
      const ua = Math.floor(u), va = Math.floor(v), fu = u - ua, fv = v - va
      const o = (py * W + px) * 3
      for (let c = 0; c < 3; c++) {
        const top = edited[(va * S + ua) * 3 + c] * (1 - fu) + edited[(va * S + ua + 1) * 3 + c] * fu
        const bot = edited[((va + 1) * S + ua) * 3 + c] * (1 - fu) + edited[((va + 1) * S + ua + 1) * 3 + c] * fu
        data[o + c] = data[o + c] * (1 - w) + (top * (1 - fv) + bot * fv) * w
      }
    }
  }
}
