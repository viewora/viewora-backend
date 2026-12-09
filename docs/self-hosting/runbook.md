# Self-hosting runbook

## Switch it on (once)

1. **Database.** Run `src/utils/migration-self-host-001.sql` in the Supabase SQL editor. It only
   creates new tables (`self_host_licenses`, `self_host_exports`, `self_host_prices`), a sequence and
   a function. RLS is on with no policies: only the API's service role can read them.
   Rollback: `migration-self-host-001.down.sql`.
2. **Signing key.** On a trusted machine: `npm run selfhost:keygen -- k1`. It prints:
   - `SELF_HOST_SIGNING_KEY=k1:…` → **private**. Put it in Railway (viewora-backend variables) and in
     the password manager. Never commit it, paste it in chat, or put it in the app or admin.
   - `{"k1":"…"}` → public. It goes in `Viewora/player/license-keys.json` (already done for k1).
3. **Backend.** Railway: `SELF_HOST_ENABLED=1`, `SELF_HOST_SIGNING_KEY=…`. Optional
   `SELF_HOST_PLAYER_BASE_URL` (defaults to `APP_URL`).
4. **App and admin.** Vercel: `NUXT_PUBLIC_SELF_HOST=1` on each. Redeploy.
5. **Check.** Admin → Self-hosting: the status line shows `Signing key k1` and `Latest player 1.0.0`
   with no red warning. Set prices in the price table (empty = "Ask for a quote").

## Release a new player

Do this when the viewer changes in a way clients should get (a fix, a feature), not on every
app deploy. Old releases stay online for ever: clients whose updates ended keep using them.

```bash
cd Viewora
node player/build.mjs 1.1.0          # refuses to overwrite an existing version; --force only for unpublished ones
node --test player/tests/license.test.ts
node player/tests/offline-export.e2e.mjs <folder with an exported tour> <slug>   # blocks every outside request
git add public/self-host player && git commit
```

The build writes `public/self-host/player/1.1.0/` (with `release.json`: every file's SHA-256 and the
key ids it knows) and adds it to `releases.json`. It ships with the next app deploy.
`.gitattributes` keeps those files byte-exact (no line-ending changes), or the checksums would fail.

Versioning: patch for fixes, minor for features, major if the export format changes. `built_on` is
the build day (UTC); it is what `updates_until` is compared with.

## Rotating the signing key

Only if the private key leaks, or on a planned schedule.

1. `npm run selfhost:keygen -- k2`. Add the public half to `player/license-keys.json` **next to k1**.
2. Release a new player (it now knows k1 and k2). Deploy the app.
3. Switch `SELF_HOST_SIGNING_KEY` in Railway to the k2 line. From now on licenses are signed with k2.
4. Licenses already delivered keep working: they are signed with k1 and their player knows k1.
5. Clients whose *updates until* ended before the first k2 player can't download again: the API
   refuses with `PLAYER_NEEDS_UPDATE` rather than ship a license their player can't read. Fix: move
   their *updates until* to that player's build day (no charge; it is our change). Admin status shows
   a red warning if the latest player does not know the current key.
6. If k1 leaked: remove k1 from `license-keys.json` in the next release. Anyone holding k1 could
   sign licenses that players with k1 accept. They can't stop delivered tours either way.

## Day-to-day

| Situation | Do |
|---|---|
| Client paid | Admin → Issue license. Send the sync token privately (connected only) |
| Client wants another tour or domain | Edit the license; they download or sync again |
| Renewal of updates | Move *updates until* forward |
| Lost sync token | New sync token; send it privately |
| Non-payment | Revoke with a reason. Delivered copies keep working (contract, not code) |
| "The badge came back" | Ask for the browser console line, see license-lifecycle.md |
| "Download failed" in the dashboard | The message says which file. A CDN 403/404 means a media file is missing from R2; check the tour in the editor |
| Client sends a license.json | Admin → Check a license file |

## Local testing without production

```bash
# backend: a self-host API on :4020 with in-memory data and two real tours read from api.viewora.software
cd viewora-backend && npx tsx src/scripts/selfhost-dev-server.ts
#   admin bearer: dev-secret · owner bearer: dev-owner · prints a sync token
node <export>/viewora-sync.mjs pull --api http://localhost:4020 --token <token> --out ./tours
node ./tours/<slug>/viewora-sync.mjs preview ./tours/<slug>
```

Migration test (Postgres in WebAssembly): `scripts/test-selfhost-migration.mjs`.
Unit tests: `node --import tsx --test src/tests/selfHost.test.ts` (backend),
`node --test tests/selfhostPackager.test.ts player/tests/license.test.ts` (app).
