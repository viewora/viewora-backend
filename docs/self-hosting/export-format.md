# Export format (v1)

One folder per tour. The dashboard zip and `viewora-sync.mjs pull` produce the same layout,
so a client can start with a zip and switch to sync later.

```
<slug>/
  index.html            the page; mounts the player on #viewora-tour; title = tour title
  tour.json             {"tour": …}  the published tour as /p/:slug returns it, media made relative
  license.json          signed license (below)
  viewora.config.json   the client's settings: where enquiries go. Sync never overwrites it
  manifest.json         every file with size and SHA-256 (below)
  README.md             guide for the client's developer
  viewora-sync.mjs      sync script (Node 18+, no dependencies)
  player/               viewora-player.js/.css, chunks/, assets/ (fonts, worker), static/ (decoders, icons)
  media/                every file the tour uses, at the same path it has on media.viewora.software
```

Everything is loaded relative to the page, so the folder works at any path
(`https://example.co.ke/tours/acme-house/`) and from `localhost`. It does not work from
`file://` (browsers block it); the page says so and suggests `node viewora-sync.mjs preview`.

## What goes in `media/`

- Every scene's tiles (`tiles/{col}_{row}.webp`, `tiles_medium/…`, `tiles_medium_ktx2/….ktx2`),
  thumbnails, floor plans, hotspot images, guided-visit narration, car spin frames and studio copies.
- **Not** the 40–50 MB original 360° uploads when a processed thumbnail/tile set exists, and not the
  social share image. This keeps a typical tour around 10–25 MB (measured: a car 8.6 MB, 254 files;
  a hospital tour with 9 narration clips 21 MB, 775 files).
- Profile photos hosted outside Viewora (e.g. Google avatars) are dropped, so the tour makes no
  outside request. Links the owner put in the tour (YouTube, social media) stay as they are and are
  listed in `manifest.json` → `external`.

## `license.json`

```json
{ "format": "viewora-license", "v": 1, "kid": "k1", "payload": "<base64url JSON>", "sig": "<base64url Ed25519>" }
```

`sig` is the Ed25519 signature of the payload bytes (UTF-8 JSON, before base64url). Payload:

| Field | Meaning |
|---|---|
| `license` | `VO-SH-000042` |
| `customer` | Name on the order |
| `tier` | `static` or `connected` |
| `domains` | Hostnames. Each also covers its subdomains (`acme.co.ke` covers `tours.acme.co.ke`); a leading `*.` means the same. `localhost`, `127.0.0.1` and `[::1]` always pass |
| `tours` | Space ids the license covers |
| `white_label` | `true` removes the Viewora mark on the domains above |
| `updates_until` | Last day a newer player may be used (see license-lifecycle.md) |
| `issued_at` | When it was signed |

The player knows the public keys it was built with (`player/license-keys.json`, by `kid`).

## `manifest.json`

```json
{
  "format": "viewora-export", "v": 1,
  "export": { "id": "…", "number": 7, "created_at": "…", "license": "VO-SH-000042", "space_id": "…", "slug": "acme-house", "title": "Acme House" },
  "player": { "version": "1.0.0", "built_on": "2026-12-09" },
  "tour_sha256": "…",
  "external": ["https://www.youtube.com/…"],
  "made_by": "viewora-dashboard" | "viewora-sync",
  "made_at": "…",
  "files": [{ "path": "media/…", "size": 12345, "sha256": "…" }]
}
```

`node viewora-sync.mjs verify <folder>` checks every file against it.

## `viewora.config.json`

```json
{ "leads": { "mode": "client", "endpoint": "https://example.co.ke/api/tour-leads", "email": "" }, "shareUrl": "" }
```

Filled from the license when the export is made. The client may edit it; sync keeps their copy.
`endpoint` must be `https://`. `shareUrl` (optional) is the public address the share button uses.

### Enquiry POST (`mode: "client"`)

The tour POSTs JSON to `endpoint`. It never goes to Viewora.

```json
{
  "spaceId": "…", "name": "Wanjiru", "email": "wanjiru@example.com", "phone": "0712 345 678",
  "message": "Is the 3-bedroom still available?", "source": "form",
  "tourUrl": "https://tours.example.co.ke/acme-house/", "sentAt": "2026-12-09T10:00:00.000Z"
}
```

A WhatsApp-button click sends `{ "spaceId", "source": "whatsapp", "tourUrl", "sentAt" }` only.
The endpoint must answer 2xx, and allow the tour's origin (CORS: `Access-Control-Allow-Origin`,
`POST`, `Content-Type`). Anything else shows the visitor an honest "could not send" message.
The client is responsible for storing, protecting and deleting what it receives (they are the
data controller for these enquiries).

## Versioning

`format` + `v` on every file. A newer format is refused with a clear message instead of being
half-read. Add fields freely; bump `v` only for a change an old player or script can't ignore.
