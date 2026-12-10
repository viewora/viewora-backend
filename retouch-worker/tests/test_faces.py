"""Face finding and blurring, with a stand-in detector (white squares are "faces").

The stand-in behaves like YuNet where it matters for the geometry: it only sees a
face that looks square (so 360° stretching must be undone) and at least
MIN_SEEN px across (so tiny faces need the zoomed horizon pass).
"""
import math
import os
import sys
import unittest

import cv2
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import faces as F  # noqa: E402

MIN_SEEN = 16


class FakeDetector:
    def setInputSize(self, size):
        self.size = size

    def detect(self, img):
        assert (img.shape[1], img.shape[0]) == self.size
        white = (img.min(axis=2) > 245).astype(np.uint8)
        n, _, stats, _ = cv2.connectedComponentsWithStats(white)
        rows = []
        for x, y, w, h, area in stats[1:]:
            touches = x == 0 or y == 0 or x + w >= img.shape[1] or y + h >= img.shape[0]
            if touches or min(w, h) < MIN_SEEN or not 0.8 <= w / h <= 1.25 or area < 0.8 * w * h:
                continue
            rows.append([x, y, w, h] + [0] * 10 + [0.9])
        return 1, (np.array(rows, np.float32) if rows else None)


def blank(H=2048):
    rng = np.random.default_rng(4)
    return np.clip(100 + rng.normal(0, 12, (H, 2 * H, 3)), 0, 240).astype(np.uint8)


def put_face(img, lon_deg, lat_deg, size_deg):
    """A face that is square on the sphere: wider in the flat 360° photo away from the horizon."""
    H, W = img.shape[:2]
    h = size_deg / 180 * H
    w = size_deg / 360 * W / math.cos(math.radians(lat_deg))
    cx = (lon_deg / 360 + 0.5) * W
    cy = (0.5 - lat_deg / 180) * H
    x0, y0 = int(round(cx - w / 2)), int(round(cy - h / 2))
    cols = np.arange(x0, x0 + int(round(w))) % W
    img[y0:y0 + int(round(h)), cols] = 255
    return cx % W, cy, w, h


class FindTests(unittest.TestCase):
    def setUp(self):
        self._orig = F._detector
        F._detector = lambda size: FakeDetector()

    def tearDown(self):
        F._detector = self._orig

    def assert_found(self, found, cx, cy, W):
        for b in found:
            bx = b.x + b.w / 2
            if min(abs(bx - cx), W - abs(bx - cx)) < max(8, b.w / 2) and abs(b.y + b.h / 2 - cy) < max(8, b.h / 2):
                return b
        self.fail(f"no face found near ({cx:.0f}, {cy:.0f}); found {[(round(b.x), round(b.y)) for b in found]}")

    def test_faces_around_the_sphere_each_found_once(self):
        img = blank()
        W = img.shape[1]
        spots = [(-120, 0, 3), (-40, 40, 4), (30, -40, 4), (90, 55, 3), (150, 10, 6)]
        targets = [put_face(img, *s) for s in spots]
        found = F.find_faces(img, pano=True)
        for cx, cy, _, _ in targets:
            self.assert_found(found, cx, cy, W)
        self.assertEqual(len(found), len(spots), "a face was found twice (tile overlap or scales)")

    def test_stretched_face_needs_the_squeeze(self):
        img = blank()
        cx, cy, _, _ = put_face(img, 0, 45, 4)    # 1.41× wider in the flat photo
        old = F.BANDS
        try:
            F.BANDS = ((68.0, 22.0),)
            self.assertTrue(F.find_faces(img, True))
            F.BANDS = ((90.0, 0.0),)                 # band centred at 45°, but test without squeeze:
            orig = math.cos
            F.math.cos = lambda x: 1.0
            try:
                self.assertFalse(F.find_faces(img, True), "without undoing the stretch the face looks too wide")
            finally:
                F.math.cos = orig
        finally:
            F.BANDS = old

    def test_face_across_the_left_right_seam(self):
        img = blank()
        W = img.shape[1]
        cx, cy, w, _ = put_face(img, 179.5, 0, 5)
        found = F.find_faces(img, True)
        self.assertEqual(len(found), 1)
        b = self.assert_found(found, cx, cy, W)
        self.assertAlmostEqual(b.w, w, delta=3)

    def test_small_distant_face_on_the_horizon(self):
        img = blank(H=4096)
        cx, cy, w, _ = put_face(img, 60, 2, 0.45)    # ~10 px: below what the detector sees at 1×
        self.assertLess(w, MIN_SEEN)
        self.assert_found(F.find_faces(img, True), cx, cy, img.shape[1])

    def test_big_close_face_found_at_a_smaller_scale(self):
        img = blank()
        cx, cy, _, _ = put_face(img, -10, 5, 40)      # ~455 px tall: bigger than a tile overlap
        found = F.find_faces(img, True)
        self.assertEqual(len(found), 1)
        self.assert_found(found, cx, cy, img.shape[1])

    def test_flat_photo(self):
        img = blank(1024)[:, :1024].copy()
        img[400:460, 500:560] = 255
        found = F.find_faces(img, pano=False)
        self.assertEqual(len(found), 1)
        self.assertAlmostEqual(found[0].x, 500, delta=2)


class MergeTests(unittest.TestCase):
    def test_overlapping_and_contained_finds_merge_across_the_seam(self):
        W = 1000
        a = F.Box(995, 100, 20, 20, 0.9)
        b = F.Box(-3, 102, 18, 18, 0.7)      # the same face seen from the other side of the seam
        c = F.Box(998, 103, 8, 8, 0.95)      # a small find inside it
        d = F.Box(500, 100, 20, 20, 0.8)
        out = F.merge([a, b, c, d], W)
        self.assertEqual(len(out), 2)


class BlurTests(unittest.TestCase):
    def detail(self, a):
        g = a.astype(np.float32).mean(axis=2)
        return float(np.abs(g - cv2.GaussianBlur(g, (0, 0), 2)).mean())

    def test_blur_removes_the_detail_and_nothing_else(self):
        rng = np.random.default_rng(1)
        img = rng.integers(0, 255, (1000, 2000, 3), dtype=np.uint8)   # maximum detail everywhere
        box = F.Box(900, 400, 100, 120)
        out = F.blur_boxes(img, [box], pano=True)
        core = (slice(440, 500), slice(925, 975))
        self.assertLess(self.detail(out[core]), self.detail(img[core]) * 0.1)
        # Far outside the grown, feathered ellipse: the same bytes
        self.assertTrue(np.array_equal(out[:250], img[:250]))
        self.assertTrue(np.array_equal(out[:, :800], img[:, :800]))
        self.assertTrue(np.array_equal(out[:, 1100:], img[:, 1100:]))

    def test_blur_is_strong_whatever_the_face_size(self):
        rng = np.random.default_rng(2)
        img = rng.integers(0, 255, (2000, 4000, 3), dtype=np.uint8)
        for size in (24, 80, 400):
            b = F.Box(1000, 800, size, size)
            out = F.blur_boxes(img, [b], pano=True)
            c = size // 4
            core = (slice(800 + size // 2 - c, 800 + size // 2 + c), slice(1000 + size // 2 - c, 1000 + size // 2 + c))
            self.assertLess(self.detail(out[core]), self.detail(img[core]) * 0.25, f"size {size}")

    def test_blur_across_the_seam(self):
        rng = np.random.default_rng(3)
        img = rng.integers(0, 255, (1000, 2000, 3), dtype=np.uint8)
        out = F.blur_boxes(img, [F.Box(1970, 400, 60, 80)], pano=True)
        self.assertLess(self.detail(out[430:470, 1985:2000]), self.detail(img[430:470, 1985:2000]) * 0.3)
        self.assertLess(self.detail(out[430:470, 0:15]), self.detail(img[430:470, 0:15]) * 0.3)

    def test_areas_are_checked(self):
        W, H = 2000, 1000
        self.assertEqual(len(F.boxes_from_fracs([{"u": 0.1, "v": 0.2, "w": 0.01, "h": 0.02}], W, H)), 1)
        for bad in ([{"u": 1.5, "v": 0.2, "w": 0.01, "h": 0.02}], [{"u": 0.1, "v": 0.2, "w": 0.9, "h": 0.02}],
                    [{"u": 0.1}], [{"u": float("nan"), "v": 0.2, "w": 0.01, "h": 0.02}], "nope",
                    [{"u": 0.1, "v": 0.1, "w": 0.01, "h": 0.01}] * (F.MAX_BOXES + 1)):
            with self.assertRaises(F.FaceError):
                F.boxes_from_fracs(bad, W, H)


if __name__ == '__main__':
    unittest.main()
