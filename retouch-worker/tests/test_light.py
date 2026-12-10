import os, sys, unittest
import numpy as np, cv2
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import light as L
from light import LightParams, light, apply_light, auto_params


def scene(h=1024, w=2048, seed=3):
    """A 360°-like test photo: dark room, textured walls, a bright doorway, a pure-white sun patch."""
    rng = np.random.default_rng(seed)
    img = np.full((h, w, 3), 45, np.float32) + rng.normal(0, 4, (h, w, 1))
    img[:, :, 0] += 6                                           # slight colour so ratios can be checked
    img[300:700, 900:1100] = 215 + rng.normal(0, 6, (400, 200, 1))   # bright, hazy doorway (not clipped)
    img[750:850, 950:1050] = 255                                 # pure white sun patch
    return np.clip(img, 0, 255).astype(np.uint8)


def luma(a):
    return (a.astype(np.float32) @ np.array([0.2126, 0.7152, 0.0722], np.float32))


class LightTests(unittest.TestCase):
    def test_zero_settings_change_nothing(self):
        img = scene()
        out, p = light(img, LightParams(), pano=True)
        self.assertTrue(np.array_equal(out, img))

    def test_brightens_a_dark_scene(self):
        img = scene()
        out, _ = light(img, LightParams(exposure=0.8, shadows=0.6), pano=True)
        dark = (slice(100, 250), slice(100, 800))
        self.assertGreater(luma(out[dark]).mean(), luma(img[dark]).mean() * 1.4)

    def test_lift_is_capped(self):
        img = scene()
        out, _ = light(img, LightParams(exposure=1.5, shadows=1.0), pano=True)
        dark = (slice(100, 250), slice(100, 800))
        lin = lambda a: L._TO_LINEAR[a].mean()
        self.assertLessEqual(lin(out[dark]) / lin(img[dark]), 2 ** L.MAX_LIFT_STOPS + 0.05)

    def test_highlights_tone_down_haze_but_keep_texture(self):
        img = scene()
        out, _ = light(img, LightParams(highlights=1.0), pano=True)
        door = (slice(350, 650), slice(930, 1070))
        self.assertLess(luma(out[door]).mean(), luma(img[door]).mean() - 10)
        self.assertGreater(luma(out[door]).std(), luma(img[door]).std() * 0.6, "texture flattened")

    def test_pure_white_stays_white(self):
        img = scene()
        out, _ = light(img, LightParams(highlights=1.0), pano=True)
        self.assertGreater(out[770:830, 970:1030].mean(), 240)

    def test_colour_ratios_kept(self):
        img = scene()
        out, _ = light(img, LightParams(exposure=0.7, shadows=0.5), pano=True)
        a, b = img[150:250, 200:600].astype(np.float32), out[150:250, 200:600].astype(np.float32)
        ra = L._TO_LINEAR[img[150:250, 200:600]].mean((0, 1)); rb = L._TO_LINEAR[out[150:250, 200:600]].mean((0, 1))
        np.testing.assert_allclose(rb / rb[1], ra / ra[1], rtol=0.06)

    def test_no_seam_where_the_360_photo_wraps(self):
        img = scene()
        img[:, :60] = 200; img[:, -60:] = 200                 # bright area across the seam
        out, _ = light(img, LightParams(exposure=0.6, shadows=0.8, highlights=0.8), pano=True)
        left, right = out[:, 0].astype(int), out[:, -1].astype(int)
        self.assertLess(np.abs(left - right).mean(), 3)

    def test_banded_full_size_matches_one_piece(self):
        img = scene(h=1300, w=2600)
        p = LightParams(exposure=0.5, shadows=0.7, highlights=0.6)
        old = L.BAND_ROWS
        try:
            L.BAND_ROWS = 10_000; one = apply_light(img, p, True)
            L.BAND_ROWS = 256;    banded = apply_light(img, p, True)
        finally:
            L.BAND_ROWS = old
        self.assertLessEqual(int(np.abs(one.astype(int) - banded.astype(int)).max()), 1)

    def test_preview_matches_full_size(self):
        big = cv2.resize(scene(), (8192, 4096), interpolation=cv2.INTER_LINEAR)
        p = LightParams(exposure=0.6, shadows=0.6, highlights=0.5)
        full, _ = light(big, p, True)
        prev_src = cv2.resize(big, (4096, 2048), interpolation=cv2.INTER_AREA)
        prev, _ = light(prev_src, p, True)
        full_small = cv2.resize(full, (4096, 2048), interpolation=cv2.INTER_AREA)
        self.assertLess(np.abs(full_small.astype(int) - prev.astype(int)).mean(), 1.5)

    def test_mask_limits_the_change_and_keeps_the_rest_exact(self):
        img = scene()
        mask = np.zeros(img.shape[:2], np.uint8); mask[:, :1000] = 255
        mask = cv2.GaussianBlur(mask, (0, 0), 20); mask[:, 1200:] = 0
        out, _ = light(img, LightParams(exposure=1.0), pano=False, mask=mask)
        self.assertTrue(np.array_equal(out[:, 1200:], img[:, 1200:]))
        self.assertGreater(luma(out[:, :800]).mean(), luma(img[:, :800]).mean() + 10)

    def test_auto_brightens_dark_and_is_deterministic(self):
        img = scene()
        p1 = auto_params(L._small(img), True); p2 = auto_params(L._small(img), True)
        self.assertEqual(p1, p2)
        self.assertGreater(p1.exposure, 0.3)
        out, _ = light(img, None, pano=True)
        self.assertGreater(luma(out).mean(), luma(img).mean())

    def test_auto_leaves_a_well_lit_scene_mostly_alone(self):
        rng = np.random.default_rng(1)
        img = np.clip(115 + rng.normal(0, 25, (1024, 2048, 3)), 0, 255).astype(np.uint8)
        p = auto_params(img, True)
        self.assertLess(abs(p.exposure), 0.35); self.assertLess(p.shadows, 0.2); self.assertLess(p.highlights, 0.2)

    def test_auto_restores_an_underexposed_photo(self):
        rng = np.random.default_rng(2)
        good = np.clip(125 + rng.normal(0, 30, (1024, 2048, 3)), 0, 255).astype(np.uint8)
        dim = L._encode(L._TO_LINEAR[good] * 0.33)            # 1.6 stops under
        p = auto_params(L._small(dim), True)
        self.assertGreater(p.exposure, 1.0)
        out, _ = light(dim, None, pano=True)
        self.assertLess(abs(luma(out).mean() - luma(good).mean()), 22)

    def test_bad_values_are_clamped(self):
        p = LightParams(exposure=float('nan'), shadows=7, highlights=-3).clamped()
        self.assertEqual((p.exposure, p.shadows, p.highlights), (0.0, 1.0, 0.0))


if __name__ == '__main__':
    unittest.main()
