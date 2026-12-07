// Ordering from a Viewora account (Phase 5b): which signed-in user started
// a request, the lead that is theirs, and what their profile already says.
// Reads profiles and auth users; writes only qe_* tables (migration 009).

import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { MemoryData } from './store.js'
import { industryHint } from './industries.js'

export interface AccountProfile { fullName: string | null; phone: string | null; email: string | null }

// A lead of theirs that already agreed to messages: the contact step can be skipped
export interface AccountLead { id: string; firstName: string | null; whatsappE164: string; email: string | null }

export interface AccountOrder { startedAt: string; industry: string | null; completed: boolean; stage: string | null }

// A price we gave them: the newest version per request that they were shown
export interface AccountQuote {
  id: string; version: number; status: string; currency: 'KES' | 'USD'
  total: number | null; totalHigh: number | null   // the option we recommend
  validUntil: string | null; sentAt: string | null; startedAt: string
  industry: string | null
  items: Array<{ item: number; title: string }>     // several properties: their names
}
// Shown to the client; drafts, staff-only versions and replaced ones are not
export const CLIENT_QUOTE_STATUSES = ['sent', 'viewed', 'accepted', 'expired']
// A fresh link can be made for these; an expired price needs staff
export const OPENABLE_QUOTE_STATUSES = ['sent', 'viewed', 'accepted']

export interface AccountStore {
  profile(userId: string): Promise<AccountProfile>
  markRequest(requestId: string, userId: string): Promise<boolean>   // false if another account has it
  requestUser(requestId: string): Promise<string | null>
  linkLead(leadId: string, userId: string): Promise<boolean>
  leadUser(leadId: string): Promise<string | null>
  consentedLead(userId: string): Promise<AccountLead | null>
  orders(userId: string, limit: number): Promise<AccountOrder[]>
  quotes(userId: string, limit: number): Promise<AccountQuote[]>
  // A new client link for a quote of theirs (channel 'link'); false if not theirs or not openable
  addLink(quoteId: string, userId: string, link: { tokenHash: string; expiresAt: string }): Promise<boolean>
}

// Newest shown version of each request, newest request first
function newestPerRequest<T extends { requestId: string; version: number; startedAt: string }>(rows: T[], limit: number): T[] {
  const best = new Map<string, T>()
  for (const r of rows) if (!best.has(r.requestId) || best.get(r.requestId)!.version < r.version) best.set(r.requestId, r)
  return [...best.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit)
}

export interface MemoryAccounts {
  requests: Record<string, string>          // request id → user id
  profiles: Record<string, AccountProfile>  // what the profiles table and auth would say
}

export function accountStoreFor(store: object, db: SupabaseClient): AccountStore {
  const dump = (store as { dump?: () => MemoryData }).dump
  return dump ? memoryAccountStore(dump) : supabaseAccountStore(db)
}

export function memoryAccountStore(data: () => MemoryData): AccountStore {
  const d = () => data()
  const leadsOf = (userId: string) => d().leads.filter(l => l.userId === userId && !l.deletedAt)
  // Requests started from the account, or tied to one of its leads
  const requestsOf = (userId: string) => {
    const mine = new Set(leadsOf(userId).map(l => l.id))
    return d().requests.filter(r => d().accounts.requests[r.id] === userId || (r.leadId && mine.has(r.leadId)))
  }
  return {
    async profile(userId) {
      return d().accounts.profiles[userId] ?? { fullName: null, phone: null, email: null }
    },
    async markRequest(requestId, userId) {
      const owner = d().accounts.requests[requestId]
      if (owner && owner !== userId) return false
      d().accounts.requests[requestId] = userId
      return true
    },
    async requestUser(requestId) {
      return d().accounts.requests[requestId] ?? null
    },
    async linkLead(leadId, userId) {
      const lead = d().leads.find(l => l.id === leadId && !l.deletedAt)
      if (!lead || lead.userId) return false
      lead.userId = userId
      d().audit.push({ id: d().audit.length + 1, actorId: null, entityType: 'lead', entityId: leadId, action: 'account_linked', before: null, after: { userId }, reason: null, createdAt: d().clock().toISOString() })
      return true
    },
    async leadUser(leadId) {
      return d().leads.find(l => l.id === leadId)?.userId ?? null
    },
    async consentedLead(userId) {
      const lead = leadsOf(userId).filter(l => l.consentWhatsapp && !l.optedOutAt && l.whatsappE164)
        .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0]
      return lead ? { id: lead.id, firstName: lead.firstName, whatsappE164: lead.whatsappE164, email: lead.email } : null
    },
    async quotes(userId, limit) {
      const reqs = new Map(requestsOf(userId).map(r => [r.id, r]))
      const rows = d().quotes
        .filter(q => reqs.has(q.requestId) && CLIENT_QUOTE_STATUSES.includes(q.status))
        .map(q => ({ q, requestId: q.requestId, version: q.version, startedAt: reqs.get(q.requestId)!.startedAt }))
      return newestPerRequest(rows, limit).map(({ q, startedAt }) => {
        const r = reqs.get(q.requestId)!
        const pick = q.options.find(o => o.selected) ?? q.options[0]
        return {
          id: q.id!, version: q.version, status: q.status, currency: q.currency,
          total: pick?.total ?? null, totalHigh: null,
          validUntil: q.validUntil, sentAt: q.sentAt ?? null, startedAt,
          industry: industryHint(r.flags) ?? r.moduleKey, items: q.items ?? [],
        }
      })
    },
    async addLink(quoteId, userId, link) {
      const mine = new Set(requestsOf(userId).map(r => r.id))
      const q = d().quotes.find(x => x.id === quoteId)
      if (!q || !mine.has(q.requestId) || !OPENABLE_QUOTE_STATUSES.includes(q.status)) return false
      const newest = Math.max(...d().quotes.filter(x => x.requestId === q.requestId && CLIENT_QUOTE_STATUSES.includes(x.status)).map(x => x.version))
      if (q.version !== newest) return false
      const at = d().clock().toISOString()
      d().links.push({ id: randomUUID(), quoteId, tokenHash: link.tokenHash, channel: 'link', createdBy: null, createdAt: at, expiresAt: link.expiresAt, revokedAt: null, firstViewedAt: null, lastViewedAt: null, views: 0 })
      d().audit.push({ id: d().audit.length + 1, actorId: null, entityType: 'quote', entityId: quoteId, action: 'opened_from_account', before: null, after: { userId }, reason: null, createdAt: at })
      return true
    },
    async orders(userId, limit) {
      return requestsOf(userId)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, limit)
        .map(r => ({
          startedAt: r.startedAt,
          industry: industryHint(r.flags) ?? r.moduleKey,
          completed: !!r.completedAt,
          stage: r.leadId ? d().leads.find(l => l.id === r.leadId)?.stage ?? null : null,
        }))
    },
  }
}

export function supabaseAccountStore(db: SupabaseClient): AccountStore {
  const fail = (error: { message: string } | null, what: string) => { if (error) throw new Error(`account ${what}: ${error.message}`) }
  // Requests started from the account, or tied to one of its leads (PostgREST or-filter)
  const requestFilter = async (userId: string) => {
    const { data: leads, error } = await db.from('qe_leads').select('id').eq('user_id', userId).is('deleted_at', null)
    fail(error, 'account leads')
    const ids = (leads ?? []).map(l => l.id)
    return ids.length ? `user_id.eq.${userId},lead_id.in.(${ids.join(',')})` : `user_id.eq.${userId}`
  }
  return {
    async profile(userId) {
      const [{ data: row, error }, auth] = await Promise.all([
        db.from('profiles').select('full_name, phone').eq('id', userId).maybeSingle(),
        db.auth.admin.getUserById(userId),
      ])
      fail(error, 'profile')
      return { fullName: row?.full_name ?? null, phone: row?.phone ?? null, email: auth.data.user?.email ?? null }
    },
    async markRequest(requestId, userId) {
      const { data, error } = await db.from('qe_quote_requests').update({ user_id: userId })
        .eq('id', requestId).or(`user_id.is.null,user_id.eq.${userId}`).select('id')
      fail(error, 'mark request')
      return (data ?? []).length === 1
    },
    async requestUser(requestId) {
      const { data, error } = await db.from('qe_quote_requests').select('user_id').eq('id', requestId).maybeSingle()
      fail(error, 'request user')
      return data?.user_id ?? null
    },
    async linkLead(leadId, userId) {
      const { data, error } = await db.rpc('qe_lead_link_account', { p_lead: leadId, p_user: userId })
      fail(error, 'link lead')
      return data === true
    },
    async leadUser(leadId) {
      const { data, error } = await db.from('qe_leads').select('user_id').eq('id', leadId).maybeSingle()
      fail(error, 'lead user')
      return data?.user_id ?? null
    },
    async consentedLead(userId) {
      const { data, error } = await db.from('qe_leads').select('id, first_name, whatsapp_e164, email')
        .eq('user_id', userId).eq('consent_whatsapp', true).is('opted_out_at', null).is('deleted_at', null)
        .not('whatsapp_e164', 'is', null).order('last_activity_at', { ascending: false }).limit(1).maybeSingle()
      fail(error, 'consented lead')
      return data ? { id: data.id, firstName: data.first_name, whatsappE164: data.whatsapp_e164, email: data.email } : null
    },
    async quotes(userId, limit) {
      const filter = await requestFilter(userId)
      const { data: reqs, error: reqErr } = await db.from('qe_quote_requests')
        .select('id, module_key, flags, started_at').or(filter).order('started_at', { ascending: false }).limit(200)
      fail(reqErr, 'quotes')
      if (!reqs?.length) return []
      const byId = new Map(reqs.map((r: any) => [r.id, r]))
      const { data, error } = await db.from('qe_quotes')
        .select('id, request_id, version, status, currency, valid_until, sent_at, items:engine_trace->itemTitles, options:qe_quote_options(total, total_high, selected, tier)')
        .in('request_id', [...byId.keys()]).in('status', CLIENT_QUOTE_STATUSES)
      fail(error, 'quotes')
      const rows = (data ?? []).map((q: any) => ({ q, requestId: q.request_id as string, version: q.version as number, startedAt: (byId.get(q.request_id) as any).started_at as string }))
      return newestPerRequest(rows, limit).map(({ q, startedAt }) => {
        const r: any = byId.get(q.request_id)
        const opts = (q.options ?? []) as Array<{ total: number; total_high: number | null; selected: boolean }>
        const pick = opts.find(o => o.selected) ?? opts[0]
        return {
          id: q.id, version: q.version, status: q.status, currency: q.currency,
          total: pick?.total ?? null, totalHigh: pick?.total_high ?? null,
          validUntil: q.valid_until, sentAt: q.sent_at, startedAt,
          industry: industryHint(r.flags ?? []) ?? r.module_key, items: Array.isArray(q.items) ? q.items : [],
        }
      })
    },
    async addLink(quoteId, userId, link) {
      // Only the newest version they can see, of a request that is theirs
      const shown = await this.quotes(userId, 200)
      const q = shown.find(x => x.id === quoteId)
      if (!q || !OPENABLE_QUOTE_STATUSES.includes(q.status)) return false
      const { error } = await db.from('qe_quote_links').insert({ quote_id: quoteId, token_hash: link.tokenHash, channel: 'link', created_by: null, expires_at: link.expiresAt })
      fail(error, 'add link')
      const { error: auditErr } = await db.rpc('qe_desk_audit', { p_actor: null, p_type: 'quote', p_id: quoteId, p_action: 'opened_from_account', p_before: null, p_after: { userId }, p_reason: null })
      if (auditErr) console.warn('quote account: audit failed', auditErr.message)
      return true
    },
    async orders(userId, limit) {
      const filter = await requestFilter(userId)
      const { data, error } = await db.from('qe_quote_requests')
        .select('module_key, flags, started_at, completed_at, lead:qe_leads(stage)')
        .or(filter).order('started_at', { ascending: false }).limit(limit)
      fail(error, 'orders')
      return (data ?? []).map((r: any) => ({
        startedAt: r.started_at,
        industry: industryHint(r.flags ?? []) ?? r.module_key,
        completed: !!r.completed_at,
        stage: r.lead?.stage ?? null,
      }))
    },
  }
}
