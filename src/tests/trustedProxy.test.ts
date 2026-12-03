import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { isTrustedProxyAddress, trustProxy } from '../utils/trustedProxy.js'

test('trusted hops: Cloudflare and private networks only', () => {
  assert.equal(isTrustedProxyAddress('172.70.1.2'), true) // Cloudflare
  assert.equal(isTrustedProxyAddress('2606:4700::1'), true) // Cloudflare v6
  assert.equal(isTrustedProxyAddress('100.64.0.3'), true) // Railway internal (CGNAT)
  assert.equal(isTrustedProxyAddress('::ffff:10.0.0.1'), true)
  assert.equal(isTrustedProxyAddress('41.90.64.10'), false) // a Safaricom visitor
  assert.equal(isTrustedProxyAddress('not-an-ip'), false)
})

async function ipFor(xff: string | undefined, remoteAddress = '100.64.0.2') {
  const app = Fastify({ trustProxy })
  app.get('/', async (req) => ({ ip: req.ip }))
  const res = await app.inject({ method: 'GET', url: '/', remoteAddress, headers: xff ? { 'x-forwarded-for': xff } : {} })
  await app.close()
  return res.json().ip as string
}

test('request.ip is the visitor behind Cloudflare and Railway', async () => {
  // visitor -> Cloudflare (adds visitor) -> Railway (adds Cloudflare) -> app
  assert.equal(await ipFor('41.90.64.10, 172.70.1.2'), '41.90.64.10')
  // An extra Railway-internal hop changes nothing
  assert.equal(await ipFor('41.90.64.10, 172.70.1.2, 10.1.2.3'), '41.90.64.10')
  // Two visitors are two keys, not one
  assert.notEqual(await ipFor('41.90.64.10, 172.70.1.2'), await ipFor('105.160.3.4, 172.70.1.2'))
})

test('a forged X-Forwarded-For cannot pick the IP', async () => {
  // Visitor sends "1.2.3.4" themselves; Cloudflare appends their real address after it
  assert.equal(await ipFor('1.2.3.4, 41.90.64.10, 172.70.1.2'), '41.90.64.10')
  // Visitor forges a Cloudflare address too
  assert.equal(await ipFor('1.2.3.4, 172.70.9.9, 41.90.64.10, 172.70.1.2'), '41.90.64.10')
  // Straight to Railway, skipping Cloudflare: Railway appends the real address
  assert.equal(await ipFor('1.2.3.4, 41.90.64.10'), '41.90.64.10')
  // No header (local dev): the socket address
  assert.equal(await ipFor(undefined, '127.0.0.1'), '127.0.0.1')
})
