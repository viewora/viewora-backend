"""Light: brighten dark scenes and tone down glare, keeping the photo's real texture.

Local tone mapping, done the way a photographer's Shadows / Highlights sliders work:

1. Work in linear light, on log2 luminance ("stops").
2. Split the picture into a smooth *base* (how bright each region is) and the
   detail on top of it, with an edge-aware (guided) filter, so a bright door
   and the dark wall next to it are treated as separate regions with no halo.
3. Move only the base: lift dark regions, pull bright regions down, shift the
   overall exposure. Detail rides on top unchanged, so texture stays real.
4. The change is a per-pixel *gain* (multiply light). Colours keep their ratios,
   so nothing turns grey or changes hue.

The gain map is always computed at GAIN_SIDE px, both for the preview and for the
full-size photo, so what the owner sees in the preview is what gets saved.

Pure white (clipped) areas are left alone: there is nothing under them to bring
back, and pulling them down only makes flat grey. Erase rebuilds those instead.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, asdict

import cv2
import numpy as np

# ── Parameters (strong defaults; see README) ─────────────────────────────────
GAIN_SIDE = 4096            # gain map resolution (long side), preview and final alike
GUIDE_RADIUS_FRAC = 0.012   # base-layer smoothing radius, share of the long side (~50 px at 4096)
GUIDE_EPS = 0.04            # edge threshold in stops²: brightness steps above ~0.2 stop stay sharp
MAX_LIFT_STOPS = 2.0        # never brighten a region by more than 4×
MAX_DROP_STOPS = 1.6        # never darken a region by more than ~3×
SHADOW_ANCHOR = math.log2(0.16)   # Shadows acts on regions darker than this (linear ≈ sRGB 111)
SHADOW_RANGE = 3.0          # stops below the anchor over which it builds up
SHADOW_STRENGTH = 0.6       # Shadows = 1 compresses dark regions by up to 60 %
HIGHLIGHT_ANCHOR = math.log2(0.40)  # Highlights acts on regions brighter than this (linear ≈ sRGB 170)
HIGHLIGHT_RANGE = 2.5
HIGHLIGHT_STRENGTH = 0.7
CLIP_LEVEL = 250            # a channel at or above this is "pure white"
CLIP_PROTECT = 1.0          # clipped areas are spared the darkening completely
SHOULDER = 0.82             # brightened values roll off smoothly above this (linear) instead of clipping
CHROMA_DENOISE_SIGMA = 1.2  # px: colour noise smoothing where shadows were lifted
BAND_ROWS = 512             # full-size photos are processed in bands of rows (memory)

EXPOSURE_RANGE = (-1.0, 1.5)
AUTO_KEY = math.log2(0.20)  # target middle brightness (linear): a well-lit interior
AUTO_DEADBAND = 0.35        # stops: a photo this close to the target is left at exposure 0
AUTO_DARKEN_FROM = 1.2      # stops above the target before Auto darkens at all


class LightError(ValueError):
    """The request can't give a good result (shown to the person as is)."""


@dataclass
class LightParams:
    exposure: float = 0.0     # stops, EXPOSURE_RANGE
    shadows: float = 0.0      # 0..1
    highlights: float = 0.0   # 0..1

    def clamped(self) -> "LightParams":
        f = lambda v, lo, hi: float(min(hi, max(lo, v))) if math.isfinite(v) else 0.0
        return LightParams(round(f(self.exposure, *EXPOSURE_RANGE), 3),
                           round(f(self.shadows, 0, 1), 3), round(f(self.highlights, 0, 1), 3))

    def is_identity(self) -> bool:
        return self.exposure == 0 and self.shadows == 0 and self.highlights == 0

    def as_dict(self) -> dict:
        return asdict(self)


# ── sRGB <-> linear ──────────────────────────────────────────────────────────
def _srgb_to_linear(v: np.ndarray) -> np.ndarray:
    return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4)


_TO_LINEAR = _srgb_to_linear(np.arange(256, dtype=np.float64) / 255.0).astype(np.float32)
_ENC_N = 8192
_ENC_X = np.linspace(0, 1, _ENC_N)
_TO_SRGB = np.clip(np.where(_ENC_X <= 0.0031308, _ENC_X * 12.92, 1.055 * _ENC_X ** (1 / 2.4) - 0.055) * 255.0 + 0.5, 0, 255).astype(np.uint8)


def _encode(lin: np.ndarray) -> np.ndarray:
    idx = np.clip(lin * (_ENC_N - 1) + 0.5, 0, _ENC_N - 1).astype(np.int32)
    return _TO_SRGB[idx]


def _log_luma(rgb_u8: np.ndarray) -> np.ndarray:
    lin = _TO_LINEAR[rgb_u8]
    y = lin[..., 0] * 0.2126 + lin[..., 1] * 0.7152 + lin[..., 2] * 0.0722
    return np.log2(y + 1e-4).astype(np.float32)


# ── Gain map ─────────────────────────────────────────────────────────────────
def _guided_self(p: np.ndarray, r: int, eps: float, wrap: bool) -> np.ndarray:
    """Guided filter of p by itself (He et al.), with the left/right edges joined for 360° photos."""
    pad = r + 1
    border_x = cv2.BORDER_WRAP if wrap else cv2.BORDER_REFLECT
    q = cv2.copyMakeBorder(p, 0, 0, pad, pad, border_x)
    q = cv2.copyMakeBorder(q, pad, pad, 0, 0, cv2.BORDER_REFLECT)
    k = (2 * r + 1, 2 * r + 1)
    mean = cv2.boxFilter(q, -1, k, borderType=cv2.BORDER_REFLECT)
    var = cv2.boxFilter(q * q, -1, k, borderType=cv2.BORDER_REFLECT) - mean * mean
    a = var / (var + eps)
    b = mean - a * mean
    a = cv2.boxFilter(a, -1, k, borderType=cv2.BORDER_REFLECT)
    b = cv2.boxFilter(b, -1, k, borderType=cv2.BORDER_REFLECT)
    out = a * q + b
    return out[pad:-pad, pad:-pad]


def _area_weights(h: int, w: int, pano: bool) -> np.ndarray:
    """A 360° photo stretches the top and bottom rows: weight rows by the area they really cover."""
    if not pano:
        return np.ones((h, w), np.float32)
    lat = (0.5 - (np.arange(h) + 0.5) / h) * math.pi
    return np.repeat(np.cos(lat).astype(np.float32)[:, None], w, axis=1)


def _weighted_quantile(v: np.ndarray, w: np.ndarray, q: float) -> float:
    v, w = v.ravel(), w.ravel()
    order = np.argsort(v)
    cw = np.cumsum(w[order])
    return float(v[order][min(len(v) - 1, int(np.searchsorted(cw, q * cw[-1])))])


@dataclass
class GainMap:
    log_gain: np.ndarray      # stops, at gain resolution
    lift: np.ndarray          # stops of brightening (≥ 0), for colour-noise smoothing
    middle: float             # the scene's middle brightness (log2 linear)


def _small(rgb_u8: np.ndarray) -> np.ndarray:
    h, w = rgb_u8.shape[:2]
    s = min(1.0, GAIN_SIDE / max(h, w))
    if s >= 1.0:
        return rgb_u8
    return cv2.resize(rgb_u8, (max(1, round(w * s)), max(1, round(h * s))), interpolation=cv2.INTER_AREA)


def _base_and_stats(small: np.ndarray, pano: bool):
    L = _log_luma(small)
    h, w = L.shape
    r = max(2, round(GUIDE_RADIUS_FRAC * max(h, w)))
    base = _guided_self(L, r, GUIDE_EPS, wrap=pano)
    weights = _area_weights(h, w, pano)
    middle = _weighted_quantile(base[::4, ::4], weights[::4, ::4], 0.5)   # every 16th pixel is plenty
    return base, weights, middle


def gain_map(small: np.ndarray, p: LightParams, pano: bool) -> GainMap:
    base, _, middle = _base_and_stats(small, pano)
    new = base + p.exposure
    # Shadows: lift regions below the anchor, most for the darkest, tapering so blacks keep depth
    d = np.maximum(SHADOW_ANCHOR - new, 0)
    new = new + p.shadows * SHADOW_STRENGTH * SHADOW_RANGE * np.tanh(d / SHADOW_RANGE)
    # Highlights: pull down bright regions (glare, haze, bright windows)
    u = np.maximum(new - HIGHLIGHT_ANCHOR, 0)
    drop = p.highlights * HIGHLIGHT_STRENGTH * HIGHLIGHT_RANGE * np.tanh(u / HIGHLIGHT_RANGE)
    # Spare pure-white areas: darkening them only gives flat grey
    clipped = (small.max(axis=2) >= CLIP_LEVEL).astype(np.float32)
    k = max(3, round(GUIDE_RADIUS_FRAC * max(small.shape[:2]))) | 1
    clip_share = cv2.GaussianBlur(clipped, (k, k), 0, borderType=cv2.BORDER_REFLECT)
    new = new - drop * (1 - CLIP_PROTECT * np.clip(clip_share * 2.0, 0, 1))
    log_gain = np.clip(new - base, -MAX_DROP_STOPS, MAX_LIFT_STOPS).astype(np.float32)
    return GainMap(log_gain, np.maximum(log_gain, 0), middle)


def auto_params(small: np.ndarray, pano: bool) -> LightParams:
    """A balanced starting point from the scene's own brightness (area-weighted for 360° photos)."""
    base, weights, middle = _base_and_stats(small, pano)
    total = float(weights.sum())
    off = AUTO_KEY - middle   # > 0: too dark
    if off > AUTO_DEADBAND:
        exposure = float(np.clip(off, 0, EXPOSURE_RANGE[1]))
    elif off < -AUTO_DARKEN_FROM:
        exposure = float(np.clip((off + AUTO_DARKEN_FROM) * 0.6, -0.6, 0))
    else:
        exposure = 0.0
    m2 = middle + exposure
    dark_share = float(weights[base + exposure < m2 - 2.0].sum()) / total
    clipped = small.max(axis=2) >= CLIP_LEVEL
    bright = (base + exposure > m2 + 2.0) & ~clipped
    bright_share = float(weights[bright].sum()) / total
    shadows = float(np.clip(dark_share * 2.2, 0, 0.75))
    highlights = float(np.clip(bright_share * 3.0 + (0.15 if exposure > 0.3 else 0), 0, 0.75))
    return LightParams(exposure, shadows, highlights).clamped()


# ── Applying the gain ────────────────────────────────────────────────────────
def _resize_gain(g: np.ndarray, w: int, h: int, pano: bool) -> np.ndarray:
    if g.shape[1] == w and g.shape[0] == h:
        return g
    if pano:
        # Join left/right before scaling so the seam stays invisible
        gp = np.concatenate([g[:, -1:], g, g[:, :1]], axis=1)
        sx = w / g.shape[1]
        out = cv2.resize(gp, (round(gp.shape[1] * sx), h), interpolation=cv2.INTER_LINEAR)
        off = round(sx)
        return out[:, off:off + w]
    return cv2.resize(g, (w, h), interpolation=cv2.INTER_LINEAR)


def _apply_band(rgb_u8: np.ndarray, log_gain: np.ndarray, lift: np.ndarray) -> np.ndarray:
    lin = _TO_LINEAR[rgb_u8]
    gain = np.exp2(log_gain)[..., None]
    out = lin * gain
    # Smooth roll-off instead of hard clipping where things were brightened
    peak = out.max(axis=2, keepdims=True)
    over = peak > SHOULDER
    if over.any():
        rolled = SHOULDER + (1 - SHOULDER) * np.tanh((peak - SHOULDER) / (1 - SHOULDER))
        out = np.where(over, out * (rolled / np.maximum(peak, 1e-6)), out)
    res = _encode(out)
    # Lifting shadows also lifts colour noise: smooth colour (never brightness) where lifted
    if CHROMA_DENOISE_SIGMA > 0 and float(lift.max()) > 0.25:
        ycc = cv2.cvtColor(res, cv2.COLOR_RGB2YCrCb)
        soft = cv2.GaussianBlur(ycc, (0, 0), CHROMA_DENOISE_SIGMA)
        wgt = np.clip(lift / 1.5, 0, 1)[..., None]
        ycc[..., 1:] = np.rint(ycc[..., 1:] * (1 - wgt) + soft[..., 1:] * wgt).astype(np.uint8)
        res = cv2.cvtColor(ycc, cv2.COLOR_YCrCb2RGB)
    return res


def apply_light(rgb_u8: np.ndarray, p: LightParams, pano: bool, mask: np.ndarray | None = None,
                gm: GainMap | None = None) -> np.ndarray:
    """Apply the light settings to a full photo (360° when pano), in bands of rows.

    mask (0-255, same size), when given, limits the change: the gain fades with it.
    """
    if rgb_u8.ndim != 3 or rgb_u8.shape[2] != 3 or rgb_u8.dtype != np.uint8:
        raise LightError("Expected an RGB photo.")
    p = p.clamped()
    if p.is_identity():
        return rgb_u8.copy()
    h, w = rgb_u8.shape[:2]
    gm = gm or gain_map(_small(rgb_u8), p, pano)
    out = np.empty_like(rgb_u8)
    pad = 8   # rows of overlap so colour smoothing has no band seams
    for y0 in range(0, h, BAND_ROWS):
        y1 = min(h, y0 + BAND_ROWS)
        a0, a1 = max(0, y0 - pad), min(h, y1 + pad)
        # Gain rows for this band, sampled from the full-height map
        g_full_rows = _rows_of(gm.log_gain, a0, a1, h, w, pano)
        l_full_rows = _rows_of(gm.lift, a0, a1, h, w, pano)
        if mask is not None:
            m = mask[a0:a1].astype(np.float32) / 255.0
            g_full_rows = g_full_rows * m
            l_full_rows = l_full_rows * m
        band = _apply_band(rgb_u8[a0:a1], g_full_rows, l_full_rows)
        out[y0:y1] = band[y0 - a0:y0 - a0 + (y1 - y0)]
        if mask is not None:   # outside the mask: the original bytes, exactly
            keep = mask[y0:y1] == 0
            out[y0:y1][keep] = rgb_u8[y0:y1][keep]
    return out


def _rows_of(g: np.ndarray, a0: int, a1: int, h: int, w: int, pano: bool) -> np.ndarray:
    """Rows a0..a1 of the gain map scaled to h×w, without scaling the whole map at once."""
    gh = g.shape[0]
    if gh == h and g.shape[1] == w:
        return g[a0:a1]
    # Source rows needed (with a margin for interpolation)
    sy = gh / h
    s0 = max(0, int(math.floor((a0 + 0.5) * sy - 0.5)) - 1)
    s1 = min(gh, int(math.ceil((a1 + 0.5) * sy - 0.5)) + 2)
    part = g[s0:s1]
    # Map output rows to positions in `part` (same convention as cv2 INTER_LINEAR)
    ys = (np.arange(a0, a1) + 0.5) * sy - 0.5 - s0
    ys = np.clip(ys, 0, part.shape[0] - 1)
    i0 = np.floor(ys).astype(np.int32)
    i1 = np.minimum(i0 + 1, part.shape[0] - 1)
    t = (ys - i0).astype(np.float32)[:, None]
    rows = part[i0] * (1 - t) + part[i1] * t
    return _resize_gain(rows.astype(np.float32), w, a1 - a0, pano) if rows.shape[1] != w else rows


def light(rgb_u8: np.ndarray, p: LightParams | None, pano: bool, out_side: int | None = None,
          mask: np.ndarray | None = None) -> tuple[np.ndarray, LightParams]:
    """Entry point. p=None means Auto. out_side shrinks the result (previews)."""
    small = _small(rgb_u8)
    params = (p or auto_params(small, pano)).clamped()
    src = rgb_u8
    if out_side and max(src.shape[:2]) > out_side:
        s = out_side / max(src.shape[:2])
        src = cv2.resize(src, (round(src.shape[1] * s), round(src.shape[0] * s)), interpolation=cv2.INTER_AREA)
        if mask is not None:
            mask = cv2.resize(mask, (src.shape[1], src.shape[0]), interpolation=cv2.INTER_LINEAR)
    if params.is_identity():
        return src.copy(), params
    gm = gain_map(small, params, pano)
    return apply_light(src, params, pano, mask=mask, gm=gm), params
