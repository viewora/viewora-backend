// Documents made in the admin. Two sources:
// - job: an invoice or receipt for a capture job. Amounts come from the job
//   (from the accepted quote) or a recorded payment, and the client details
//   are read from the lead when the PDF is made, so deleting a person's
//   details clears them from these documents too.
// - typed: a quote, invoice or receipt filled in by hand. The client details
//   and lines are stored on the document; "forget client" blanks them. A typed
//   receipt is paperwork only: it records no payment on any job.
// These are not KRA eTIMS tax invoices: see invoicing.ts for that hook.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { JobRecord, PaymentRecord } from './jobs.js'

export type DocumentKind = 'quote' | 'invoice' | 'receipt'
export type DocumentSource = 'job' | 'typed'
export type InvoicePart = 'deposit' | 'balance' | 'full'

export interface Company {
  id: string
  name: string
  logoData: string | null      // base64
  logoMime: 'image/png' | 'image/jpeg' | null
  address: string | null
  phone: string | null
  email: string | null
  website: string | null
  kraPin: string | null
  paymentDetails: string | null
  footer: string | null
  isDefault: boolean
  active: boolean
  updatedAt: string
}
export type CompanyInput = Omit<Company, 'id' | 'updatedAt'>

export interface DocTemplate { kind: DocumentKind; title: string; intro: string | null; terms: string | null; updatedAt: string | null }

export interface TypedClient { name: string | null; organisation: string | null; phone: string | null; email: string | null; address: string | null }
export interface TypedLine { description: string; quantity: number; unitPrice: number }
export const PAY_METHODS = ['mpesa', 'cash', 'bank', 'card', 'cheque', 'other'] as const
export type PayMethod = typeof PAY_METHODS[number]

/** Typed-document fields: null on job documents */
export interface TypedFields {
  client: TypedClient | null
  items: TypedLine[] | null
  subtotal: number | null
  vatBp: number | null
  vatAmount: number | null
  validUntil: string | null
  paidOn: string | null
  payMethod: PayMethod | null
  payReference: string | null
  paidFor: string | null
}

export interface DocumentRecord extends TypedFields {
  id: string
  kind: DocumentKind
  source: DocumentSource
  number: string
  companyId: string
  jobId: string | null
  paymentId: string | null
  part: InvoicePart | null
  amount: number
  currency: 'KES' | 'USD'
  dueDate: string | null
  note: string | null
  status: 'issued' | 'void'
  voidReason: string | null
  createdBy: string | null
  createdAt: string
  voidedAt: string | null
  clientForgottenAt: string | null
}

export interface NewTypedDocument extends TypedFields {
  kind: DocumentKind
  companyId: string
  amount: number
  currency: 'KES' | 'USD'
  dueDate: string | null
  note: string | null
  actorId: string
}

/** Line totals in whole currency units; VAT added on top when vatBp > 0 */
export function typedTotals(items: TypedLine[], vatBp: number): { subtotal: number; vat: number; total: number } {
  const subtotal = items.reduce((s, l) => s + l.quantity * l.unitPrice, 0)
  const vat = Math.round(subtotal * vatBp / 10_000)
  const total = subtotal + vat
  if (!Number.isSafeInteger(total) || total > 2_000_000_000) throw new DocumentError('TOO_LARGE', 'The total is too large. Check the quantities and prices.', 422)
  return { subtotal, vat, total }
}

export interface NewDocument {
  kind: 'invoice' | 'receipt'
  companyId: string
  jobId: string
  paymentId: string | null
  part: InvoicePart | null
  amount: number
  currency: 'KES' | 'USD'
  dueDate: string | null
  note: string | null
  actorId: string
}

/** A saved service or note for the document maker's dropdowns */
export interface DocPreset { id: string; kind: 'service' | 'note'; label: string; unitPrice: number | null; active: boolean }

export interface DocumentStore {
  companies(includeInactive?: boolean): Promise<Company[]>
  company(id: string): Promise<Company | null>
  saveCompany(id: string | null, input: CompanyInput, actorId: string): Promise<Company>
  templates(): Promise<DocTemplate[]>
  saveTemplate(t: Omit<DocTemplate, 'updatedAt'>, actorId: string): Promise<DocTemplate>
  issue(d: NewDocument): Promise<DocumentRecord>
  issueTyped(d: NewTypedDocument): Promise<DocumentRecord>
  forgetClient(id: string): Promise<DocumentRecord>
  presets(): Promise<DocPreset[]>
  savePreset(id: string | null, p: Omit<DocPreset, 'id'>, actorId: string): Promise<DocPreset>
  document(id: string): Promise<DocumentRecord | null>
  documents(f: { jobId?: string; kind?: DocumentKind; limit: number; offset: number }): Promise<{ total: number; rows: DocumentRecord[] }>
  receiptFor(paymentId: string): Promise<DocumentRecord | null>
  voidDocument(id: string, reason: string): Promise<DocumentRecord>
}

export class DocumentError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message) }
}

/** What an invoice for this part of the job would charge, or why it can't be made */
export function invoiceAmount(job: JobRecord, part: InvoicePart): number {
  if (job.status === 'cancelled') throw new DocumentError('CANCELLED', 'This job was cancelled, so there is nothing to invoice.')
  if (part === 'deposit') {
    if (job.depositStatus !== 'pending') throw new DocumentError('DEPOSIT_PAID', 'The deposit is already paid. Make a receipt instead.')
    return job.depositAmount
  }
  if (part === 'balance') {
    if (job.balanceStatus !== 'pending') throw new DocumentError('BALANCE_SETTLED', 'The balance is already paid or waived.')
    return job.balanceAmount
  }
  if (job.depositStatus !== 'pending' || job.balanceStatus !== 'pending') {
    throw new DocumentError('PART_PAID', 'Part of this job is paid already. Invoice the balance instead.')
  }
  return job.price
}

/** The recorded payment a receipt is for: only one that went through */
export function receiptPayment(job: JobRecord, paymentId: string): PaymentRecord {
  const p = (job.payments ?? []).find(x => x.id === paymentId)
  if (!p || p.status !== 'success') throw new DocumentError('NO_PAYMENT', 'Pick a payment that has gone through. Record cash or M-Pesa payments on the job first.', 404)
  return p
}

export const LOGO_MAX_BYTES = 300 * 1024

// ── Supabase ────────────────────────────────────────────────────────────────

const companyOut = (r: any): Company => ({
  id: r.id, name: r.name, logoData: r.logo_data ?? null, logoMime: r.logo_mime ?? null,
  address: r.address ?? null, phone: r.phone ?? null, email: r.email ?? null, website: r.website ?? null,
  kraPin: r.kra_pin ?? null, paymentDetails: r.payment_details ?? null, footer: r.footer ?? null,
  isDefault: !!r.is_default, active: r.active !== false, updatedAt: r.updated_at,
})
const companyIn = (c: CompanyInput) => ({
  name: c.name, logo_data: c.logoData, logo_mime: c.logoMime, address: c.address, phone: c.phone, email: c.email,
  website: c.website, kra_pin: c.kraPin, payment_details: c.paymentDetails, footer: c.footer, is_default: c.isDefault, active: c.active,
})
const docOut = (r: any): DocumentRecord => ({
  id: r.id, kind: r.kind, source: r.source ?? 'job', number: r.number, companyId: r.company_id, jobId: r.job_id ?? null, paymentId: r.payment_id ?? null,
  part: r.part ?? null, amount: r.amount, currency: r.currency, dueDate: r.due_date ?? null, note: r.note ?? null,
  status: r.status, voidReason: r.void_reason ?? null, createdBy: r.created_by ?? null, createdAt: r.created_at, voidedAt: r.voided_at ?? null,
  client: r.client ?? null, items: r.items ?? null, subtotal: r.subtotal ?? null, vatBp: r.vat_bp ?? null, vatAmount: r.vat_amount ?? null,
  validUntil: r.valid_until ?? null, paidOn: r.paid_on ?? null, payMethod: r.pay_method ?? null, payReference: r.pay_reference ?? null,
  paidFor: r.paid_for ?? null, clientForgottenAt: r.client_forgotten_at ?? null,
})

const presetOut = (r: any): DocPreset => ({ id: r.id, kind: r.kind, label: r.label, unitPrice: r.unit_price ?? null, active: r.active !== false })

function fail(error: any, what: string): never {
  if (error?.code === '42P01' || error?.code === 'PGRST205' || error?.code === 'PGRST202') {
    throw new DocumentError('NOT_SET_UP', 'Documents need a database update first (migration-documents.sql).', 503)
  }
  // Typed documents before migration-documents-typed.sql: missing column or the old kind check
  if (error?.code === '42703' || error?.code === 'PGRST204' || (error?.code === '23514' && /kind_check|job_needed/.test(error?.message ?? ''))) {
    throw new DocumentError('NOT_SET_UP', 'Typed documents need a database update first (migration-documents-typed.sql).', 503)
  }
  if (error?.code === '23505' && what.includes('preset')) throw new DocumentError('DUPLICATE_PRESET', 'That is already on the list.')
  if (error?.code === '23505') throw new DocumentError('DUPLICATE', 'This payment already has a receipt.')
  throw new Error(`${what}: ${error?.message ?? error}`)
}

export function supabaseDocumentStore(db: SupabaseClient): DocumentStore {
  return {
    async companies(includeInactive = false) {
      let q = db.from('qe_companies').select('*').order('is_default', { ascending: false }).order('name')
      if (!includeInactive) q = q.eq('active', true)
      const { data, error } = await q
      if (error) fail(error, 'companies')
      return (data ?? []).map(companyOut)
    },
    async company(id) {
      const { data, error } = await db.from('qe_companies').select('*').eq('id', id).maybeSingle()
      if (error) fail(error, 'company')
      return data ? companyOut(data) : null
    },
    async saveCompany(id, input, actorId) {
      // Only one default: clear the old one first
      if (input.isDefault) {
        const { error } = await db.from('qe_companies').update({ is_default: false }).eq('is_default', true).neq('id', id ?? '00000000-0000-0000-0000-000000000000')
        if (error) fail(error, 'clear default')
      }
      const row = { ...companyIn(input), updated_by: actorId, updated_at: new Date().toISOString() }
      const { data, error } = id
        ? await db.from('qe_companies').update(row).eq('id', id).select('*').single()
        : await db.from('qe_companies').insert(row).select('*').single()
      if (error) fail(error, 'save company')
      return companyOut(data)
    },
    async templates() {
      const { data, error } = await db.from('qe_document_templates').select('*').order('kind')
      if (error) fail(error, 'templates')
      return (data ?? []).map((r: any) => ({ kind: r.kind, title: r.title, intro: r.intro ?? null, terms: r.terms ?? null, updatedAt: r.updated_at }))
    },
    async saveTemplate(t, actorId) {
      const { data, error } = await db.from('qe_document_templates')
        .upsert({ kind: t.kind, title: t.title, intro: t.intro, terms: t.terms, updated_by: actorId, updated_at: new Date().toISOString() }, { onConflict: 'kind' })
        .select('*').single()
      if (error) fail(error, 'save template')
      return { kind: (data as any).kind, title: (data as any).title, intro: (data as any).intro, terms: (data as any).terms, updatedAt: (data as any).updated_at }
    },
    async issue(d) {
      const { data, error } = await db.rpc('qe_issue_document', {
        p_kind: d.kind, p_company: d.companyId, p_job: d.jobId, p_payment: d.paymentId, p_part: d.part,
        p_amount: d.amount, p_currency: d.currency, p_due: d.dueDate, p_note: d.note, p_actor: d.actorId,
      })
      if (error) fail(error, 'issue document')
      return docOut(Array.isArray(data) ? data[0] : data)
    },
    async issueTyped(d) {
      const { data, error } = await db.rpc('qe_issue_typed_document', {
        p_kind: d.kind, p_company: d.companyId, p_client: d.client, p_items: d.items, p_subtotal: d.subtotal, p_vat_bp: d.vatBp,
        p_vat_amount: d.vatAmount, p_amount: d.amount, p_currency: d.currency, p_due: d.dueDate, p_valid: d.validUntil,
        p_paid_on: d.paidOn, p_method: d.payMethod, p_reference: d.payReference, p_paid_for: d.paidFor, p_note: d.note, p_actor: d.actorId,
      })
      if (error) fail(error, 'issue typed document')
      return docOut(Array.isArray(data) ? data[0] : data)
    },
    async forgetClient(id) {
      const { data, error } = await db.from('qe_documents').update({ client: null, client_forgotten_at: new Date().toISOString() })
        .eq('id', id).eq('source', 'typed').select('*').maybeSingle()
      if (error) fail(error, 'forget client')
      if (!data) throw new DocumentError('NOT_TYPED', 'Only documents filled in by hand keep their own client details. For a job, delete the details on the lead.')
      return docOut(data)
    },
    async presets() {
      const { data, error } = await db.from('qe_document_presets').select('*').eq('active', true).order('kind').order('label')
      if (error) {
        if (error.code === '42P01' || error.code === 'PGRST205') return []   // not set up yet: empty lists
        fail(error, 'presets')
      }
      return (data ?? []).map(presetOut)
    },
    async savePreset(id, p, actorId) {
      const row = { kind: p.kind, label: p.label, unit_price: p.unitPrice, active: p.active, updated_at: new Date().toISOString() }
      const { data, error } = id
        ? await db.from('qe_document_presets').update(row).eq('id', id).select('*').maybeSingle()
        : await db.from('qe_document_presets').insert({ ...row, created_by: actorId }).select('*').single()
      if (error) {
        if (error.code === '42P01' || error.code === 'PGRST205') throw new DocumentError('NOT_SET_UP', 'Saved services need a database update first (migration-document-presets.sql).', 503)
        fail(error, 'save preset')
      }
      if (!data) throw new DocumentError('NOT_FOUND', 'No such saved item.', 404)
      return presetOut(data)
    },
    async document(id) {
      const { data, error } = await db.from('qe_documents').select('*').eq('id', id).maybeSingle()
      if (error) fail(error, 'document')
      return data ? docOut(data) : null
    },
    async documents(f) {
      let q = db.from('qe_documents').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range(f.offset, f.offset + f.limit - 1)
      if (f.jobId) q = q.eq('job_id', f.jobId)
      if (f.kind) q = q.eq('kind', f.kind)
      const { data, error, count } = await q
      if (error) fail(error, 'documents')
      return { total: count ?? 0, rows: (data ?? []).map(docOut) }
    },
    async receiptFor(paymentId) {
      const { data, error } = await db.from('qe_documents').select('*').eq('payment_id', paymentId).eq('kind', 'receipt').eq('status', 'issued').maybeSingle()
      if (error) fail(error, 'receipt')
      return data ? docOut(data) : null
    },
    async voidDocument(id, reason) {
      const { data, error } = await db.from('qe_documents').update({ status: 'void', void_reason: reason, voided_at: new Date().toISOString() })
        .eq('id', id).eq('status', 'issued').select('*').maybeSingle()
      if (error) fail(error, 'void document')
      if (!data) throw new DocumentError('NOT_ISSUED', 'This document is already cancelled.')
      return docOut(data)
    },
  }
}

// ── In memory (tests and the local dev server) ──────────────────────────────

const PREFIX: Record<DocumentKind, string> = { quote: 'QUO', invoice: 'INV', receipt: 'RCT' }
const NO_TYPED: TypedFields = { client: null, items: null, subtotal: null, vatBp: null, vatAmount: null, validUntil: null, paidOn: null, payMethod: null, payReference: null, paidFor: null }

export function memoryDocumentStore(seed: { companies?: Company[] } = {}): DocumentStore & { dump(): { companies: Company[]; docs: DocumentRecord[] } } {
  const companies: Company[] = seed.companies ?? [{
    id: '0c0c0c0c-0000-4000-8000-000000000001', name: 'Viewora', logoData: null, logoMime: null, address: null, phone: null,
    email: null, website: null, kraPin: null, paymentDetails: null, footer: null, isDefault: true, active: true, updatedAt: new Date(0).toISOString(),
  }]
  const templates: DocTemplate[] = [
    { kind: 'quote', title: 'Quote', intro: 'Here is our quote.', terms: 'Prices are valid until the date shown.', updatedAt: null },
    { kind: 'invoice', title: 'Invoice', intro: 'Here is what is due for your virtual tour.', terms: 'Quote the invoice number as the reference.', updatedAt: null },
    { kind: 'receipt', title: 'Receipt', intro: 'We have received your payment.', terms: null, updatedAt: null },
  ]
  const docs: DocumentRecord[] = []
  const presets: DocPreset[] = []
  const counters: Record<string, number> = {}
  let ids = 0
  const uuid = () => `0d0d0d0d-0000-4000-8000-${String(++ids).padStart(12, '0')}`
  return {
    dump: () => ({ companies, docs }),
    async companies(all = false) { return companies.filter(c => all || c.active) },
    async company(id) { return companies.find(c => c.id === id) ?? null },
    async saveCompany(id, input) {
      if (input.isDefault) for (const c of companies) c.isDefault = false
      const now = new Date().toISOString()
      if (id) {
        const c = companies.find(x => x.id === id)
        if (!c) throw new DocumentError('NOT_FOUND', 'No such company.', 404)
        Object.assign(c, input, { updatedAt: now })
        return c
      }
      const c = { ...input, id: uuid(), updatedAt: now }
      companies.push(c)
      return c
    },
    async templates() { return templates },
    async saveTemplate(t) {
      const i = templates.findIndex(x => x.kind === t.kind)
      const out = { ...t, updatedAt: new Date().toISOString() }
      templates[i] = out
      return out
    },
    async issue(d) {
      if (d.kind === 'receipt' && docs.some(x => x.kind === 'receipt' && x.paymentId === d.paymentId && x.status === 'issued')) {
        throw new DocumentError('DUPLICATE', 'This payment already has a receipt.')
      }
      const n = counters[d.kind] = (counters[d.kind] ?? 0) + 1
      const rec: DocumentRecord = {
        id: uuid(), kind: d.kind, source: 'job', number: `${PREFIX[d.kind]}-${String(n).padStart(4, '0')}`,
        companyId: d.companyId, jobId: d.jobId, paymentId: d.paymentId, part: d.part, amount: d.amount, currency: d.currency,
        dueDate: d.dueDate, note: d.note, status: 'issued', voidReason: null, createdBy: d.actorId, createdAt: new Date().toISOString(), voidedAt: null,
        ...NO_TYPED, clientForgottenAt: null,
      }
      docs.push(rec)
      return rec
    },
    async issueTyped(d) {
      const n = counters[d.kind] = (counters[d.kind] ?? 0) + 1
      const { actorId, ...rest } = d
      const rec: DocumentRecord = {
        ...rest, id: uuid(), source: 'typed', number: `${PREFIX[d.kind]}-${String(n).padStart(4, '0')}`, jobId: null, paymentId: null, part: null,
        status: 'issued', voidReason: null, createdBy: actorId, createdAt: new Date().toISOString(), voidedAt: null, clientForgottenAt: null,
      }
      docs.push(rec)
      return rec
    },
    async presets() { return presets.filter(p => p.active) },
    async savePreset(id, p) {
      if (p.active && presets.some(x => x.active && x.id !== id && x.kind === p.kind && x.label.toLowerCase() === p.label.toLowerCase())) {
        throw new DocumentError('DUPLICATE_PRESET', 'That is already on the list.')
      }
      if (id) {
        const x = presets.find(y => y.id === id)
        if (!x) throw new DocumentError('NOT_FOUND', 'No such saved item.', 404)
        Object.assign(x, p)
        return x
      }
      const x = { ...p, id: uuid() }
      presets.push(x)
      return x
    },
    async forgetClient(id) {
      const d = docs.find(x => x.id === id && x.source === 'typed')
      if (!d) throw new DocumentError('NOT_TYPED', 'Only documents filled in by hand keep their own client details. For a job, delete the details on the lead.')
      Object.assign(d, { client: null, clientForgottenAt: new Date().toISOString() })
      return d
    },
    async document(id) { return docs.find(d => d.id === id) ?? null },
    async documents(f) {
      const rows = docs.filter(d => (!f.jobId || d.jobId === f.jobId) && (!f.kind || d.kind === f.kind)).reverse()
      return { total: rows.length, rows: rows.slice(f.offset, f.offset + f.limit) }
    },
    async receiptFor(paymentId) { return docs.find(d => d.paymentId === paymentId && d.kind === 'receipt' && d.status === 'issued') ?? null },
    async voidDocument(id, reason) {
      const d = docs.find(x => x.id === id)
      if (!d || d.status !== 'issued') throw new DocumentError('NOT_ISSUED', 'This document is already cancelled.')
      Object.assign(d, { status: 'void', voidReason: reason, voidedAt: new Date().toISOString() })
      return d
    },
  }
}
