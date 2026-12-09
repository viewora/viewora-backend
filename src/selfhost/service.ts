// Builds export plans for a license: checks the license may export this tour, loads the
// published tour, picks the player release the license covers, signs the license file and
// rewrites media addresses. Shared by the owner's dashboard, the sync script and staff.

import type { FastifyInstance } from 'fastify'
import { unwrapEnvelope } from '../utils/ownShapeRoutes.js'
import { parseSigningKey, signLicense, type LicensePayload, type SigningKey } from './license.js'
import { pickRelease, rewriteTour, sha256Json, type ExportPlan, type PlayerRelease } from './exportPlan.js'
import type { LicenseRow, SelfHostStore } from './store.js'

export class SelfHostError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message) }
}

export interface SelfHostDeps {
  store: SelfHostStore
  /** The published tour as GET /p/:slug serves it, or null if it is not published. */
  loadTour: (slugOrId: string) => Promise<any | null>
  /** Every player release, newest first, with its file list. */
  loadReleases: () => Promise<Array<PlayerRelease & { base_url: string }>>
  signingKey: () => SigningKey | null
  mediaOrigins: string[]
  now?: () => Date
}

export function licensePayloadOf(row: LicenseRow): LicensePayload {
  return {
    v: 1,
    license: row.license_number,
    customer: row.customer_name,
    tier: row.tier,
    domains: row.domains,
    tours: row.space_ids,
    white_label: row.white_label,
    updates_until: row.updates_until,
    issued_at: row.created_at,
  }
}

export function signedLicenseFor(deps: SelfHostDeps, row: LicenseRow) {
  const key = deps.signingKey()
  if (!key) throw new SelfHostError(503, 'SIGNING_KEY_MISSING', 'Self-hosting is not set up on this server yet (no signing key). Ask Viewora support.')
  return signLicense(licensePayloadOf(row), key)
}

export async function buildPlan(deps: SelfHostDeps, row: LicenseRow, spaceId: string, via: 'dashboard' | 'sync' | 'staff'): Promise<ExportPlan> {
  if (row.status !== 'active') throw new SelfHostError(403, 'LICENSE_REVOKED', 'This license was revoked, so new exports are switched off. Copies already delivered keep working.')
  if (!row.space_ids.includes(spaceId)) throw new SelfHostError(404, 'TOUR_NOT_LICENSED', 'This tour is not part of the license.')

  const owned = (await deps.store.ownerSpaces(row.owner_user_id)).find(s => s.id === spaceId)
  if (!owned) throw new SelfHostError(404, 'TOUR_NOT_FOUND', 'This tour no longer belongs to the licensed account.')
  if (!owned.is_published) throw new SelfHostError(409, 'TOUR_NOT_PUBLISHED', 'Publish the tour on Viewora first: exports are made from the published version.')

  const tour = await deps.loadTour(owned.slug || owned.id)
  if (!tour?.space || tour.space.id !== spaceId) throw new SelfHostError(409, 'TOUR_UNAVAILABLE', 'The published tour could not be read. Try again in a minute.')

  // Only players that can check the current signing key: after a key rotation an older
  // player would show the badge on a license it cannot read.
  const kid = deps.signingKey()?.kid
  const all = await deps.loadReleases()
  const releases = all.filter(r => !r.key_ids || !kid || r.key_ids.includes(kid))
  if (all.length && !releases.length) {
    throw new SelfHostError(503, 'NO_PLAYER_FOR_KEY', `No player release can check signing key ${kid}. Build a release with that key first.`)
  }
  const picked = pickRelease(releases, row.updates_until)
  if (!picked) throw new SelfHostError(503, 'NO_PLAYER_RELEASE', 'No player release is available yet. Ask Viewora support.')
  if (!picked.covered && all.some(r => r.built_on <= row.updates_until)) {
    // Their entitled players predate the current key. Extending updates_until to the first
    // release with the key fixes it; see docs/self-hosting/runbook.md, "Rotating the key".
    throw new SelfHostError(409, 'PLAYER_NEEDS_UPDATE', "The player this license covers cannot read licenses signed with Viewora's current key. Ask Viewora support: we will update it at no charge.")
  }

  const license = signedLicenseFor(deps, row)
  const { tour: localTour, media, external } = rewriteTour(tour, deps.mediaOrigins)
  const tourSha = sha256Json(localTour)
  const fileCount = media.length + picked.release.files.length + 6
  const rec = await deps.store.insertExport({
    license_id: row.id, space_id: spaceId, via, player_version: picked.release.version, tour_sha256: tourSha, file_count: fileCount,
  })

  return {
    format: 'viewora-export-plan',
    v: 1,
    export: {
      id: rec.id,
      number: rec.export_number,
      created_at: rec.created_at,
      license: row.license_number,
      space_id: spaceId,
      slug: owned.slug || spaceId,
      title: owned.title || 'Virtual tour',
    },
    player: {
      version: picked.release.version,
      built_on: picked.release.built_on,
      base_url: picked.release.base_url,
      files: picked.release.files,
      covered: picked.covered,
    },
    tour: localTour,
    tour_sha256: tourSha,
    license,
    config: {
      leads: {
        mode: row.leads_mode,
        endpoint: row.leads_mode === 'client' ? row.leads_endpoint ?? '' : '',
        email: row.leads_email ?? '',
      },
      shareUrl: '',
    },
    media,
    external,
  }
}

// ── Wiring for the real server ────────────────────────────────────────────────

let releaseCache: { at: number; value: Array<PlayerRelease & { base_url: string }> } | null = null

export function defaultDeps(fastify: FastifyInstance, store: SelfHostStore): SelfHostDeps {
  const appUrl = (process.env.SELF_HOST_PLAYER_BASE_URL || process.env.APP_URL || 'https://app.viewora.software').replace(/\/+$/, '')
  const mediaOrigins = [...new Set([
    process.env.MEDIA_DOMAIN,
    'https://media.viewora.software',
    process.env.R2_ACCOUNT_ID ? `https://pub-${process.env.R2_ACCOUNT_ID}.r2.dev` : undefined,
  ].filter((v): v is string => Boolean(v)).map(v => (/^https?:\/\//.test(v) ? v : `https://${v}`).replace(/\/+$/, '')))]

  let key: SigningKey | null | undefined
  return {
    store,
    mediaOrigins,
    signingKey: () => {
      if (key === undefined) {
        try { key = parseSigningKey(process.env.SELF_HOST_SIGNING_KEY) } catch (err) {
          fastify.log.error({ err }, 'SELF_HOST_SIGNING_KEY is set but unreadable')
          key = null
        }
      }
      return key
    },
    loadTour: async (slug) => {
      const res = await fastify.inject({ method: 'GET', url: `/p/${encodeURIComponent(slug)}` })
      if (res.statusCode !== 200) return null
      return unwrapEnvelope(res.json())?.tour ?? null
    },
    loadReleases: async () => {
      if (releaseCache && Date.now() - releaseCache.at < 5 * 60_000) return releaseCache.value
      const base = `${appUrl}/self-host/player`
      const idx = await fetch(`${base}/releases.json`, { signal: AbortSignal.timeout(10_000) })
      if (!idx.ok) throw new SelfHostError(503, 'NO_PLAYER_RELEASE', 'The player release list could not be read. Try again in a minute.')
      const list = (await idx.json() as { releases: Array<{ version: string }> }).releases.slice(0, 20)
      const value = await Promise.all(list.map(async (r) => {
        const res = await fetch(`${base}/${r.version}/release.json`, { signal: AbortSignal.timeout(10_000) })
        if (!res.ok) throw new SelfHostError(503, 'NO_PLAYER_RELEASE', `Player release ${r.version} could not be read.`)
        return { ...(await res.json() as PlayerRelease), base_url: `${base}/${r.version}/` }
      }))
      releaseCache = { at: Date.now(), value }
      return value
    },
  }
}
