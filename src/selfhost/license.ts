// Self-hosted tour licenses: signed here, checked offline by the player.
//
// SELF_HOST_SIGNING_KEY = "<kid>:<base64 PKCS#8 DER Ed25519 private key>" (from
// `npm run selfhost:keygen`). It never leaves this server. The matching public key is
// compiled into each player release (Viewora/player/license-keys.json).
//
// What a license grants (see docs/self-hosting/licensing.md):
//  - perpetual use of the listed tours on the listed domains, with any player release
//    made on or before updates_until (white-label included, if granted)
//  - updates_until is when new player releases stop being covered; it never switches
//    off a copy already delivered
// Revoking stops new exports and syncs. It cannot reach copies already on a client's
// server, and is not meant to.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto'

export interface LicensePayload {
  v: 1
  license: string
  customer: string
  tier: 'static' | 'connected'
  domains: string[]
  tours: string[]
  white_label: boolean
  updates_until: string
  issued_at: string
}

export interface LicenseFile {
  format: 'viewora-license'
  v: 1
  kid: string
  payload: string
  sig: string
}

export interface SigningKey {
  kid: string
  privateKey: KeyObject
  /** base64url raw 32-byte public key, as the player stores it */
  publicRaw: string
}

const b64url = (buf: Buffer) => buf.toString('base64url')

export function publicRawOf(key: KeyObject): string {
  // SPKI DER for Ed25519 is a fixed 12-byte header followed by the 32-byte key.
  const der = createPublicKey(key).export({ format: 'der', type: 'spki' }) as Buffer
  return b64url(der.subarray(der.length - 32))
}

export function parseSigningKey(value: string | undefined): SigningKey | null {
  if (!value) return null
  const i = value.indexOf(':')
  if (i < 1) throw new Error('SELF_HOST_SIGNING_KEY must look like "<kid>:<base64 key>"')
  const kid = value.slice(0, i).trim()
  if (!/^[a-z0-9-]{1,32}$/i.test(kid)) throw new Error('SELF_HOST_SIGNING_KEY key id must be letters, numbers or dashes')
  const privateKey = createPrivateKey({ key: Buffer.from(value.slice(i + 1).trim(), 'base64'), format: 'der', type: 'pkcs8' })
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('SELF_HOST_SIGNING_KEY is not an Ed25519 key')
  return { kid, privateKey, publicRaw: publicRawOf(privateKey) }
}

export function generateSigningKey(kid: string): { env: string; publicRaw: string } {
  const { privateKey } = generateKeyPairSync('ed25519')
  const der = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
  return { env: `${kid}:${der.toString('base64')}`, publicRaw: publicRawOf(privateKey) }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/

export function signLicense(payload: LicensePayload, key: SigningKey): LicenseFile {
  if (!DATE.test(payload.updates_until)) throw new Error('updates_until must be YYYY-MM-DD')
  if (!payload.tours.length) throw new Error('A license must list at least one tour')
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
  return { format: 'viewora-license', v: 1, kid: key.kid, payload: b64url(bytes), sig: b64url(sign(null, bytes, key.privateKey)) }
}

/** Server-side check (tests, admin "verify a file" tool). Mirrors the player's check. */
export function verifyLicenseFile(file: LicenseFile, publicKeys: Record<string, string>): LicensePayload | null {
  const raw = publicKeys[file.kid]
  if (!raw || file.format !== 'viewora-license') return null
  const spkiHeader = Buffer.from('302a300506032b6570032100', 'hex')
  const publicKey = createPublicKey({ key: Buffer.concat([spkiHeader, Buffer.from(raw, 'base64url')]), format: 'der', type: 'spki' })
  const bytes = Buffer.from(file.payload, 'base64url')
  if (!verify(null, bytes, publicKey, Buffer.from(file.sig, 'base64url'))) return null
  return JSON.parse(bytes.toString('utf8'))
}

// ── Domains ───────────────────────────────────────────────────────────────────

/** A bare hostname: "tours.example.co.ke". No scheme, path, port or wildcard. */
export function normaliseDomain(input: string): string | null {
  let d = input.trim().toLowerCase()
  d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/^\*\./, '').replace(/\.$/, '')
  if (!/^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) return null
  return d
}

// ── Sync tokens ───────────────────────────────────────────────────────────────
// For the client's sync script. Shown once; only the SHA-256 hash is stored.

const TOKEN_RE = /^vosh_[A-Za-z0-9_-]{43}$/

export function generateSyncToken(): { token: string; prefix: string; hash: string } {
  const token = `vosh_${b64url(randomBytes(32))}`
  return { token, prefix: token.slice(0, 12), hash: hashSyncToken(token) }
}

export function hashSyncToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function parseSyncToken(authorization: unknown): string | null {
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return null
  const t = authorization.slice(7).trim()
  return TOKEN_RE.test(t) ? t : null
}

/** VO-SH-000042 */
export function licenseNumber(n: number): string {
  return `VO-SH-${String(n).padStart(6, '0')}`
}
