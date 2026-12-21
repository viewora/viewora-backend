import { z } from 'zod'

// The editable state of one 3D map model version (map_models.doc).
// The app has the same shape in shared/utils/map3d/doc.ts; keep them in step.
//
// Coordinates: every marker position is in the model's own local space (the
// raw glTF scene coordinates). The transform below is applied on top when the
// model is shown, so changing it — or the camera — never moves a marker
// relative to the building.

export const MAP_DOC_SCHEMA_VERSION = 1
export const MAX_MAP_MARKERS = 500
export const MAX_MAP_FLOORS = 20
export const MAX_CAMERA_PRESETS = 12

export const MARKER_CATEGORIES = ['room', 'facility', 'pathway', 'entrance', 'outdoor'] as const

const num = z.number().finite()
const big = num.min(-1e6).max(1e6)
const vec3 = z.tuple([big, big, big])
const id = z.string().trim().min(1).max(40).regex(/^[\w-]+$/)
const label = z.string().trim().max(80)

export const MapTransform = z.object({
  // Auto-fit facts measured when the model was first loaded (local units):
  // bounding-box centre and lowest point. Stored so the model sits the same
  // way on every device and after a reload.
  fit_center: vec3.default([0, 0, 0]),
  fit_min_y: big.default(0),
  // Multiplier that turns local units into metres (auto-detected, editable).
  unit_scale: num.min(1e-6).max(1e6).default(1),
  scale: num.min(0.01).max(100).default(1),
  rotation: z.tuple([num.min(-360).max(360), num.min(-360).max(360), num.min(-360).max(360)]).default([0, 0, 0]),
  offset_y: num.min(-1000).max(1000).default(0),
  north_deg: num.min(0).max(360).default(0),
})

export const MapCameraPreset = z.object({
  id,
  name: label.min(1),
  mode: z.enum(['perspective', 'top', 'iso']).default('perspective'),
  position: vec3,
  target: vec3,
  /** Width ÷ height of the screen it was saved on; narrower screens pull back to keep the same width in view. */
  aspect: z.number().min(0.2).max(5).optional(),
})

export const MapFloor = z.object({
  id,
  name: label.min(1),
  order: z.number().int().min(-50).max(200).default(0),
  // Height band (metres above the model's ground) whose geometry belongs to this floor; null = open-ended.
  y_min: big.nullable().default(null),
  y_max: big.nullable().default(null),
  visible: z.boolean().default(true),
})

export const MapMarker = z.object({
  id,
  scene_id: z.string().uuid().nullable().default(null),
  floor_id: id.nullable().default(null),
  category: z.enum(MARKER_CATEGORIES).default('room'),
  label: label.default(''),
  position: vec3,
  normal: vec3.nullable().default(null),
  hidden: z.boolean().default(false),
})

export const MapDoc = z.object({
  schema_version: z.literal(MAP_DOC_SCHEMA_VERSION),
  transform: MapTransform.prefault({}),
  camera: z.object({
    default_preset_id: id.nullable().default(null),
    presets: z.array(MapCameraPreset).max(MAX_CAMERA_PRESETS).default([]),
  }).prefault({}),
  floors: z.array(MapFloor).max(MAX_MAP_FLOORS).default([]),
  markers: z.array(MapMarker).max(MAX_MAP_MARKERS).default([]),
}).superRefine((d, ctx) => {
  const floorIds = new Set(d.floors.map(f => f.id))
  if (floorIds.size !== d.floors.length) ctx.addIssue({ code: 'custom', message: 'Two floors share an id' })
  const markerIds = new Set(d.markers.map(m => m.id))
  if (markerIds.size !== d.markers.length) ctx.addIssue({ code: 'custom', message: 'Two markers share an id' })
  if (d.markers.some(m => m.floor_id && !floorIds.has(m.floor_id))) ctx.addIssue({ code: 'custom', message: 'A marker points to a missing floor' })
  const presetIds = new Set(d.camera.presets.map(p => p.id))
  if (d.camera.default_preset_id && !presetIds.has(d.camera.default_preset_id)) {
    ctx.addIssue({ code: 'custom', message: 'Default camera points to a missing preset' })
  }
})

export type MapDocT = z.infer<typeof MapDoc>

/**
 * Bring a stored doc of any older shape up to the current schema. Version 0
 * (or a missing version) is the empty default written by the migration.
 * Returns null when the doc can't be made valid.
 */
export function migrateMapDoc(raw: unknown): MapDocT | null {
  const src: any = raw && typeof raw === 'object' ? { ...(raw as any) } : {}
  const v = Number(src.schema_version ?? 0)
  if (v > MAP_DOC_SCHEMA_VERSION) return null
  if (v < 1) {
    // v0 → v1: nothing stored yet but the version number.
    src.schema_version = 1
  }
  const parsed = MapDoc.safeParse(src)
  return parsed.success ? parsed.data : null
}

/**
 * Unlink markers whose scene isn't in `sceneIds` (deleted scene, or an id
 * from another tour). Returns the new doc and the marker ids that changed.
 */
export function unlinkForeignScenes(doc: MapDocT, sceneIds: Set<string>): { doc: MapDocT; unlinked: string[] } {
  const unlinked: string[] = []
  const markers = doc.markers.map(m => {
    if (m.scene_id && !sceneIds.has(m.scene_id)) { unlinked.push(m.id); return { ...m, scene_id: null } }
    return m
  })
  return { doc: { ...doc, markers }, unlinked }
}

/** What the public viewer gets: hidden markers and unlinked markers dropped. */
export function publicMapDoc(doc: MapDocT, sceneIds: Set<string> | null): MapDocT {
  return {
    ...doc,
    markers: doc.markers.filter(m => !m.hidden && m.scene_id && (!sceneIds || sceneIds.has(m.scene_id))),
  }
}
