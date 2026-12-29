import test from 'node:test'
import assert from 'node:assert/strict'

import { CreateHotspotBodySchema, HotspotContentSchema } from '../routes/hotspots.js'

const tri = [{ yaw: 0, pitch: 0 }, { yaw: 0.2, pitch: 0 }, { yaw: 0.1, pitch: -0.2 }]

test('a highlight keeps its outline, display, view and facts', () => {
  const r = HotspotContentSchema.safeParse({
    kind: 'object', points: tri, text: 'Seats twelve', display: 'focus', tag: 'Seating', ask: false,
    view: { yaw: 0.1, pitch: -0.1, zoom: 55 }, facts: [{ label: 'Capacity', value: '12 people' }],
  })
  assert.ok(r.success)
  assert.equal(r.data.display, 'focus')
  assert.equal(r.data.facts?.[0]?.value, '12 people')
})

test('a highlight needs 3 points', () => {
  assert.equal(HotspotContentSchema.safeParse({ kind: 'area', points: tri.slice(0, 2) }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ kind: 'area' }).success, false)
})

test('highlight fields are checked', () => {
  assert.equal(HotspotContentSchema.safeParse({ kind: 'object', points: tri, display: 'glow' }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ kind: 'object', points: tri, view: { yaw: 0, pitch: 0, zoom: 300 } }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ kind: 'object', points: tri, facts: [{ label: ' ', value: 'x' }] }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ kind: 'object', points: tri, facts: Array(9).fill({ label: 'a', value: 'b' }) }).success, false)
})

test('land kinds are unchanged', () => {
  assert.ok(HotspotContentSchema.safeParse({ kind: 'beacon' }).success)
  assert.equal(HotspotContentSchema.safeParse({ kind: 'plot', points: tri.slice(0, 2) }).success, false)
})

test('navigation colour is kept and limited to the swatches', () => {
  const r = HotspotContentSchema.safeParse({ icon: 'nav-floor-stairs-up', nav_color: 'blue' })
  assert.ok(r.success)
  assert.equal(r.data.nav_color, 'blue')
  assert.equal(HotspotContentSchema.safeParse({ nav_color: 'purple' }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ nav_color: '#ff0000;background:url(x)' }).success, false)
})

test('floor label is short letters and digits only', () => {
  const r = HotspotContentSchema.safeParse({ icon: 'nav-floor-lift', floor_label: 'lg' })
  assert.ok(r.success)
  assert.equal(r.data.floor_label, 'LG')
  assert.equal(HotspotContentSchema.safeParse({ floor_label: 'LEVEL' }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ floor_label: '<b>' }).success, false)
})

test('info card look: the five styles and named colours pass, anything else is refused', () => {
  for (const card_style of ['reveal', 'bubble', 'note', 'flip', 'tip']) {
    assert.equal(HotspotContentSchema.safeParse({ card_style, card_color: 'amber' }).success, true)
  }
  assert.equal(HotspotContentSchema.safeParse({ card_style: 'spin' }).success, false)
  // any #rrggbb is fine; anything else (CSS injection, names) is not
  assert.equal(HotspotContentSchema.safeParse({ card_style: 'reveal', card_color: '#ff0000' }).success, true)
  assert.equal(HotspotContentSchema.safeParse({ card_style: 'reveal', card_color: 'red;background:url(x)' }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ card_style: 'reveal', card_color: 'purple' }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ card_style: 'tip', card_icon_color: 'dark' }).success, true)
  assert.equal(HotspotContentSchema.safeParse({ card_style: 'tip', card_icon_color: '#00ff00' }).success, true)
  assert.equal(HotspotContentSchema.safeParse({ card_style: 'tip', card_icon_color: 'url(x)' }).success, false)
})

test('info card video: YouTube links pass, other sites are refused', () => {
  for (const video_url of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ', 'https://youtube.com/shorts/dQw4w9WgXcQ', 'https://m.youtube.com/watch?feature=x&v=dQw4w9WgXcQ']) {
    assert.equal(HotspotContentSchema.safeParse({ video_url }).success, true, video_url)
  }
  for (const video_url of ['https://vimeo.com/123', 'http://youtu.be/dQw4w9WgXcQ', 'javascript:alert(1)', 'https://evil.com/youtube.com/watch?v=dQw4w9WgXcQ']) {
    assert.equal(HotspotContentSchema.safeParse({ video_url }).success, false, video_url)
  }
})

test('highlights: order and hidden', () => {
  const pts = [{ yaw: 0, pitch: 0 }, { yaw: 0.1, pitch: 0 }, { yaw: 0.1, pitch: 0.1 }]
  assert.ok(HotspotContentSchema.safeParse({ kind: 'object', points: pts, order: 3, hidden: true }).success)
  assert.ok(!HotspotContentSchema.safeParse({ kind: 'object', points: pts, order: -1 }).success)
  assert.ok(!HotspotContentSchema.safeParse({ kind: 'object', points: pts, order: 1.5 }).success)
})

test('background editor tools can provide a safe request-only idempotency key', () => {
  const base = { type: 'info', yaw: 0, pitch: 0, label: 'Feature' }
  assert.equal(CreateHotspotBodySchema.safeParse({ ...base, idempotency_key: 'autolink_run_123456_info_1' }).success, true)
  assert.equal(CreateHotspotBodySchema.safeParse({ ...base, idempotency_key: 'short' }).success, false)
  assert.equal(CreateHotspotBodySchema.safeParse({ ...base, idempotency_key: 'bad key with spaces' }).success, false)
})

// ── Screens ──
const quad = [{ yaw: 0, pitch: 0.2 }, { yaw: 0.4, pitch: 0.2 }, { yaw: 0.4, pitch: -0.1 }, { yaw: 0, pitch: -0.1 }]

test('a screen keeps its corners and a normalised source', () => {
  for (const screen of [
    { source: 'youtube', src: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90', play: 'auto' },
    { source: 'vimeo', src: 'https://player.vimeo.com/video/76979871?h=abc123def0' },
    { source: 'maps', src: 'https://maps.google.com/maps?q=-1.2610,36.8027%20(Sarit%20Centre)&z=17&t=k&output=embed' },
    { source: 'maps', src: 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3988.8!2d36.80!3d-1.26' },
    { source: 'image', src: 'https://media.viewora.software/spaces/x/hotspot-images/1-a.jpg', fit: 'contain', frame: 'mat' },
    { source: 'video', src: 'https://media.viewora.software/spaces/x/hotspot-videos/1-a.mp4', frame: 'bezel' },
  ]) {
    const r = HotspotContentSchema.safeParse({ kind: 'screen', corners: quad, screen })
    assert.ok(r.success, JSON.stringify(screen))
    assert.deepEqual(r.data.screen, screen)
  }
})

test('a screen may be saved before its content is chosen, but needs 4 corners', () => {
  assert.ok(HotspotContentSchema.safeParse({ kind: 'screen', corners: quad }).success)
  assert.equal(HotspotContentSchema.safeParse({ kind: 'screen' }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ kind: 'screen', corners: quad.slice(0, 3) }).success, false)
})

test('a screen never frames an arbitrary site', () => {
  const bad = [
    { source: 'maps', src: 'https://evil.example/maps/embed?pb=!1m18' },
    { source: 'maps', src: 'https://maps.google.com/maps?q=x&output=embed&next=https://evil.example' },
    { source: 'youtube', src: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x' },
    { source: 'youtube', src: 'https://youtu.be/dQw4w9WgXcQ' },
    { source: 'vimeo', src: 'https://vimeo.com/76979871' },
    { source: 'image', src: 'http://media.viewora.software/a.jpg' },
    { source: 'image', src: 'javascript:alert(1)' },
    { source: 'iframe', src: 'https://example.com' },
  ]
  for (const screen of bad) assert.equal(HotspotContentSchema.safeParse({ kind: 'screen', corners: quad, screen }).success, false, JSON.stringify(screen))
  assert.equal(HotspotContentSchema.safeParse({ kind: 'screen', corners: quad, screen: { source: 'image', src: 'https://a.b/c.jpg', frame: 'neon' } }).success, false)
})

test('screen settings only go on a screen', () => {
  assert.equal(HotspotContentSchema.safeParse({ kind: 'object', points: tri, screen: { source: 'image', src: 'https://a.b/c.jpg' } }).success, false)
})

test('a door link keeps its traced corners and arrival view, and needs the corners', () => {
  const quad = [...tri, { yaw: -0.1, pitch: -0.2 }]
  const r = HotspotContentSchema.safeParse({ link_style: 'door', corners: quad, view: { yaw: 1.2, pitch: 0, zoom: 40 } })
  assert.ok(r.success)
  assert.equal(r.data.link_style, 'door')
  assert.equal(r.data.view?.yaw, 1.2)
  assert.equal(HotspotContentSchema.safeParse({ link_style: 'door' }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ link_style: 'door', points: tri }).success, false)
  assert.equal(HotspotContentSchema.safeParse({ link_style: 'portal', corners: quad }).success, false)
  assert.ok(HotspotContentSchema.safeParse({ link_style: 'interior' }).success)
  const versions = (names?: string[]) => HotspotContentSchema.safeParse({ link_style: 'versions', versions: names, view: { yaw: 0.1, pitch: 0, zoom: 50 } })
  assert.deepEqual((versions([' With people ', 'Without people']).data as any).versions, ['With people', 'Without people'])
  for (const bad of [undefined, ['Day'], ['Day', ' '], ['Day', 'day'], ['Day', 'x'.repeat(21)]]) assert.equal(versions(bad).success, false)
})
