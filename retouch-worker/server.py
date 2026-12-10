"""The sleeping retouch service (Railway, App Sleeping on).

- POST /erase : fill a brushed area of a flat crop. Called only by the API, over
                Railway's private network, with `Authorization: Bearer $RETOUCH_SECRET`.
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

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("retouch")

MAX_BODY = 48 * 1024 * 1024      # base64 of a 3072² JPEG plus mask is ~6 MB; leave room
MAX_SIDE = 4096                  # the API never sends a crop bigger than this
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

    def do_POST(self):
        if self.path != "/erase":
            return self._send(404, {"error": "not found"})
        secret = _secret()
        if not secret:   # fail closed: never run unauthenticated
            return self._send(503, {"error": "RETOUCH_SECRET is not set on the retouch service"})
        given = self.headers.get("Authorization", "")
        if not hmac.compare_digest(given.encode(), f"Bearer {secret}".encode()):
            return self._send(401, {"error": "unauthorised"})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            return self._send(413, {"error": "request too large"})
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
