import sharp, { type Sharp } from 'sharp'

export type PanoramaTileRegion = {
  left: number
  top: number
  width: number
  height: number
}

export type PanoramaSharpen = {
  sigma: number
  m1: number
  m2: number
  x1: number
  y2: number
  y3: number
}

// Low gain on flat areas protects walls, skies and compression noise. Stronger
// edge gain restores the fine lines softened by camera stitching and resizing.
// Bright/dark halo caps keep windows, roof lines and text looking natural.
export const QUALITY_FULL_SHARPEN: PanoramaSharpen = {
  sigma: 0.8,
  m1: 0.18,
  m2: 1.05,
  x1: 3,
  y2: 8,
  y3: 12,
}

export const QUALITY_MEDIUM_SHARPEN: PanoramaSharpen = {
  sigma: 0.65,
  m1: 0.24,
  m2: 1.2,
  x1: 3,
  y2: 9,
  y3: 13,
}

async function rawStrip(
  input: string | Buffer,
  left: number,
  top: number,
  width: number,
  height: number,
): Promise<Buffer> {
  return sharp(input, { limitInputPixels: false })
    .extract({ left, top, width, height })
    .toColourspace('srgb')
    .removeAlpha()
    .raw()
    .toBuffer()
}

/**
 * Returns a tile pipeline whose sharpening sees real neighbouring pixels.
 *
 * Normal per-tile sharpening creates a halo at every tile boundary. Sharpening
 * the full 12K panorama uses much more memory and still treats the left/right
 * equirectangular seam as two unrelated edges. This reads only a small padded
 * tile, wrapping horizontal padding to the opposite side of the panorama, then
 * crops the padding after sharpening. The same source pixel therefore receives
 * the same neighbourhood whether it sits inside a tile, beside a tile edge, or
 * at 0°/360°.
 */
export async function seamSafeSharpenedTile(
  input: string | Buffer,
  imageWidth: number,
  imageHeight: number,
  region: PanoramaTileRegion,
  amount: PanoramaSharpen,
): Promise<Sharp> {
  if (imageWidth < 2 || imageHeight < 2) throw new Error('Panorama is too small to sharpen')
  if (region.left < 0 || region.top < 0 || region.width < 1 || region.height < 1
    || region.left + region.width > imageWidth || region.top + region.height > imageHeight) {
    throw new Error('Tile region is outside the panorama')
  }

  // libvips uses a kernel derived from sigma. Four sigma gives the convolution
  // enough real context while keeping each tile comfortably below 2 MB raw.
  const maxPadding = Math.min(
    Math.floor((imageWidth - 1) / 2),
    Math.floor((imageHeight - 1) / 2),
  )
  if (maxPadding < 1) throw new Error('Panorama is too small to pad safely')
  const padding = Math.min(maxPadding, Math.max(2, Math.ceil(amount.sigma * 4)))
  const paddedWidth = region.width + padding * 2
  const wantedTop = region.top - padding
  const wantedBottom = region.top + region.height + padding
  const sourceTop = Math.max(0, wantedTop)
  const sourceBottom = Math.min(imageHeight, wantedBottom)
  const sourceHeight = sourceBottom - sourceTop
  const extendTop = sourceTop - wantedTop
  const extendBottom = wantedBottom - sourceBottom

  // Read one or more horizontal strips. Production padding is much smaller
  // than the panorama width, but the loop also makes the helper safe in tests.
  const strips: Array<{ data: Buffer; width: number }> = []
  let sourceX = region.left - padding
  let remaining = paddedWidth
  while (remaining > 0) {
    const wrappedX = ((sourceX % imageWidth) + imageWidth) % imageWidth
    const take = Math.min(remaining, imageWidth - wrappedX)
    strips.push({
      data: await rawStrip(input, wrappedX, sourceTop, take, sourceHeight),
      width: take,
    })
    sourceX += take
    remaining -= take
  }

  const joined = Buffer.allocUnsafe(paddedWidth * sourceHeight * 3)
  for (let y = 0; y < sourceHeight; y++) {
    let destinationX = 0
    for (const strip of strips) {
      const sourceOffset = y * strip.width * 3
      strip.data.copy(
        joined,
        (y * paddedWidth + destinationX) * 3,
        sourceOffset,
        sourceOffset + strip.width * 3,
      )
      destinationX += strip.width
    }
  }

  // Materialise before the final crop. libvips may otherwise reorder two
  // extract/extend operations and attempt the crop against the unpadded strip.
  const enhanced = await sharp(joined, { raw: { width: paddedWidth, height: sourceHeight, channels: 3 } })
    .extend({ top: extendTop, bottom: extendBottom, left: 0, right: 0, extendWith: 'copy' })
    .sharpen(amount)
    .raw()
    .toBuffer({ resolveWithObject: true })

  return sharp(enhanced.data, {
    raw: { width: enhanced.info.width, height: enhanced.info.height, channels: enhanced.info.channels },
  }).extract({ left: padding, top: padding, width: region.width, height: region.height })
}
