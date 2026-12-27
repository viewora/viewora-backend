// Dock open or folded on arrival: validated, served, and clear before the migration.
import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

import spacesRoutes from '../routes/spaces.js'
import { attachViewerOptions, viewerOptionsSchema } from '../utils/viewerOptions.js'

const SPACE_ID = '11111111-1111-4111-8111-111111111111'

test('only known dock values pass', () => {
  assert.equal(viewerOptionsSchema.safeParse({ dock: 'closed' }).success, true)
  assert.equal(viewerOptionsSchema.safeParse({ dock: 'open' }).success, true)
  assert.equal(viewerOptionsSchema.safeParse({ dock: 'sideways' }).success, false)
  assert.equal(viewerOptionsSchema.safeParse({ dock: 'open', script: 'x' }).success, false)
})

test('the opening animation is off unless set to a known style', () => {
  assert.equal(viewerOptionsSchema.safeParse({ intro: 'planet' }).success, true)
  assert.equal(viewerOptionsSchema.safeParse({}).success, true)
  assert.equal(viewerOptionsSchema.safeParse({ intro: 'spin' }).success, false)
})

test('the start scene must be a scene id', () => {
  assert.equal(viewerOptionsSchema.safeParse({ start_scene_id: '22222222-2222-4222-8222-222222222222' }).success, true)
  assert.equal(viewerOptionsSchema.safeParse({ start_scene_id: null }).success, true)
  assert.equal(viewerOptionsSchema.safeParse({ start_scene_id: 'kitchen' }).success, false)
})

test('guided-only scenes are a list of scene ids', () => {
  assert.equal(viewerOptionsSchema.safeParse({ guided_only_scene_ids: [SPACE_ID] }).success, true)
  assert.equal(viewerOptionsSchema.safeParse({ guided_only_scene_ids: [] }).success, true)
  assert.equal(viewerOptionsSchema.safeParse({ guided_only_scene_ids: ['furnace'] }).success, false)
  assert.equal(viewerOptionsSchema.safeParse({ guided_only_scene_ids: SPACE_ID }).success, false)
  assert.equal(viewerOptionsSchema.safeParse({ explore_only_scene_ids: [SPACE_ID] }).success, true)
  assert.equal(viewerOptionsSchema.safeParse({ explore_only_scene_ids: ['furnace'] }).success, false)
})

test('options land on the first settings row, and nothing is added when unreadable', () => {
  const space: any = { property_360_settings: [{ hfov_default: 90 }] }
  attachViewerOptions(space, { dock: 'closed' })
  assert.deepEqual(space.property_360_settings[0], { hfov_default: 90, viewer_options: { dock: 'closed' } })
  const untouched: any = { property_360_settings: [{ hfov_default: 90 }] }
  attachViewerOptions(untouched, undefined)
  assert.equal('viewer_options' in untouched.property_360_settings[0], false)
})

function supabaseStub(upsertError: unknown) {
  return {
    from(table: string) {
      const b: any = {}
      for (const m of ['select', 'eq', 'in', 'order', 'limit', 'upsert', 'update']) b[m] = () => b
      b.single = async () => table === 'properties' ? { data: { id: SPACE_ID }, error: null } : { data: upsertError ? null : { property_id: SPACE_ID }, error: upsertError }
      b.maybeSingle = b.single
      return b
    },
  }
}

async function buildApp(supabase: any) {
  const app = Fastify()
  app.decorate('authenticate', async (request: any) => { request.user = { sub: 'user-1' } })
  app.decorate('supabase', supabase)
  app.decorate('redis', null as any)
  await app.register(spacesRoutes, { prefix: '/spaces' })
  await app.ready()
  return app
}

test('saving the dock setting before the migration says which file to run', async () => {
  const app = await buildApp(supabaseStub({ code: 'PGRST204', message: "Could not find the 'viewer_options' column" }))
  const res = await app.inject({ method: 'PATCH', url: `/spaces/${SPACE_ID}/settings`, payload: { viewer_options: { dock: 'closed' } } })
  assert.equal(res.statusCode, 503)
  assert.match(res.json().statusMessage, /migration-viewer-options\.sql/)
})

test('a bad dock value is refused', async () => {
  const app = await buildApp(supabaseStub(null))
  const res = await app.inject({ method: 'PATCH', url: `/spaces/${SPACE_ID}/settings`, payload: { viewer_options: { dock: 'maybe' } } })
  assert.equal(res.statusCode, 400)
  const ok = await app.inject({ method: 'PATCH', url: `/spaces/${SPACE_ID}/settings`, payload: { viewer_options: { dock: 'closed' } } })
  assert.equal(ok.statusCode, 200)
})

test('scene viewing limits', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  assert.ok(viewerOptionsSchema.safeParse({ scene_limits: { [id]: { yaw: [2.5, -2.5], pitch: [-0.5, 0.8] } } }).success)
  assert.ok(viewerOptionsSchema.safeParse({ scene_limits: { [id]: { yaw: [-1, 1] } } }).success)
  assert.ok(!viewerOptionsSchema.safeParse({ scene_limits: { [id]: { pitch: [0.5, -0.5] } } }).success)
  assert.ok(!viewerOptionsSchema.safeParse({ scene_limits: { [id]: { yaw: [-4, 1] } } }).success)
  assert.ok(!viewerOptionsSchema.safeParse({ scene_limits: { 'not-a-uuid': {} } }).success)
  assert.ok(!viewerOptionsSchema.safeParse({ scene_limits: { [id]: { css: 'x' } } }).success)
})

test('the branded sidebar: known settings pass, anything else is refused', () => {
  const sidebar = {
    enabled: true, position: 'right', default_state: 'open', width: 'wide', visitor_can_move: true, remember_visitor_state: false,
    theme: { bg_color: '#141a21', bg_opacity: 0.86, blur_px: 20, accent_color: '#c59b27', text_color: null, border_radius: 'rounded', logo_backdrop: 'none' },
    sections: ['logo', 'categories', 'contact'], hidden_sections: ['contact'],
    brand: { show_logo: true, display_name: null, tagline: null, website_url: 'example.com', credit_text: null },
    navigation: {
      style: 'drilldown', show_search: true, show_floor_tabs: true, show_counts: true, show_thumbnails: false, show_scene_title: true, all_label: 'All areas',
      categories: [{ id: 'cat_1', label: 'Outside', parent_id: null, group_name: 'Outside', scene_ids: [SPACE_ID], accent_color: null, default_expanded: true, tags: [] }],
    },
  }
  const ok = (s: unknown) => viewerOptionsSchema.safeParse({ dock: 'open', sidebar: s }).success
  assert.equal(ok(sidebar), true)
  assert.equal(ok(null), true)
  assert.equal(ok({ ...sidebar, theme: { ...sidebar.theme, bg_color: 'red;}' } }), false)
  assert.equal(ok({ ...sidebar, sections: ['script'] }), false)
  assert.equal(ok({ ...sidebar, html: '<b>' }), false)
})
