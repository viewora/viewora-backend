import test from 'node:test'
import assert from 'node:assert/strict'
import { queueRetileScenes } from '../utils/retile.js'

const SCENES = [
  // current grid for 11904×5952 (16×8): skipped by the old-grid backfill
  { id: 'a', space_id: 'hosp', raw_image_url: 'https://media.viewora.software/a.jpg', width: 11904, height: 5952, tile_cols: 16, tile_rows: 8 },
  // old, finer grid
  { id: 'b', space_id: 'hosp', raw_image_url: 'https://media.viewora.software/b.jpg', width: 11904, height: 5952, tile_cols: 32, tile_rows: 16 },
  { id: 'c', space_id: 'other', raw_image_url: 'https://media.viewora.software/c.jpg', width: 11904, height: 5952, tile_cols: 16, tile_rows: 8 },
]

function fakeSupabase() {
  let filter: Record<string, string> = {}
  const q: any = {
    select: () => q, eq: () => q, not: () => q, order: () => q,
    match: (m: Record<string, string>) => { filter = m; return q },
    range: async () => ({ data: SCENES.filter(s => Object.entries(filter).every(([k, v]) => (s as any)[k] === v)), error: null }),
  }
  return { from: () => q } as any
}

function fakeQueue() {
  const jobs: any[] = []
  return { jobs, add: async (_name: string, data: any, opts: any) => { jobs.push({ data, opts }) } } as any
}

test('spaceId re-tiles every scene of that tour, whatever its grid', async () => {
  const queue = fakeQueue()
  const r = await queueRetileScenes(fakeSupabase(), queue, { spaceId: 'hosp' })
  assert.deepEqual(r.sceneIds, ['a', 'b'])
  assert.equal(queue.jobs.length, 2)
  for (const j of queue.jobs) {
    assert.match(j.data.variant, /^retile-[0-9a-f-]{36}$/)
    assert.equal(j.data.spaceId, 'hosp')
    assert.equal(j.opts.priority, 100)
  }
})

test('without spaceId only old-grid scenes are picked (unchanged)', async () => {
  const r = await queueRetileScenes(fakeSupabase(), fakeQueue(), { dryRun: true })
  assert.deepEqual(r.sceneIds, ['b'])
})
