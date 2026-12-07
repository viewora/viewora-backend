// Public quote form API. A visitor starts a request, saves each step with
// their resume token (the only secret; only its hash is stored) and gets a
// price after the last step. Client quote links (/quote/view/:token) are
// registered from here too; staff routes live under /admin/quote.

import { QUOTE_LANGS, label, type QuoteLang } from '../quote/locales/sw.js'
import crypto from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { price } from '../quote/engine/price.js'
import { priceBasket, MAX_BASKET_ITEMS } from '../quote/engine/basket.js'
import { basketEntries, basketTitles, type StoredItem } from '../quote/basketAnswers.js'
import { normalisePhone } from '../quote/engine/phone.js'
import type { ClientType, PriceResult, RateTable } from '../quote/engine/types.js'
import { modules } from '../quote/modules/index.js'
import { cleanAddons, cleanDetails } from '../quote/answers.js'
import type { QuoteStore, RequestRecord } from '../quote/store.js'
import { supabaseStore } from '../quote/supabaseStore.js'
import { parseWithSchema } from '../utils/validation.js'
import { sanitizeLeadText } from '../utils/sanitize.js'
import { sendPlainEmail } from '../email/index.js'
import { alertConfigFromEnv, alertNewLead, type AlertConfig } from '../quote/alerts.js'
import { CLIENT_TYPE_LABELS, INDUSTRY_HINTS, ORG_ROLES, ORG_ROLE_LABELS, ROLE_CLIENT_TYPE, SECTORS, industryHint, industryLabel, type SectorKey } from '../quote/industries.js'
import { supabaseDeskStore, type DeskStore } from '../quote/deskStore.js'
import { nairobiDate } from '../quote/desk.js'
import { trackServer } from '../utils/analytics.js'
import quotePublicRoutes from './quotePublic.js'
import quotePayRoutes from './quotePay.js'
import { supabaseJobStore, type JobStore } from '../quote/jobStore.js'
import { paymentDeps, type PaymentDeps } from '../quote/payments.js'
import { followupStoreFor, type FollowupStore } from '../quote/followupStore.js'
import { linkStoreFor, type LinkStore } from '../quote/linkStore.js'
import { codeSchema, linkState, storedKey } from '../quote/links.js'
import { accountStoreFor, type AccountStore } from '../quote/accountStore.js'
import quoteAccountRoutes, { type AccountRouteOptions } from './quoteAccount.js'
import { deliveryStoreFor, type DeliveryStore } from '../quote/deliveryStore.js'
import { formCompleted, formSaved, messagingDeps, optOutValid, type MessagingDeps } from '../quote/messaging.js'

// Step order: industry first, then contact (the lead exists from step 2).
export const STEPS = ['industry', 'contact', 'details', 'extras', 'where'] as const
// 'items' saves the properties after the first; it belongs to the extras step
const stepNumber = (step: typeof STEPS[number] | 'items') => STEPS.indexOf(step === 'items' ? 'extras' : step) + 1

const RESUME_DAYS = Number(process.env.QUOTE_RESUME_DAYS ?? 30)

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

// Contact details sent sooner than this after the form opened look automated (QUOTE_MIN_FILL_MS)
const minFillMs = () => Math.max(0, Number(process.env.QUOTE_MIN_FILL_MS ?? 3000) || 0)
export const fastFill = (startedAt: string, now: Date, minMs = minFillMs()) =>
  minMs > 0 && now.getTime() - Date.parse(startedAt) < minMs

const clientTypeSchema = z.enum(['owner', 'agent', 'developer', 'manager', 'marketer', 'other'])
const industryHintSchema = z.enum(INDUSTRY_HINTS).optional()
const withHint = (flags: string[], hint?: string) => [...flags.filter(f => !f.startsWith('industry:')), ...(hint ? [`industry:${hint}`] : [])]
// A hint is kept when it fits the module: a planned industry priced by hand
// under "other", or a tile that narrows its own module (hospitals -> institutions)
const hintFor = (moduleKey: string, hint?: string) => {
  if (!hint) return undefined
  if (hint in SECTORS) return SECTORS[hint as SectorKey].module === moduleKey ? hint : undefined
  return moduleKey === 'other' ? hint : undefined
}
// Organisations: who is asking, their title if none of the roles fit, and the organisation
const orgSchema = {
  orgRole: z.enum(ORG_ROLES).optional(),
  orgTitle: z.string().trim().max(60).optional(),
  organisation: z.string().trim().max(120).optional(),
}
const moduleKeySchema = z.string().refine(k => modules[k]?.enabled, 'unknown industry')
const tokenParams = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{32}$/) })

const startSchema = z.object({
  moduleKey: moduleKeySchema,
  clientType: clientTypeSchema.optional(),
  industryHint: industryHintSchema,
  entry: z.object({
    source: z.string().trim().max(40).optional(),
    utm: z.record(z.string().regex(/^utm_[a-z]+$/), z.string().trim().max(100)).optional(),
    // A mistyped ?p= or link code is dropped, never a reason to refuse the form
    partnerCode: z.string().trim().regex(/^[A-Za-z0-9-]{2,20}$/).optional().catch(undefined),
    code: codeSchema.optional().catch(undefined),   // the /q/:code link it came from
    lang: z.enum(QUOTE_LANGS as [QuoteLang, ...QuoteLang[]]).optional().catch(undefined),   // the form's language, so staff reply in it
  }).optional(),
  // The contact-step A/B test; anything else is dropped, never a reason to refuse
  abVariant: z.enum(['contact_first', 'contact_late']).optional().catch(undefined),
  website: z.string().optional(),          // honeypot: people never see or fill it
})

const locationSchema = z.object({
  town: z.string().trim().max(120).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
}).refine(l => !!l.town || (l.lat !== undefined && l.lng !== undefined), 'location required')

// Properties after the first (Phase B): each with its own industry and answers
const itemSchema = z.object({
  moduleKey: moduleKeySchema,
  details: z.record(z.string(), z.unknown()),
  addons: z.record(z.string(), z.number()),
})

const stepSchema = z.discriminatedUnion('step', [
  z.object({ step: z.literal('industry'), moduleKey: moduleKeySchema, clientType: clientTypeSchema.optional(), industryHint: industryHintSchema }),
  z.object({
    step: z.literal('contact'),
    clientType: clientTypeSchema.optional(),
    firstName: z.string().trim().min(1).max(60),
    whatsapp: z.string().trim().min(1).max(30),
    email: z.union([z.string().trim().email().max(254), z.literal('')]).optional(),
    consent: z.boolean(),
    consentTextId: z.string().max(64).nullable().optional(),
    website: z.string().optional(),
    ...orgSchema,
  }),
  z.object({ step: z.literal('details'), details: z.record(z.string(), z.unknown()) }),
  z.object({ step: z.literal('extras'), addons: z.record(z.string(), z.number()) }),
  z.object({ step: z.literal('items'), items: z.array(itemSchema).max(MAX_BASKET_ITEMS - 1) }),
  z.object({
    step: z.literal('where'),
    location: locationSchema,
    // One per extra property, in order; null means "same place as the one before"
    itemLocations: z.array(locationSchema.nullable()).max(MAX_BASKET_ITEMS - 1).optional(),
    timing: z.enum(['this_week', 'this_month', 'planning']),
    note: z.string().trim().max(1000).optional(),
    currency: z.enum(['KES', 'USD']).optional(),
  }),
])

const previewSchema = z.object({
  moduleKey: moduleKeySchema,
  clientType: clientTypeSchema.optional(),
  details: z.record(z.string(), z.unknown()),
  addons: z.record(z.string(), z.number()),
})

// What the visitor may see. A custom result keeps its staff draft private.
export function clientResult(r: PriceResult) {
  return {
    mode: r.mode,
    currency: r.currency,
    vat: r.vat,
    hosting: r.hosting,
    rateTableVersion: r.rateTableVersion,
    travelConfirmed: !r.warnings.some(w => w.code === 'travel_far' || w.code === 'location_unresolved'),
    options: r.mode === 'custom' ? [] : r.options,
    // Several properties: each one's own price (null when staff price it)
    ...(r.items ? { items: r.items.map(i => ({ item: i.item, moduleKey: i.moduleKey, mode: i.mode, total: i.total, totalHigh: i.totalHigh ?? null })) } : {}),
  }
}

function publicView(req: RequestRecord) {
  return {
    moduleKey: req.moduleKey,
    clientType: req.clientType,
    industryHint: industryHint(req.flags),
    org: req.org ?? null,
    answers: req.answers,
    stepReached: req.stepReached,
    completed: !!req.completedAt,
  }
}


export default async function quoteRoutes(fastify: FastifyInstance, opts: {
  store?: QuoteStore
  desk?: DeskStore
  alerts?: AlertConfig
  onAlert?: (pending: Promise<unknown>) => void   // tests wait on the background alert
  jobs?: JobStore
  payments?: Partial<PaymentDeps>                 // tests and the dev server: fake Paystack, clock
  webhookSecret?: string
  followups?: FollowupStore
  messaging?: Partial<MessagingDeps>
  links?: LinkStore
  // Ordering from a Viewora account; tests and the dev server pass their own sign-in check
  accounts?: AccountStore
  authenticate?: AccountRouteOptions['authenticate']
  deliveries?: DeliveryStore
}) {
  const store = opts.store ?? supabaseStore(fastify.supabase)
  const alerts = opts.alerts ?? alertConfigFromEnv(sendPlainEmail)
  const desk = opts.desk ?? supabaseDeskStore(fastify.supabase)
  const jobs = opts.jobs ?? supabaseJobStore(fastify.supabase)
  const followups = opts.followups ?? followupStoreFor(store, fastify.supabase)
  const messaging = messagingDeps({ store, desk, jobs, followups, alerts, log: fastify.log }, opts.messaging)
  const links = opts.links ?? linkStoreFor(store, fastify.supabase)
  const accounts = opts.accounts ?? accountStoreFor(store, fastify.supabase)

  // A /q/:code link: a DM code is looked up by its hash, a campaign code as typed
  const findEntryLink = async (code: string) =>
    (await links.findLink(storedKey('dm', code))) ?? (await links.findLink(storedKey('campaign', code)))

  // Follow-ups never hold up or break the form: they run after the answer
  // is saved, and a failure is logged (the answers are already stored)
  const followUp = (what: string, leadId: string, run: () => Promise<unknown>) => {
    const pending = run().catch(err => fastify.log.error({ err: err instanceof Error ? err.message : String(err), leadId }, `quote: follow-up ${what} failed`))
    opts.onAlert?.(pending)
  }

  async function rateTableOr503(reply: FastifyReply): Promise<RateTable | null> {
    const table = await store.publishedRateTable()
    if (!table) {
      reply.code(503).send({ code: 'NO_RATE_TABLE', statusMessage: 'Prices are being updated. Please try again shortly or WhatsApp us.' })
      return null
    }
    return table
  }

  async function loadRequest(token: string, reply: FastifyReply): Promise<RequestRecord | null> {
    const req = await store.findRequest(hashToken(token))
    if (!req) { reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'This link is not valid.' }); return null }
    if (messaging.now().getTime() - Date.parse(req.lastSavedAt) > RESUME_DAYS * 86_400_000) {
      reply.code(410).send({ code: 'EXPIRED', statusMessage: 'This link has expired. Start a new quote; it takes about a minute.' })
      return null
    }
    return req
  }

  // The contact step: the public form, and a signed-in client whose number
  // is already on file (quoteAccount.ts). Consent is only ever added here.
  async function saveContact(req: RequestRecord, reached: number, c: {
    firstName: string; whatsappE164: string; email: string | null; consent: boolean; clientType?: ClientType
    org?: RequestRecord['org']
  }): Promise<RequestRecord> {
    const consent = c.consent ? await store.consentText('en') : null
    const lead = await store.upsertLead({
      firstName: sanitizeLeadText(c.firstName, 60),
      whatsappE164: c.whatsappE164,
      email: c.email ? c.email.toLowerCase() : null,
      consentWhatsapp: c.consent,
      consentEmail: c.consent && !!c.email,
      consentTextId: consent?.id ?? null,
      source: req.entry.source ?? null,
      utm: req.entry.utm ?? {},
    })
    const next = await store.updateRequest(req.id, {
      leadId: lead.id, stepReached: reached, ...(c.clientType ? { clientType: c.clientType } : {}), ...(c.org !== undefined ? { org: c.org } : {}),
    })
    // Started from a Viewora account: the lead is theirs (once; never moved to another account)
    const userId = await accounts.requestUser(req.id).catch(() => null)
    // Who brought them: the DM link's maker owns a new lead, a partner code credits the partner.
    // Neither may stop the form, so a failure is only logged.
    await Promise.all([
      userId ? accounts.linkLead(lead.id, userId) : null,
      req.entry.linkKey ? links.attachLead(req.entry.linkKey, lead.id) : null,
      req.entry.partnerCode ? links.creditPartner(lead.id, req.entry.partnerCode) : null,
    ].map(p => p?.catch(err => fastify.log.error({ err: err instanceof Error ? err.message : String(err), leadId: lead.id }, 'quote: attribution failed'))))
    if (!next.completedAt) followUp('start', lead.id, () => formSaved(messaging, lead.id, { first: true }))
    if (lead.created) {
      fastify.log.info({ requestId: req.id, module: req.moduleKey }, 'quote: new lead')
      // In the background: the visitor never waits on email, and a failure is recorded, not thrown
      const clientType = c.clientType ?? req.clientType
      const pending = alertNewLead(store, alerts, fastify.log, {
        leadId: lead.id,
        firstName: sanitizeLeadText(c.firstName, 60),
        industry: industryLabel(req.moduleKey, req.flags, req.moduleKey ? modules[req.moduleKey]?.label : undefined),
        // Organisations: their role and organisation say more to staff than "Manager"
        clientType: c.org?.role
          ? [c.org.title ?? ORG_ROLE_LABELS[c.org.role], c.org.name ? `(${c.org.name})` : ''].filter(Boolean).join(' ')
          : clientType ? CLIENT_TYPE_LABELS[clientType] ?? clientType : 'Not given',
        source: req.entry.source ?? null,
      }).catch(err => fastify.log.error({ err, leadId: lead.id }, 'quote: new-lead alert crashed'))
      opts.onAlert?.(pending)
    }
    return next
  }

  // GET /quote/config: modules, add-on prices and consent wording for the form
  const configQuery = z.object({ lang: z.enum(QUOTE_LANGS as [QuoteLang, ...QuoteLang[]]).optional().catch(undefined) })
  fastify.get('/config', async (request, reply) => {
    const table = await rateTableOr503(reply)
    if (!table) return
    // ?lang=sw: labels in Kiswahili where translated; prices and keys never change
    const lang: QuoteLang = configQuery.safeParse(request.query).data?.lang ?? 'en'
    const consent = await store.consentText('en')
    const itemPrice = (key?: string) => (key && table.items[key]?.low !== undefined ? table.items[key].low : null)
    const enabled = Object.values(modules).filter(m => m.enabled)
    reply.header('Cache-Control', 'public, max-age=60')
    return {
      rateTableVersion: table.version,
      settings: {
        depositBp: table.settings.depositBp,
        vat: table.settings.vat,
        includedHostingMonths: table.settings.includedHostingMonths,
        quoteValidityDays: table.settings.quoteValidityDays,
      },
      consent,
      // Tiles that narrow a module to some of its places; "from" is the cheapest of those
      sectors: Object.entries(SECTORS).filter(([, x]) => modules[x.module]?.enabled).map(([key, x]) => {
        const m = modules[x.module]
        const minimum = itemPrice(`min_${m.pricing.sector}`) ?? 0
        const values = x.values as readonly string[]
        const opts = m.questions.flatMap(q =>
          q.id === x.question ? (q.options ?? []).filter(o => values.includes(o.value))
          : q.showIf?.question === x.question && q.showIf.in.some(v => values.includes(v)) ? (q.options ?? []) : [])
        const prices = opts.map(o => itemPrice(o.rateKey)).filter((p): p is number => typeof p === 'number').map(p => Math.max(p, minimum))
        return { key, module: x.module, question: x.question, values, from: prices.length ? Math.min(...prices) : null }
      }),
      modules: enabled.map(m => {
        // A price shown on a tile is never below the minimum job price the quote will charge
        const minimum = (sector: string) => itemPrice(`min_${sector}`) ?? 0
        const shown = (o: { rateKey?: string; noMinimum?: boolean }) => {
          const p = itemPrice(o.rateKey)
          return typeof p === 'number' && !o.noMinimum ? Math.max(p, minimum(m.pricing.sector)) : p
        }
        const optionPrices = m.questions.flatMap(q => q.options ?? []).map(shown).filter((v): v is number => typeof v === 'number')
        return {
          key: m.key,
          version: m.version,
          label: label(lang, m.key, m.label),
          resultMode: m.resultMode,
          from: m.resultMode === 'custom' || !optionPrices.length ? null : Math.min(...optionPrices),
          questions: m.questions.map(q => ({
            ...q,
            label: label(lang, `${m.key}.${q.id}`, q.label),
            ...(q.help ? { help: label(lang, `${m.key}.${q.id}.help`, q.help) } : {}),
            options: q.options?.map(o => ({
              value: o.value, label: label(lang, `${m.key}.${q.id}.${o.value}`, o.label),
              price: o.rateKey && !table.items[o.rateKey]?.custom ? shown(o) : null,
            })),
          })),
          addons: m.pricing.addons
            .map(key => table.items[key])
            .filter(i => i && !i.custom)
            // A percentage add-on (rush) has no fixed price until the order is known
            .map(i => i.unit === 'bp'
              ? { key: i.key, label: label(lang, `addon.${i.key}`, i.label), unit: i.unit, amount: null, percentBp: i.low }
              : { key: i.key, label: label(lang, `addon.${i.key}`, i.label), unit: i.unit, amount: i.use === 'high' ? (i.high ?? i.low) : i.low }),
        }
      }),
    }
  })

  // POST /quote/preview: the running total on the extras step. Prices the
  // answers so far with the real engine (no location yet, so before travel);
  // nothing is stored.
  fastify.post('/preview', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: (req: any) => req.ip } },
  }, async (request, reply) => {
    const body = parseWithSchema(reply, previewSchema, request.body)
    if (!body) return
    const module = modules[body.moduleKey]
    const { details, errors } = cleanDetails(module, body.details)
    const { addons, errors: addonErrors } = cleanAddons(module, body.addons)
    if (errors.length || addonErrors.length) return reply.code(400).send({ code: 'VALIDATION_ERROR', fields: [...errors, ...addonErrors] })
    const table = await rateTableOr503(reply)
    if (!table) return
    const result = price(module, { clientType: body.clientType, details, addons }, table)
    const picked = result.options.find(o => o.tier === 'standard') ?? result.options[0]
    if (result.mode === 'custom' || !picked) return { mode: result.mode, currency: result.currency, beforeTravel: null }
    const travel = picked.lines.filter(l => l.kind === 'travel').reduce((sum, l) => sum + l.amount, 0)
    return { mode: result.mode, currency: result.currency, beforeTravel: picked.total - travel }
  })

  // GET /quote/entry/:code: what a /q/:code link fills in. Only the first
  // name, industry and town: never the lead's number or anything staff typed.
  fastify.get('/entry/:code', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute', keyGenerator: (req: any) => req.ip } },
  }, async (request, reply) => {
    const params = parseWithSchema(reply, z.object({ code: codeSchema }), request.params)
    if (!params) return
    const link = await findEntryLink(params.code)
    if (!link) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'We could not find that link.' })
    const state = linkState(link, messaging.now())
    if (state !== 'active') return reply.code(410).send({ code: 'LINK_EXPIRED', statusMessage: 'This link no longer works.' })
    const p = link.prefill
    return {
      kind: link.kind,
      prefill: {
        ...(p.firstName ? { firstName: p.firstName } : {}),
        ...(p.moduleKey && modules[p.moduleKey]?.enabled ? { moduleKey: p.moduleKey } : {}),
        ...(p.industryHint ? { industryHint: p.industryHint } : {}),
        ...(p.town ? { town: p.town } : {}),
      },
    }
  })

  // POST /quote/requests: step 1, start a request
  fastify.post('/requests', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: (req: any) => req.ip } },
  }, async (request, reply) => {
    const body = parseWithSchema(reply, startSchema, request.body)
    if (!body) return
    const token = crypto.randomBytes(24).toString('base64url')
    if (body.website) {
      // Bot filled the honeypot: answer like a success, store nothing
      return reply.code(201).send({ token, request: { moduleKey: body.moduleKey, stepReached: 1, completed: false } })
    }
    const module = modules[body.moduleKey]
    // A link counts a use when the form starts; one that stopped working is ignored
    // (the form already told the visitor) and the visitor carries on without it
    let link: { key: string; source?: string; partnerCode?: string } | null = null
    if (body.entry?.code) {
      const found = await findEntryLink(body.entry.code)
      if (found) {
        const used = await links.useLink(found.key, messaging.now())
        if (used.state === 'active') link = { key: found.key, source: found.prefill.source, partnerCode: found.prefill.partnerCode }
      }
    }
    const created = await store.createRequest({
      moduleKey: module.key,
      moduleVersion: module.version,
      clientType: body.clientType ?? null,
      entry: {
        source: link?.source ?? body.entry?.source,
        utm: body.entry?.utm,
        partnerCode: (link?.partnerCode ?? body.entry?.partnerCode)?.toUpperCase(),
        ...(link ? { linkKey: link.key } : {}),
        ...(body.entry?.lang && body.entry.lang !== 'en' ? { lang: body.entry.lang } : {}),
      },
      abVariant: body.abVariant ?? null,
      device: { ua: String(request.headers['user-agent'] ?? '').slice(0, 200) },
      stepReached: 1,
    }, hashToken(token))
    const hint = hintFor(body.moduleKey, body.industryHint)
    const hinted = hint
      ? await store.updateRequest(created.id, { flags: withHint(created.flags, hint) })
      : created
    return reply.code(201).send({ token, request: publicView(hinted) })
  })

  // GET /quote/requests/:token: resume
  fastify.get('/requests/:token', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: (req: any) => req.ip } },
  }, async (request, reply) => {
    const params = parseWithSchema(reply, tokenParams, request.params)
    if (!params) return
    const req = await loadRequest(params.token, reply)
    if (!req) return
    const lead = req.leadId ? await store.getLead(req.leadId) : null
    const quote = req.completedAt ? await store.latestQuote(req.id) : null
    return {
      request: publicView(req),
      contact: lead ? { firstName: lead.firstName, whatsapp: lead.whatsappE164, email: lead.email } : null,
      result: quote ? clientResult(quote) : null,
    }
  })

  // PATCH /quote/requests/:token: save one step
  fastify.patch('/requests/:token', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: (req: any) => req.ip } },
  }, async (request, reply) => {
    const params = parseWithSchema(reply, tokenParams, request.params)
    if (!params) return
    const body = parseWithSchema(reply, stepSchema, request.body)
    if (!body) return
    const req = await loadRequest(params.token, reply)
    if (!req) return

    const reached = Math.max(req.stepReached, stepNumber(body.step))
    const needsModule = () => {
      const m = req.moduleKey ? modules[req.moduleKey] : undefined
      if (!m) reply.code(409).send({ code: 'INDUSTRY_REQUIRED', statusMessage: 'Pick what we are shooting first.' })
      return m
    }

    if (body.step === 'industry') {
      const module = modules[body.moduleKey]
      const changed = module.key !== req.moduleKey
      const next = await store.updateRequest(req.id, {
        moduleKey: module.key, moduleVersion: module.version, stepReached: reached,
        ...(body.clientType ? { clientType: body.clientType } : {}),
        flags: withHint(req.flags, hintFor(module.key, body.industryHint)),
        // A different industry asks different questions, so its old details go
        ...(changed ? { answers: { ...req.answers, details: {}, addons: {} } } : {}),
      })
      return { request: publicView(next) }
    }

    if (body.step === 'contact') {
      if (body.website) return { request: publicView(req) }
      const phone = normalisePhone(body.whatsapp)
      if (!phone.ok) {
        return reply.code(400).send({ code: 'VALIDATION_ERROR', fields: [{ field: 'whatsapp', message: phone.reason }] })
      }
      // A role sets the client type the questions key on; a typed title only goes with "Something else"
      const org = body.orgRole || body.organisation
        ? {
            name: body.organisation ? sanitizeLeadText(body.organisation, 120) || null : null,
            role: body.orgRole ?? null,
            title: body.orgRole === 'other' && body.orgTitle ? sanitizeLeadText(body.orgTitle, 60) || null : null,
          }
        : null
      let next = await saveContact(req, reached, {
        firstName: body.firstName, whatsappE164: phone.e164, email: body.email || null, consent: body.consent,
        clientType: body.orgRole ? ROLE_CLIENT_TYPE[body.orgRole] : body.clientType, org,
      })
      // Second bot check after the honeypot. A person needs more than a few seconds to pick
      // an industry and type a name and number. The lead is still saved (no answer is ever
      // dropped on a guess); staff see the flag on the lead and can delete it.
      if (fastFill(req.startedAt, messaging.now()) && !next.flags.includes('fast_fill')) {
        next = await store.updateRequest(req.id, { flags: [...next.flags, 'fast_fill'] })
        fastify.log.warn({ requestId: req.id }, 'quote: contact sent within seconds of opening the form (flagged fast_fill)')
      }
      return { request: publicView(next) }
    }

    const module = needsModule()
    if (!module) return

    if (body.step === 'details') {
      const { details, errors } = cleanDetails(module, body.details)
      if (errors.length) return reply.code(400).send({ code: 'VALIDATION_ERROR', fields: errors })
      const next = await store.updateRequest(req.id, { answers: { ...req.answers, details }, stepReached: reached })
      if (next.leadId && !next.completedAt) followUp('touch', next.leadId, () => formSaved(messaging, next.leadId!, { first: false }))
      return { request: publicView(next) }
    }

    if (body.step === 'items') {
      const items: StoredItem[] = []
      const fields: Array<{ field: string; [k: string]: unknown }> = []
      body.items.forEach((it, i) => {
        const m = modules[it.moduleKey]
        const { details, errors } = cleanDetails(m, it.details)
        const { addons, errors: addonErrors } = cleanAddons(m, it.addons)
        for (const e of [...errors, ...addonErrors]) fields.push({ ...e, field: `items.${i}.${e.field}` })
        // A property that stays the same type keeps the place it was given
        const before = req.answers.items?.[i]
        items.push({ moduleKey: m.key, moduleVersion: m.version, details, addons,
          ...(before?.moduleKey === m.key && before.location ? { location: before.location } : {}) })
      })
      if (fields.length) return reply.code(400).send({ code: 'VALIDATION_ERROR', fields })
      const next = await store.updateRequest(req.id, { answers: { ...req.answers, items }, stepReached: reached })
      if (next.leadId && !next.completedAt) followUp('touch', next.leadId, () => formSaved(messaging, next.leadId!, { first: false }))
      return { request: publicView(next) }
    }

    if (body.step === 'extras') {
      const { addons, errors } = cleanAddons(module, body.addons)
      if (errors.length) return reply.code(400).send({ code: 'VALIDATION_ERROR', fields: errors })
      const next = await store.updateRequest(req.id, { answers: { ...req.answers, addons }, stepReached: reached })
      if (next.leadId && !next.completedAt) followUp('touch', next.leadId, () => formSaved(messaging, next.leadId!, { first: false }))
      return { request: publicView(next) }
    }

    // where: the last step prices the request and saves the quote
    if (!req.leadId) return reply.code(409).send({ code: 'CONTACT_REQUIRED', statusMessage: 'Add your WhatsApp number so we can send your price.' })
    const table = await rateTableOr503(reply)
    if (!table) return
    const extra = (req.answers.items ?? []).map((it, i) => {
      const { location: _old, ...rest } = it
      const loc = body.itemLocations?.[i]
      return loc ? { ...rest, location: loc } : rest
    })
    const answers = {
      ...req.answers,
      ...(extra.length ? { items: extra } : {}),
      location: body.location,
      timing: body.timing,
      ...(body.note ? { note: sanitizeLeadText(body.note, 1000) } : {}),
      ...(body.currency === 'USD' ? { currency: 'USD' as const } : {}),
    }
    // Every property on the request; one property prices exactly as before
    const entries = basketEntries({ moduleKey: module.key, clientType: req.clientType, answers })
    const result = priceBasket(entries, table, { currency: answers.currency })
    const quoteId = await store.saveQuote(req.id, result, {
      validUntil: nairobiDate(messaging.now(), table.settings.quoteValidityDays),
      depositBp: table.settings.depositBp,
      items: basketTitles(entries),
    })
    const next = await store.updateRequest(req.id, {
      answers,
      stepReached: reached,
      flags: [...new Set([...req.flags, ...result.flags])],
      completedAt: req.completedAt ?? messaging.now().toISOString(),
    })
    const picked = result.options.find(o => o.tier === 'standard') ?? result.options[0]
    const leadId = req.leadId
    followUp('quote', leadId, () => formCompleted(messaging, {
      leadId, quoteId, mode: result.mode, total: picked?.total ?? null, source: req.entry.source ?? null,
      industry: industryLabel(req.moduleKey, next.flags, module.label) + (entries.length > 1 ? ` + ${entries.length - 1} more` : ''),
    }))
    return { request: publicView(next), result: clientResult(result) }
  })

  // Opt-out link from an email: /quote/stop?l=<lead>&s=<signature>
  const stopQuery = z.object({ l: z.string().uuid(), s: z.string().regex(/^[A-Za-z0-9_-]{32}$/) })
  const stopLimit = { rateLimit: { max: 20, timeWindow: '1 minute', keyGenerator: (req: any) => req.ip } }
  fastify.get('/stop', { config: stopLimit }, async (request, reply) => {
    const q = parseWithSchema(reply, stopQuery, request.query)
    if (!q) return
    if (!messaging.optOutSecret || !optOutValid(messaging.optOutSecret, q.l, q.s)) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'This link is not valid. WhatsApp us and we will stop the messages.' })
    const lead = await followups.lead(q.l)
    if (!lead) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'We have no details for you any more, so you will not hear from us.' })
    return { optedOut: !!lead.optedOutAt }
  })
  fastify.post('/stop', { config: stopLimit }, async (request, reply) => {
    const q = parseWithSchema(reply, stopQuery, request.body)
    if (!q) return
    if (!messaging.optOutSecret || !optOutValid(messaging.optOutSecret, q.l, q.s)) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'This link is not valid. WhatsApp us and we will stop the messages.' })
    await followups.optOut(q.l, null, 'email_link')
    return { optedOut: true }
  })

  const payments = paymentDeps({ jobs, desk, store, log: fastify.log }, { alerts, followups, ...opts.payments })
  await fastify.register(quotePublicRoutes, {
    desk, jobs, paymentsOn: !!payments.paystack, now: payments.now,
    // Analytics carry the quote id only, never personal data
    onViewed: (quoteId, firstView) => trackServer(`quote:${quoteId}`, 'quote opened', { firstView }),
  })
  await fastify.register(quotePayRoutes, {
    desk, jobs, payments,
    webhookSecret: opts.webhookSecret ?? process.env.QUOTE_PAYSTACK_SECRET_KEY ?? null,
  })
  // Only where there is a sign-in check to run: the app server's, or the one a test passes
  const authenticate = opts.authenticate ?? (fastify.hasDecorator('authenticate') ? fastify.authenticate : null)
  if (authenticate) {
    await fastify.register(quoteAccountRoutes, {
      prefix: '/account', accounts, store, authenticate, loadRequest, saveContact, publicView,
      deliveries: opts.deliveries ?? deliveryStoreFor(store, fastify.supabase), jobs, now: messaging.now,
    })
  }
}
