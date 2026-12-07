// Deleting a person's details and the retention clean-up (migration 014).
// The Supabase store calls qe_delete_lead / qe_retention_candidates; the
// memory store does the same blanking on the shared test data.

import type { SupabaseClient } from '@supabase/supabase-js'
import {
  RETENTION_BATCH, parseRetention, retentionKind, scrubAnswers,
  type DeleteLeadInput, type RetentionCandidate, type RetentionSettings,
} from './privacy.js'
import type { MemoryData, StoredAnswers } from './store.js'

export interface PrivacyStore {
  retention(): Promise<RetentionSettings>
  candidates(settings: RetentionSettings, now: Date, limit: number): Promise<RetentionCandidate[]>
  requestsOf(leadId: string): Promise<Array<{ id: string; moduleKey: string | null; answers: StoredAnswers }>>
  /** false when the lead does not exist or was already deleted */
  deleteLead(input: DeleteLeadInput, cleaned: Array<{ id: string; answers: StoredAnswers }>): Promise<boolean>
}

/** Blank one lead: clean its answers here (free text is known only to the app), then delete in one transaction. */
export async function deleteLeadDetails(store: PrivacyStore, input: DeleteLeadInput): Promise<boolean> {
  const requests = await store.requestsOf(input.leadId)
  const cleaned = requests.map(r => ({ id: r.id, answers: scrubAnswers(r.moduleKey, r.answers) }))
  return store.deleteLead(input, cleaned)
}

export interface RetentionRun { enabled: boolean; deleted: number; unfinished: number; quoted: number; failed: number }

/** The nightly clean-up: deletes up to RETENTION_BATCH leads past their period. */
export async function runRetention(store: PrivacyStore, now: Date, log?: { warn: (o: object, m: string) => void }): Promise<RetentionRun> {
  const settings = await store.retention()
  const run: RetentionRun = { enabled: settings.enabled, deleted: 0, unfinished: 0, quoted: 0, failed: 0 }
  if (!settings.enabled) return run
  const due = await store.candidates(settings, now, RETENTION_BATCH)
  for (const c of due) {
    try {
      const reason = c.kind === 'unfinished'
        ? `Retention: form not finished, no activity for ${settings.unfinishedDays} days`
        : `Retention: not booked, no activity for ${settings.quotedDays} days`
      if (await deleteLeadDetails(store, { leadId: c.leadId, actorId: null, reason, via: 'retention' })) {
        run.deleted++
        run[c.kind]++
      }
    } catch (e) {
      run.failed++
      log?.warn({ leadId: c.leadId, err: (e as Error).message }, 'quote retention: could not delete a lead')
    }
  }
  return run
}

// ── Supabase ───────────────────────────────────────────────────────────────

export function supabasePrivacyStore(db: SupabaseClient): PrivacyStore {
  return {
    async retention() {
      const { data, error } = await db.from('qe_settings').select('value').eq('key', 'retention').maybeSingle()
      if (error) throw error
      // No row (migration 014 not run): the clean-up stays off rather than guessing
      return data ? parseRetention(data.value) : { ...parseRetention({}), enabled: false }
    },
    async candidates(settings, _now, limit) {
      const { data, error } = await db.rpc('qe_retention_candidates', {
        p_unfinished_days: settings.unfinishedDays, p_quoted_days: settings.quotedDays, p_limit: limit,
      })
      if (error) throw error
      return ((data ?? []) as Array<{ lead_id: string; kind: RetentionCandidate['kind']; last_activity_at: string }>)
        .map(r => ({ leadId: r.lead_id, kind: r.kind, lastActivityAt: r.last_activity_at }))
    },
    async requestsOf(leadId) {
      const { data, error } = await db.from('qe_quote_requests').select('id, module_key, answers').eq('lead_id', leadId)
      if (error) throw error
      return (data ?? []).map((r: any) => ({ id: r.id, moduleKey: r.module_key, answers: r.answers?.answers ?? { details: {}, addons: {} } }))
    },
    async deleteLead(input, cleaned) {
      const { data, error } = await db.rpc('qe_delete_lead', {
        p_lead: input.leadId, p_actor: input.actorId, p_reason: input.reason, p_via: input.via, p_requests: cleaned,
      })
      if (error) throw error
      return data === true
    },
  }
}

// ── Memory (tests and the local dev server) ──────────────────────────────

export function memoryPrivacyStore(data: () => MemoryData, settings: () => RetentionSettings = () => parseRetention({})): PrivacyStore {
  const lastActivity = (d: MemoryData, leadId: string, leadAt: string) =>
    d.requests.filter(r => r.leadId === leadId).reduce((at, r) => (r.lastSavedAt > at ? r.lastSavedAt : at), leadAt)
  return {
    async retention() { return settings() },
    async candidates(s, now, limit) {
      const d = data()
      return d.leads
        .filter(l => !l.deletedAt)
        .map(l => {
          const reqs = d.requests.filter(r => r.leadId === l.id)
          const finished = reqs.some(r => r.completedAt) || d.quotes.some(q => reqs.some(r => r.id === q.requestId) && q.sentAt)
          const booked = d.jobs.some(j => j.leadId === l.id)
          const lastActivityAt = lastActivity(d, l.id, l.lastActivityAt)
          const kind = retentionKind({ booked, finished, lastActivityAt }, s, now)
          return kind ? { leadId: l.id, kind, lastActivityAt } : null
        })
        .filter((c): c is RetentionCandidate => !!c)
        .sort((a, b) => a.lastActivityAt.localeCompare(b.lastActivityAt))
        .slice(0, limit)
    },
    async requestsOf(leadId) {
      return data().requests.filter(r => r.leadId === leadId).map(r => ({ id: r.id, moduleKey: r.moduleKey, answers: r.answers }))
    },
    async deleteLead(input, cleaned) {
      const d = data()
      const lead = d.leads.find(l => l.id === input.leadId && !l.deletedAt)
      if (!lead) return false
      const at = new Date().toISOString()
      Object.assign(lead, { firstName: null, whatsappE164: null, email: null, userId: null, consentWhatsapp: false, consentEmail: false, optedOutAt: lead.optedOutAt ?? at, deletedAt: at })
      const reqIds = new Set<string>()
      for (const r of d.requests.filter(x => x.leadId === input.leadId)) {
        reqIds.add(r.id)
        r.answers = cleaned.find(c => c.id === r.id)?.answers ?? { details: {}, addons: {} }
        r.org = r.org ? { name: null, role: r.org.role, title: null } : r.org
        r.device = {}
      }
      const quoteIds = new Set(d.quotes.filter(q => reqIds.has(q.requestId)).map(q => q.id))
      for (const q of d.quotes.filter(x => quoteIds.has(x.id))) { q.clientNote = null; q.items = undefined; q.trace = null }
      for (const l of d.links.filter(x => quoteIds.has(x.quoteId))) l.revokedAt = l.revokedAt ?? at
      const jobIds = new Set(d.jobs.filter(j => j.leadId === input.leadId).map(j => j.id))
      for (const j of d.jobs.filter(x => jobIds.has(x.id))) Object.assign(j, { locationText: null, locationLat: null, locationLng: null, notes: null })
      for (const p of d.payments.filter(x => (x.jobId && jobIds.has(x.jobId)) || quoteIds.has(x.quoteId))) {
        const raw = p.raw as any
        if (raw?.data) { const { customer: _c, authorization: _a, metadata: _m, ...rest } = raw.data; p.raw = { ...raw, data: rest } }
      }
      for (const m of d.messages.filter(x => x.leadId === input.leadId)) { m.renderedBody = null; (m as any).error = null }
      for (const n of d.notes.filter(x => x.leadId === input.leadId)) n.body = "(deleted with this person's details)"
      for (const s of d.sequences.filter(x => x.leadId === input.leadId && x.status === 'active')) Object.assign(s, { status: 'stopped', stopReason: 'deleted', stoppedAt: at })
      for (const a of d.audit) {
        const mine = (a.entityType === 'lead' && a.entityId === input.leadId) || (a.entityType === 'quote' && quoteIds.has(a.entityId)) || (a.entityType === 'job' && jobIds.has(a.entityId))
        if (mine) { a.before = null; a.after = null }
      }
      d.audit.push({ id: d.audit.length + 1, actorId: input.actorId, entityType: 'lead', entityId: input.leadId, action: 'details_deleted', before: null, after: { via: input.via }, reason: input.reason, createdAt: at })
      return true
    },
  }
}
