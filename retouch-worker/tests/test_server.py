"""HTTP contract with a fake model: python -m unittest discover tests"""
from __future__ import annotations

import base64
import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.request

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server  # noqa: E402
from dualstack import DualStackServer  # noqa: E402


def fake_model(img, mask):
    out = img.copy()
    out[mask > 0.5] = 0.5
    return out


def b64(ext, arr):
    return base64.b64encode(cv2.imencode(ext, arr)[1].tobytes()).decode()


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server._model = fake_model
        cls.httpd = DualStackServer(("::", 0), server.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()

    def post(self, body, token="s3cret"):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/erase", data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def setUp(self):
        os.environ["RETOUCH_SECRET"] = "s3cret"
        img = np.full((256, 256, 3), 200, np.uint8)
        mask = np.zeros((256, 256), np.uint8)
        cv2.circle(mask, (128, 128), 30, 255, -1)
        self.body = {"image": b64(".jpg", img), "mask": b64(".png", mask)}

    def light(self, img_bytes, opts, token="s3cret"):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/light", data=img_bytes, method="POST",
                                     headers={"Content-Type": "image/jpeg", "Authorization": f"Bearer {token}",
                                              "X-Light": json.dumps(opts)})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read(), json.loads(r.headers["X-Light-Result"])
        except urllib.error.HTTPError as e:
            return e.code, None, json.loads(e.read())

    def test_light_returns_a_brighter_jpeg_and_the_settings_used(self):
        img = np.full((512, 1024, 3), 40, np.uint8)
        code, data, res = self.light(cv2.imencode(".jpg", img)[1].tobytes(), {"exposure": 1, "pano": True})
        self.assertEqual(code, 200)
        out = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        self.assertEqual(out.shape, img.shape)
        self.assertGreater(out.mean(), img.mean() + 10)
        self.assertEqual(res["params"]["exposure"], 1.0)

    def test_light_auto_and_preview_size(self):
        img = np.full((512, 1024, 3), 30, np.uint8)
        code, data, res = self.light(cv2.imencode(".jpg", img)[1].tobytes(), {"auto": True, "pano": True, "out_side": 512})
        self.assertEqual(code, 200)
        self.assertEqual((res["width"], res["height"]), (512, 256))
        self.assertGreater(res["params"]["exposure"], 0)

    def test_light_needs_the_secret_and_valid_input(self):
        jpg = cv2.imencode(".jpg", np.zeros((64, 64, 3), np.uint8))[1].tobytes()
        self.assertEqual(self.light(jpg, {}, token="nope")[0], 401)
        self.assertEqual(self.light(b"not an image", {})[0], 422)
        self.assertEqual(self.light(jpg, {"exposure": "lots"})[0], 422)
        self.assertEqual(self.light(jpg, {"out_side": 10})[0], 422)

    def binary(self, path, img_bytes, header_name, opts, token="s3cret"):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=img_bytes, method="POST",
                                     headers={"Content-Type": "image/jpeg", "Authorization": f"Bearer {token}",
                                              header_name: json.dumps(opts)})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read(), dict(r.headers)
        except urllib.error.HTTPError as e:
            return e.code, e.read(), {}

    def test_faces_finds_and_reports_shares_of_the_photo(self):
        import faces as F
        orig = F._detector

        class One:
            def setInputSize(self, s): self.s = s
            def detect(self, img):
                return 1, (np.array([[10, 20, 30, 40] + [0] * 10 + [0.9]], np.float32) if self.s == (img.shape[1], img.shape[0]) and img.shape[1] == 1024 else None)
        F._detector = lambda size: One()
        try:
            img = np.full((512, 1024, 3), 90, np.uint8)
            code, body, _ = self.binary("/faces", cv2.imencode(".jpg", img)[1].tobytes(), "X-Faces", {"pano": False})
            self.assertEqual(code, 200)
            res = json.loads(body)
            self.assertEqual((res["width"], res["height"]), (1024, 512))
            self.assertEqual(len(res["faces"]), 1)
            f = res["faces"][0]
            self.assertAlmostEqual(f["u"], 10 / 1024, places=4); self.assertAlmostEqual(f["h"], 40 / 512, places=4)
        finally:
            F._detector = orig

    def test_blur_returns_the_photo_with_areas_blurred(self):
        rng = np.random.default_rng(0)
        img = rng.integers(0, 255, (512, 1024, 3), dtype=np.uint8)
        jpg = cv2.imencode(".png", img)[1].tobytes()
        code, body, headers = self.binary("/blur", jpg, "X-Blur", {"pano": True, "boxes": [{"u": 0.4, "v": 0.4, "w": 0.05, "h": 0.1}]})
        self.assertEqual(code, 200)
        out = cv2.imdecode(np.frombuffer(body, np.uint8), cv2.IMREAD_COLOR)
        self.assertEqual(out.shape, img.shape)
        inside = (slice(215, 245), slice(418, 432))
        self.assertLess(out[inside].astype(float).std(), img[inside].astype(float).std() * 0.5)
        self.assertIn("ms", json.loads(headers["X-Blur-Result"]))

    def test_faces_and_blur_need_the_secret_and_valid_areas(self):
        jpg = cv2.imencode(".jpg", np.zeros((64, 128, 3), np.uint8))[1].tobytes()
        self.assertEqual(self.binary("/faces", jpg, "X-Faces", {}, token="no")[0], 401)
        self.assertEqual(self.binary("/blur", jpg, "X-Blur", {"boxes": [{"u": 2, "v": 0, "w": 0.1, "h": 0.1}]})[0], 422)
        self.assertEqual(self.binary("/blur", b"junk", "X-Blur", {"boxes": []})[0], 422)

    def test_health(self):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health") as r:
            self.assertEqual(json.loads(r.read())["ok"], True)

    def test_erase_ok(self):
        code, res = self.post(self.body)
        self.assertEqual(code, 200)
        out = cv2.imdecode(np.frombuffer(base64.b64decode(res["image"]), np.uint8), cv2.IMREAD_COLOR)
        alpha = cv2.imdecode(np.frombuffer(base64.b64decode(res["alpha"]), np.uint8), cv2.IMREAD_GRAYSCALE)
        self.assertEqual(out.shape, (256, 256, 3))
        self.assertEqual(alpha[128, 128], 255)
        self.assertEqual(alpha[0, 0], 0)

    def test_wrong_secret(self):
        self.assertEqual(self.post(self.body, token="nope")[0], 401)

    def test_no_secret_configured_fails_closed(self):
        os.environ["RETOUCH_SECRET"] = ""
        self.assertEqual(self.post(self.body, token="")[0], 503)

    def test_bad_input(self):
        self.assertEqual(self.post({"image": "!!", "mask": "!!"})[0], 422)
        self.assertEqual(self.post({"image": self.body["image"]})[0], 422)


if __name__ == "__main__":
    unittest.main()
