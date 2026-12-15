// Viewer options the owner sets in Tour Settings (property_360_settings.viewer_options,
// migration-viewer-options.sql). The app applies them; the server validates and serves them.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

const PI = Math.PI + 1e-6
const range = (lim: number) => z.tuple([z.number().min(-lim).max(lim), z.number().min(-lim).max(lim)])
/** How far a visitor can look in one scene (radians). yaw [from, to] runs left to right and may cross ±180°. */
export const sceneLimitSchema = z.object({
  yaw: range(PI).optional(),
  pitch: range(PI / 2).refine(([a, b]) => a < b, 'bottom must be below top').optional(),
}).strict()

export const viewerOptionsSchema = z.object({
  // The scene dock when a visitor opens the tour. Absent = open (the old behaviour).
  dock: z.enum(['open', 'closed']).optional(),
  // Opening animation: 'planet' starts the first room as a little planet and
  // eases into its start view (PSV utils.Animation). Absent = no camera move on load.
  intro: z.enum(['planet']).optional(),
  // The scene the tour opens on. Absent (or a scene since deleted) = the first in the list.
  start_scene_id: z.string().uuid().nullable().optional(),
  // Scenes kept for guided visits only (a process, people at work): the visit
  // still walks through them, but they're left out of the dock, the map and
  // every arrow when a visitor explores on their own.
  guided_only_scene_ids: z.array(z.string().uuid()).max(1000).optional(),
  explore_only_scene_ids: z.array(z.string().uuid()).max(1000).optional(),
  // Per scene: hide part of it from visitors (a messy corner, the tripod, a neighbour's plot).
  scene_limits: z.record(z.string().uuid(), sceneLimitSchema)
    .refine(o => Object.keys(o).length <= 1000, 'too many scenes').optional(),
}).strict()

export type ViewerOptions = z.infer<typeof viewerOptionsSchema>

/**
 * A tour's viewer options, read fresh (not part of get_tour_data's cached blob).
 * undefined when they can't be read, e.g. before the migration has run: callers
 * then leave the field out and the tour uses the defaults.
 */
export async function readViewerOptions(fastify: FastifyInstance, spaceId: string): Promise<ViewerOptions | null | undefined> {
  const { data, error } = await fastify.supabase
    .from('property_360_settings')
    .select('viewer_options')
    .eq('property_id', spaceId)
    .maybeSingle()
  if (error) return undefined
  return ((data as any)?.viewer_options ?? null) as ViewerOptions | null
}

/** Put the options on a space's property_360_settings[0] (creating the entry if needed). */
export function attachViewerOptions(space: any, options: ViewerOptions | null | undefined): void {
  if (!space || options === undefined) return
  const list = Array.isArray(space.property_360_settings) ? space.property_360_settings : []
  space.property_360_settings = list.length
    ? [{ ...list[0], viewer_options: options }, ...list.slice(1)]
    : [{ viewer_options: options }]
}
