// Documents (under /admin/quote): company profiles, document wording, and
// numbered invoices and receipts for capture jobs. The staff check runs in
// quoteAdmin.ts; every route below checks the role's permission too.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import type { DeskStore } from '../quote/deskStore.js'
import type { JobStore } from '../quote/jobStore.js'
import type { JobRecord } from '../quote/jobs.js'
import { allowed } from '../quote/staffAuth.js'
import { nairobiDate } from '../quote/desk.js'
import { industryLabel } from '../quote/industries.js'
import { quoteStringsEn } from '../quote/strings/quote.en.js'
import {
  DocumentError, LOGO_MAX_BYTES, invoiceAmount, receiptPayment, supabaseDocumentStore,
  type Company, type DocumentRecord, type DocumentStore, type InvoicePart,
} from '../quote/documents.js'
import { renderDocumentPdf, type DocumentView } from '../quote/documentPdf.js'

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
const kindParams = z.object({ kind: z.enum(['invoice', 'receipt']) })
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
  jobId: z.string().uuid().optional(), kind: z.enum(['invoice', 'receipt']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0),
})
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

export default async function quoteDocumentRoutes(fastify: FastifyInstance, opts: { desk: DeskStore; jobs: JobStore; documents?: DocumentStore; now?: () => Date }) {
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

  // Everything the PDF shows, read fresh: the client from the lead, money from the job
  async function view(job: JobRecord, d: Pick<DocumentRecord, 'kind' | 'part' | 'amount' | 'dueDate' | 'note' | 'paymentId'> & { number: string | null; status: DocumentView['status']; issuedOn: string }, company: Company): Promise<DocumentView> {
    const [lead, ctx, quote, templates] = await Promise.all([
      desk.lead(job.leadId), desk.request(job.requestId), desk.quote(job.quoteId), store.templates(),
    ])
    const template = templates.find(t => t.kind === d.kind) ?? { kind: d.kind, title: d.kind === 'invoice' ? 'Invoice' : 'Receipt', intro: null, terms: null, updatedAt: null }
    const tier = job.tier ? ((quoteStringsEn.tiers as Record<string, string>)[job.tier] ?? job.tier) : null
    const industry = job.industry ? industryLabel(job.industry, ctx?.flags ?? []) : null
    const payment = d.paymentId ? (job.payments ?? []).find(p => p.id === d.paymentId) ?? null : null
    return {
      kind: d.kind, number: d.number, status: d.status, issuedOn: d.issuedOn, company, template,
      client: { name: lead?.firstName ?? null, organisation: ctx?.org?.name ?? null, email: lead?.email ?? null, phone: lead?.whatsappE164 ?? null },
      jobRef: job.ref,
      description: [tier ? `${tier} virtual tour` : 'Virtual tour', industry && industry !== 'Unknown' ? industry : null].filter(Boolean).join(', '),
      part: d.part, amount: d.amount, currency: job.currency, jobPrice: job.price, paidSoFar: paidSoFar(job),
      dueDate: d.dueDate, note: d.note,
      payment: payment && { paidAt: payment.paidAt, channel: payment.channel, reference: payment.reference, kind: payment.kind },
      vatIncluded: !!quote?.vatCharged,
    }
  }
  const pdfReply = (reply: FastifyReply, pdf: Buffer, name: string) => {
    reply.header('Cache-Control', 'no-store')
    reply.header('Content-Type', 'application/pdf')
    reply.header('Content-Disposition', `attachment; filename="${name}.pdf"`)
    return reply.send(pdf)
  }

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
      const jobIds = [...new Set(rows.map(r => r.jobId))]
      const [jobList, companies] = await Promise.all([Promise.all(jobIds.map(id => jobs.job(id))), store.companies(true)])
      const byJob = new Map(jobList.filter(Boolean).map(j => [j!.id, j!]))
      return {
        total,
        rows: rows.map(r => ({
          ...r, jobRef: byJob.get(r.jobId)?.ref ?? null, clientName: byJob.get(r.jobId)?.leadName ?? null,
          companyName: companies.find(c => c.id === r.companyId)?.name ?? null,
        })),
      }
    } catch (e) { return send(reply, e) }
  })

  fastify.post('/documents/preview', async (request, reply) => {
    if (!allowed(request, reply, 'jobs:read')) return
    const p = await prepare(request, reply)
    if (!p) return
    const v = await view(p.job, { ...p.doc, number: null, status: 'preview', issuedOn: nairobiDate(now()) }, p.company)
    return pdfReply(reply, await renderDocumentPdf(v), 'preview')
  })

  fastify.post('/documents', async (request, reply) => {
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
      const [job, company] = await Promise.all([jobs.job(d.jobId), store.company(d.companyId)])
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
}
