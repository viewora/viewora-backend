// Staff side of the quote engine, called by viewora-admin's server proxy.
// The staff check (admin secret, X-Admin-Id, qe_staff role) runs before
// every route here and in the desk and rate table routes registered below.

import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { supabaseAdminStore, type QuoteAdminStore } from '../quote/adminStore.js'
import type { QuoteStore } from '../quote/store.js'
import { supabaseStore } from '../quote/supabaseStore.js'
import { supabaseDeskStore, type DeskStore } from '../quote/deskStore.js'
import { allowed, staffHook } from '../quote/staffAuth.js'
import quoteDeskRoutes, { type DeskRouteOptions } from './quoteDesk.js'
import quoteRatesRoutes from './quoteRates.js'
import quoteJobsRoutes from './quoteJobs.js'
import quoteDocumentRoutes from './quoteDocuments.js'
import type { DocumentStore } from '../quote/documents.js'
import { supabaseJobStore, type JobStore } from '../quote/jobStore.js'
import { paymentDeps, type PaymentDeps } from '../quote/payments.js'
import { followupStoreFor, type FollowupStore } from '../quote/followupStore.js'
import quoteFollowupRoutes from './quoteFollowups.js'
import { linkStoreFor, type LinkStore } from '../quote/linkStore.js'
import quoteLinkRoutes from './quoteLinks.js'
import { reportStoreFor, type ReportStore } from '../quote/reportStore.js'
import { posthogVisitors, type VisitorsFn } from '../quote/posthogVisitors.js'
import quoteDeliveryRoutes from './quoteDeliveries.js'
import { deliveryStoreFor, type DeliveryStore } from '../quote/deliveryStore.js'
import quoteReportRoutes from './quoteReports.js'

export { answersView } from '../quote/answersView.js'
import { answersView } from '../quote/answersView.js'
import { deleteLeadDetails, supabasePrivacyStore, type PrivacyStore } from '../quote/privacyStore.js'

const STAGES = ['new', 'contacted', 'quoted', 'booked', 'delivered', 'paid', 'lost'] as const

const leadsQuery = z.object({
  stage: z.enum(STAGES).optional(),
  industry: z.string().trim().regex(/^[a-z_]{1,40}$/).optional(),
  source: z.string().trim().min(1).max(40).optional(),
  status: z.enum(['completed', 'abandoned']).optional(),
  q: z.string().trim().max(100).optional(),
  owner: z.union([z.string().uuid(), z.literal('none')]).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

const leadParams = z.object({ id: z.string().uuid() })

export default async function quoteAdminRoutes(fastify: FastifyInstance, opts: Omit<DeskRouteOptions, 'adminStore' | 'store' | 'desk'> & {
  adminStore?: QuoteAdminStore; store?: QuoteStore; desk?: DeskStore
  jobs?: JobStore; payments?: Partial<PaymentDeps>; followups?: FollowupStore; links?: LinkStore
  reports?: ReportStore; visitors?: VisitorsFn
  deliveries?: DeliveryStore; studioUserId?: string | null; privacy?: PrivacyStore
  documents?: DocumentStore
}) {
  const store = opts.adminStore ?? supabaseAdminStore(fastify.supabase)
  const quoteStore = opts.store ?? supabaseStore(fastify.supabase)
  const desk = opts.desk ?? supabaseDeskStore(fastify.supabase)

  fastify.addHook('preHandler', staffHook(desk))

  // GET /admin/quote/summary: counts for the strip above the list, filter choices
  fastify.get('/summary', async (request, reply) => {
    if (!allowed(request, reply, 'leads:read')) return
    const me = request.quoteStaff!
    return { role: me.role, staff: { id: me.id, name: me.displayName, discountLimitBp: me.discountLimitBp }, ...await store.summary() }
  })

  // GET /admin/quote/leads: one row per lead, newest activity first
  fastify.get('/leads', async (request, reply) => {
    if (!allowed(request, reply, 'leads:read')) return
    const query = parseWithSchema(reply, leadsQuery, request.query)
    if (!query) return
    const { page, limit, ...filter } = query
    const result = await store.leads({ ...filter, q: filter.q || undefined, limit, offset: (page - 1) * limit })
    return { ...result, page, limit }
  })

  // GET /admin/quote/leads/:id: everything about one lead
  fastify.get('/leads/:id', async (request, reply) => {
    if (!allowed(request, reply, 'leads:read')) return
    const params = parseWithSchema(reply, leadParams, request.params)
    if (!params) return
    const lead = await store.lead(params.id)
    if (!lead) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'No lead with that id. It may have been deleted.' })
    // Reading personal data is logged with who did it
    fastify.log.info({ staffId: request.quoteStaff!.id, leadId: params.id }, 'quote admin: lead viewed')
    const requests = ((lead as any).requests ?? []) as Array<Record<string, any>>
    const table = await quoteStore.publishedRateTable().catch(() => null)
    const itemLabel = (key: string) => table?.items[key]?.label ?? key
    return { ...lead, requests: requests.map(r => ({ ...r, answersView: answersView(r, itemLabel) })) }
  })

  // DELETE /admin/quote/leads/:id: blank this person's details (admins only).
  // Cannot be undone; the reason is kept in the activity log.
  const privacy = opts.privacy ?? supabasePrivacyStore(fastify.supabase)
  const deleteBody = z.object({ reason: z.string().trim().min(3).max(300) })
  fastify.delete('/leads/:id', async (request, reply) => {
    if (!allowed(request, reply, 'leads:delete')) return
    const params = parseWithSchema(reply, leadParams, request.params)
    if (!params) return
    const body = parseWithSchema(reply, deleteBody, request.body ?? {})
    if (!body) return
    const done = await deleteLeadDetails(privacy, { leadId: params.id, actorId: request.quoteStaff!.id, reason: body.reason, via: 'staff' })
    if (!done) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'No lead with that id. It may already have been deleted.' })
    fastify.log.info({ staffId: request.quoteStaff!.id, leadId: params.id }, 'quote admin: lead details deleted')
    return { deleted: true }
  })

  // GET /admin/quote/retention: the periods and how many leads the next nightly run would delete (counts only)
  fastify.get('/retention', async (request, reply) => {
    if (!allowed(request, reply, 'leads:delete')) return
    const settings = await privacy.retention()
    const due = settings.enabled ? await privacy.candidates(settings, opts.now?.() ?? new Date(), 100_000) : []
    return {
      settings,
      due: { total: due.length, unfinished: due.filter(d => d.kind === 'unfinished').length, quoted: due.filter(d => d.kind === 'quoted').length },
      perRun: 200,
    }
  })

  // Child routes share the staff check above (not the prefix: Fastify already applied it)
  const { prefix: _prefix, privacy: _privacy, jobs: _jobs, payments: _payments, followups: _followups, links: _links, reports: _reports, visitors: _visitors, ...deskOpts } = opts as typeof opts & { prefix?: string }
  const followups = opts.followups ?? followupStoreFor(quoteStore, fastify.supabase)
  await fastify.register(quoteDeskRoutes, { ...deskOpts, adminStore: store, store: quoteStore, desk, followups })
  await fastify.register(quoteRatesRoutes, { desk })
  const jobs = opts.jobs ?? supabaseJobStore(fastify.supabase)
  const payments = paymentDeps({ jobs, desk, store: quoteStore, log: fastify.log }, {
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.publicUrl ? { publicUrl: opts.publicUrl.replace(/\/$/, '') } : {}),
    ...(opts.messagesLive !== undefined ? { messagesLive: opts.messagesLive } : {}),
    followups,
    ...opts.payments,
  })
  await fastify.register(quoteJobsRoutes, { desk, store: quoteStore, jobs, payments, followups })
  await fastify.register(quoteDocumentRoutes, { desk, jobs, rates: () => quoteStore.publishedRateTable(), ...(opts.documents ? { documents: opts.documents } : {}), ...(opts.now ? { now: opts.now } : {}) })
  await fastify.register(quoteFollowupRoutes, { followups, now: opts.now ?? (() => new Date()) })
  const links = opts.links ?? linkStoreFor(quoteStore, fastify.supabase)
  await fastify.register(quoteReportRoutes, {
    reports: opts.reports ?? reportStoreFor(quoteStore, fastify.supabase), visitors: opts.visitors ?? posthogVisitors(),
    links, now: opts.now ?? (() => new Date()),
  })
  await fastify.register(quoteDeliveryRoutes, {
    deliveries: opts.deliveries ?? deliveryStoreFor(quoteStore, fastify.supabase), store: quoteStore, desk, jobs,
    studioUserId: opts.studioUserId !== undefined ? opts.studioUserId : (process.env.QUOTE_STUDIO_USER_ID || null),
    publicUrl: (opts.publicUrl ?? process.env.QUOTE_PUBLIC_URL ?? 'https://app.viewora.software').replace(/\/$/, ''),
    now: opts.now ?? (() => new Date()),
  })
  await fastify.register(quoteLinkRoutes, {
    links, store: quoteStore, now: opts.now ?? (() => new Date()),
    publicUrl: (opts.publicUrl ?? process.env.QUOTE_PUBLIC_URL ?? 'https://app.viewora.software').replace(/\/$/, ''),
  })
}
