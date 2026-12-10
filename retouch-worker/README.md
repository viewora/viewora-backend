# Retouch worker: erase things from tour photos

Fills an area the owner brushed (a heap of sand, an oil spill, a bin, a tripod
leg) so it looks untouched. It uses [LaMa](https://github.com/advimman/lama)
(big-lama, Apache 2.0) on the CPU. There's no paid AI and no per-edit fee.

It runs **only while someone is editing**. It's a Railway service with *App Sleeping*
on. The API wakes it when the owner opens Retouch, so it boots while they
brush, and Railway puts it back to sleep 5–10 minutes after the last request.

```
Editor: Retouch → drag a box on the 360° view
  └─ API  POST /scenes/:id/retouch            cuts a flat, undistorted crop of that area
                                              at the photo's own resolution (≤ 3072 px), stores it in R2,
                                              and pings this worker so it starts booting
Editor: brush → Erase (repeat to refine; undo any time)
  └─ API  POST /scenes/:id/retouch/:s/erase   sends crop + brush to  POST <worker>/erase
       worker: grow brush → split into separate patches → per patch: crop with context
               → LaMa at ≤ 1024 px → scale up → copy fine texture from nearby clean areas
               → put back the photo's natural grain → blend with a soft edge
       ← filled crop + the exact alpha used (kept as a running maximum per session)
Editor: Save to photo
  └─ API  POST /scenes/:id/retouch/:s/apply   counts 1 photo edit, queues `retouch-apply`
       main worker: blend into the full 360° photo with that alpha → new file → re-tile
       (original kept in scenes.original_raw_image_url: "Back to original" still works)
```

## Quality settings (retouch.py)

| Setting | Value | Why |
|---|---|---|
| Brush growth | 0.4% of crop (3–14 px) | catches the object's soft edge, halo and JPEG ringing |
| Soft edge | 0.3% of crop (2–10 px) | no visible seam; nothing further out changes, byte for byte |
| Patches | each separate brushed spot is filled on its own (merged when close) | a small stain far from a big one is filled close up, at full detail |
| Context | half the patch size on each side (≥ 96 px) | LaMa sees enough floor or wall to copy, while the patch stays as large as possible in the model's view |
| Fill size | ≤ 1024 px | LaMa's sweet spot; bigger areas are filled then scaled up |
| Texture transfer | scaled-up fills only: fine detail copied in soft, rotated patches from the plainest 60% of nearby clean areas | a big filled area keeps the surface's real texture instead of going smooth; the removed object is never copied back |
| Grain match | ring of 2% around the brush | adds back only the missing fine texture, so fills don't look smooth or plasticky |
| Largest brush | 60% of the view | beyond that the result is mostly invented: zoom out or brush less |

## Light (light.py): brighten dark photos, tone down glare

No model: local tone mapping in linear light. The photo is split into a smooth
brightness map (edge-aware guided filter, so a bright door and the dark wall
beside it stay separate, with no halo) and the detail on top. Only the map moves,
so texture stays real and colours keep their ratios. On a 360° photo the left and
right edges are joined and the poles are weighted by the area they really cover.

| Setting | Value | Why |
|---|---|---|
| Brightness | −1 to +1.5 stops | the whole photo |
| Shadows | regions darker than linear 0.16, up to +2 stops | lifts dark corners, keeps blacks deep |
| Highlights | regions brighter than linear 0.40, up to −1.6 stops | glare, haze, bright doors and windows |
| Pure white | spared completely | nothing under it to recover; Erase rebuilds it |
| Brightness map | always 4096 px | the saved photo matches the preview (measured: 1.2/255 apart) |
| Auto | targets linear 0.20; leaves a photo within 0.35 stops alone | never "fixes" a good photo |
| Colour noise | smoothed where shadows were lifted | lifting a dark corner also lifts its noise |

Measured on a 71 MP photo, 8 threads: preview ~2 s, full photo ~10–16 s.

## Blur faces (faces.py): find and blur faces

YuNet (OpenCV's face detector, MIT, 230 KB, baked into the image and checked by
hash in `warmup.py`). A 360° photo is scanned in overlapping tiles at full size,
half and quarter size (near and far faces), in three latitude bands, each
squeezed sideways by cos(latitude) so faces above and below the horizon look
normal to the detector again. The horizon strip is also scanned at 2× for
people far away. Tiles wrap round the left/right seam; overlapping finds merge.

The score threshold is low on purpose (0.55): a missed face is worse than a
false find, which the owner unticks. On the test photo: 10 of 10 faces found
(40 to 265 px, up to 50° above or below the horizon, one across the seam), plus
2 car wheels. 70 MP takes ~12 s on 8 threads.

Blurring shrinks each face to about 7 px across and scales it back up, so the
detail is gone rather than hidden. The ellipse is grown to cover hair and ears,
with a soft edge.

`POST /faces` returns faces as shares of the photo; `POST /blur` takes the
areas to blur and returns the photo.

## Railway setup (once)

1. **New service** from the `viewora-backend` repo. Root directory: `retouch-worker`.
   It builds from the Dockerfile. The build downloads PyTorch (CPU) and the model,
   checks the model's MD5 and SHA-256, and runs it once. Expect ~10 minutes the first time.
2. **Settings → App Sleeping: on.**
3. **Variables on this service:** `RETOUCH_SECRET`, a long random string
   (for example `openssl rand -hex 32`). Optional: `TORCH_THREADS` (defaults to all cores).
4. **Variables on the API service** (`viewora-backend`):
   - `RETOUCH_WORKER_URL=http://<this service's private domain>:8080`
     (Settings → Networking → Private Networking, e.g. `retouch-worker.railway.internal`)
   - `RETOUCH_SECRET`, the same value as above.
5. Redeploy the API. Retouch appears in the editor once both variables are set.
   Until then the button says "Retouch isn't switched on yet".

**Resources:** about 1.5–2 GB of RAM while awake. Railway bills CPU by use, not by limit,
so give it **8 vCPU**: it only uses them during an erase and sleeps otherwise.
Measured on 8 threads with a real 71 MP parking-deck photo: a small spot ~3 s,
a large area (a quarter of the view) ~20–30 s, three spots across the view ~50 s.
On 2 vCPU expect up to 4× that. The API waits up to 4 minutes per erase.
Asleep it uses nothing.

## Tests

```bash
python -m unittest discover tests        # no torch needed: a fake model stands in
```
