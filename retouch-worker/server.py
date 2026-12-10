"""The sleeping retouch service (Railway, App Sleeping on).

- POST /erase : fill a brushed area of a flat crop. Called only by the API, over
                Railway's private network, with `Authorization: Bearer $RETOUCH_SECRET`.
- POST /light : brighten / tone down a photo (no model). Body: the JPEG bytes.
                Header X-Light: {"exposure","shadows","highlights"} or {"auto": true},
                plus "pano" (360° photo) and optional "out_side" (shrink, for previews).
                Response: JPEG bytes; header X-Light-Result: {"params": {...}, "ms": n}.
- POST /faces : find faces. Body: the JPEG bytes; header X-Faces: {"pano": bool}.
                Response (JSON): {"faces": [{"u","v","w","h","score"}], "width", "height", "ms"}
                (u, v = top-left as a share of the photo's width / height).
- POST /blur  : blur areas. Body: the JPEG bytes; header X-Blur: {"pano", "boxes": [{"u","v","w","h"}],
                optional "out_side"}. Response: JPEG bytes; header X-Blur-Result: {"ms", "width", "height"}.
- GET  /health: for Railway's health check and the API's wake-up loop.

Request  (JSON): {"image": <base64 JPEG/PNG>, "mask": <base64 PNG, white = erase>}
Response (JSON): {"image": <base64 JPEG q95>, "alpha": <base64 PNG>, "stats": {...}, "ms": n}

Nothing is stored here: the API keeps every file in R2. When no request has
arrived for a while Railway puts the service to sleep, and the next request
wakes it (the first one may fail while it boots; the API retries).
"""
from __future__ import annotations

import base64
import hmac
import json
import logging
import os
import signal
import time
from http.server import BaseHTTPRequestHandler

import cv2
import numpy as np

from dualstack import DualStackServer
from retouch import EraseError, erase
from light import LightError, LightParams, light
from faces import FaceError, blur_boxes, boxes_from_fracs, find_faces

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("retouch")

MAX_BODY = 48 * 1024 * 1024      # base64 of a 3072² JPEG plus mask is ~6 MB; leave room
MAX_SIDE = 4096                  # the API never sends a crop bigger than this
MAX_LIGHT_BODY = 120 * 1024 * 1024   # a full 360° photo (JPEG, ~10-40 MB)
MAX_LIGHT_PIXELS = 160_000_000        # 16k × 8k + margin; ~0.5 GB decoded
MAX_LIGHT_SIDE = 16_384
_model = None                    # set in main(); tests inject a fake


def _secret() -> str:
    return os.environ.get("RETOUCH_SECRET", "").strip()


def _decode(b64: str, flags: int) -> np.ndarray:
    try:
        raw = base64.b64decode(b64, validate=True)
    except Exception:
        raise EraseError("Image data is not valid base64.")
    img = cv2.imdecode(np.frombuffer(raw, np.uint8), flags)
    if img is None:
        raise EraseError("Image could not be read.")
    return img


def run_erase(body: dict) -> dict:
    if not isinstance(body.get("image"), str) or not isinstance(body.get("mask"), str):
        raise EraseError("Send both 'image' and 'mask'.")
    bgr = _decode(body["image"], cv2.IMREAD_COLOR)
    mask = _decode(body["mask"], cv2.IMREAD_GRAYSCALE)
    if max(bgr.shape[:2]) > MAX_SIDE:
        raise EraseError(f"Crop is larger than {MAX_SIDE} px.")
    t0 = time.perf_counter()
    rgb, alpha, stats = erase(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB), mask, _model)
    ms = int((time.perf_counter() - t0) * 1000)
    ok1, jpg = cv2.imencode(".jpg", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR),
                            [cv2.IMWRITE_JPEG_QUALITY, 95, cv2.IMWRITE_JPEG_OPTIMIZE, 1])
    ok2, png = cv2.imencode(".png", alpha, [cv2.IMWRITE_PNG_COMPRESSION, 6])
    if not (ok1 and ok2):
        raise RuntimeError("encoding failed")
    log.info("erase %dx%d scale=%.2f grain=%.2f in %d ms", bgr.shape[1], bgr.shape[0], stats.scale, stats.grain_added, ms)
    return {
        "image": base64.b64encode(jpg.tobytes()).decode(),
        "alpha": base64.b64encode(png.tobytes()).decode(),
        "stats": {"grown_px": stats.grown_px, "feather_px": stats.feather_px, "scale": round(stats.scale, 3),
                  "grain": round(stats.grain_added, 2), "patches": stats.patches, "box": list(stats.crop_box)},
        "ms": ms,
    }


def _opts(header: str, name: str) -> dict:
    try:
        opts = json.loads(header or "{}")
        assert isinstance(opts, dict)
        return opts
    except Exception:
        raise LightError(f"{name} must be a JSON object.")


def _decode_photo(raw: bytes) -> np.ndarray:
    """RGB photo, refusing anything too large before it is decoded in full."""
    head = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_REDUCED_COLOR_8)
    if head is None:
        raise LightError("Image could not be read.")
    if head.shape[0] * 8 * head.shape[1] * 8 > MAX_LIGHT_PIXELS * 1.05 or max(head.shape[:2]) * 8 > MAX_LIGHT_SIDE + 8:
        raise LightError("Photo is too large.")
    bgr = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    if bgr is None:
        raise LightError("Image could not be read.")
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def _jpeg(rgb: np.ndarray, quality: int) -> bytes:
    ok, jpg = cv2.imencode(".jpg", cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR),
                           [cv2.IMWRITE_JPEG_QUALITY, quality, cv2.IMWRITE_JPEG_OPTIMIZE, 1])
    if not ok:
        raise RuntimeError("encoding failed")
    return jpg.tobytes()


def run_faces(raw: bytes, header: str) -> dict:
    opts = _opts(header, "X-Faces")
    rgb = _decode_photo(raw)
    t0 = time.perf_counter()
    found = find_faces(rgb, pano=bool(opts.get("pano")))
    ms = int((time.perf_counter() - t0) * 1000)
    H, W = rgb.shape[:2]
    log.info("faces %dx%d: %d in %d ms", W, H, len(found), ms)
    return {"faces": [b.as_frac(W, H) for b in found], "width": W, "height": H, "ms": ms}


def run_blur(raw: bytes, header: str) -> tuple[bytes, dict]:
    opts = _opts(header, "X-Blur")
    out_side = opts.get("out_side")
    if out_side is not None and (not isinstance(out_side, int) or not 256 <= out_side <= MAX_LIGHT_SIDE):
        raise FaceError("out_side must be a whole number of pixels between 256 and 16384.")
    rgb = _decode_photo(raw)
    H, W = rgb.shape[:2]
    boxes = boxes_from_fracs(opts.get("boxes", []), W, H)
    t0 = time.perf_counter()
    out = blur_boxes(rgb, boxes, pano=bool(opts.get("pano")))
    if out_side and max(out.shape[:2]) > out_side:
        s = out_side / max(out.shape[:2])
        out = cv2.resize(out, (round(out.shape[1] * s), round(out.shape[0] * s)), interpolation=cv2.INTER_AREA)
    data = _jpeg(out, 95 if out_side is None else 88)
    ms = int((time.perf_counter() - t0) * 1000)
    log.info("blur %dx%d: %d areas in %d ms", W, H, len(boxes), ms)
    return data, {"ms": ms, "width": int(out.shape[1]), "height": int(out.shape[0])}


def run_light(raw: bytes, header: str) -> tuple[bytes, dict]:
    opts = _opts(header, "X-Light")
    params = None
    if not opts.get("auto"):
        try:
            params = LightParams(float(opts.get("exposure", 0)), float(opts.get("shadows", 0)),
                                 float(opts.get("highlights", 0)))
        except (TypeError, ValueError):
            raise LightError("Light settings must be numbers.")
    out_side = opts.get("out_side")
    if out_side is not None and (not isinstance(out_side, int) or not 256 <= out_side <= MAX_LIGHT_SIDE):
        raise LightError("out_side must be a whole number of pixels between 256 and 16384.")
    quality = 95 if out_side is None else 88
    rgb = _decode_photo(raw)
    t0 = time.perf_counter()
    out, used = light(rgb, params, pano=bool(opts.get("pano")), out_side=out_side)
    data = _jpeg(out, quality)
    ms = int((time.perf_counter() - t0) * 1000)
    log.info("light %dx%d -> %dx%d %s in %d ms", rgb.shape[1], rgb.shape[0], out.shape[1], out.shape[0], used.as_dict(), ms)
    return data, {"params": used.as_dict(), "ms": ms, "width": int(out.shape[1]), "height": int(out.shape[0])}


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, body: dict):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {"ok": True, "model": _model is not None})
        self._send(404, {"error": "not found"})

    def _send_bytes(self, data: bytes, result: dict, header: str = "X-Light-Result"):
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg")
        self.send_header("Content-Length", str(len(data)))
        self.send_header(header, json.dumps(result))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path not in ("/erase", "/light", "/faces", "/blur"):
            return self._send(404, {"error": "not found"})
        secret = _secret()
        if not secret:   # fail closed: never run unauthenticated
            return self._send(503, {"error": "RETOUCH_SECRET is not set on the retouch service"})
        given = self.headers.get("Authorization", "")
        if not hmac.compare_digest(given.encode(), f"Bearer {secret}".encode()):
            return self._send(401, {"error": "unauthorised"})
        length = int(self.headers.get("Content-Length") or 0)
        limit = MAX_BODY if self.path == "/erase" else MAX_LIGHT_BODY
        if length <= 0 or length > limit:
            return self._send(413, {"error": "request too large"})
        if self.path != "/erase":
            name = self.path[1:]
            try:
                raw = self.rfile.read(length)
                if self.path == "/light":
                    return self._send_bytes(*run_light(raw, self.headers.get("X-Light", "")))
                if self.path == "/blur":
                    return self._send_bytes(*run_blur(raw, self.headers.get("X-Blur", "")), header="X-Blur-Result")
                return self._send(200, run_faces(raw, self.headers.get("X-Faces", "")))
            except (LightError, FaceError) as e:
                return self._send(422, {"error": str(e)})
            except Exception:
                log.exception("%s failed", name)
                return self._send(500, {"error": f"{name} failed"})
        try:
            body = json.loads(self.rfile.read(length))
            return self._send(200, run_erase(body))
        except EraseError as e:
            return self._send(422, {"error": str(e)})
        except json.JSONDecodeError:
            return self._send(400, {"error": "body must be JSON"})
        except Exception:
            log.exception("erase failed")
            return self._send(500, {"error": "erase failed"})

    def log_message(self, fmt, *args):
        if self.path != "/health":
            log.info("%s %s", self.command, self.path)


def main():
    global _model
    from model import Lama
    port = int(os.environ.get("PORT", "8080"))
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))   # nothing to save: requests are stateless
    if not _secret():
        log.error("RETOUCH_SECRET is not set: /erase will refuse every request")
    t0 = time.perf_counter()
    _model = Lama()
    log.info("model loaded in %.1f s", time.perf_counter() - t0)
    server = DualStackServer(("::", port), Handler)
    log.info("retouch worker listening on %d", port)
    server.serve_forever()


if __name__ == "__main__":
    main()
