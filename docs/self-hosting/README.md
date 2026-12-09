# Self-hosting: how it works

Clients can host finished Viewora tours on their own servers. Editing stays on Viewora;
the client gets a **viewer-only** copy that needs nothing from Viewora to keep working.

| Document | For |
|---|---|
| [export-format.md](export-format.md) | What is in an export, file by file, and the enquiry POST format |
| [license-lifecycle.md](license-lifecycle.md) | Issuing, changing, revoking; the perpetual rule; white-label |
| [runbook.md](runbook.md) | Switching it on, the signing key, releasing a player, rotating keys, fixing problems |
| [dependencies-and-costs.md](dependencies-and-costs.md) | What still reaches outside services, what it costs us, what isn't supported |
| [legal/](legal/) | **Drafts** of the license agreement and order form. Not for use until a lawyer has reviewed them |

The client's developer gets their own guide inside every download (`README.md`, source in
`Viewora/player/template/README.md`).

## Tiers

| | Static ("Download") | Connected ("Download and sync") | On-premise (not built) |
|---|---|---|---|
| Gets the tour | Zip from the owner's dashboard | Zip, or `viewora-sync.mjs pull` | Whole platform |
| Updates | Download again | Sync fetches changes, verifies, swaps, can roll back | n/a |
| Sync token | No | Yes (`vosh_…`, shown once, stored hashed) | n/a |

White-label (no "Powered by Viewora" mark on the licensed domains) is a separate option on either tier.
On-premise (running the editor and processing on their servers) is only a price row ("quote"):
build it only for a paying client, as its own project.

## Moving parts

```
Owner's dashboard (app)              Client's server
/app/self-hosting                    viewora-sync.mjs  (connected only)
   │  POST /self-host/licenses/:id/plan/:space        │  POST /self-host/sync/plan/:space
   ▼                                                  ▼
viewora-backend  ── export plan: tour (media made relative), file list, player release, signed license
   │
   │  (no files pass through the API)
   ▼
Files come straight from:  media.viewora.software (R2)   and   app.viewora.software/self-host/player/<ver>/
```

- **No server-side packaging, storage or expiring links.** The API hands out a plan; the owner's
  browser (or the client's sync script) downloads the files and builds the zip or folder. This keeps
  Viewora's cost at nothing beyond normal R2 egress (which is free on R2) and a few API calls.
- **Licenses are Ed25519 signatures** checked in the visitor's browser (WebCrypto, with a bundled
  fallback). The tour never calls home. A missing, changed or foreign license only shows the badge;
  the tour always works.
- **Player releases** are static files in the app (`public/self-host/player/<version>/`) with a
  `release.json` listing each file's SHA-256. Every download is checked against it.

## Code

| Repo | Where |
|---|---|
| viewora-backend | `src/selfhost/*` (licenses, export plan, store, service), `src/routes/selfHost.ts` (owner, sync, public prices), `src/routes/selfHostAdmin.ts` (staff), `src/utils/migration-self-host-001.sql` (+ `.down.sql`), `src/scripts/selfhost-keygen.ts`, `src/scripts/selfhost-dev-server.ts` |
| Viewora (app) | `player/` (standalone player build, templates, tests), `public/self-host/player/` (releases), `shared/selfhost/packager.ts` (browser zip), `pages/app/self-hosting.vue` |
| viewora-admin | `pages/dashboard/self-host/index.vue`, `server/api/admin/self-host/` |
| viewora-marketing | `pages/self-hosting.vue` |

## Flags (all off by default)

| Where | Setting | Effect |
|---|---|---|
| Backend | `SELF_HOST_ENABLED=1` | Registers `/self-host/*` and `/admin/self-host/*` |
| Backend | `SELF_HOST_SIGNING_KEY=k1:<base64 pkcs8>` | Private signing key. Without it licenses can't be signed |
| Backend | `SELF_HOST_PLAYER_BASE_URL` (optional) | Where player releases are served; defaults to `APP_URL` |
| App | `NUXT_PUBLIC_SELF_HOST=1` | Sidebar link and `/app/self-hosting` |
| Admin | `NUXT_PUBLIC_SELF_HOST=1` | Sidebar link and `/dashboard/self-host` |
