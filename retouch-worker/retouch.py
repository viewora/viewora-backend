"""Erase: fill a brushed area of a flat (perspective) crop so it looks untouched.

Pure image maths around an inpainting model. The model is passed in as a
function, so this file is tested without torch (tests/test_retouch.py).

    out_rgb, alpha = erase(crop_rgb, brush_mask, model)

Guarantees:
- Pixels further than the feather from the (grown) brush are returned
  byte-for-byte unchanged. Only the brushed area and a thin soft edge change.
- `alpha` is exactly how much of the fill each pixel took (0-255). The API
  keeps it and uses it again when the crop is blended into the 360° photo, so
  the panorama gets the same soft edge as the preview the person approved.
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Callable

import cv2
import numpy as np

# The model takes RGB float32 0..1 (H×W×3) and a 0/1 float32 mask (H×W) and
# returns RGB float32 0..1 of the same size.
Model = Callable[[np.ndarray, np.ndarray], np.ndarray]

# ── Parameters (fractions are of the crop's longer side) ─────────────────────
# Grow the brush to catch the object's soft edge, its halo and JPEG ringing.
GROW_FRAC, GROW_MIN, GROW_MAX = 0.004, 3, 14
# Soft edge outside the grown brush.
FEATHER_FRAC, FEATHER_MIN, FEATHER_MAX = 0.003, 2, 10
# Context the model sees around the brush, per side, as a multiple of the
# brush's own size (never less than CONTEXT_MIN px).
CONTEXT_FACTOR, CONTEXT_MIN = 0.5, 96
# LaMa works best at ≤ 1k. Bigger areas are filled at this size and scaled up;
# grain matching then puts back the fine texture lost in the scale-up.
MAX_INFER_SIDE = int(os.environ.get("RETOUCH_MAX_SIDE", "1024"))
# Ring around the brush where the photo's natural grain is measured.
GRAIN_RING_FRAC, GRAIN_RING_MIN = 0.02, 6
GRAIN_SIGMA = 1.2      # high-pass scale for "grain" (px)
MAX_BRUSH_FRACTION = 0.6   # refuse to invent more than this share of the crop
# Texture transfer for areas filled at reduced size: the detail finer than
# DETAIL_SIGMA_K / scale px is copied, in soft patches, from nearby clean floor or wall.
DETAIL_SIGMA_K = 1.0
DETAIL_SOURCE_PCTL = 60    # copy only from patches with ordinary texture (no scratches, specks, edges)
DETAIL_CLIP = 2.5          # soften any detail pixel stronger than this × the typical, so nothing stands out
DETAIL_PATCH_MIN, DETAIL_PATCH_MAX = 32, 128
DETAIL_MIN_SOURCES = 20    # fewer clean spots than this: skip (not enough to copy from)


class EraseError(ValueError):
    """The request can't give a good result (shown to the person as is)."""


@dataclass
class EraseStats:
    grown_px: int
    feather_px: int
    crop_box: tuple[int, int, int, int]   # x0, y0, x1, y1 around everything the model saw
    scale: float                          # smallest model size / native size (≤ 1)
    grain_added: float                    # std of the noise added back (0-255 units)
    patches: int = 1                      # separate areas filled one by one


def _clamp(v: float, lo: int, hi: int) -> int:
    return int(max(lo, min(hi, round(v))))


def grow_px(long_side: int) -> int:
    return _clamp(long_side * GROW_FRAC, GROW_MIN, GROW_MAX)


def feather_px(long_side: int) -> int:
    return _clamp(long_side * FEATHER_FRAC, FEATHER_MIN, FEATHER_MAX)


def grow(mask01: np.ndarray, px: int) -> np.ndarray:
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * px + 1, 2 * px + 1))
    return cv2.dilate(mask01, k)


def soft_alpha(grown01: np.ndarray, feather: int) -> np.ndarray:
    """1 inside the grown brush, smoothstep down to 0 at `feather` px outside it."""
    dist = cv2.distanceTransform((1 - grown01).astype(np.uint8), cv2.DIST_L2, 5)
    t = np.clip(1.0 - dist / float(feather), 0.0, 1.0)
    return (t * t * (3.0 - 2.0 * t)).astype(np.float32)


def context_box(mask01: np.ndarray) -> tuple[int, int, int, int]:
    h, w = mask01.shape
    ys, xs = np.nonzero(mask01)
    x0, x1, y0, y1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
    padx = max(CONTEXT_MIN, int((x1 - x0) * CONTEXT_FACTOR))
    pady = max(CONTEXT_MIN, int((y1 - y0) * CONTEXT_FACTOR))
    return max(0, x0 - padx), max(0, y0 - pady), min(w, x1 + padx), min(h, y1 + pady)


def _highpass(img: np.ndarray) -> np.ndarray:
    return img - cv2.GaussianBlur(img, (0, 0), GRAIN_SIGMA)


def match_grain(fill: np.ndarray, original: np.ndarray, grown01: np.ndarray, long_side: int) -> tuple[np.ndarray, float]:
    """Add back the fine grain the fill is missing, measured just outside the brush.

    Noise is luminance-correlated (same field on R, G and B), like camera and
    JPEG grain, so it doesn't speckle colour. Only the shortfall is added:
    sqrt(ring² − fill²), so a fill that already has texture gets little or none.
    """
    ring_px = max(GRAIN_RING_MIN, int(long_side * GRAIN_RING_FRAC))
    ring = (grow(grown01, ring_px) > 0) & (grown01 == 0)
    inside = grown01 > 0
    if ring.sum() < 50 or inside.sum() < 10:
        return fill, 0.0
    ring_std = _highpass(original.astype(np.float32))[ring].std(axis=0)
    fill_std = _highpass(fill.astype(np.float32))[inside].std(axis=0)
    need = np.sqrt(np.maximum(0.0, ring_std ** 2 - fill_std ** 2)).astype(np.float32)
    if float(need.max()) < 0.5:
        return fill, 0.0
    rng = np.random.default_rng(7)   # same input → same output
    field = rng.standard_normal(fill.shape[:2]).astype(np.float32)
    field = cv2.GaussianBlur(field, (0, 0), 0.6)
    field /= max(1e-6, float(field.std()))
    out = fill.astype(np.float32) + field[..., None] * need[None, None, :]
    return np.clip(out, 0, 255), float(need.mean())


def transfer_detail(fill: np.ndarray, original: np.ndarray, mask01: np.ndarray, scale: float) -> np.ndarray:
    """Put back the fine texture a scaled-up fill lacks, copied from clean areas nearby.

    The photo's detail layer (photo − blur) is zero-mean, so copying it changes
    texture, never brightness or colour. Patches come only from places fully
    outside the brush (the thing being removed is never copied back in) and
    overlap by half with a raised-cosine window, normalised so the texture keeps
    the photo's own strength.
    """
    sigma = DETAIL_SIGMA_K / max(scale, 1e-3)
    src = original.astype(np.float32)
    detail = src - cv2.GaussianBlur(src, (0, 0), sigma)
    # Soft-limit outliers: a stray bright speck copied 30 times is what gives a fill away
    luma = detail.mean(axis=2)
    typical = float(np.std(luma[mask01 == 0])) or 1.0
    lim = DETAIL_CLIP * typical
    detail = lim * np.tanh(detail / lim)
    h, w = mask01.shape
    P = int(np.clip(16 * sigma, DETAIL_PATCH_MIN, DETAIL_PATCH_MAX)) // 2 * 2
    if h < 2 * P or w < 2 * P:
        return fill
    clean = (mask01 == 0).astype(np.uint8)
    # A source corner is usable when its whole P×P patch is clean and inside the crop
    usable = cv2.erode(clean, np.ones((P, P), np.uint8), anchor=(0, 0), borderType=cv2.BORDER_CONSTANT, borderValue=0)
    usable[h - P + 1:, :] = 0
    usable[:, w - P + 1:] = 0
    sy, sx = np.nonzero(usable)
    if len(sy) < DETAIL_MIN_SOURCES:
        return fill
    # Keep the plainest sources: patch texture energy at or below the chosen percentile
    energy = cv2.boxFilter(luma * luma, -1, (P, P), anchor=(0, 0), normalize=True, borderType=cv2.BORDER_REPLICATE)[sy, sx]
    plain = energy <= np.percentile(energy, DETAIL_SOURCE_PCTL)
    if plain.sum() >= DETAIL_MIN_SOURCES:
        sy, sx = sy[plain], sx[plain]

    ys, xs = np.nonzero(mask01)
    half = P // 2
    win1 = np.sin(np.linspace(0, np.pi, P, endpoint=False) + np.pi / (2 * P)) ** 2
    win = np.outer(win1, win1).astype(np.float32)
    acc = np.zeros((h, w, 3), np.float32)
    wsq = np.zeros((h, w), np.float32)
    rng = np.random.default_rng(11)   # same input → same output
    for ty in range(max(0, ys.min() - half), min(h, ys.max() + half), half):
        ty = min(ty, h - P)
        for tx in range(max(0, xs.min() - half), min(w, xs.max() + half), half):
            tx = min(tx, w - P)
            if not mask01[ty:ty + P, tx:tx + P].any():
                continue
            k = rng.integers(len(sy))
            patch = detail[sy[k]:sy[k] + P, sx[k]:sx[k] + P]
            # Random quarter-turn and mirror: breaks up any repeating pattern
            patch = np.rot90(patch, int(rng.integers(4)))
            if rng.integers(2):
                patch = patch[:, ::-1]
            acc[ty:ty + P, tx:tx + P] += patch * win[..., None]
            wsq[ty:ty + P, tx:tx + P] += win * win
    covered = wsq > 1e-4
    out = fill.copy()
    out[covered] += acc[covered] / np.sqrt(wsq[covered])[:, None]
    return out


def erase(crop: np.ndarray, brush: np.ndarray, model: Model) -> tuple[np.ndarray, np.ndarray, EraseStats]:
    """crop: H×W×3 uint8 RGB. brush: H×W uint8, >127 = erase.
    Returns (RGB uint8, alpha uint8, stats)."""
    if crop.ndim != 3 or crop.shape[2] != 3 or crop.dtype != np.uint8:
        raise EraseError("Photo must be an RGB image.")
    if brush.shape != crop.shape[:2]:
        raise EraseError("The brushed area doesn't match the photo size.")
    h, w = brush.shape
    long_side = max(h, w)
    brush01 = (brush > 127).astype(np.uint8)
    if brush01.sum() == 0:
        raise EraseError("Brush over the area you want to remove first.")
    if brush01.mean() > MAX_BRUSH_FRACTION:
        raise EraseError("That covers most of the view. Erase works best on smaller areas: brush less, or zoom out.")

    g = grow_px(long_side)
    f = feather_px(long_side)
    grown = grow(brush01, g)
    alpha = soft_alpha(grown, f)

    # Fill each separate patch on its own, so a small stain far from a big one
    # is filled close up at full detail instead of inside one huge, scaled-down
    # crop. Patches whose context overlaps are filled together.
    work = crop.astype(np.float32)
    scales, grains, boxes = [], [], []
    for group, (x0, y0, x1, y1) in brush_groups(grown):
        sub = work[y0:y1, x0:x1]
        sub_mask = group[y0:y1, x0:x1]
        fill, scale = _fill(sub, sub_mask, model)
        if scale < 0.95:
            fill = transfer_detail(fill, crop[y0:y1, x0:x1], sub_mask, scale)
        fill, grain = match_grain(fill, crop[y0:y1, x0:x1], sub_mask, long_side)
        a = soft_alpha(group, f)[y0:y1, x0:x1, None]
        work[y0:y1, x0:x1] = sub * (1 - a) + fill * a
        scales.append(scale); grains.append(grain); boxes.append((x0, y0, x1, y1))

    result_u8 = np.clip(np.rint(work), 0, 255).astype(np.uint8)
    # Outside every soft edge, keep the original bytes exactly.
    keep = alpha == 0
    result_u8[keep] = crop[keep]
    alpha_u8 = np.clip(np.rint(alpha * 255), 0, 255).astype(np.uint8)
    union = (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))
    return result_u8, alpha_u8, EraseStats(g, f, tuple(int(v) for v in union), float(min(scales)),
                                           float(np.mean(grains)), len(boxes))


def brush_groups(grown01: np.ndarray) -> list[tuple[np.ndarray, tuple[int, int, int, int]]]:
    """Separate patches of the brush, each with its own context box. Patches whose
    boxes overlap are filled together; a group's box is the union of its members'
    boxes (never re-expanded from the combined size, which would balloon it)."""
    n, labels = cv2.connectedComponents(grown01, connectivity=8)
    groups = []
    for i in range(1, n):
        m = (labels == i).astype(np.uint8)
        groups.append([m, context_box(m)])

    def overlap(a, b):
        return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]

    merged = True
    while merged and len(groups) > 1:
        merged = False
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                if overlap(groups[i][1], groups[j][1]):
                    (mi, bi), (mj, bj) = groups[i], groups.pop(j)
                    groups[i] = [np.maximum(mi, mj), (min(bi[0], bj[0]), min(bi[1], bj[1]), max(bi[2], bj[2]), max(bi[3], bj[3]))]
                    merged = True
                    break
            if merged:
                break
    return [(m, b) for m, b in groups]


def _fill(sub: np.ndarray, sub_mask: np.ndarray, model: Model) -> tuple[np.ndarray, float]:
    """Run the model on one context crop (scaled to ≤ MAX_INFER_SIDE) and return the fill at native size."""
    sh, sw = sub_mask.shape
    scale = min(1.0, MAX_INFER_SIDE / max(sh, sw))
    if scale < 1.0:
        mw, mh = max(8, round(sw * scale)), max(8, round(sh * scale))
        small = cv2.resize(sub, (mw, mh), interpolation=cv2.INTER_AREA)
        # Any brushed pixel in a cell marks the cell (never shrink the brush)
        small_mask = (cv2.resize(sub_mask.astype(np.float32), (mw, mh), interpolation=cv2.INTER_AREA) > 0.01).astype(np.float32)
    else:
        small, small_mask = sub, sub_mask.astype(np.float32)
    out = model(np.clip(small, 0, 255).astype(np.float32) / 255.0, small_mask)
    if out.shape[:2] != small.shape[:2]:
        raise RuntimeError(f"model returned {out.shape[:2]}, expected {small.shape[:2]}")
    fill = np.clip(out * 255.0, 0, 255).astype(np.float32)
    if scale < 1.0:
        fill = cv2.resize(fill, (sw, sh), interpolation=cv2.INTER_CUBIC)
    return fill, float(scale)
