import { z } from 'zod'
import { renderPanoViews } from './panoViews.js'

// The model runs outside the public API.  Only rendered, downsized views go
// over this boundary; original panoramas and signed storage credentials do not.
const SERVICE_TIMEOUT_MS = 75_000

const AnalysisSchema = z.object({
  environment: z.enum(['indoor', 'outdoor', 'uncertain']),
  room_type: z.string().trim().min(1).max(80),
  venue_type: z.enum(['home', 'hotel', 'restaurant', 'mall', 'campus', 'hospital', 'office', 'farm', 'other', 'uncertain']),
  confidence: z.number().finite().min(0).max(1),
  evidence: z.array(z.string().trim().min(1).max(120)).max(6),
  needs_review: z.literal(true),
  model_version: z.string().trim().min(1).max(160),
})

export type MapIntelligenceAnalysis = z.infer<typeof AnalysisSchema>

function configuredService() {
  const url = process.env.FLOOR_MAP_INTELLIGENCE_URL?.trim()
  const token = process.env.FLOOR_MAP_INTELLIGENCE_TOKEN?.trim()
  if (!url || !token) throw new Error('Map intelligence is not configured.')
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error('Map intelligence URL is invalid.') }
  if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error('Map intelligence URL must use HTTPS.')
  }
  return { url: parsed.toString().replace(/\/$/, ''), token }
}

export function isMapIntelligenceConfigured() {
  try { configuredService(); return true } catch { return false }
}

/**
 * Uses six undistorted perspectives rather than sending an equirectangular
 * panorama to CLIP. A scene ID is an opaque join key, not user data.
 */
export async function analyseMapScene(sceneId: string, panoramaUrl: string): Promise<MapIntelligenceAnalysis> {
  const { url, token } = configuredService()
  const views = await renderPanoViews(panoramaUrl)
  const response = await fetch(`${url}/v1/analyse-scene`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      scene_id: sceneId,
      views: views.map(view => ({ yaw_degrees: Math.round(view.yawRad * 180 / Math.PI), jpeg_base64: view.jpegB64 })),
    }),
    signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS),
  })
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, ' ').slice(0, 180)
    throw new Error(`Map intelligence service returned ${response.status}${detail ? `: ${detail}` : ''}`)
  }
  const parsed = AnalysisSchema.safeParse(await response.json())
  if (!parsed.success) throw new Error('Map intelligence service returned an invalid result.')
  return parsed.data
}
