# Viewora floor-map intelligence service

Private, open-source scene classification for the map review workflow. It runs
CLIP against six perspective views created by the Viewora worker, then returns
an indoor/outdoor, room and venue suggestion. It never returns geometry and it
always marks the suggestion for human review.

## Required environment

```
FLOOR_MAP_INTELLIGENCE_TOKEN=<long random secret>
CLIP_MODEL_ID=openai/clip-vit-base-patch32
MODEL_DEVICE=cpu
```

For GPU inference, set `MODEL_DEVICE=cuda` and use a CUDA-compatible PyTorch
image. Keep this service private: the Viewora backend authenticates to it with
the token, and browsers must not be able to reach it.

The backend also needs:

```
FLOOR_MAP_INTELLIGENCE_URL=https://private-inference.example.com
FLOOR_MAP_INTELLIGENCE_TOKEN=<same secret>
```

Run locally with `docker build -t viewora-floor-map-intelligence .` then
`docker run --rm -p 8080:8080 -e FLOOR_MAP_INTELLIGENCE_TOKEN=... viewora-floor-map-intelligence`.
