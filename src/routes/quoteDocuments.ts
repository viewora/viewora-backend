// Documents (under /admin/quote): company profiles, document wording, and
// numbered documents: invoices and receipts for capture jobs, and quotes,
// invoices and receipts filled in by hand (source "typed"). The staff check runs in
// quoteAdmin.ts; every route below checks the role's permission too.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import type { DeskStore } from '../quote/deskStore.js'
import type { JobStore } from '../quote/jobStore.js'
import type { JobRecord } from '../quote/jobs.js'
import { allowed, PERMISSIONS } from '../quote/staffAuth.js'
import { formatKes, nairobiDate } from '../quote/desk.js'
import { industryLabel } from '../quote/industries.js'
import { quoteStringsEn } from '../quote/strings/quote.en.js'
import type { RateTable } from '../quote/engine/types.js'
import type { Permission } from '../quote/staffAuth.js'
import {
  DocumentError, LOGO_MAX_BYTES, PAY_METHODS, invoiceAmount, receiptPayment, supabaseDocumentStore, typedTotals,
  type Company, type DocumentKind, type DocumentRecord, type DocumentStore, type InvoicePart, type TypedFields,
} from '../quote/documents.js'
import { longDate, renderDocumentPdf, type DocumentView } from '../quote/documentPdf.js'

const idParams = z.object({ id: z.string().uuid() })
const text = (max: number) => z.string().trim().max(max).transform(s => s || null).nullable().optional()
const companyBody = z.object({
  name: z.string().trim().min(1).max(120),
  // data:image/png;base64,...  null removes the logo; leave out to keep it
  logo: z.string().max(Math.ceil(LOGO_MAX_BYTES * 1.4) + 40).nullable().optional(),
  address: text(300), phone: text(40), email: text(120), website: text(160), kraPin: text(20),
  paymentDetails: text(500), footer: text(200),
  isDefault: z.boolean().optional(),
  active: z.boolean().optional(),
})
const templateBody = z.object({ title: z.string().trim().min(1).max(60), intro: text(600), terms: text(1200) })
const kindParams = z.object({ kind: z.enum(['quote', 'invoice', 'receipt']) })
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const typedClient = z.object({ name: text(120), organisation: text(160), phone: text(40), email: text(120), address: text(300) })
const typedLine = z.object({
  description: z.string().trim().min(1).max(200),
  quantity: z.number().int().min(1).max(100_000),
  unitPrice: z.number().int().min(0).max(100_000_000),   // whole KES, or USD cents
})
const typedBase = { source: z.literal('typed'), companyId: z.string().uuid(), client: typedClient.optional(), note: text(600), currency: z.enum(['KES', 'USD']).default('KES') }
const typedBody = z.discriminatedUnion('kind', [
  z.object({ ...typedBase, kind: z.literal('quote'), items: z.array(typedLine).min(1).max(50), addVat: z.boolean().default(false), validUntil: day.nullable().optional() }),
  z.object({ ...typedBase, kind: z.literal('invoice'), items: z.array(typedLine).min(1).max(50), addVat: z.boolean().default(false), dueDate: day.nullable().optional() }),
  z.object({
    ...typedBase, kind: z.literal('receipt'), amount: z.number().int().min(1).max(2_000_000_000), paidFor: text(200),
    paidOn: day, method: z.enum(PAY_METHODS), reference: text(60),
  }),
])
// Who may make each typed document. A typed receipt records no payment, but it
// says money was received, so only those who record payments may make one.
const TYPED_PERMISSION: Record<DocumentKind, Permission> = { quote: 'quotes:write', invoice: 'jobs:write', receipt: 'payments:write' }
const METHOD_LABEL: Record<string, string> = { mpesa: 'M-Pesa', cash: 'Cash', bank: 'Bank transfer', card: 'Card', cheque: 'Cheque', other: 'Other', mobile_money: 'M-Pesa', bank_transfer: 'Bank transfer' }
const issueBody = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('invoice'), jobId: z.string().uuid(), companyId: z.string().uuid(), part: z.enum(['deposit', 'balance', 'full']),
    dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), note: text(600),
  }),
  z.object({
    kind: z.literal('receipt'), jobId: z.string().uuid(), companyId: z.string().uuid(), paymentId: z.string().uuid(), note: text(600),
  }),
])
const listQuery = z.object({
  jobId: z.string().uuid().optional(), kind: z.enum(['quote', 'invoice', 'receipt']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0),
})
const PART_LABEL: Record<InvoicePart, string> = { deposit: 'Deposit', balance: 'Balance', full: 'Full amount' }
const presetBody = z.object({
  kind: z.enum(['service', 'note']),
  label: z.string().trim().min(1).max(600),
  unitPrice: z.number().int().min(0).max(100_000_000).nullable().optional(),
  active: z.boolean().optional(),
}).refine(p => p.kind === 'note' || p.label.length <= 200, { message: 'A service name is at most 200 characters', path: ['label'] })
// Grouped in the line dropdown; plan caps and minimums are not services
const SERVICE_CATEGORIES: Record<string, string> = { base: 'Packages', addon: 'Extras', travel: 'Travel', hosting: 'Hosting' }
const voidBody = z.object({ reason: z.string().trim().min(3).max(300) })

/** "data:image/png;base64,..." to stored parts, checking it really is a PNG or JPEG */
export function parseLogo(dataUrl: string): { data: string; mime: 'image/png' | 'image/jpeg' } {
  const m = /^data:(image\/png|image\/jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!m) throw new DocumentError('BAD_LOGO', 'The logo must be a PNG or JPG picture.', 422)
  const bytes = Buffer.from(m[2], 'base64')
  if (bytes.length > LOGO_MAX_BYTES) throw new DocumentError('LOGO_TOO_BIG', 'The logo is too large. Use a picture under 300 KB.', 422)
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const jpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  if ((m[1] === 'image/png' && !png) || (m[1] === 'image/jpeg' && !jpg)) throw new DocumentError('BAD_LOGO', 'That file is not a real PNG or JPG picture.', 422)
  return { data: m[2], mime: m[1] as 'image/png' | 'image/jpeg' }
}

const companyOut = (c: Company) => ({
  id: c.id, name: c.name, logo: c.logoData ? `data:${c.logoMime};base64,${c.logoData}` : null,
  address: c.address, phone: c.phone, email: c.email, website: c.website, kraPin: c.kraPin,
  paymentDetails: c.paymentDetails, footer: c.footer, isDefault: c.isDefault, active: c.active, updatedAt: c.updatedAt,
})

export default async function quoteDocumentRoutes(fastify: FastifyInstance, opts: { desk: DeskStore; jobs: JobStore; documents?: DocumentStore; rates?: () => Promise<RateTable | null>; now?: () => Date }) {
  const { desk, jobs } = opts
  const store = opts.documents ?? supabaseDocumentStore(fastify.supabase)
  const now = opts.now ?? (() => new Date())

  const send = (reply: FastifyReply, e: unknown) => {
    if (e instanceof DocumentError) return reply.code(e.status).send({ code: e.code, statusMessage: e.message })
    throw e
  }
  const loadJob = async (reply: FastifyReply, id: string) => {
    const job = await jobs.job(id)
    if (!job) { reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'No job with that id.' }); return null }
    return job
  }
  const paidSoFar = (job: JobRecord) => (job.payments ?? []).filter(p => p.status === 'success').reduce((s, p) => s + p.amount, 0)

  const templateFor = async (kind: DocumentKind) => {
    const t = (await store.templates()).find(x => x.kind === kind)
    return t ?? { kind, title: kind[0].toUpperCase() + kind.slice(1), intro: null, terms: null, updatedAt: null }
  }

  // A job document, read fresh: the client from the lead, money from the job
  async function view(job: JobRecord, d: Pick<DocumentRecord, 'kind' | 'part' | 'amount' | 'dueDate' | 'note' | 'paymentId'> & { number: string | null; status: DocumentView['status']; issuedOn: string }, company: Company): Promise<DocumentView> {
    const [lead, ctx, quote, template] = await Promise.all([
      desk.lead(job.leadId), desk.request(job.requestId), desk.quote(job.quoteId), templateFor(d.kind),
    ])
    const tier = job.tier ? ((quoteStringsEn.tiers as Record<string, string>)[job.tier] ?? job.tier) : null
    const industry = job.industry ? industryLabel(job.industry, ctx?.flags ?? []) : null
    const payment = d.paymentId ? (job.payments ?? []).find(p => p.id === d.paymentId) ?? null : null
    const description = [tier ? `${tier} virtual tour` : 'Virtual tour', industry && industry !== 'Unknown' ? industry : null].filter(Boolean).join(', ')
    const what = d.kind === 'receipt'
      ? `${payment?.kind === 'balance' ? 'Balance' : 'Deposit'} for ${description}`
      : `${d.part ? PART_LABEL[d.part] : 'Payment'} for ${description}`
    const money = (n: number) => formatKes(n, job.currency)
    const paid = paidSoFar(job)
    const facts: string[] = []
    if (quote?.vatCharged) facts.push('Amounts include VAT.')
    if (d.kind === 'invoice') facts.push(`Total for the job ${money(job.price)}. Paid so far ${money(paid)}.`)
    if (d.kind === 'receipt' && payment) {
      facts.push([payment.paidAt ? `Paid ${longDate(payment.paidAt)}` : null, payment.channel ? (METHOD_LABEL[payment.channel] ?? payment.channel) : null, `Reference ${payment.reference}`].filter(Boolean).join(' · '))
      facts.push(job.price - paid > 0 ? `Still to pay on this job: ${money(job.price - paid)}.` : 'This job is fully paid.')
    }
    const name = lead?.firstName ?? null, org = ctx?.org?.name ?? null
    return {
      kind: d.kind, number: d.number, status: d.status, issuedOn: d.issuedOn, company, template,
      client: !name && !org ? 'forgotten' : { name, organisation: org, email: lead?.email ?? null, phone: lead?.whatsappE164 ?? null },
      currency: job.currency,
      lines: [{ description: what, sub: `Job ${job.ref}`, amount: d.amount }],
      summary: [], totalLabel: d.kind === 'receipt' ? 'Amount received' : 'Amount due', total: d.amount,
      facts, callout: d.kind === 'invoice' && d.dueDate ? `Please pay by ${longDate(d.dueDate)}` : null,
      note: d.note, showHowToPay: d.kind === 'invoice',
    }
  }

  // A typed document: everything is on the record
  async function typedView(d: TypedFields & Pick<DocumentRecord, 'kind' | 'amount' | 'currency' | 'dueDate' | 'note'> & { number: string | null; status: DocumentView['status']; issuedOn: string; forgotten: boolean }, company: Company): Promise<DocumentView> {
    const template = await templateFor(d.kind)
    const base = { kind: d.kind, number: d.number, status: d.status, issuedOn: d.issuedOn, company, template, currency: d.currency, note: d.note,
      client: d.forgotten ? 'forgotten' as const : d.client }
    if (d.kind === 'receipt') {
      return {
        ...base, lines: [{ description: d.paidFor || 'Payment received', amount: d.amount }], summary: [],
        totalLabel: 'Amount received', total: d.amount,
        facts: [[d.paidOn ? `Paid ${longDate(d.paidOn)}` : null, d.payMethod ? METHOD_LABEL[d.payMethod] : null, d.payReference ? `Reference ${d.payReference}` : null].filter(Boolean).join(' · ')],
        callout: null, showHowToPay: false,
      }
    }
    const vatBp = d.vatBp ?? 0
    return {
      ...base,
      lines: (d.items ?? []).map(l => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, amount: l.quantity * l.unitPrice })),
      summary: vatBp > 0 ? [{ label: 'Subtotal', amount: d.subtotal ?? 0 }, { label: `VAT ${vatBp / 100}%`, amount: d.vatAmount ?? 0 }] : [],
      totalLabel: d.kind === 'quote' ? 'Total' : 'Amount due', total: d.amount, facts: [],
      callout: d.kind === 'quote' ? (d.validUntil ? `Valid until ${longDate(d.validUntil)}` : null) : (d.dueDate ? `Please pay by ${longDate(d.dueDate)}` : null),
      showHowToPay: d.kind === 'invoice',
    }
  }
  const pdfReply = (reply: FastifyReply, pdf: Buffer, name: string) => {
    reply.header('Cache-Control', 'no-store')
    reply.header('Content-Type', 'application/pdf')
    reply.header('Content-Disposition', `attachment; filename="${name}.pdf"`)
    return reply.send(pdf)
  }

  // A typed document request: totals worked out here, VAT at the rate table's rate
  async function prepareTyped(request: FastifyRequest, reply: FastifyReply) {
    const body = parseWithSchema(reply, typedBody, request.body)
    if (!body) return null
    if (!allowed(request, reply, TYPED_PERMISSION[body.kind])) return null
    const company = await store.company(body.companyId)
    if (!company || !company.active) { reply.code(404).send({ code: 'NO_COMPANY', statusMessage: 'Pick a company that is still in use.' }); return null }
    const today = nairobiDate(now())
    try {
      const c = body.client
      const client = c && [c.name, c.organisation, c.phone, c.email, c.address].some(Boolean)
        ? { name: c.name ?? null, organisation: c.organisation ?? null, phone: c.phone ?? null, email: c.email ?? null, address: c.address ?? null } : null
      const empty: TypedFields = { client, items: null, subtotal: null, vatBp: null, vatAmount: null, validUntil: null, paidOn: null, payMethod: null, payReference: null, paidFor: null }
      if (body.kind === 'receipt') {
        if (body.paidOn > today) throw new DocumentError('FUTURE_PAYMENT', 'The payment date is in the future. A receipt is for money already received.', 422)
        return { company, doc: { ...empty, kind: body.kind, amount: body.amount, currency: body.currency, dueDate: null, note: body.note ?? null,
          paidOn: body.paidOn, payMethod: body.method, payReference: body.reference ?? null, paidFor: body.paidFor ?? null } }
      }
      let vatBp = 0
      if (body.addVat) {
        const table = await (opts.rates?.() ?? Promise.resolve(null)).catch(() => null)
        if (!table?.settings.vat.rateBp) throw new DocumentError('NO_VAT_RATE', 'There is no VAT rate in the published rate table. Set one there first.', 409)
        vatBp = table.settings.vat.rateBp
      }
      const t = typedTotals(body.items, vatBp)
      const date = body.kind === 'quote' ? body.validUntil ?? null : body.dueDate ?? null
      if (date && date < today) throw new DocumentError('PAST_DUE', `The ${body.kind === 'quote' ? '"valid until"' : 'due'} date has already passed. Pick today or later.`, 422)
      return { company, doc: { ...empty, kind: body.kind, items: body.items, subtotal: t.subtotal, vatBp, vatAmount: t.vat, amount: t.total, currency: body.currency,
        dueDate: body.kind === 'invoice' ? date : null, validUntil: body.kind === 'quote' ? date : null, note: body.note ?? null } }
    } catch (e) { send(reply, e); return null }
  }
  const isTyped = (body: unknown) => !!body && typeof body === 'object' && (body as any).source === 'typed'

  // Check an invoice or receipt request against the job; returns what to save
  async function prepare(request: FastifyRequest, reply: FastifyReply) {
    const body = parseWithSchema(reply, issueBody, request.body)
    if (!body) return null
    const job = await loadJob(reply, body.jobId)
    if (!job) return null
    const company = await store.company(body.companyId)
    if (!company || !company.active) { reply.code(404).send({ code: 'NO_COMPANY', statusMessage: 'Pick a company that is still in use.' }); return null }
    try {
      if (body.kind === 'invoice') {
        if (body.dueDate && body.dueDate < nairobiDate(now())) throw new DocumentError('PAST_DUE', 'The due date has already passed. Pick today or later.', 422)
        return { job, company, doc: { kind: 'invoice' as const, part: body.part as InvoicePart, amount: invoiceAmount(job, body.part), dueDate: body.dueDate ?? null, note: body.note ?? null, paymentId: null } }
      }
      const p = receiptPayment(job, body.paymentId)
      const existing = await store.receiptFor(p.id)
      if (existing) throw new DocumentError('DUPLICATE', `This payment already has receipt ${existing.number}. Download that one.`)
      return { job, company, doc: { kind: 'receipt' as const, part: null, amount: p.amount, dueDate: null, note: body.note ?? null, paymentId: p.id } }
    } catch (e) { send(reply, e); return null }
  }

  // ── Companies ──
  fastify.get('/companies', async (request, reply) => {
    if (!allowed(request, reply, 'jobs:read')) return
    try { return { companies: (await store.companies(true)).map(companyOut) } } catch (e) { return send(reply, e) }
  })
  const saveCompany = async (request: FastifyRequest, reply: FastifyReply, id: string | null) => {
    if (!allowed(request, reply, 'settings:write')) return
    const body = parseWithSchema(reply, companyBody, request.body)
    if (!body) return
    try {
      const current = id ? await store.company(id) : null
      if (id && !current) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'No such company.' })
      if (current?.isDefault && (body.isDefault === false || body.active === false)) {
        throw new DocumentError('DEFAULT_NEEDED', 'Make another company the default first.', 409)
      }
      const logo = body.logo === undefined ? (current ? { data: current.logoData, mime: current.logoMime } : { data: null, mime: null })
        : body.logo === null ? { data: null, mime: null } : parseLogo(body.logo)
      const saved = await store.saveCompany(id, {
        name: body.name, logoData: logo.data, logoMime: logo.mime as Company['logoMime'],
        address: body.address ?? null, phone: body.phone ?? null, email: body.email ?? null, website: body.website ?? null,
        kraPin: body.kraPin ?? null, paymentDetails: body.paymentDetails ?? null, footer: body.footer ?? null,
        isDefault: body.isDefault ?? current?.isDefault ?? false, active: body.active ?? current?.active ?? true,
      }, request.quoteStaff!.id)
      fastify.log.info({ staffId: request.quoteStaff!.id, companyId: saved.id }, 'documents: company saved')
      return { company: companyOut(saved) }
    } catch (e) { return send(reply, e) }
  }
  fastify.post('/companies', (request, reply) => saveCompany(request, reply, null))
  fastify.put('/companies/:id', async (request, reply) => {
    const params = parseWithSchema(reply, idParams, request.params)
    if (!params) return
    return saveCompany(request, reply, params.id)
  })

  // ── Wording ──
  fastify.get('/document-templates', async (request, reply) => {
    if (!allowed(request, reply, 'jobs:read')) return
    try { return { templates: await store.templates() } } catch (e) { return send(reply, e) }
  })
  fastify.put('/document-templates/:kind', async (request, reply) => {
    if (!allowed(request, reply, 'templates:write')) return
    const params = parseWithSchema(reply, kindParams, request.params)
    const body = params && parseWithSchema(reply, templateBody, request.body)
    if (!params || !body) return
    try { return { template: await store.saveTemplate({ kind: params.kind, title: body.title, intro: body.intro ?? null, terms: body.terms ?? null }, request.quoteStaff!.id) } } catch (e) { return send(reply, e) }
  })

  // ── What can be made for a job (drives the document wizard) ──
  fastify.get('/jobs/:id/document-options', async (request, reply) => {
    if (!allowed(request, reply, 'jobs:read')) return
    const params = parseWithSchema(reply, idParams, request.params)
    if (!params) return
    const job = await loadJob(reply, params.id)
    if (!job) return
    const lead = await desk.lead(job.leadId)
    const parts = (['deposit', 'balance', 'full'] as const).map((part) => {
      try { return { part, amount: invoiceAmount(job, part), available: true, reason: null } } catch (e) { return { part, amount: null, available: false, reason: (e as Error).message } }
    })
    const payments = await Promise.all((job.payments ?? []).filter(p => p.status === 'success').map(async p => ({
      id: p.id, kind: p.kind, amount: p.amount, paidAt: p.paidAt, channel: p.channel, reference: p.reference,
      receipt: (await store.receiptFor(p.id).catch(() => null))?.number ?? null,
    })))
    return {
      job: { id: job.id, ref: job.ref, clientName: lead?.firstName ?? null, price: job.price, currency: job.currency, paidSoFar: paidSoFar(job), status: job.status },
      invoiceParts: parts, payments,
    }
  })

  // ── Documents ──
  fastify.get('/documents', async (request, reply) => {
    if (!allowed(request, reply, 'jobs:read')) return
    const q = parseWithSchema(reply, listQuery, request.query)
    if (!q) return
    try {
      const { total, rows } = await store.documents(q)
      const jobIds = [...new Set(rows.map(r => r.jobId).filter((x): x is string => !!x))]
      const [jobList, companies] = await Promise.all([Promise.all(jobIds.map(id => jobs.job(id))), store.companies(true)])
      const byJob = new Map(jobList.filter(Boolean).map(j => [j!.id, j!]))
      return {
        total,
        rows: rows.map(r => ({
          ...r, items: undefined, client: undefined,
          jobRef: r.jobId ? byJob.get(r.jobId)?.ref ?? null : null,
          clientName: r.source === 'typed' ? (r.client?.organisation || r.client?.name || null) : (r.jobId ? byJob.get(r.jobId)?.leadName ?? null : null),
          clientForgotten: !!r.clientForgottenAt,
          companyName: companies.find(c => c.id === r.companyId)?.name ?? null,
        })),
      }
    } catch (e) { return send(reply, e) }
  })

  fastify.post('/documents/preview', async (request, reply) => {
    if (isTyped(request.body)) {
      const t = await prepareTyped(request, reply)
      if (!t) return
      const v = await typedView({ ...t.doc, number: null, status: 'preview', issuedOn: nairobiDate(now()), forgotten: false }, t.company)
      return pdfReply(reply, await renderDocumentPdf(v), 'preview')
    }
    if (!allowed(request, reply, 'jobs:read')) return
    const p = await prepare(request, reply)
    if (!p) return
    const v = await view(p.job, { ...p.doc, number: null, status: 'preview', issuedOn: nairobiDate(now()) }, p.company)
    return pdfReply(reply, await renderDocumentPdf(v), 'preview')
  })

  fastify.post('/documents', async (request, reply) => {
    if (isTyped(request.body)) {
      const t = await prepareTyped(request, reply)
      if (!t) return
      try {
        const saved = await store.issueTyped({ ...t.doc, companyId: t.company.id, actorId: request.quoteStaff!.id })
        fastify.log.info({ staffId: request.quoteStaff!.id, documentId: saved.id, kind: saved.kind, source: 'typed' }, 'documents: issued')
        return { document: { ...saved, client: undefined } }
      } catch (e) { return send(reply, e) }
    }
    if (!allowed(request, reply, 'jobs:write')) return
    const p = await prepare(request, reply)
    if (!p) return
    try {
      const saved = await store.issue({ ...p.doc, companyId: p.company.id, jobId: p.job.id, currency: p.job.currency, actorId: request.quoteStaff!.id })
      fastify.log.info({ staffId: request.quoteStaff!.id, documentId: saved.id, kind: saved.kind }, 'documents: issued')
      return { document: saved }
    } catch (e) { return send(reply, e) }
  })

  fastify.get('/documents/:id/pdf', async (request, reply) => {
    if (!allowed(request, reply, 'jobs:read')) return
    const params = parseWithSchema(reply, idParams, request.params)
    if (!params) return
    try {
      const d = await store.document(params.id)
      if (!d) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'No such document.' })
      if (d.source === 'typed') {
        const company = await store.company(d.companyId)
        if (!company) return reply.code(410).send({ code: 'GONE', statusMessage: 'The company for this document no longer exists.' })
        const v = await typedView({ ...d, issuedOn: nairobiDate(new Date(d.createdAt)), forgotten: !!d.clientForgottenAt }, company)
        return pdfReply(reply, await renderDocumentPdf(v), d.number)
      }
      const [job, company] = await Promise.all([d.jobId ? jobs.job(d.jobId) : null, store.company(d.companyId)])
      if (!job || !company) return reply.code(410).send({ code: 'GONE', statusMessage: 'The job or company for this document no longer exists.' })
      const v = await view(job, { ...d, issuedOn: nairobiDate(new Date(d.createdAt)) }, company)
      return pdfReply(reply, await renderDocumentPdf(v), d.number)
    } catch (e) { return send(reply, e) }
  })

  fastify.post('/documents/:id/void', async (request, reply) => {
    if (!allowed(request, reply, 'payments:write')) return
    const params = parseWithSchema(reply, idParams, request.params)
    const body = params && parseWithSchema(reply, voidBody, request.body)
    if (!params || !body) return
    try {
      const d = await store.voidDocument(params.id, body.reason)
      fastify.log.info({ staffId: request.quoteStaff!.id, documentId: d.id }, 'documents: cancelled')
      return { document: d }
    } catch (e) { return send(reply, e) }
  })

  // Blank the client details on a typed document (the person asked to be forgotten)
  fastify.post('/documents/:id/forget-client', async (request, reply) => {
    if (!allowed(request, reply, 'leads:delete')) return
    const params = parseWithSchema(reply, idParams, request.params)
    if (!params) return
    try {
      const d = await store.forgetClient(params.id)
      fastify.log.info({ staffId: request.quoteStaff!.id, documentId: d.id }, 'documents: client details deleted')
      return { document: { ...d, client: undefined } }
    } catch (e) { return send(reply, e) }
  })

  // Prices staff can drop into a typed quote or invoice, from the published rate table
  fastify.get('/document-catalogue', async (request, reply) => {
    if (!allowed(request, reply, 'rates:read')) return
    const table = await (opts.rates?.() ?? Promise.resolve(null)).catch(() => null)
    if (!table) return { vat: null, quoteValidityDays: null, items: [] }
    const price = (i: RateTable['items'][string]) => (i.use === 'high' ? i.high ?? i.low : i.low) ?? null
    const UNIT: Record<string, string> = { job: 'per job', scene: 'per scene', unit: 'each', floor: 'per floor', visit: 'per visit', scenes: 'per scene' }
    return {
      vat: table.settings.vat.rateBp ? { rateBp: table.settings.vat.rateBp, onByDefault: !!table.settings.vat.enabled } : null,
      quoteValidityDays: table.settings.quoteValidityDays ?? null,
      items: Object.values(table.items)
        .filter(i => !i.custom && i.unit !== 'bp' && price(i) !== null && SERVICE_CATEGORIES[i.category])
        .map(i => ({ key: i.key, label: i.label, category: i.category, group: SERVICE_CATEGORIES[i.category], unitPrice: price(i)!, per: UNIT[i.unit] ?? null }))
        .sort((a, b) => Object.keys(SERVICE_CATEGORIES).indexOf(a.category) - Object.keys(SERVICE_CATEGORIES).indexOf(b.category) || a.label.localeCompare(b.label)),
    }
  })

  // ── Saved services and notes for the dropdowns ──
  fastify.get('/document-presets', async (request, reply) => {
    if (!allowed(request, reply, 'jobs:read')) return
    try { return { presets: await store.presets() } } catch (e) { return send(reply, e) }
  })
  // Anyone who makes documents may save a new service ("Save for next time");
  // notes are client-facing wording, so only those who edit wording add them
  fastify.post('/document-presets', async (request, reply) => {
    const body = parseWithSchema(reply, presetBody, request.body)
    if (!body) return
    const staff = request.quoteStaff!
    const mayAdd = body.kind === 'note'
      ? allowed(request, reply, 'templates:write')
      : (['quotes:write', 'jobs:write', 'payments:write'] as Permission[]).some(p => PERMISSIONS[p].includes(staff.role)) || allowed(request, reply, 'quotes:write')
    if (!mayAdd) return
    try {
      const saved = await store.savePreset(null, { kind: body.kind, label: body.label, unitPrice: body.kind === 'service' ? body.unitPrice ?? null : null, active: true }, staff.id)
      return { preset: saved }
    } catch (e) { return send(reply, e) }
  })
  // Renaming, repricing and removing saved items: admins
  fastify.put('/document-presets/:id', async (request, reply) => {
    if (!allowed(request, reply, 'settings:write')) return
    const params = parseWithSchema(reply, idParams, request.params)
    const body = params && parseWithSchema(reply, presetBody, request.body)
    if (!params || !body) return
    try {
      const saved = await store.savePreset(params.id, { kind: body.kind, label: body.label, unitPrice: body.kind === 'service' ? body.unitPrice ?? null : null, active: body.active ?? true }, request.quoteStaff!.id)
      return { preset: saved }
    } catch (e) { return send(reply, e) }
  })
}
