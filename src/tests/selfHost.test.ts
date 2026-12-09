import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import selfHostRoutes from '../routes/selfHost.js'
import selfHostAdmin from '../routes/selfHostAdmin.js'
import {
  generateSigningKey, generateSyncToken, hashSyncToken, licenseNumber, normaliseDomain, parseSigningKey,
  parseSyncToken, signLicense, verifyLicenseFile, type LicensePayload,
} from '../selfhost/license.js'
import { localPathFor, pickRelease, rewriteTour, tileUrls } from '../selfhost/exportPlan.js'
import { memorySelfHostStore } from '../selfhost/store.js'
import { keepsOwnShape } from '../utils/ownShapeRoutes.js'

const MEDIA = 'https://media.example.test'
const OWNER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const SPACE = '33333333-3333-4333-8333-333333333333'
const DRAFT = '44444444-4444-4444-8444-444444444444'
const FOREIGN = '55555555-5555-4555-8555-555555555555'

const payload = (over: Partial<LicensePayload> = {}): LicensePayload => ({
  v: 1, license: 'VO-SH-000001', customer: 'Acme Ltd', tier: 'static', domains: ['acme.co.ke'],
  tours: [SPACE], white_label: true, updates_until: '2027-12-31', issued_at: '2026-12-09T00:00:00Z', ...over,
})

// ── license signing ──────────────────────────────────────────────────────────

test('a signed license verifies with its public key and fails when anything changes', () => {
  const { env, publicRaw } = generateSigningKey('k1')
  const key = parseSigningKey(env)!
  assert.equal(key.kid, 'k1')
  assert.equal(key.publicRaw, publicRaw)
  const file = signLicense(payload(), key)
  assert.equal(file.format, 'viewora-license')
  assert.deepEqual(verifyLicenseFile(file, { k1: publicRaw }), payload())

  // Tampered payload: white-label switched on for another domain
  const forged = { ...file, payload: Buffer.from(JSON.stringify(payload({ domains: ['evil.example'] }))).toString('base64url') }
  assert.equal(verifyLicenseFile(forged, { k1: publicRaw }), null)
  // Another key, or an unknown key id
  assert.equal(verifyLicenseFile(file, { k1: generateSigningKey('k1').publicRaw }), null)
  assert.equal(verifyLicenseFile({ ...file, kid: 'k9' }, { k1: publicRaw }), null)
})

test('signing refuses a license with no tours or a bad date', () => {
  const key = parseSigningKey(generateSigningKey('k1').env)!
  assert.throws(() => signLicense(payload({ tours: [] }), key), /at least one tour/)
  assert.throws(() => signLicense(payload({ updates_until: '31/12/2027' }), key), /YYYY-MM-DD/)
})

test('the signing key setting is read strictly', () => {
  assert.equal(parseSigningKey(undefined), null)
  assert.throws(() => parseSigningKey('no-colon'), /kid/)
  assert.throws(() => parseSigningKey('bad id!:AAAA'), /letters/)
})

test('domains are normalised to bare hostnames and junk is refused', () => {
  assert.equal(normaliseDomain('https://Tours.Acme.co.ke/vr/'), 'tours.acme.co.ke')
  assert.equal(normaliseDomain('*.acme.co.ke'), 'acme.co.ke')
  assert.equal(normaliseDomain('acme.co.ke:8443'), 'acme.co.ke')
  assert.equal(normaliseDomain('localhost'), null)
  assert.equal(normaliseDomain('not a domain'), null)
  assert.equal(normaliseDomain('-bad-.com'), null)
})

test('sync tokens: random, hashed, and only well-formed Bearer values parse', () => {
  const a = generateSyncToken(), b = generateSyncToken()
  assert.notEqual(a.token, b.token)
  assert.match(a.token, /^vosh_[A-Za-z0-9_-]{43}$/)
  assert.equal(a.hash, hashSyncToken(a.token))
  assert.equal(parseSyncToken(`Bearer ${a.token}`), a.token)
  assert.equal(parseSyncToken(`Bearer ${a.token}x`), null)
  assert.equal(parseSyncToken('Bearer vo_live_abc'), null)
  assert.equal(parseSyncToken(undefined), null)
  assert.equal(licenseNumber(42), 'VO-SH-000042')
})

// ── export plan ──────────────────────────────────────────────────────────────

test('media paths never climb out of the export folder', () => {
  assert.equal(localPathFor(`${MEDIA}/spaces/a/thumb.jpg?v=2`, [MEDIA]), 'media/spaces/a/thumb.jpg')
  assert.equal(localPathFor(`${MEDIA}/spaces/../../etc/passwd`, [MEDIA]), null)
  assert.equal(localPathFor(`${MEDIA}/spaces//x.jpg`, [MEDIA]), null)
  assert.equal(localPathFor(`${MEDIA}/a/%2e%2e/x.jpg`, [MEDIA]), 'media/a/%2e%2e/x.jpg') // stays a literal name on disk
  assert.equal(localPathFor('https://elsewhere.test/x.jpg', [MEDIA]), null)
})

const scene = (id: string, extra: any = {}) => ({
  id, name: id,
  thumbnail_url: `${MEDIA}/spaces/s/scenes/${id}/thumbnail.jpg`,
  raw_image_url: `${MEDIA}/users/u/raw-${id}.jpg`,
  tile_manifest_url: `${MEDIA}/spaces/s/scenes/${id}/tiles`, tile_cols: 4, tile_rows: 2,
  tile_medium_manifest_url: `${MEDIA}/spaces/s/scenes/${id}/tiles_medium`, tile_medium_cols: 2, tile_medium_rows: 1,
  tile_medium_ktx2_manifest_url: null,
  hotspots: [{ id: 'h1', type: 'info', content: { body: `See <img src="${MEDIA}/spaces/s/info.webp"> and https://youtube.com/watch?v=1` } }],
  ...extra,
})

const sampleTour = () => ({
  space: { id: SPACE, slug: 'acme-house', title: 'Acme House', logo_url: `${MEDIA}/spaces/s/logo.png`, branding_enabled: false },
  scenes: [scene('a'), scene('b', { tile_medium_ktx2_manifest_url: `${MEDIA}/spaces/s/scenes/b/tiles_medium_ktx2` })],
  journeys: [{ chapters: [{ actions: [{ audio: `${MEDIA}/narration/j1/line-1.mp3` }] }] }],
  floor_plans: [{ image_url: `${MEDIA}/spaces/s/plan.webp` }],
  share_image: { url: 'https://api.viewora.software/embed/acme/poster.jpg' },
  seller: { full_name: 'Owner', avatar_url: 'https://lh3.googleusercontent.com/a/photo' },
})

test('tile lists follow the grid the processor cut', () => {
  const s = scene('a')
  assert.equal(tileUrls(s).length, 2 * 1 + 4 * 2)
  assert.ok(tileUrls(s).includes(`${MEDIA}/spaces/s/scenes/a/tiles/3_1.webp`))
  assert.deepEqual(tileUrls({ tile_manifest_url: 'x', tile_cols: 9999, tile_rows: 1 }), [])
})

test('rewriting makes every media address relative and lists each file once', () => {
  const input = sampleTour()
  const { tour, media, external } = rewriteTour(input, [MEDIA])
  const json = JSON.stringify(tour)
  assert.ok(!json.includes(MEDIA), 'no media origin left in the tour')
  assert.equal(input.space.logo_url.startsWith(MEDIA), true, 'the input is not changed')
  assert.equal(tour.space.logo_url, 'media/spaces/s/logo.png')
  assert.equal(tour.scenes[0].tile_manifest_url, 'media/spaces/s/scenes/a/tiles')
  assert.equal(tour.scenes[0].raw_image_url, null, 'the 40 MB original is not shipped when a thumbnail exists')
  assert.match(tour.scenes[0].hotspots[0].content.body, /src="media\/spaces\/s\/info\.webp"/)
  assert.equal(tour.journeys[0].chapters[0].actions[0].audio, 'media/narration/j1/line-1.mp3')
  assert.equal(tour.share_image, undefined)
  assert.equal(tour.seller.avatar_url, null, 'no outside profile photo')

  const paths = media.map(m => m.path)
  assert.equal(new Set(paths).size, paths.length)
  assert.ok(paths.includes('media/narration/j1/line-1.mp3'), 'guided-tour narration is packaged')
  assert.ok(paths.includes('media/spaces/s/plan.webp'))
  assert.ok(paths.includes('media/spaces/s/scenes/b/tiles_medium_ktx2/1_0.ktx2'))
  assert.ok(!paths.includes('media/spaces/s/scenes/a/tiles'), 'tile folders are not files')
  assert.ok(!paths.some(p => p.includes('raw-')))
  // 2 thumbnails + logo + info image + narration + plan + tiles (10 for a, 12 for b)
  assert.equal(media.length, 6 + 10 + 12)
  assert.deepEqual(external, ['https://youtube.com'])
})

test('a license keeps the newest player made before its updates ended (perpetual)', () => {
  const releases = [
    { version: '1.2.0', built_on: '2027-06-01' },
    { version: '1.1.0', built_on: '2027-01-10' },
    { version: '1.0.0', built_on: '2026-12-09' },
  ]
  assert.deepEqual(pickRelease(releases, '2027-12-31'), { release: releases[0], covered: true })
  assert.deepEqual(pickRelease(releases, '2027-03-01'), { release: releases[1], covered: true })
  assert.deepEqual(pickRelease(releases, '2026-12-09'), { release: releases[2], covered: true })
  assert.deepEqual(pickRelease(releases, '2026-01-01'), { release: releases[2], covered: false })
  assert.equal(pickRelease([], '2027-01-01'), null)
})

test('sync responses keep their own shape; owner and admin ones use the envelope', () => {
  assert.equal(keepsOwnShape('/self-host/sync/license'), true)
  assert.equal(keepsOwnShape('/self-host/sync/plan/x'), true)
  assert.equal(keepsOwnShape('/self-host/licenses'), false)
  assert.equal(keepsOwnShape('/admin/self-host'), false)
})

// ── routes ───────────────────────────────────────────────────────────────────

async function app() {
  process.env.ADMIN_SECRET = 'test-admin-secret'
  const signing = generateSigningKey('k1')
  const key = parseSigningKey(signing.env)!
  const mem = memorySelfHostStore({
    spaces: [
      { user_id: OWNER, id: SPACE, slug: 'acme-house', title: 'Acme House', is_published: true },
      { user_id: OWNER, id: DRAFT, slug: 'acme-draft', title: 'Draft', is_published: false },
      { user_id: OTHER, id: FOREIGN, slug: 'other', title: 'Other', is_published: true },
    ],
    owners: [{ id: OWNER, email: 'owner@acme.co.ke', full_name: 'Owner', company_name: 'Acme' }, { id: OTHER, email: 'o@x.test', full_name: 'X', company_name: null }],
  })
  const deps = {
    signingKey: () => key,
    mediaOrigins: [MEDIA],
    loadTour: async (slug: string) => (slug === 'acme-house' ? sampleTour() : null),
    loadReleases: async () => [
      { version: '1.0.0', built_on: '2026-12-09', base_url: 'https://app.test/self-host/player/1.0.0/', files: [{ path: 'viewora-player.js', size: 10, sha256: 'a'.repeat(64) }] },
    ],
  }
  const f = Fastify()
  f.decorate('authenticate', async (req: any, reply: any) => {
    const who = req.headers['x-test-user']
    if (!who) return reply.code(401).send({ statusMessage: 'Unauthorized' })
    req.user = { sub: who }
  })
  await f.register(selfHostRoutes, { prefix: '/self-host', store: mem.store, deps })
  await f.register(selfHostAdmin, { prefix: '/admin/self-host', store: mem.store, deps, now: () => new Date('2026-12-09T10:00:00Z') })
  await f.ready()
  const admin = { authorization: 'Bearer test-admin-secret', 'x-admin-id': '0f0f0f0f-0000-4000-8000-000000000001' }
  return { f, mem, admin, publicRaw: signing.publicRaw }
}

const createBody = (over: any = {}) => ({
  customer_name: 'Acme Ltd', owner_user_id: OWNER, tier: 'connected', domains: ['https://Tours.Acme.co.ke/'],
  space_ids: [SPACE, DRAFT], white_label: true, updates_until: '2027-12-09', leads_mode: 'client',
  leads_endpoint: 'https://acme.co.ke/api/leads', ...over,
})

test('admin routes need the admin secret', async () => {
  const { f } = await app()
  const res = await f.inject({ method: 'GET', url: '/admin/self-host' })
  assert.equal(res.statusCode, 401)
})

test('issuing a license checks domains, tours, dates and enquiries, and returns the token once', async () => {
  const { f, admin, mem } = await app()
  const bad = async (body: any, code: string) => {
    const res = await f.inject({ method: 'POST', url: '/admin/self-host', headers: admin, payload: body })
    assert.equal(res.statusCode, 400, `${code}: ${res.body}`)
    assert.equal(res.json().code, code)
  }
  await bad(createBody({ domains: ['not a domain'] }), 'BAD_DOMAIN')
  await bad(createBody({ updates_until: '2026-01-01' }), 'BAD_DATE')
  await bad(createBody({ space_ids: [FOREIGN] }), 'TOUR_NOT_OWNED')
  await bad(createBody({ leads_endpoint: undefined }), 'LEADS_ENDPOINT_MISSING')
  await bad(createBody({ leads_mode: 'email' }), 'LEADS_EMAIL_MISSING')

  const res = await f.inject({ method: 'POST', url: '/admin/self-host', headers: admin, payload: createBody() })
  assert.equal(res.statusCode, 201, res.body)
  const out = res.json()
  assert.match(out.sync_token, /^vosh_/)
  assert.equal(out.license.license_number, 'VO-SH-000001')
  assert.deepEqual(out.license.domains, ['tours.acme.co.ke'])
  assert.equal(out.license.sync_token_hash, undefined, 'the hash never leaves the server')
  assert.equal(mem.licenses[0].sync_token_hash, hashSyncToken(out.sync_token))

  const list = await f.inject({ method: 'GET', url: '/admin/self-host', headers: admin })
  assert.equal(list.json().licenses[0].owner.email, 'owner@acme.co.ke')
  assert.ok(!list.body.includes(mem.licenses[0].sync_token_hash!))
})

test('owners export their own published tours; plans are signed, numbered and relative', async () => {
  const { f, admin, publicRaw } = await app()
  const created = (await f.inject({ method: 'POST', url: '/admin/self-host', headers: admin, payload: createBody() })).json()
  const id = created.license.id

  const mine = await f.inject({ method: 'GET', url: '/self-host/licenses', headers: { 'x-test-user': OWNER } })
  assert.equal(mine.statusCode, 200)
  assert.equal(mine.json().licenses.length, 1)
  assert.equal(mine.json().licenses[0].tours.find((t: any) => t.id === DRAFT).is_published, false)
  const theirs = await f.inject({ method: 'GET', url: '/self-host/licenses', headers: { 'x-test-user': OTHER } })
  assert.equal(theirs.json().licenses.length, 0)

  const other = await f.inject({ method: 'POST', url: `/self-host/licenses/${id}/plan/${SPACE}`, headers: { 'x-test-user': OTHER } })
  assert.equal(other.statusCode, 404, 'someone else\'s license looks like no license')
  const draft = await f.inject({ method: 'POST', url: `/self-host/licenses/${id}/plan/${DRAFT}`, headers: { 'x-test-user': OWNER } })
  assert.equal(draft.statusCode, 409)
  assert.equal(draft.json().code, 'TOUR_NOT_PUBLISHED')

  const res = await f.inject({ method: 'POST', url: `/self-host/licenses/${id}/plan/${SPACE}`, headers: { 'x-test-user': OWNER } })
  assert.equal(res.statusCode, 200, res.body)
  const plan = res.json()
  assert.equal(plan.format, 'viewora-export-plan')
  assert.equal(plan.export.number, 1)
  assert.equal(plan.player.version, '1.0.0')
  assert.equal(plan.config.leads.endpoint, 'https://acme.co.ke/api/leads')
  assert.ok(!JSON.stringify(plan.tour).includes(MEDIA))
  const lic = verifyLicenseFile(plan.license, { k1: publicRaw })
  assert.ok(lic)
  assert.deepEqual(lic!.domains, ['tours.acme.co.ke'])
  assert.equal(lic!.white_label, true)
  assert.ok(!JSON.stringify(plan).includes('PRIVATE'), 'no private key material')

  const again = await f.inject({ method: 'POST', url: `/self-host/licenses/${id}/plan/${SPACE}`, headers: { 'x-test-user': OWNER } })
  assert.equal(again.json().export.number, 2)
})

test('the sync script needs a connected license token; revoking stops exports but not delivered copies', async () => {
  const { f, admin } = await app()
  const created = (await f.inject({ method: 'POST', url: '/admin/self-host', headers: admin, payload: createBody() })).json()
  const auth = { authorization: `Bearer ${created.sync_token}` }

  assert.equal((await f.inject({ method: 'GET', url: '/self-host/sync/license' })).statusCode, 401)
  assert.equal((await f.inject({ method: 'GET', url: '/self-host/sync/license', headers: { authorization: `Bearer vosh_${'x'.repeat(43)}` } })).statusCode, 401)

  const info = await f.inject({ method: 'GET', url: '/self-host/sync/license', headers: auth })
  assert.equal(info.statusCode, 200, info.body)
  assert.equal(info.json().tours.length, 2)
  const plan = await f.inject({ method: 'POST', url: `/self-host/sync/plan/${SPACE}`, headers: auth })
  assert.equal(plan.statusCode, 200)
  assert.equal((await f.inject({ method: 'POST', url: `/self-host/sync/plan/${FOREIGN}`, headers: auth })).json().code, 'TOUR_NOT_LICENSED')

  // Rotating the token retires the old one
  const rotated = (await f.inject({ method: 'POST', url: `/admin/self-host/${created.license.id}/token`, headers: admin })).json()
  assert.equal((await f.inject({ method: 'GET', url: '/self-host/sync/license', headers: auth })).statusCode, 401)
  const auth2 = { authorization: `Bearer ${rotated.sync_token}` }
  assert.equal((await f.inject({ method: 'GET', url: '/self-host/sync/license', headers: auth2 })).statusCode, 200)

  const revoked = await f.inject({ method: 'POST', url: `/admin/self-host/${created.license.id}/revoke`, headers: admin, payload: { reason: 'Contract ended' } })
  assert.equal(revoked.json().license.status, 'revoked')
  assert.equal((await f.inject({ method: 'GET', url: '/self-host/sync/license', headers: auth2 })).statusCode, 401, 'revoking clears the token')
  const owner = await f.inject({ method: 'POST', url: `/self-host/licenses/${created.license.id}/plan/${SPACE}`, headers: { 'x-test-user': OWNER } })
  assert.equal(owner.statusCode, 403)
  assert.equal(owner.json().code, 'LICENSE_REVOKED')
  const edit = await f.inject({ method: 'PATCH', url: `/admin/self-host/${created.license.id}`, headers: admin, payload: { white_label: false } })
  assert.equal(edit.statusCode, 409)
})

test('static licenses have no token; switching tiers adds or removes it', async () => {
  const { f, admin } = await app()
  const created = (await f.inject({ method: 'POST', url: '/admin/self-host', headers: admin, payload: createBody({ tier: 'static' }) })).json()
  assert.equal(created.sync_token, null)
  const up = (await f.inject({ method: 'PATCH', url: `/admin/self-host/${created.license.id}`, headers: admin, payload: { tier: 'connected' } })).json()
  assert.match(up.sync_token, /^vosh_/)
  const down = (await f.inject({ method: 'PATCH', url: `/admin/self-host/${created.license.id}`, headers: admin, payload: { tier: 'static' } })).json()
  assert.equal(down.license.sync_enabled, false)
  assert.equal((await f.inject({ method: 'GET', url: '/self-host/sync/license', headers: { authorization: `Bearer ${up.sync_token}` } })).statusCode, 401)
})

test('prices are placeholders until staff set whole-number amounts', async () => {
  const { f, admin } = await app()
  const list = (await f.inject({ method: 'GET', url: '/admin/self-host/prices', headers: admin })).json()
  assert.equal(list.prices[0].amount_kes, null)
  const bad = await f.inject({ method: 'PATCH', url: '/admin/self-host/prices/static_export', headers: admin, payload: { amount_kes: 15000.5 } })
  assert.equal(bad.statusCode, 400)
  const ok = await f.inject({ method: 'PATCH', url: '/admin/self-host/prices/static_export', headers: admin, payload: { amount_kes: 15000 } })
  assert.equal(ok.json().price.amount_kes, 15000)
  assert.equal((await f.inject({ method: 'PATCH', url: '/admin/self-host/prices/nope', headers: admin, payload: { amount_kes: 1 } })).statusCode, 404)
})

test('staff can check a license file a client sends in', async () => {
  const { f, admin } = await app()
  const created = (await f.inject({ method: 'POST', url: '/admin/self-host', headers: admin, payload: createBody() })).json()
  const file = (await f.inject({ method: 'GET', url: `/admin/self-host/${created.license.id}/license.json`, headers: admin })).json().file
  const ok = (await f.inject({ method: 'POST', url: '/admin/self-host/verify', headers: admin, payload: { file } })).json()
  assert.equal(ok.valid, true)
  assert.equal(ok.newest_covered_player, '1.0.0')
  const tampered = { ...file, sig: file.sig.slice(0, -4) + 'AAAA' }
  assert.equal((await f.inject({ method: 'POST', url: '/admin/self-host/verify', headers: admin, payload: { file: tampered } })).json().valid, false)
})

test('a failing audit write never loses a new license or its one-time token', async () => {
  const { f, mem, admin } = await app()
  // The test app has no Supabase client, so the audit insert throws.
  const res = await f.inject({ method: 'POST', url: '/admin/self-host', headers: { ...admin, 'x-admin-id': OWNER }, payload: createBody() })
  assert.equal(res.statusCode, 201, res.body)
  const body = res.json().data ?? res.json()
  assert.match(body.sync_token, /^vosh_/)
  assert.equal((await mem.store.listLicenses()).length, 1)
  await f.close()
})

test('the public price list shows labels and amounts only, and needs no login', async () => {
  const { f } = await app()
  const res = await f.inject({ method: 'GET', url: '/self-host/prices' })
  assert.equal(res.statusCode, 200)
  const prices = (res.json().data ?? res.json()).prices
  assert.ok(prices.length >= 1)
  for (const p of prices) assert.deepEqual(Object.keys(p).sort(), ['amount_kes', 'amount_usd_cents', 'key', 'label', 'note', 'unit'])
  await f.close()
})

test('after a key rotation, exports only use players that can read the new key', async () => {
  const { buildPlan } = await import('../selfhost/service.js')
  const key2 = parseSigningKey(generateSigningKey('k2').env)!
  const mem = memorySelfHostStore({
    spaces: [{ user_id: OWNER, id: SPACE, slug: 'acme-house', title: 'Acme House', is_published: true }],
    owners: [{ id: OWNER, email: 'owner@acme.co.ke', full_name: 'Owner', company_name: 'Acme' }],
  })
  const rel = (version: string, built_on: string, key_ids: string[]) =>
    ({ version, built_on, key_ids, base_url: `https://app.test/self-host/player/${version}/`, files: [{ path: 'viewora-player.js', size: 1, sha256: 'a'.repeat(64) }] })
  const releases = [rel('1.2.0', '2027-06-01', ['k1', 'k2']), rel('1.1.0', '2027-01-10', ['k1']), rel('1.0.0', '2026-12-09', ['k1'])]
  const deps = { store: mem.store, mediaOrigins: [MEDIA], signingKey: () => key2, loadTour: async () => sampleTour(), loadReleases: async () => releases }
  const base = { customer_name: 'Acme', contact_email: null, owner_user_id: OWNER, tier: 'static' as const, domains: ['acme.co.ke'], space_ids: [SPACE], white_label: false, leads_mode: 'off' as const, leads_endpoint: null, leads_email: null, sync_token_prefix: null, sync_token_hash: null, notes: null }

  // Updates run past the first k2 player: they get it.
  const current = await mem.store.insertLicense({ ...base, updates_until: '2027-12-31' })
  assert.equal((await buildPlan(deps, current, SPACE, 'staff')).player.version, '1.2.0')

  // Updates ended before any k2 player: refuse clearly instead of shipping a license their player can't read.
  const ended = await mem.store.insertLicense({ ...base, updates_until: '2027-02-01' })
  await assert.rejects(buildPlan(deps, ended, SPACE, 'staff'), (e: any) => e.code === 'PLAYER_NEEDS_UPDATE')

  // No release knows the key at all: staff are told to build one.
  const noKeyDeps = { ...deps, loadReleases: async () => releases.slice(1) }
  await assert.rejects(buildPlan(noKeyDeps, current, SPACE, 'staff'), (e: any) => e.code === 'NO_PLAYER_FOR_KEY')
})
