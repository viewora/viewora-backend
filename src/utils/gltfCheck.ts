// Server-side check of an uploaded 3D map model (glTF 2.0, binary .glb or
// JSON .gltf). Runs after the browser has uploaded the files to R2 and before
// the model is marked ready, so a broken, hostile or oversized file never
// reaches a visitor's browser.
//
// glTF carries no scripts, but it can point at other files: every buffer and
// image URI must be an inline data: URI of an allowed type or a plain relative
// path to a file uploaded in the same batch. Absolute URLs (http:, file:,
// blob:, javascript:…), "..", leading slashes and backslashes are refused, so
// the model can't make the viewer fetch anything else.

export const MAP_MODEL_MAX_BYTES = 80 * 1048576 // one file
export const MAP_MODEL_MAX_TOTAL_BYTES = 120 * 1048576 // a .gltf bundle
export const MAP_MODEL_MAX_JSON_BYTES = 16 * 1048576
export const MAP_MODEL_MAX_TRIANGLES = 3_000_000
export const MAP_MODEL_MAX_NODES = 50_000
export const MAP_MODEL_MAX_FILES = 64

const GLB_MAGIC = 0x46546c67 // "glTF"
const CHUNK_JSON = 0x4e4f534a
const CHUNK_BIN = 0x004e4942

/** Extensions the app's loader (three r179 GLTFLoader + decoders) understands. */
export const SUPPORTED_REQUIRED_EXTENSIONS = new Set([
  'KHR_draco_mesh_compression',
  'EXT_meshopt_compression',
  'KHR_meshopt_compression',
  'KHR_texture_basisu',
  'KHR_mesh_quantization',
  'KHR_texture_transform',
  'KHR_materials_unlit',
  'KHR_materials_emissive_strength',
  'KHR_materials_ior',
  'KHR_materials_specular',
  'KHR_materials_transmission',
  'KHR_materials_volume',
  'KHR_materials_clearcoat',
  'KHR_materials_sheen',
  'KHR_materials_iridescence',
  'KHR_materials_anisotropy',
  'KHR_lights_punctual',
  'EXT_texture_webp',
  'EXT_texture_avif',
  'EXT_mesh_gpu_instancing',
])

const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/ktx2', 'image/avif'])
const IMAGE_EXT = /\.(png|jpe?g|webp|ktx2|avif)$/i
const BUFFER_EXT = /\.bin$/i
const DATA_BUFFER = /^data:application\/(octet-stream|gltf-buffer);base64,/i
const DATA_IMAGE = /^data:image\/(png|jpeg|webp|ktx2|avif);base64,/i

export interface GltfStats {
  triangles: number
  meshes: number
  nodes: number
  materials: number
  textures: number
  images: number
  animations: number
  extensionsUsed: string[]
  extensionsRequired: string[]
  /** Relative files the model references (must all be uploaded). */
  references: string[]
}

export type GltfCheck =
  | { ok: true; stats: GltfStats }
  | { ok: false; error: string }

/**
 * Safe relative file name for a bundle member: letters, digits, dot, dash,
 * underscore, optionally one folder ("textures/wall.jpg"). Returns null if
 * the name can't be used.
 */
export function cleanBundlePath(name: string): string | null {
  const n = name.trim().replace(/^\.\//, '')
  if (!n || n.length > 160) return null
  if (n.includes('\\') || n.includes('..') || n.startsWith('/')) return null
  const parts = n.split('/')
  if (parts.length > 2) return null
  if (!parts.every(p => /^[\w][\w.-]*$/.test(p))) return null
  return n
}

/** GLB header facts read from the first 20 bytes; null if it isn't a GLB. */
export function readGlbHeader(head: Uint8Array): { length: number; jsonLength: number } | { error: string } {
  if (head.byteLength < 20) return { error: 'This file is too short to be a GLB model.' }
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength)
  if (v.getUint32(0, true) !== GLB_MAGIC) return { error: 'This file is not a GLB model (the first bytes are wrong).' }
  if (v.getUint32(4, true) !== 2) return { error: 'Only glTF 2.0 models are supported. Re-export it as glTF 2.0 / GLB.' }
  const length = v.getUint32(8, true)
  const jsonLength = v.getUint32(12, true)
  if (v.getUint32(16, true) !== CHUNK_JSON) return { error: 'This GLB file is damaged (no JSON chunk).' }
  if (jsonLength < 2 || jsonLength > MAP_MODEL_MAX_JSON_BYTES || 20 + jsonLength > length) {
    return { error: 'This GLB file is damaged (bad chunk size).' }
  }
  return { length, jsonLength }
}

function hasScheme(uri: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(uri)
}

function decodeUri(uri: string): string | null {
  try { return decodeURIComponent(uri) } catch { return null }
}

/**
 * Check a parsed glTF JSON document. `files` = relative names uploaded with
 * it (empty for a lone GLB), `isGlb` allows buffer 0 without a URI.
 */
export function checkGltfJson(json: any, opts: { isGlb: boolean; files?: Iterable<string>; hasBinChunk?: boolean }): GltfCheck {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, error: 'The model description could not be read.' }
  const version = String(json.asset?.version ?? '')
  if (!version.startsWith('2.')) return { ok: false, error: 'Only glTF 2.0 models are supported. Re-export it as glTF 2.0 / GLB.' }

  const files = new Set([...(opts.files ?? [])].map(f => f.toLowerCase()))
  const arr = (k: string): any[] => (Array.isArray(json[k]) ? json[k] : [])
  const references: string[] = []

  const required: string[] = Array.isArray(json.extensionsRequired) ? json.extensionsRequired.map(String) : []
  const unsupported = required.filter(e => !SUPPORTED_REQUIRED_EXTENSIONS.has(e))
  if (unsupported.length) {
    return { ok: false, error: `This model needs ${unsupported.join(', ')}, which Viewora can't display. Re-export it without that option.` }
  }

  function checkRef(uri: unknown, kind: 'buffer' | 'image'): string | null {
    if (typeof uri !== 'string' || !uri) return `A ${kind} in this model has an empty file link.`
    if (uri.startsWith('data:')) {
      const ok = kind === 'buffer' ? DATA_BUFFER.test(uri) : DATA_IMAGE.test(uri)
      return ok ? null : `A ${kind} in this model is embedded in a format Viewora doesn't accept.`
    }
    if (hasScheme(uri)) return 'This model links to files on another website. Export it as a single .glb file instead.'
    const decoded = decodeUri(uri)
    const clean = decoded == null ? null : cleanBundlePath(decoded)
    if (!clean) return `This model links to a file with an unsafe name (${uri.slice(0, 60)}).`
    if (kind === 'image' && !IMAGE_EXT.test(clean)) return `Texture ${clean} isn't PNG, JPG, WebP, AVIF or KTX2.`
    if (kind === 'buffer' && !BUFFER_EXT.test(clean)) return `Data file ${clean} should be a .bin file.`
    references.push(clean)
    if (!files.has(clean.toLowerCase())) return `This model needs ${clean}, which wasn't uploaded. Add it with the .gltf file, or export a single .glb.`
    return null
  }

  const buffers = arr('buffers')
  for (let i = 0; i < buffers.length; i++) {
    const b = buffers[i]
    if (b?.uri === undefined) {
      if (opts.isGlb && i === 0 && opts.hasBinChunk !== false) continue
      return { ok: false, error: 'This model is missing its geometry data.' }
    }
    const err = checkRef(b.uri, 'buffer')
    if (err) return { ok: false, error: err }
  }
  for (const img of arr('images')) {
    if (img?.uri !== undefined) {
      const err = checkRef(img.uri, 'image')
      if (err) return { ok: false, error: err }
    } else if (typeof img?.bufferView !== 'number') {
      return { ok: false, error: 'A texture in this model has no picture data.' }
    }
    if (img?.mimeType !== undefined && !IMAGE_MIME.has(String(img.mimeType))) {
      return { ok: false, error: `A texture uses ${String(img.mimeType).slice(0, 40)}, which isn't supported.` }
    }
  }

  const nodes = arr('nodes').length
  if (nodes > MAP_MODEL_MAX_NODES) return { ok: false, error: `This model has ${nodes} parts; the limit is ${MAP_MODEL_MAX_NODES}. Merge meshes before exporting.` }

  const accessors = arr('accessors')
  let triangles = 0
  const meshes = arr('meshes')
  for (const m of meshes) {
    for (const p of Array.isArray(m?.primitives) ? m.primitives : []) {
      const mode = p?.mode ?? 4
      if (mode !== 4 && mode !== 5 && mode !== 6) continue // points / lines
      const idx = typeof p.indices === 'number' ? accessors[p.indices] : null
      const pos = typeof p.attributes?.POSITION === 'number' ? accessors[p.attributes.POSITION] : null
      const count = Number((idx ?? pos)?.count ?? 0)
      triangles += mode === 4 ? Math.floor(count / 3) : Math.max(0, count - 2)
    }
  }
  if (!meshes.length || triangles === 0) return { ok: false, error: 'This model has no visible geometry.' }
  if (triangles > MAP_MODEL_MAX_TRIANGLES) {
    return { ok: false, error: `This model has about ${(triangles / 1e6).toFixed(1)} million triangles; the limit is ${MAP_MODEL_MAX_TRIANGLES / 1e6} million. Simplify it before uploading.` }
  }

  return {
    ok: true,
    stats: {
      triangles,
      meshes: meshes.length,
      nodes,
      materials: arr('materials').length,
      textures: arr('textures').length,
      images: arr('images').length,
      animations: arr('animations').length,
      extensionsUsed: Array.isArray(json.extensionsUsed) ? json.extensionsUsed.map(String).slice(0, 50) : [],
      extensionsRequired: required,
      references: [...new Set(references)],
    },
  }
}

/** Parse the JSON chunk text of a GLB or a whole .gltf file. */
export function parseGltfJsonText(bytes: Uint8Array): any | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/[\s\0]+$/, '')
    if (!text.trimStart().startsWith('{')) return null
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Check a whole GLB held in memory (used by tests and small files). The route
 * reads only the header and JSON chunk from R2 with range requests instead.
 */
export function checkGlbBytes(buf: Uint8Array): GltfCheck {
  const head = readGlbHeader(buf.subarray(0, 20))
  if ('error' in head) return { ok: false, error: head.error }
  if (head.length !== buf.byteLength) return { ok: false, error: 'This GLB file is incomplete or damaged (its size doesn\'t match).' }
  const json = parseGltfJsonText(buf.subarray(20, 20 + head.jsonLength))
  if (!json) return { ok: false, error: 'This GLB file is damaged (its description isn\'t valid).' }
  let hasBin = false
  const binStart = 20 + head.jsonLength
  if (binStart + 8 <= buf.byteLength) {
    const v = new DataView(buf.buffer, buf.byteOffset + binStart, 8)
    hasBin = v.getUint32(4, true) === CHUNK_BIN
  }
  return checkGltfJson(json, { isGlb: true, hasBinChunk: hasBin })
}

export const GLB_CHUNK_BIN = CHUNK_BIN
