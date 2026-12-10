"""Erase maths with a fake model (no torch needed): python -m unittest discover tests"""
from __future__ import annotations

import os
import sys
import unittest

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import retouch  # noqa: E402
from retouch import EraseError, erase  # noqa: E402

RED = np.array([1.0, 0.0, 0.0], np.float32)


class Recorder:
    """Fake model: paints the masked area red and remembers the size it was given."""
    def __init__(self):
        self.sizes = []

    def __call__(self, img, mask):
        self.sizes.append(mask.shape)
        out = img.copy()
        out[mask > 0.5] = RED
        return out


def disc(h, w, cx, cy, r):
    m = np.zeros((h, w), np.uint8)
    cv2.circle(m, (cx, cy), r, 255, -1)
    return m


class EraseTests(unittest.TestCase):
    def test_outside_untouched_inside_replaced(self):
        img = np.full((600, 800, 3), (40, 120, 60), np.uint8)
        img[::7, :] = (90, 90, 90)  # some structure so "unchanged" is meaningful
        brush = disc(600, 800, 400, 300, 60)
        out, alpha, st = erase(img, brush, Recorder())
        far = alpha == 0
        self.assertTrue(np.array_equal(out[far], img[far]), "pixels outside the soft edge changed")
        inside = brush > 127
        self.assertTrue((alpha[inside] == 255).all())
        # flat area in the brush: fill is red (± grain from the striped ring)
        self.assertGreater(out[inside][:, 0].mean(), 200)
        self.assertLess(out[inside][:, 1].mean(), 60)
        # soft edge is thin: nothing beyond grow + feather + 2
        dist = cv2.distanceTransform((~inside).astype(np.uint8), cv2.DIST_L2, 5)
        self.assertTrue((alpha[dist > st.grown_px + st.feather_px + 2] == 0).all())

    def test_alpha_falls_off_monotonically(self):
        img = np.full((400, 400, 3), 128, np.uint8)
        out, alpha, st = erase(img, disc(400, 400, 200, 200, 50), Recorder())
        row = alpha[200, 200:].astype(int)
        self.assertTrue(all(a >= b for a, b in zip(row, row[1:])), "edge is not a clean falloff")
        self.assertEqual(row[0], 255)
        self.assertEqual(row[-1], 0)

    def test_big_area_is_filled_at_model_size_and_scaled_back(self):
        img = np.full((3000, 3000, 3), 100, np.uint8)
        rec = Recorder()
        out, alpha, st = erase(img, disc(3000, 3000, 1500, 1500, 700), rec)
        self.assertLessEqual(max(rec.sizes[0]), retouch.MAX_INFER_SIDE)
        self.assertLess(st.scale, 1.0)
        self.assertEqual(out.shape, img.shape)

    def test_small_area_runs_at_native_size(self):
        img = np.full((1200, 1200, 3), 100, np.uint8)
        rec = Recorder()
        _, _, st = erase(img, disc(1200, 1200, 600, 600, 30), rec)
        self.assertEqual(st.scale, 1.0)
        self.assertLessEqual(max(rec.sizes[0]), 1200)
        self.assertLess(rec.sizes[0][0] * rec.sizes[0][1], 1200 * 1200, "model saw the whole crop, not the context box")

    def test_grain_is_matched(self):
        rng = np.random.default_rng(1)
        base = np.full((800, 800, 3), 120, np.float32) + rng.normal(0, 6, (800, 800, 1))
        img = np.clip(base, 0, 255).astype(np.uint8)
        brush = disc(800, 800, 400, 400, 90)

        def smooth(im, m):   # a model that fills with a perfectly flat colour
            o = im.copy()
            o[m > 0.5] = 120 / 255
            return o
        out, _, st = erase(img, brush, smooth)
        hp = lambda a: a.astype(np.float32) - cv2.GaussianBlur(a.astype(np.float32), (0, 0), retouch.GRAIN_SIGMA)
        inside = disc(800, 800, 400, 400, 80) > 0
        ring = (disc(800, 800, 400, 400, 130) > 0) & ~(disc(800, 800, 400, 400, 105) > 0)
        g_in, g_ring = hp(out)[inside].std(), hp(img)[ring].std()
        self.assertGreater(st.grain_added, 0)
        self.assertAlmostEqual(g_in / g_ring, 1.0, delta=0.25, msg=f"fill grain {g_in:.2f} vs photo {g_ring:.2f}")

    def test_detail_transfer_copies_texture_but_never_the_removed_thing(self):
        rng = np.random.default_rng(5)
        base = np.full((3000, 3000, 3), 110, np.float32) + rng.normal(0, 7, (3000, 3000, 1))
        img = np.clip(base, 0, 255).astype(np.uint8)
        brush = disc(3000, 3000, 1500, 1500, 700)
        img[brush > 0] = (220, 30, 30)          # a bright red "stain" with its own texture
        img[(brush > 0) & (np.indices((3000, 3000))[0] % 9 == 0)] = (255, 0, 0)

        def flat(im, m):                       # model fills flat grey
            o = im.copy()
            o[m > 0.5] = 110 / 255
            return o
        out, _, st = erase(img, brush, flat)
        self.assertLess(st.scale, 0.95, "big area must take the scaled path")
        inside = disc(3000, 3000, 1500, 1500, 650) > 0
        o = out[inside].astype(np.float32)
        self.assertLess(float((o[:, 0] - o[:, 1]).mean()), 6, "red came back into the fill")
        hp = lambda a: a.astype(np.float32) - cv2.GaussianBlur(a.astype(np.float32), (0, 0), retouch.GRAIN_SIGMA * 2)
        ring = (disc(3000, 3000, 1500, 1500, 900) > 0) & ~(disc(3000, 3000, 1500, 1500, 760) > 0)
        ratio = hp(out)[inside].std() / hp(img)[ring].std()
        self.assertAlmostEqual(ratio, 1.0, delta=0.3, msg=f"texture strength {ratio:.2f}× the floor's")

    def test_deterministic(self):
        rng = np.random.default_rng(3)
        img = rng.integers(0, 255, (500, 500, 3), dtype=np.uint8)
        b = disc(500, 500, 250, 250, 40)
        a1, _, _ = erase(img, b, Recorder())
        a2, _, _ = erase(img, b, Recorder())
        self.assertTrue(np.array_equal(a1, a2))

    def test_refuses_bad_requests(self):
        img = np.zeros((300, 300, 3), np.uint8)
        with self.assertRaises(EraseError):
            erase(img, np.zeros((300, 300), np.uint8), Recorder())
        with self.assertRaises(EraseError):
            erase(img, np.full((300, 300), 255, np.uint8), Recorder())
        with self.assertRaises(EraseError):
            erase(img, np.zeros((200, 300), np.uint8), Recorder())

    def test_far_apart_patches_are_filled_close_up_one_by_one(self):
        img = np.full((3000, 3000, 3), 90, np.uint8)
        brush = disc(3000, 3000, 300, 300, 40) | disc(3000, 3000, 2700, 2700, 40)
        rec = Recorder()
        out, alpha, st = erase(img, brush, rec)
        self.assertEqual(len(rec.sizes), 2, "each far patch gets its own fill")
        self.assertEqual(st.patches, 2)
        self.assertEqual(st.scale, 1.0, "small patches run at native resolution")
        self.assertTrue(all(max(s) < 600 for s in rec.sizes))
        self.assertTrue((out[brush > 127][:, 0] > 200).all(), "both patches filled")

    def test_close_patches_are_filled_together(self):
        img = np.full((1500, 1500, 3), 90, np.uint8)
        brush = disc(1500, 1500, 700, 700, 40) | disc(1500, 1500, 820, 700, 40)
        rec = Recorder()
        _, _, st = erase(img, brush, rec)
        self.assertEqual(len(rec.sizes), 1)
        self.assertEqual(st.patches, 1)

    def test_brush_at_the_edge_of_the_crop(self):
        img = np.full((500, 700, 3), 80, np.uint8)
        out, alpha, _ = erase(img, disc(500, 700, 0, 499, 60), Recorder())
        self.assertEqual(alpha[499, 0], 255)
        self.assertEqual(out.shape, img.shape)


if __name__ == "__main__":
    unittest.main()
