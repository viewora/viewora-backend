import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { areasId, blurPanoramaKey, callBlur, callFaces, normaliseAreas } from '../utils/blur.js'
import { RetouchRefused } from '../utils/retouch.js'

const meta = { spaceId: 's1', sceneId: 'c1', sessionId: 'x1' }
const a = { u: 0.1, v: 0.4, w: 0.01, h: 0.02 }
const b = { u: 0.7, v: 0.3, w: 0.02, h: 0.03 }

test('the same areas in any order save to the same file; other areas never do', () => {
  assert.equal(areasId([a, b]), areasId([b, a]))
  assert.equal(areasId([a]), areasId([{ ...a, u: 0.1000000001 }]), 'rounding noise ignored')
  assert.notEqual(areasId([a]), areasId([a, b]))
  assert.match(blurPanoramaKey(meta, [a]), /^spaces\/s1\/scenes\/c1\/blur\/x1\/panorama-[0-9a-f]{12}\.jpg$/)
  assert.deepEqual(normaliseAreas([a, b]).map(x => x.u), [0.7, 0.1], 'sorted top to bottom')
})

async function fakeWorker(handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void) {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true,"model":false}') }
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => handler(req, Buffer.concat(chunks), res))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  process.env.RETOUCH_WORKER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  process.env.RETOUCH_SECRET = 'shh'
  return server
}

test('callFaces and callBlur: send the photo, secret and areas; read the results', async () => {
  const seen: any[] = []
  const server = await fakeWorker((req, body, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, faces: req.headers['x-faces'], blur: req.headers['x-blur'], body: body.toString() })
    if (req.url === '/faces') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ faces: [{ ...a, score: 0.9 }], width: 100, height: 50, ms: 7 }))
    }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'X-Blur-Result': '{"ms":3}' })
    res.end(Buffer.from('BLURRED'))
  })
  try {
    const f = await callFaces(Buffer.from('PHOTO'), true, 3000)
    assert.deepEqual(f.faces, [{ ...a, score: 0.9 }])
    assert.equal(seen[0].url, '/faces')
    assert.equal(seen[0].auth, 'Bearer shh')
    assert.deepEqual(JSON.parse(seen[0].faces), { pano: true })
    assert.equal(seen[0].body, 'PHOTO')

    const img = await callBlur(Buffer.from('PHOTO'), [a, b], { pano: true, outSide: 2560, timeoutMs: 5000, wakeMs: 3000 })
    assert.equal(img.toString(), 'BLURRED')
    assert.equal(seen[1].url, '/blur')
    assert.deepEqual(JSON.parse(seen[1].blur), { pano: true, boxes: normaliseAreas([a, b]), out_side: 2560 })
  } finally {
    server.close()
  }
})

test('callBlur: a refusal from the worker reaches the owner as a plain message', async () => {
  const server = await fakeWorker((_req, _body, res) => {
    res.writeHead(422, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'An area is outside the photo or too big.' }))
  })
  try {
    await assert.rejects(callBlur(Buffer.from('P'), [a], { pano: true, timeoutMs: 5000, wakeMs: 3000 }),
      (e: any) => e instanceof RetouchRefused && e.message === 'An area is outside the photo or too big.')
  } finally {
    server.close()
  }
})
