import test from 'node:test'
import assert from 'node:assert/strict'
import {
  autoLinkActiveKey,
  claimAutoLinkRun,
  readAutoLinkCheckpoint,
  readAutoLinkStatus,
  releaseAutoLinkRun,
  writeAutoLinkCheckpoint,
  writeAutoLinkStatus,
} from '../utils/autoLinkJob.js'

function memoryRedis() {
  const values = new Map<string, string>()
  return {
    values,
    async get(key: string) { return values.get(key) ?? null },
    async set(key: string, value: string, options?: any) {
      if (options?.NX && values.has(key)) return null
      values.set(key, value)
      return 'OK'
    },
    async setEx(key: string, _seconds: number, value: string) { values.set(key, value); return 'OK' },
    async expire() { return 1 },
    async del(key: string) { return values.delete(key) ? 1 : 0 },
  }
}

test('one Auto Link run owns a tour and an old run cannot release a newer lock', async () => {
  const redis = memoryRedis()
  assert.equal(await claimAutoLinkRun(redis, 'space-1', 'run-1'), true)
  assert.equal(await claimAutoLinkRun(redis, 'space-1', 'run-2'), false)
  redis.values.set(autoLinkActiveKey('space-1'), 'run-2')
  await releaseAutoLinkRun(redis, 'space-1', 'run-1')
  assert.equal(redis.values.get(autoLinkActiveKey('space-1')), 'run-2')
})

test('run status merges progress and keeps completed results for partial retries', async () => {
  const redis = memoryRedis()
  await writeAutoLinkStatus(redis, 'run-1', {
    spaceId: 'space-1', userId: 'user-1', stage: 'analysing', total: 3,
    completed: 1, failed: 0, progress: 34, message: 'One done', result: { suggestions: [{ id: 1 }] },
  })
  await writeAutoLinkStatus(redis, 'run-1', {
    spaceId: 'space-1', userId: 'user-1', stage: 'partial', completed: 2,
    failed: 1, progress: 100, message: 'One failed',
  })
  const status = await readAutoLinkStatus(redis, 'run-1')
  assert.equal(status?.stage, 'partial')
  assert.equal(status?.total, 3)
  assert.deepEqual(status?.result, { suggestions: [{ id: 1 }] })
})

test('scene checkpoints survive a worker restart', async () => {
  const redis = memoryRedis()
  await writeAutoLinkCheckpoint(redis, 'run-1', { a: { sceneId: 'a', model_used: 'gemini' } })
  const checkpoint = await readAutoLinkCheckpoint<any>(redis, 'run-1')
  assert.equal(checkpoint.a.sceneId, 'a')
  assert.equal(checkpoint.a.model_used, 'gemini')
})
