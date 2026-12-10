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
