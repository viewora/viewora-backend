"""Blur faces: find faces in a 360° photo (YuNet, MIT) and blur them for good.

Finding
  YuNet is a small (230 KB) CPU face detector built into OpenCV. A 360° photo is
  scanned at full resolution in overlapping tiles, so a face 15 m away still gets
  found, and again at half and quarter size for faces close to the camera.
  The photo is stretched sideways away from the horizon (1 / cos latitude), so the
  bands above and below the horizon are squeezed back before scanning; faces then
  look normal to the detector. Tiles wrap around the left/right seam. Overlapping
  finds are merged.

Blurring
  Each face (grown to cover hair, ears and chin) is shrunk to about 7 px across and
  scaled back up, then softened. The detail is gone, not hidden: no sharpening can
  bring it back. The edge is an ellipse with a soft fade, so it reads as a blur,
  not a pasted box.
"""
from __future__ import annotations

import math
import os
from dataclasses import dataclass

import cv2
import numpy as np

MODEL_PATH = os.environ.get("FACE_MODEL_PATH", "/models/face_detection_yunet_2023mar.onnx")

# ── Finding ──────────────────────────────────────────────────────────────────
SCORE_MIN = 0.55          # lower than YuNet's 0.9 default: for privacy, a miss is worse than a false find (the owner can untick)
NMS_IOU = 0.3
TILE = 1280               # px per tile side at each scale
OVERLAP = 224             # px; faces bigger than this at full size are found at a smaller scale
SCALES = (1.0, 0.5, 0.25)
# Latitude bands (degrees, top, bottom) scanned separately, each squeezed by cos(its middle)
BANDS = ((68.0, 22.0), (27.0, -27.0), (-22.0, -62.0))
# Distant people stand near the horizon: that strip is also scanned at 2× so a
# face ~12 px wide (someone ~25 m away in a 70 MP photo) is still found.
HORIZON_ZOOM = ((12.0, -12.0), 2.0)
MIN_FACE_PX = 8           # smaller finds at full size are noise
MAX_FACES = 300

# ── Blurring ─────────────────────────────────────────────────────────────────
GROW_W, GROW_H, LIFT = 1.35, 1.5, 0.06   # cover ears and hair; centre a little higher than the box
PIXELS_ACROSS = 7         # the face is reduced to about this many pixels across
FEATHER = 0.18            # soft edge, share of the face size
MAX_BOXES = 300


class FaceError(ValueError):
    """Bad request (shown to the person as is)."""


@dataclass
class Box:
    """A face, in full-photo pixels. x may run past the right edge of a 360° photo (it wraps)."""
    x: float
    y: float
    w: float
    h: float
    score: float = 1.0

    def as_frac(self, W: int, H: int) -> dict:
        return {"u": round((self.x % W) / W, 6), "v": round(self.y / H, 6),
                "w": round(self.w / W, 6), "h": round(self.h / H, 6), "score": round(self.score, 3)}


def _detector(size: tuple[int, int]):
    if not os.path.exists(MODEL_PATH):
        raise RuntimeError(f"face model missing at {MODEL_PATH}")
    return cv2.FaceDetectorYN.create(MODEL_PATH, "", size, SCORE_MIN, NMS_IOU, 5000)


def _scan(bgr: np.ndarray, det, wrap: bool) -> list[tuple[float, float, float, float, float]]:
    """Faces in one image, tiled; with wrap the right edge continues into the left."""
    h, w = bgr.shape[:2]
    if wrap and w > TILE:
        bgr = np.concatenate([bgr, bgr[:, :OVERLAP]], axis=1)
    H2, W2 = bgr.shape[:2]
    step = TILE - OVERLAP
    xs = list(range(0, max(1, W2 - OVERLAP), step)) if W2 > TILE else [0]
    ys = list(range(0, max(1, H2 - OVERLAP), step)) if H2 > TILE else [0]
    found = []
    for ty in ys:
        for tx in xs:
            tile = bgr[ty:ty + TILE, tx:tx + TILE]
            if tile.shape[0] < 16 or tile.shape[1] < 16:
                continue
            det.setInputSize((tile.shape[1], tile.shape[0]))
            _, faces = det.detect(np.ascontiguousarray(tile))
            if faces is None:
                continue
            for f in faces:
                found.append((float(f[0]) + tx, float(f[1]) + ty, float(f[2]), float(f[3]), float(f[-1])))
    return found


def _overlap(a: Box, b: Box, W: int | None) -> float:
    """Overlap area of two boxes, the shortest way round the seam on a 360° photo."""
    bx = b.x
    if W:
        bx = a.x + ((b.x - a.x + W / 2) % W - W / 2)
    ix = max(0.0, min(a.x + a.w, bx + b.w) - max(a.x, bx))
    iy = max(0.0, min(a.y + a.h, b.y + b.h) - max(a.y, b.y))
    return ix * iy


def merge(boxes: list[Box], W: int | None) -> list[Box]:
    """Keep the best of overlapping finds. A box mostly inside another counts as the same face."""
    out: list[Box] = []
    for b in sorted(boxes, key=lambda b: -b.score):
        dup = False
        for k in out:
            inter = _overlap(k, b, W)
            if not inter:
                continue
            ak, ab = k.w * k.h, b.w * b.h
            if inter / (ak + ab - inter) > NMS_IOU or inter > 0.6 * min(ak, ab):
                dup = True
                break
        if not dup:
            out.append(b)
    return out


def find_faces(rgb: np.ndarray, pano: bool) -> list[Box]:
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    H, W = bgr.shape[:2]
    det = _detector((TILE, TILE))
    raw: list[Box] = []
    bands = [(t, b, SCALES) for t, b in BANDS] if pano else [(90.0, -90.0, SCALES)]
    if pano:
        bands.append((*HORIZON_ZOOM[0], (HORIZON_ZOOM[1],)))
    for top, bottom, scales in bands:
        y0 = int(round(H * (0.5 - top / 180))) if pano else 0
        y1 = int(round(H * (0.5 - bottom / 180))) if pano else H
        band = bgr[max(0, y0):min(H, y1)]
        if band.shape[0] < 16:
            continue
        squeeze = math.cos(math.radians((top + bottom) / 2)) if pano else 1.0
        for s in scales:
            sx, sy = s * squeeze, s
            bw, bh = max(16, round(band.shape[1] * sx)), max(16, round(band.shape[0] * sy))
            if s < 1 and max(bw, bh) < 320:
                continue
            interp = cv2.INTER_CUBIC if s > 1 else cv2.INTER_AREA
            img = band if (bw, bh) == (band.shape[1], band.shape[0]) else cv2.resize(band, (bw, bh), interpolation=interp)
            for fx, fy, fw, fh, score in _scan(img, det, wrap=pano):
                b = Box(fx / sx, fy / sy + max(0, y0), fw / sx, fh / sy, score)
                if min(b.w, b.h) >= MIN_FACE_PX:
                    raw.append(b)
    faces = merge(raw, W if pano else None)
    for b in faces:
        if pano:
            b.x %= W
    return sorted(faces, key=lambda b: (b.y, b.x))[:MAX_FACES]


# ── Blurring ─────────────────────────────────────────────────────────────────
def blur_boxes(rgb: np.ndarray, boxes: list[Box], pano: bool) -> np.ndarray:
    if len(boxes) > MAX_BOXES:
        raise FaceError(f"At most {MAX_BOXES} areas per photo.")
    H, W = rgb.shape[:2]
    out = rgb.copy()
    for b in boxes:
        if not (b.w >= 2 and b.h >= 2 and b.w <= W * 0.5 and b.h <= H * 0.5 and 0 <= b.y <= H):
            raise FaceError("One of the areas is outside the photo or too big.")
        cx, cy = b.x + b.w / 2, b.y + b.h / 2 - LIFT * b.h
        rw, rh = b.w * GROW_W / 2, b.h * GROW_H / 2            # ellipse radii
        f = FEATHER * min(rw, rh) * 2
        x0, x1 = int(math.floor(cx - rw - f)), int(math.ceil(cx + rw + f))
        y0, y1 = max(0, int(math.floor(cy - rh - f))), min(H, int(math.ceil(cy + rh + f)))
        if y1 - y0 < 2 or x1 - x0 < 2:
            continue
        span = np.arange(x0, x1)            # unwrapped columns (same space as cx)
        if not pano:
            span = span[(span >= 0) & (span < W)]
            if len(span) < 2:
                continue
        cols = span % W
        region = out[y0:y1][:, cols].astype(np.float32)
        rh_px, rw_px = region.shape[:2]
        # Reduce to ~7 px across, back up, soften: the detail is removed, not covered
        across = max(2, PIXELS_ACROSS)
        sw = max(2, round(across * rw_px / max(1.0, 2 * rw)))
        sh = max(2, round(across * rh_px / max(1.0, 2 * rw)))
        small = cv2.resize(region, (sw, sh), interpolation=cv2.INTER_AREA)
        blocky = cv2.resize(small, (rw_px, rh_px), interpolation=cv2.INTER_LINEAR)
        sigma = max(1.0, 0.5 * rw_px / sw)
        soft = cv2.GaussianBlur(blocky, (0, 0), sigma)
        # Soft-edged ellipse
        dx = (span[None, :].astype(np.float32) + 0.5 - cx) / rw
        dy = (np.arange(y0, y1, dtype=np.float32)[:, None] + 0.5 - cy) / rh
        r = np.sqrt(dx * dx + dy * dy)
        edge = f / max(rw, rh)
        m = np.clip((1 + edge - r) / max(edge, 1e-3), 0, 1)
        m = (m * m * (3 - 2 * m))[..., None]
        mixed = region * (1 - m) + soft * m
        out[y0:y1, cols] = np.clip(np.rint(mixed), 0, 255).astype(np.uint8)
    return out


def boxes_from_fracs(items: list, W: int, H: int) -> list[Box]:
    if not isinstance(items, list):
        raise FaceError("boxes must be a list.")
    if len(items) > MAX_BOXES:
        raise FaceError(f"At most {MAX_BOXES} areas per photo.")
    out = []
    for it in items:
        try:
            u, v, w, h = (float(it[k]) for k in ("u", "v", "w", "h"))
        except Exception:
            raise FaceError("Each area needs u, v, w and h.")
        if not all(math.isfinite(t) for t in (u, v, w, h)) or not (0 <= u <= 1 and 0 <= v <= 1 and 0 < w <= 0.5 and 0 < h <= 0.5):
            raise FaceError("An area is outside the photo or too big.")
        out.append(Box(u * W, v * H, w * W, h * H))
    return out
