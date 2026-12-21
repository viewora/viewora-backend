import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import aiAssistantRoutes from '../routes/aiAssistant.js'

// A tour bigger than the assistant's 20-scene context: scene and area prompts
// on a scene past the first 20 must still find it (not "not ready").
const SPACE = '11111111-1111-4111-8111-111111111111'
const sid = (i: number) => `2${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`

function fakeDb(scenes: any[]) {
  const tables: Record<string, any[]> = {
    properties: [{ id: SPACE, user_id: 'user-1', title: 'Big lodge' }],
    scenes,
    hotspots: [],
  }
  return {
    rpc: async () => ({ data: null, error: null }),
    from(table: string) {
      // Stop right after the scene checks: the allowance lookup fails on purpose.
      const stop = table === 'subscriptions' || table === 'plans' || table === 'ai_usage'
      let rows = [...(tables[table] ?? [])]
      let lim: number | null = null
      const b: any = {
        select: () => b,
        eq: (c: string, v: any) => { rows = rows.filter(r => r[c] === v); return b },
        in: (c: string, v: any[]) => { rows = rows.filter(r => v.includes(r[c])); return b },
        order: (c: string) => { rows.sort((x, y) => x[c] - y[c]); return b },
        limit: (n: number) => { lim = n; return b },
        maybeSingle: async () => (stop ? { data: null, error: { message: 'stop here' } } : { data: rows[0] ?? null, error: null }),
        single: async () => (stop ? { data: null, error: { message: 'stop here' } } : { data: rows[0] ?? null, error: rows[0] ? null : { code: 'PGRST116' } }),
        then: (res: any) => Promise.resolve({ data: lim == null ? rows : rows.slice(0, lim), error: null }).then(res),
      }
      return b
    },
  }
}

async function ask(scenes: any[], sceneId: string, scope: 'scene' | 'region' = 'scene') {
  process.env.GEMINI_API_KEY = 'test'
  const app = Fastify()
  app.decorate('authenticate', async (req: any) => { req.user = { sub: 'user-1' } })
  app.decorate('supabase', fakeDb(scenes) as any)
  app.decorate('redis', null as any)
  await app.register(aiAssistantRoutes)
  const body: any = { prompt: 'Add a label on the sofa', scope, sceneId }
  if (scope === 'region') body.region = { corners: [[-0.2, 0.1], [0.2, 0.1], [0.2, -0.1], [-0.2, -0.1]].map(([yaw, pitch]) => ({ yaw, pitch })) }
  const res = await app.inject({ method: 'POST', url: `/spaces/${SPACE}/ai/assistant`, payload: body })
  await app.close()
  return { status: res.statusCode, msg: (res.json() as any).statusMessage as string }
}

const tour = (n: number, patch: (i: number) => any = () => ({})) => Array.from({ length: n }, (_, i) => ({
  id: sid(i + 1), space_id: SPACE, name: `Room ${i + 1}`, order_index: i, status: 'ready',
  thumbnail_url: `https://media.example/thumb/${i + 1}.jpg`, initial_yaw: 0, initial_pitch: 0, ...patch(i + 1),
}))

test('scene 25 of a 25-scene tour is found for a scene prompt', async () => {
  const r = await ask(tour(25), sid(25))
  assert.doesNotMatch(r.msg ?? '', /not ready|no preview|isn't in this tour|being processed/i, r.msg)
  assert.match(r.msg, /allowance/i) // got past the scene checks to the allowance step
})

test('and for an area prompt', async () => {
  const r = await ask(tour(25), sid(25), 'region')
  assert.doesNotMatch(r.msg ?? '', /not ready|no preview|isn't in this tour|being processed/i, r.msg)
  assert.match(r.msg, /allowance/i)
})

test('a scene still processing says so', async () => {
  const r = await ask(tour(25, i => (i === 25 ? { status: 'processing' } : {})), sid(25))
  assert.equal(r.status, 400)
  assert.match(r.msg, /still being processed/)
})

test('a scene with no preview picture says what to do', async () => {
  const r = await ask(tour(3, i => (i === 2 ? { thumbnail_url: null } : {})), sid(2))
  assert.equal(r.status, 400)
  assert.match(r.msg, /no preview picture/)
})

test('a scene from another tour is refused', async () => {
  const r = await ask(tour(25), '99999999-0000-4000-8000-000000000000')
  assert.equal(r.status, 404)
})
