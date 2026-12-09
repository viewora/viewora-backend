// Data access for self-hosting: Supabase in the app, an in-memory copy in tests.

import type { FastifyInstance } from 'fastify'
import { licenseNumber } from './license.js'

export interface LicenseRow {
  id: string
  license_number: string
  customer_name: string
  contact_email: string | null
  owner_user_id: string
  tier: 'static' | 'connected'
  domains: string[]
  space_ids: string[]
  white_label: boolean
  updates_until: string
  leads_mode: 'client' | 'email' | 'off'
  leads_endpoint: string | null
  leads_email: string | null
  sync_token_prefix: string | null
  sync_token_hash: string | null
  sync_last_used_at: string | null
  status: 'active' | 'revoked'
  revoked_at: string | null
  revoked_reason: string | null
  notes: string | null
  created_at: string
  updated_at: string
}

export type NewLicense = Omit<LicenseRow, 'id' | 'license_number' | 'created_at' | 'updated_at' | 'sync_last_used_at' | 'status' | 'revoked_at' | 'revoked_reason'>
export type LicensePatch = Partial<Omit<LicenseRow, 'id' | 'license_number' | 'created_at' | 'owner_user_id'>>

export interface ExportRow {
  id: string
  license_id: string
  space_id: string
  export_number: number
  via: 'dashboard' | 'sync' | 'staff'
  player_version: string
  tour_sha256: string
  file_count: number
  created_at: string
}

export interface PriceRow {
  key: string
  label: string
  unit: 'per_tour' | 'per_tour_year' | 'per_job' | 'quote'
  amount_kes: number | null
  amount_usd_cents: number | null
  note: string | null
  sort_order: number
  updated_at: string
}

export interface OwnerSpace { id: string; slug: string | null; title: string | null; is_published: boolean }
export interface OwnerProfile { id: string; email: string | null; full_name: string | null; company_name: string | null }

export interface SelfHostStore {
  listLicenses(): Promise<LicenseRow[]>
  licensesForOwner(userId: string): Promise<LicenseRow[]>
  getLicense(id: string): Promise<LicenseRow | null>
  findByTokenHash(hash: string): Promise<LicenseRow | null>
  insertLicense(row: NewLicense): Promise<LicenseRow>
  updateLicense(id: string, patch: LicensePatch): Promise<LicenseRow | null>
  touchToken(id: string): Promise<void>
  /** Records an export and gives it the next number for that license and tour. */
  insertExport(row: Omit<ExportRow, 'id' | 'export_number' | 'created_at'>): Promise<ExportRow>
  listExports(licenseId: string, limit?: number): Promise<ExportRow[]>
  listPrices(): Promise<PriceRow[]>
  updatePrice(key: string, patch: Partial<Pick<PriceRow, 'label' | 'amount_kes' | 'amount_usd_cents' | 'note'>>): Promise<PriceRow | null>
  ownerSpaces(userId: string): Promise<OwnerSpace[]>
  findOwner(search: string): Promise<OwnerProfile[]>
  getOwner(userId: string): Promise<OwnerProfile | null>
}

const LICENSE_COLS = 'id, license_number, customer_name, contact_email, owner_user_id, tier, domains, space_ids, white_label, updates_until, leads_mode, leads_endpoint, leads_email, sync_token_prefix, sync_token_hash, sync_last_used_at, status, revoked_at, revoked_reason, notes, created_at, updated_at'
const EXPORT_COLS = 'id, license_id, space_id, export_number, via, player_version, tour_sha256, file_count, created_at'
const PRICE_COLS = 'key, label, unit, amount_kes, amount_usd_cents, note, sort_order, updated_at'

function must<T>(res: { data: T | null; error: any }, what: string): T {
  if (res.error) throw Object.assign(new Error(`${what}: ${res.error.message}`), { cause: res.error })
  return res.data as T
}

export function supabaseSelfHostStore(fastify: FastifyInstance): SelfHostStore {
  const db = () => fastify.supabase
  return {
    async listLicenses() {
      return must(await db().from('self_host_licenses').select(LICENSE_COLS).order('created_at', { ascending: false }).limit(500), 'list licenses') as LicenseRow[]
    },
    async licensesForOwner(userId) {
      return must(await db().from('self_host_licenses').select(LICENSE_COLS).eq('owner_user_id', userId).order('created_at', { ascending: false }), 'owner licenses') as LicenseRow[]
    },
    async getLicense(id) {
      return must(await db().from('self_host_licenses').select(LICENSE_COLS).eq('id', id).maybeSingle(), 'get license') as LicenseRow | null
    },
    async findByTokenHash(hash) {
      return must(await db().from('self_host_licenses').select(LICENSE_COLS).eq('sync_token_hash', hash).maybeSingle(), 'find token') as LicenseRow | null
    },
    async insertLicense(row) {
      const num = must(await db().rpc('self_host_next_license_number'), 'license number') as unknown as string
      return must(await db().from('self_host_licenses').insert({ ...row, license_number: num }).select(LICENSE_COLS).single(), 'insert license') as LicenseRow
    },
    async updateLicense(id, patch) {
      return must(await db().from('self_host_licenses').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id).select(LICENSE_COLS).maybeSingle(), 'update license') as LicenseRow | null
    },
    async touchToken(id) {
      await db().from('self_host_licenses').update({ sync_last_used_at: new Date().toISOString() }).eq('id', id)
    },
    async insertExport(row) {
      // Two exports of one tour at the same moment can race for a number: the unique
      // constraint catches it and the next number is tried.
      for (let attempt = 0; attempt < 4; attempt++) {
        const last = must(await db().from('self_host_exports').select('export_number').eq('license_id', row.license_id).eq('space_id', row.space_id).order('export_number', { ascending: false }).limit(1), 'last export') as Array<{ export_number: number }>
        const res = await db().from('self_host_exports').insert({ ...row, export_number: (last[0]?.export_number ?? 0) + 1 }).select(EXPORT_COLS).single()
        if (!res.error) return res.data as ExportRow
        if (res.error.code !== '23505') must(res, 'insert export')
      }
      throw new Error('insert export: could not get a free export number')
    },
    async listExports(licenseId, limit = 50) {
      return must(await db().from('self_host_exports').select(EXPORT_COLS).eq('license_id', licenseId).order('created_at', { ascending: false }).limit(limit), 'list exports') as ExportRow[]
    },
    async listPrices() {
      return must(await db().from('self_host_prices').select(PRICE_COLS).order('sort_order'), 'list prices') as PriceRow[]
    },
    async updatePrice(key, patch) {
      return must(await db().from('self_host_prices').update({ ...patch, updated_at: new Date().toISOString() }).eq('key', key).select(PRICE_COLS).maybeSingle(), 'update price') as PriceRow | null
    },
    async ownerSpaces(userId) {
      return must(await db().from('properties').select('id, slug, title, is_published').eq('user_id', userId).order('updated_at', { ascending: false }).limit(500), 'owner spaces') as OwnerSpace[]
    },
    async findOwner(search) {
      const s = search.replace(/[%,()]/g, ' ').trim()
      if (s.length < 3) return []
      return must(await db().from('profiles').select('id, email, full_name, company_name').or(`email.ilike.%${s}%,full_name.ilike.%${s}%,company_name.ilike.%${s}%`).limit(10), 'find owner') as OwnerProfile[]
    },
    async getOwner(userId) {
      return must(await db().from('profiles').select('id, email, full_name, company_name').eq('id', userId).maybeSingle(), 'get owner') as OwnerProfile | null
    },
  }
}

/** In-memory store for tests and the local dev server. */
export function memorySelfHostStore(seed: { spaces?: Array<OwnerSpace & { user_id: string }>; owners?: OwnerProfile[]; prices?: PriceRow[] } = {}) {
  const licenses: LicenseRow[] = []
  const exports: ExportRow[] = []
  const spaces = seed.spaces ?? []
  const owners = seed.owners ?? []
  const prices: PriceRow[] = seed.prices ?? [
    { key: 'static_export', label: 'Self-hosted export license', unit: 'per_tour', amount_kes: null, amount_usd_cents: null, note: null, sort_order: 10, updated_at: '2026-12-09T00:00:00Z' },
    { key: 'white_label', label: 'White-label (no Viewora badge)', unit: 'per_tour', amount_kes: null, amount_usd_cents: null, note: null, sort_order: 30, updated_at: '2026-12-09T00:00:00Z' },
  ]
  let n = 0
  const uuid = () => `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`
  const now = () => new Date().toISOString()
  const store: SelfHostStore = {
    listLicenses: async () => [...licenses].reverse(),
    licensesForOwner: async (u) => licenses.filter(l => l.owner_user_id === u).reverse(),
    getLicense: async (id) => licenses.find(l => l.id === id) ?? null,
    findByTokenHash: async (h) => licenses.find(l => l.sync_token_hash === h) ?? null,
    insertLicense: async (row) => {
      const l: LicenseRow = { ...row, id: uuid(), license_number: licenseNumber(licenses.length + 1), sync_last_used_at: null, status: 'active', revoked_at: null, revoked_reason: null, created_at: now(), updated_at: now() }
      licenses.push(l)
      return l
    },
    updateLicense: async (id, patch) => {
      const l = licenses.find(x => x.id === id)
      if (!l) return null
      Object.assign(l, patch, { updated_at: now() })
      return l
    },
    touchToken: async (id) => { const l = licenses.find(x => x.id === id); if (l) l.sync_last_used_at = now() },
    insertExport: async (row) => {
      const num = exports.filter(e => e.license_id === row.license_id && e.space_id === row.space_id).length + 1
      const e: ExportRow = { ...row, id: uuid(), export_number: num, created_at: now() }
      exports.push(e)
      return e
    },
    listExports: async (id, limit = 50) => exports.filter(e => e.license_id === id).reverse().slice(0, limit),
    listPrices: async () => [...prices].sort((a, b) => a.sort_order - b.sort_order),
    updatePrice: async (key, patch) => {
      const p = prices.find(x => x.key === key)
      if (!p) return null
      Object.assign(p, patch, { updated_at: now() })
      return p
    },
    ownerSpaces: async (u) => spaces.filter(s => s.user_id === u).map(({ user_id: _u, ...s }) => s),
    findOwner: async (s) => owners.filter(o => `${o.email} ${o.full_name} ${o.company_name}`.toLowerCase().includes(s.toLowerCase())),
    getOwner: async (u) => owners.find(o => o.id === u) ?? null,
  }
  return { store, licenses, exports }
}
