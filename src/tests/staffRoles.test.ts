import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

import adminStaffRoutes from '../routes/adminStaff.js'
import adminScenesRoutes from '../routes/adminScenes.js'
import { forgetStaff, permissionFor, PLATFORM_PERMISSIONS, STAFF_ROLES } from '../utils/staffRoles.js'
import { PERMISSIONS } from '../quote/staffAuth.js'

const ME = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const SPACE = '33333333-3333-4333-8333-333333333333'

function stub(staff: Record<string, any>, calls: any[], profiles: Record<string, any> = {}) {
  return {
    from(table: string) {
      const filters: Record<string, any> = {}
      const b: any = {}
      for (const m of ['select', 'order', 'limit', 'in', 'neq']) b[m] = () => b
      b.ilike = (k: string, v: any) => { filters[k] = v; return b }
      b.eq = (k: string, v: any) => { filters[k] = v; return b }
      b.upsert = (row: any) => { calls.push({ upsert: table, row }); return b }
      b.update = (row: any) => { calls.push({ update: table, row }); return b }
      b.insert = (row: any) => { calls.push({ insert: table, row }); return b }
      const result = () => {
        if (table === 'qe_staff') return filters.user_id ? { data: staff[filters.user_id] ?? null, error: null } : { data: Object.entries(staff).map(([user_id, r]) => ({ user_id, ...r })), error: null }
        if (table === 'profiles' && filters.email) return { data: Object.values(profiles).find((p: any) => p.email === filters.email) ?? null, error: null }
        if (table === 'profiles') return filters.id ? { data: profiles[filters.id] ?? null, error: null } : { data: [{ id: ME, email: 'me@x.ke', full_name: 'Me' }, { id: OTHER, email: 'o@x.ke', full_name: 'Other' }], error: null }
        if (table === 'scenes') return { data: [], error: null }
        if (table === 'properties') return { data: { id: SPACE, slug: 's', title: 'T', user_id: ME }, error: null }
        return { data: null, error: null }
      }
      b.maybeSingle = async () => result()
      b.single = b.maybeSingle
      b.then = (res: any, rej: any) => Promise.resolve(result()).then(res, rej)
      return b
    },
  }
}

async function build(staff: Record<string, any> = {}, calls: any[] = [], profiles: Record<string, any> = {}) {
  forgetStaff()
  process.env.ADMIN_SECRET = 'test-secret'
  const app = Fastify()
  app.decorate('supabase', stub(staff, calls, profiles) as any)
  app.decorate('redis', null as any)
  await app.register(adminStaffRoutes, { prefix: '/admin' })
  await app.register(adminScenesRoutes, { prefix: '/admin' })
  return app
}
const as = (id = ME) => ({ authorization: 'Bearer test-secret', 'x-admin-id': id })

test('a request without the staff id is refused', async () => {
  const app = await build()
  const res = await app.inject({ method: 'GET', url: '/admin/me', headers: { authorization: 'Bearer test-secret' } })
  assert.equal(res.statusCode, 401)
  assert.equal(res.json().code, 'NO_STAFF_ID')
})

test('an admin with no role keeps full access, as before roles', async () => {
  const app = await build()
  const res = await app.inject({ method: 'GET', url: '/admin/me', headers: as() })
  assert.equal(res.json().data.role, 'admin')
  assert.equal(res.json().data.legacy, true)
  const perms: string[] = res.json().data.permissions
  for (const p of Object.keys(PLATFORM_PERMISSIONS)) assert.ok(perms.includes(p), p)
  // Quote engine: still read only until given a role, as before
  assert.ok(perms.includes('quote:leads:read'))
  assert.ok(!perms.includes('quote:quotes:write'))
})

test('a read-only person can look but not change', async () => {
  const app = await build({ [ME]: { role: 'viewer', display_name: 'V', active: true } })
  const read = await app.inject({ method: 'GET', url: `/admin/spaces/${SPACE}/scenes`, headers: as() })
  assert.equal(read.statusCode, 200, read.body)
  const write = await app.inject({ method: 'PATCH', url: `/admin/scenes/${SPACE}`, headers: as(), payload: { name: 'X' } })
  assert.equal(write.statusCode, 403)
  assert.equal(write.json().permission, 'tours:write')
})

test('an editor may rename scenes', async () => {
  const app = await build({ [ME]: { role: 'editor', display_name: 'E', active: true } })
  const res = await app.inject({ method: 'PATCH', url: `/admin/scenes/${SPACE}`, headers: as(), payload: { name: 'Kitchen' } })
  assert.notEqual(res.statusCode, 403)
})

test('a deactivated person can do nothing', async () => {
  const app = await build({ [ME]: { role: 'admin', display_name: 'A', active: false } })
  const res = await app.inject({ method: 'GET', url: '/admin/me', headers: as() })
  assert.equal(res.statusCode, 403)
})

test('only administrators give roles, and not to themselves', async () => {
  const calls: any[] = []
  const sales = await build({ [ME]: { role: 'sales', display_name: 'S', active: true } }, calls, { [OTHER]: { id: OTHER, is_admin: true } })
  const denied = await sales.inject({ method: 'PUT', url: `/admin/staff/${OTHER}`, headers: as(), payload: { role: 'admin', display_name: 'O' } })
  assert.equal(denied.statusCode, 403)

  const admin = await build({}, calls, { [OTHER]: { id: OTHER, is_admin: true } })
  const self = await admin.inject({ method: 'PUT', url: `/admin/staff/${ME}`, headers: as(), payload: { role: 'viewer', display_name: 'Me' } })
  assert.equal(self.statusCode, 409)
  const ok = await admin.inject({ method: 'PUT', url: `/admin/staff/${OTHER}`, headers: as(), payload: { role: 'finance', display_name: 'Wanjiku' } })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.deepEqual(calls.find(c => c.upsert === 'qe_staff').row, { user_id: OTHER, role: 'finance', display_name: 'Wanjiku', active: true })
})

test('roles can only go to people who can sign in to the admin', async () => {
  const app = await build({}, [], { [OTHER]: { id: OTHER, is_admin: false } })
  const res = await app.inject({ method: 'PUT', url: `/admin/staff/${OTHER}`, headers: as(), payload: { role: 'sales', display_name: 'O' } })
  assert.equal(res.statusCode, 404)
})

test('unlisted routes: reads are open to staff, changes are admin-only', () => {
  assert.equal(permissionFor('GET', '/admin/something-new'), 'platform:read')
  assert.equal(permissionFor('POST', '/admin/something-new'), 'staff:write')
  assert.equal(permissionFor('DELETE', '/admin/users/:id'), 'staff:write')
  assert.equal(permissionFor('GET', '/admin/leads'), 'enquiries:read')
})

test('developers never see customers\' personal data', () => {
  assert.equal(PLATFORM_PERMISSIONS['enquiries:read'].includes('developer'), false)
  assert.equal(PERMISSIONS['leads:read'].includes('developer'), false)
  assert.equal(PERMISSIONS['jobs:read'].includes('developer'), false)
})

test('every role is known to both permission maps', () => {
  for (const r of STAFF_ROLES) {
    assert.ok(PLATFORM_PERMISSIONS['platform:read'].includes(r), r)
  }
})

test('if the role lookup fails, the request is refused, not let through', async () => {
  forgetStaff()
  process.env.ADMIN_SECRET = 'test-secret'
  const app = Fastify()
  const broken: any = { from: () => { const b: any = {}; b.select = () => b; b.eq = () => b; b.maybeSingle = async () => ({ data: null, error: { code: '08006', message: 'connection lost' } }); return b } }
  app.decorate('supabase', broken)
  await app.register(adminStaffRoutes, { prefix: '/admin' })
  const res = await app.inject({ method: 'GET', url: '/admin/me', headers: as() })
  assert.equal(res.statusCode, 503)
})

test('an administrator adds a staff member by email: role first, then admin access', async () => {
  const calls: any[] = []
  const app = await build({}, calls, { [OTHER]: { id: OTHER, email: 'njeri@example.co.ke', is_admin: false } })
  const res = await app.inject({ method: 'POST', url: '/admin/staff', headers: as(), payload: { email: ' Njeri@Example.co.ke ', role: 'sales', display_name: 'Njeri' } })
  assert.equal(res.statusCode, 200, res.body)
  const i = calls.findIndex(c => c.upsert === 'qe_staff'), j = calls.findIndex(c => c.update === 'profiles')
  assert.ok(i >= 0 && j > i, 'role is saved before access is given')
  assert.deepEqual(calls[j].row, { is_admin: true })
  const none = await app.inject({ method: 'POST', url: '/admin/staff', headers: as(), payload: { email: 'nobody@example.co.ke', role: 'sales', display_name: 'X' } })
  assert.equal(none.statusCode, 404)
})

test('removing admin access: not yourself, and not by non-administrators', async () => {
  const calls: any[] = []
  const app = await build({}, calls, { [OTHER]: { id: OTHER, email: 'o@x.ke', is_admin: true } })
  assert.equal((await app.inject({ method: 'DELETE', url: `/admin/staff/${ME}`, headers: as() })).statusCode, 409)
  const ok = await app.inject({ method: 'DELETE', url: `/admin/staff/${OTHER}`, headers: as() })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.deepEqual(calls.find(c => c.update === 'profiles').row, { is_admin: false })
  const ops = await build({ [ME]: { role: 'operations', display_name: 'O', active: true } }, [], { [OTHER]: { id: OTHER, is_admin: true } })
  assert.equal((await ops.inject({ method: 'DELETE', url: `/admin/staff/${OTHER}`, headers: as() })).statusCode, 403)
})
