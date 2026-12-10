"""Build step: download the models once, verify them, and prove they load and run.

- big-lama (Erase, Apache 2.0)
- YuNet face detector (Blur faces, MIT, 230 KB)

Fails the Docker build on any mismatch, so a bad or swapped file never ships.
"""
from __future__ import annotations

import hashlib
import os
import sys
import urllib.request

URL = "https://github.com/Sanster/models/releases/download/add_big_lama/big-lama.pt"
MD5 = "e3aa4aaa15225a33ec84f9f4bc47e500"   # same hash IOPaint pins for this file
SHA256 = "344c77bbcb158f17dd143070d1e789f38a66c04202311ae3a258ef66667a9ea9"
PATH = os.environ.get("LAMA_MODEL_PATH", "/models/big-lama.pt")

FACE_URL = "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx"
FACE_SHA256 = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"
FACE_PATH = os.environ.get("FACE_MODEL_PATH", "/models/face_detection_yunet_2023mar.onnx")


def digest(path: str, algo: str) -> str:
    h = hashlib.new(algo)
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    os.makedirs(os.path.dirname(PATH), exist_ok=True)
    if not os.path.exists(PATH):
        print("downloading big-lama…", flush=True)
        urllib.request.urlretrieve(URL, PATH)
    for algo, want in (("md5", MD5), ("sha256", SHA256)):
        got = digest(PATH, algo)
        if got != want:
            os.remove(PATH)
            sys.exit(f"big-lama.pt {algo} mismatch: {got} != {want}")

    import numpy as np
    from model import Lama
    out = Lama(PATH)(np.full((64, 64, 3), 0.5, np.float32), np.pad(np.ones((16, 16), np.float32), 24))
    assert out.shape == (64, 64, 3) and np.isfinite(out).all(), "model smoke test failed"
    print("big-lama ok", flush=True)

    if not os.path.exists(FACE_PATH):
        print("downloading YuNet…", flush=True)
        urllib.request.urlretrieve(FACE_URL, FACE_PATH)
    got = digest(FACE_PATH, "sha256")
    if got != FACE_SHA256:
        os.remove(FACE_PATH)
        sys.exit(f"YuNet sha256 mismatch: {got} != {FACE_SHA256}")
    import cv2
    det = cv2.FaceDetectorYN.create(FACE_PATH, "", (64, 64), 0.55, 0.3, 5000)
    det.detect(np.zeros((64, 64, 3), np.uint8))
    print("YuNet ok", flush=True)


if __name__ == "__main__":
    main()
