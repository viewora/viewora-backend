// A failed plan lookup must never show a paying user the Free plan.
// Run with: npx tsx --test src/tests/planFallback.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'

import authPlugin from '../plugins/auth.js'
import { checkUserQuota, PlanUnavailableError } from '../utils/quotas.js'

const PRO = { id: 'plan-pro', name: 'Pro', slug: 'pro', max_active_properties: 50 }
const FREE = { id: 'plan-free', name: 'Free', slug: 'free', max_active_properties: 2 }
const DB_DOWN = { code: '57014', message: 'canceling statement due to statement timeout' }
const NO_ROWS = { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' }

type Result = { data: unknown; error: unknown }
function supabaseStub(tables: Record<string, () => Result>, getUser?: () => Promise<any>) {
  return {
    from(table: string) {
      const b: any = {}
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) b[m] = () => b
      b.single = async () => (tables[table] ?? (() => ({ data: null, error: NO_ROWS })))()
      b.maybeSingle = b.single
      return b
    },
    auth: { getUser: getUser ?? (async () => ({ data: { user: { id: 'user-1' } }, error: null })) },
  }
}

test('a database error is not "no subscription"', async () => {
  const sb = supabaseStub({ subscriptions: () => ({ data: null, error: DB_DOWN }), plans: () => ({ data: FREE, error: null }) })
  await assert.rejects(checkUserQuota({ supabase: sb, redis: null } as any, 'user-1'), PlanUnavailableError)
})

test('no subscription row really is the Free plan', async () => {
  const sb = supabaseStub({ subscriptions: () => ({ data: null, error: NO_ROWS }), plans: () => ({ data: FREE, error: null }) })
  const q = await checkUserQuota({ supabase: sb, redis: null } as any, 'user-1')
  assert.equal(q.isFree, true)
  assert.equal(q.plan.name, 'Free')
})

test('a paid subscription comes back as paid', async () => {
  const sb = supabaseStub({ subscriptions: () => ({ data: { status: 'active', plans: PRO }, error: null }) })
  const q = await checkUserQuota({ supabase: sb, redis: null } as any, 'user-1')
  assert.equal(q.isFree, false)
  assert.equal(q.plan.name, 'Pro')
})

async function buildApp(supabase: any) {
  const app = Fastify()
  app.decorate('supabase', supabase)
  app.decorate('redis', null as any)
  await app.register(authPlugin)
  app.get('/me', { preHandler: [(app as any).authenticate] }, async (req: any) => ({ plan: req.identity.plan }))
  await app.ready()
  return app
}
const me = (app: any) => app.inject({ method: 'GET', url: '/me', headers: { authorization: 'Bearer token-1' } })

test('signed-in request: plan lookup failing answers 503, not a Free identity', async () => {
  const app = await buildApp(supabaseStub({ subscriptions: () => ({ data: null, error: DB_DOWN }) }))
  const res = await me(app)
  assert.equal(res.statusCode, 503)
  assert.equal(res.json().code, 'PLAN_UNAVAILABLE')
  assert.equal(res.headers['retry-after'], '5')
})

test('signed-in request: paid plan reaches the route', async () => {
  const app = await buildApp(supabaseStub({ subscriptions: () => ({ data: { status: 'active', plans: PRO }, error: null }) }))
  const res = await me(app)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().plan.name, 'Pro')
  assert.equal(res.json().plan.isFree, false)
})

test('auth service unreachable answers 503 (no sign-out), a bad token still 401', async () => {
  const outage = await buildApp(supabaseStub({}, async () => ({
    data: { user: null }, error: Object.assign(new Error('fetch failed'), { name: 'AuthRetryableFetchError', status: 0 }),
  })))
  assert.equal((await me(outage)).statusCode, 503)
  const bad = await buildApp(supabaseStub({}, async () => ({
    data: { user: null }, error: Object.assign(new Error('invalid JWT'), { name: 'AuthApiError', status: 403 }),
  })))
  assert.equal((await me(bad)).statusCode, 401)
  const noStatus = await buildApp(supabaseStub({}, async () => ({
    data: { user: null }, error: Object.assign(new Error('Auth session missing!'), { name: 'AuthSessionMissingError' }),
  })))
  assert.equal((await me(noStatus)).statusCode, 401)
})

async function buildBilling(supabase: any) {
  const { default: billingRoutes } = await import('../routes/billing.js')
  const app = Fastify()
  app.decorate('authenticate', async (request: any) => { request.user = { sub: 'user-1' } })
  app.decorate('supabase', supabase)
  app.decorate('redis', null as any)
  await app.register(billingRoutes, { prefix: '/billing' })
  await app.ready()
  return app
}

test('billing status: lookup failing answers 503 instead of a cached Free plan', async () => {
  const app = await buildBilling(supabaseStub({
    subscriptions: () => ({ data: null, error: DB_DOWN }),
    usage_counters: () => ({ data: { active_properties_count: 3, storage_used_bytes: 10 }, error: null }),
    plans: () => ({ data: FREE, error: null }),
  }))
  const res = await app.inject({ method: 'GET', url: '/billing/status' })
  assert.equal(res.statusCode, 503)
  assert.equal(res.json().code, 'PLAN_UNAVAILABLE')
  assert.equal(res.headers['cache-control'], undefined)
})

test('billing status: no subscription row is Free, a paid one is paid', async () => {
  const free = await buildBilling(supabaseStub({
    subscriptions: () => ({ data: null, error: NO_ROWS }),
    usage_counters: () => ({ data: null, error: NO_ROWS }),
    plans: () => ({ data: FREE, error: null }),
  }))
  const r1 = await free.inject({ method: 'GET', url: '/billing/status' })
  assert.equal(r1.statusCode, 200)
  assert.equal(r1.json().plan.name, 'Free')
  const paid = await buildBilling(supabaseStub({
    subscriptions: () => ({ data: { status: 'active', plans: PRO }, error: null }),
    usage_counters: () => ({ data: { active_properties_count: 3, storage_used_bytes: 10 }, error: null }),
  }))
  const r2 = await paid.inject({ method: 'GET', url: '/billing/status' })
  assert.equal(r2.json().plan.name, 'Pro')
})
