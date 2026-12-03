import { BlockList, isIP } from 'node:net'

// Who request.ip is. Requests reach the API as visitor -> Cloudflare ->
// Railway's edge -> this server, so the socket address is Railway's proxy and
// every visitor looked the same: per-IP rate limits (lead form, listings) were
// shared by everyone.
//
// Fastify walks X-Forwarded-For from the right and stops at the first hop this
// function doesn't trust; that address becomes request.ip. Trusted hops are the
// socket itself (Railway), private/internal addresses (Railway's network) and
// Cloudflare's published ranges. Anything a visitor writes into the header sits
// to the left of their real address, so it is never reached.
//
// Cloudflare ranges: https://www.cloudflare.com/ips/ (checked 2026-12-03).

const CLOUDFLARE_V4 = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
]
const CLOUDFLARE_V6 = [
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
  '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
]
const PRIVATE_V4 = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16']
const PRIVATE_V6 = ['fc00::/7', 'fe80::/10', '::1/128']

const trusted = new BlockList()
for (const cidr of [...CLOUDFLARE_V4, ...PRIVATE_V4]) {
  const [net, bits] = cidr.split('/')
  trusted.addSubnet(net!, Number(bits), 'ipv4')
}
for (const cidr of [...CLOUDFLARE_V6, ...PRIVATE_V6]) {
  const [net, bits] = cidr.split('/')
  trusted.addSubnet(net!, Number(bits), 'ipv6')
}

export function isTrustedProxyAddress(address: string): boolean {
  let a = address.trim()
  if (a.startsWith('::ffff:') && isIP(a.slice(7)) === 4) a = a.slice(7)
  const family = isIP(a)
  if (family === 0) return false
  return trusted.check(a, family === 4 ? 'ipv4' : 'ipv6')
}

/** Fastify's trustProxy: hop 0 is the socket (always Railway's proxy in production). */
export function trustProxy(address: string, hop: number): boolean {
  return hop === 0 || isTrustedProxyAddress(address)
}
