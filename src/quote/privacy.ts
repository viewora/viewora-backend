// Deleting a person's details (Kenya's Data Protection Act: deletion on
// request, and abandoned leads kept only for the confirmed period).
//
// Deletion blanks personal details; it does not remove rows. Amounts, dates,
// industry and source stay, so reports and the books still add up, and paid
// invoices stay for tax. What is blanked:
//   lead           name, WhatsApp, email, account link; marked deleted and opted out
//   form answers   location (every property), the free note, free-text answers
//                  ("What should we shoot?", "Anything we should know?", links),
//                  organisation name and job title, the browser string
//   jobs           shoot address and map pin
//   messages       the text that was sent; staff notes
//   payments       the payer's details inside the Paystack event
//   audit log      before/after copies for this lead and its quotes
//   links          quote links and resume links stop working
//
// The database does the blanking in one transaction (qe_delete_lead,
// migration 014). Free-text answers can only be told apart from tapped
// choices by the form's own question list, so the cleaned answers are worked
// out here and passed in.

import { modules } from './modules/index.js'
import type { StoredAnswers } from './store.js'

export interface RetentionSettings {
  enabled: boolean
  unfinishedDays: number   // never finished the form
  quotedDays: number       // finished or got a quote, never booked
}

// Confirmed by the owner on 2026-12-07; kept in qe_settings('retention') so it can change without a deploy
export const RETENTION_DEFAULTS: RetentionSettings = { enabled: true, unfinishedDays: 90, quotedDays: 365 }

// The most leads one nightly run deletes, so a first run on old data stays small
export const RETENTION_BATCH = 200

export type DeleteVia = 'staff' | 'retention'

export interface DeleteLeadInput {
  leadId: string
  actorId: string | null   // null for the nightly clean-up
  reason: string
  via: DeleteVia
}

export interface RetentionCandidate {
  leadId: string
  kind: 'unfinished' | 'quoted'
  lastActivityAt: string
}

function textQuestionIds(moduleKey: string | null | undefined): Set<string> {
  const m = moduleKey ? modules[moduleKey] : undefined
  return new Set((m?.questions ?? []).filter(q => q.type === 'text').map(q => q.id))
}

function cleanDetails(moduleKey: string | null | undefined, details: Record<string, unknown> | undefined) {
  const text = textQuestionIds(moduleKey)
  return Object.fromEntries(Object.entries(details ?? {}).filter(([id]) => !text.has(id)))
}

/** The answers with every personal or free-text field removed; prices and choices stay. */
export function scrubAnswers(moduleKey: string | null | undefined, answers: StoredAnswers | null | undefined): StoredAnswers {
  const a = answers ?? { details: {}, addons: {} }
  const { location: _loc, note: _note, ...rest } = a
  return {
    ...rest,
    details: cleanDetails(moduleKey, a.details) as StoredAnswers['details'],
    addons: a.addons ?? {},
    ...(Array.isArray(a.items) ? {
      items: a.items.map((it: any) => {
        const { location: _l, ...item } = it ?? {}
        return { ...item, details: cleanDetails(item.moduleKey, item.details) }
      }),
    } : {}),
  }
}

/** Which kind of clean-up applies, or null when the lead is kept. */
export function retentionKind(lead: {
  booked: boolean; finished: boolean; lastActivityAt: string
}, settings: RetentionSettings, now: Date): RetentionCandidate['kind'] | null {
  if (!settings.enabled || lead.booked) return null
  const ageDays = (now.getTime() - new Date(lead.lastActivityAt).getTime()) / 86_400_000
  if (!lead.finished) return ageDays > settings.unfinishedDays ? 'unfinished' : null
  return ageDays > settings.quotedDays ? 'quoted' : null
}

export function parseRetention(value: unknown): RetentionSettings {
  const v = (value ?? {}) as Partial<RetentionSettings>
  const days = (n: unknown, fallback: number) => (Number.isInteger(n) && (n as number) >= 7 && (n as number) <= 3650 ? n as number : fallback)
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : RETENTION_DEFAULTS.enabled,
    unfinishedDays: days(v.unfinishedDays, RETENTION_DEFAULTS.unfinishedDays),
    quotedDays: days(v.quotedDays, RETENTION_DEFAULTS.quotedDays),
  }
}
