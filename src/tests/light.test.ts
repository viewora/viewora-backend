import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import {
  callLight, isIdentity, isLightExpired, lightPanoramaKey, paramsId, roundParams, type LightMeta,
} from '../utils/light.js'
import { RetouchRefused } from '../utils/retouch.js'

const meta = { spaceId: 's1', sceneId: 'c1', sessionId: 'x1' }

test('the same settings always save to the same file; different settings never do', () => {
  const a = { exposure: 0.5, shadows: 0.3, highlights: 0.2 }
  assert.equal(lightPanoramaKey(meta, a), lightPanoramaKey(meta, { ...a }))
  assert.equal(paramsId(a), paramsId({ exposure: 0.5000001, shadows: 0.3, highlights: 0.2 }), 'rounding noise ignored')
  assert.notEqual(paramsId(a), paramsId({ ...a, shadows: 0.31 }))
  assert.match(lightPanoramaKey(meta, a), /^spaces\/s1\/scenes\/c1\/light\/x1\/panorama-[0-9a-f]{12}\.jpg$/)
})

test('settings: rounding and "nothing to change"', () => {
  assert.deepEqual(roundParams({ exposure: 0.12345, shadows: 1, highlights: 0 }), { exposure: 0.123, shadows: 1, highlights: 0 })
  assert.equal(isIdentity({ exposure: 0, shadows: 0, highlights: 0 }), true)
  assert.equal(isIdentity({ exposure: 0, shadows: 0.001, highlights: 0 }), false)
})

test('sessions expire after a day', () => {
  const m = { createdAt: new Date(Date.now() - 25 * 3_600_000).toISOString() } as LightMeta
  assert.equal(isLightExpired(m), true)
  assert.equal(isLightExpired({ ...m, createdAt: new Date().toISOString() }), false)
})

/** A stand-in for the retouch worker: checks what the API sends, answers like the real one. */
async function fakeWorker(handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void) {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true,"model":false}') }
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => handler(req, Buffer.concat(chunks), res))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  process.env.RETOUCH_WORKER_URL = `http://127.0.0.1:${port}`
  process.env.RETOUCH_SECRET = 'shh'
  return server
}

test('callLight: sends the photo, secret and settings; reads the result', async () => {
  let seen: any = null
  const server = await fakeWorker((req, body, res) => {
    seen = { url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], light: JSON.parse(String(req.headers['x-light'])), body }
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'X-Light-Result': JSON.stringify({ params: { exposure: 0.8, shadows: 0.2, highlights: 0.1 }, ms: 12, width: 2560, height: 1280 }),
    })
    res.end(Buffer.from('JPEGDATA'))
  })
  try {
    // The fake worker reports no model loaded: Light must not wait for one
    const out = await callLight(Buffer.from('PHOTO'), 'auto', { pano: true, outSide: 2560, timeoutMs: 5000, wakeMs: 3000 })
    assert.equal(seen.url, '/light')
    assert.equal(seen.auth, 'Bearer shh')
    assert.equal(seen.type, 'image/jpeg')
    assert.deepEqual(seen.light, { auto: true, pano: true, out_side: 2560 })
    assert.equal(seen.body.toString(), 'PHOTO')
    assert.equal(out.image.toString(), 'JPEGDATA')
    assert.deepEqual(out.params, { exposure: 0.8, shadows: 0.2, highlights: 0.1 })
    assert.equal(out.width, 2560)

    await callLight(Buffer.from('P'), { exposure: 0.5, shadows: 0, highlights: 1 }, { pano: true, timeoutMs: 5000, wakeMs: 3000 })
    assert.deepEqual(seen.light, { exposure: 0.5, shadows: 0, highlights: 1, pano: true })
  } finally {
    server.close()
  }
})

test('callLight: a refusal from the worker reaches the owner as a plain message', async () => {
  const server = await fakeWorker((_req, _body, res) => {
    res.writeHead(422, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Photo is too large.' }))
  })
  try {
    await assert.rejects(
      callLight(Buffer.from('P'), 'auto', { pano: true, timeoutMs: 5000, wakeMs: 3000 }),
      (e: any) => e instanceof RetouchRefused && e.message === 'Photo is too large.',
    )
  } finally {
    server.close()
  }
})
