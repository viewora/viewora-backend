# Outside dependencies, costs and limits

## What a self-hosted tour still reaches

The offline test (`Viewora/player/tests/offline-export.e2e.mjs`) blocks every request that is not
to the tour's own server, and fails if the tour needs one. Tested: a hospital tour with guided
visits and narration, and a car tour. **Neither makes any outside request.**

Things that can still point outside, only because the owner put them in the tour:

| What | When | Effect if unreachable |
|---|---|---|
| YouTube / social links in hotspots or the brand card | Visitor clicks them | Link doesn't open; tour unaffected |
| Enquiry endpoint (`viewora.config.json`) | Visitor sends the contact form | Honest "could not send" message |
| `mailto:` (enquiries by email) | Visitor sends the form | Their mail app opens |
| WhatsApp button | Visitor clicks it | Opens wa.me in a new tab |

Every outside address found in the tour is listed in `manifest.json` → `external`.

No Viewora domain, no analytics, no fonts CDN, no map tiles. The license is checked in the browser.

## Not supported in exports (v1)

- **Editing.** Viewer only, by design. Editing, uploads and processing stay on Viewora.
- **Visitor insights.** Exports don't report views to Viewora; the client uses their own analytics.
- **The built-in demo spotlight** (`/spotlight/<id>.json`, the sample highlight reel served by the
  app) is not exported. Highlights saved in the tour's own media are.
- **Voice files referenced inside a highlight's JSON** are not copied into `media/` yet; such a
  highlight plays without its voice. (Guided-visit narration *is* exported and was tested.)
- **"Ask about this" / AI features, live chat, payments, booking.** Need Viewora's servers.
- **Embed-code sharing** is hidden in exports (the code would point at Viewora). Link sharing works,
  using `shareUrl` if set.
- **`file://`** (double-clicking `index.html`): browsers block it. Use any web server, or
  `node viewora-sync.mjs preview`.
- **On-premise editor and processing**: not built. Quote only.

## What it costs Viewora

The design keeps Viewora's running cost close to zero:

| Item | Cost |
|---|---|
| Packaging | None. The owner's browser or the client's server builds the zip/folder; nothing is stored |
| Media downloads (R2, `media.viewora.software`) | R2 charges no egress. Each file is one read request (a 775-file tour = 775 reads); R2 includes millions of reads a month free, so this is effectively nil at our volume. Check Cloudflare's current R2 pricing if volumes grow a lot |
| Player files (~3 MB per export, from the app on Vercel) | Counts toward Vercel bandwidth; tiny next to normal app traffic. Sync skips unchanged files |
| API | One small request per export or sync, rate-limited (20/min owner, 30/min token, 60/min prices) |
| Database | Three small tables; one row per license and per export |
| People | The real cost: issuing licenses, answering client developers, releasing players. Price install help and updates accordingly |

## Hosting requirements for the client

- HTTPS on a licensed domain (or localhost for testing). Any static server or bucket.
- Correct MIME types for `.js` (`text/javascript`), `.webp`, `.ktx2` (`application/octet-stream`
  is fine), `.woff2`, `.wasm` (`application/wasm`) and `.json`. The README has Nginx, Apache, IIS
  and bucket snippets.
- Space: roughly the tour's size (tested 8.6 MB car, 21 MB hospital) plus the same again during a
  sync (it builds the new version beside the live one, then swaps, keeping the previous one for
  rollback).
- Node.js 18+ only for the sync script.

## Ending the service

If Viewora closes, delivered tours keep working unchanged: nothing they need is on our servers.
Sync stops (there is nothing to sync from). The client keeps the folder, the license and the right
to use them. This is the promise on the marketing page; the license agreement must match it.
