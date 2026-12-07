import test from 'node:test'
import assert from 'node:assert/strict'
import {
  claimPanoramaQuality,
  panoramaQualityActiveKey,
  readPanoramaQualityStatus,
  releasePanoramaQuality,
  writePanoramaQualityStatus,
} from '../utils/panoramaQualityJob.js'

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

test('only one panorama quality variant can own a scene at a time', async () => {
  const redis = memoryRedis()
  assert.equal(await claimPanoramaQuality(redis, 's1', 'v1'), true)
  assert.equal(await claimPanoramaQuality(redis, 's1', 'v2'), false)
  assert.equal(redis.values.get(panoramaQualityActiveKey('s1')), 'v1')
})

test('progress merges preview data and clamps percentages', async () => {
  const redis = memoryRedis()
  await writePanoramaQualityStatus(redis, 's1', 'v1', {
    look: 'balanced', stage: 'preview', progress: 35, beforeUrl: 'before.jpg', previewUrl: 'after.jpg',
  })
  await writePanoramaQualityStatus(redis, 's1', 'v1', {
    look: 'balanced', stage: 'uploading', progress: 140,
  })
  const status = await readPanoramaQualityStatus(redis, 's1', 'v1')
  assert.equal(status?.progress, 100)
  assert.equal(status?.previewUrl, 'after.jpg')
  assert.equal(status?.beforeUrl, 'before.jpg')
})

test('an old job cannot release a newer job lock', async () => {
  const redis = memoryRedis()
  redis.values.set(panoramaQualityActiveKey('s1'), 'v2')
  await releasePanoramaQuality(redis, 's1', 'v1')
  assert.equal(redis.values.get(panoramaQualityActiveKey('s1')), 'v2')
  await releasePanoramaQuality(redis, 's1', 'v2')
  assert.equal(redis.values.has(panoramaQualityActiveKey('s1')), false)
})
