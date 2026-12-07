import sharp, { type Sharp } from 'sharp'
import { frameStats, type FrameStats } from './spinEnhance.js'

export type PanoramaQualityLook = 'balanced' | 'bright' | 'original'
export const PANORAMA_QUALITY_LOOKS: PanoramaQualityLook[] = ['balanced', 'bright', 'original']
// Bump whenever the rendered tile treatment changes so variants are auditable
// and can never be confused with an older finish in logs or caches.
export const PANORAMA_QUALITY_VERSION = 2

export type PanoramaQualityPlan = {
  look: PanoramaQualityLook
  gain: [number, number, number]
  offset: [number, number, number]
  saturation: number
  measured: Pick<FrameStats, 'mean' | 'low' | 'high' | 'grey'>
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const round4 = (n: number) => Math.round(n * 10_000) / 10_000

/**
 * Plans a conservative, global panorama grade from a small copy.
 *
 * Every operation is point-wise (the same input RGB always gets the same
 * output RGB), so the equirectangular 0°/360° seam cannot acquire a halo or a
 * different exposure. The limits deliberately favour truthful architecture
 * and recoverable highlights over a dramatic "AI" look.
 */
export function planPanoramaQuality(stats: FrameStats, look: PanoramaQualityLook): PanoramaQualityPlan {
  if (look === 'original') {
    return { look, gain: [1, 1, 1], offset: [0, 0, 0], saturation: 1, measured: stats }
  }

  const targetMean = look === 'bright' ? 142 : 132
  const exposure = clamp(targetMean / Math.max(1, stats.mean), look === 'bright' ? 0.96 : 0.94, look === 'bright' ? 1.14 : 1.1)

  // Pull only reliable near-grey midtones towards neutral. A small cap avoids
  // turning coloured walls, sunset light, or warm hospitality scenes clinical.
  let wb: [number, number, number] = [1, 1, 1]
  if (stats.grey) {
    const target = (stats.grey[0] + stats.grey[1] + stats.grey[2]) / 3
    const strength = look === 'bright' ? 0.55 : 0.45
    wb = stats.grey.map(c => clamp(1 + (target / Math.max(1, c) - 1) * strength, 0.93, 1.07)) as [number, number, number]
  }

  // Nudge a raised black point down gently, never by more than four levels.
  // This restores clarity without hiding cracks, stains, or shadow detail.
  const blackOffset = -clamp(stats.low * 0.18, 0, 4)
  return {
    look,
    gain: wb.map(c => round4(c * exposure)) as [number, number, number],
    offset: [blackOffset, blackOffset, blackOffset].map(round4) as [number, number, number],
    saturation: look === 'bright' ? 1.045 : 1.025,
    measured: stats,
  }
}

/** Measures a bounded copy; full-resolution panoramas never enter JS memory. */
export async function measurePanoramaQuality(input: string | Buffer): Promise<FrameStats> {
  const { data, info } = await sharp(input, { failOn: 'none', limitInputPixels: false })
    .rotate()
    .resize(640, 320, { fit: 'fill', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return frameStats(data, info.channels)
}

/** Adds the planned point-wise grade to an existing Sharp pipeline. */
export function applyPanoramaQuality(image: Sharp, plan: PanoramaQualityPlan): Sharp {
  if (plan.look === 'original') return image
  return image
    .linear(plan.gain, plan.offset)
    .modulate({ saturation: plan.saturation })
}

