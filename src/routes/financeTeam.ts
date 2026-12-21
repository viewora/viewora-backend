// /admin/finance team pay routes: people, kinds of work and default rates, work
// records, payouts and advances, and individual statements. Registered by
// financeAdmin.ts, which has already checked the admin secret and loaded the caller.
//
// Anyone on the team sees and logs their own work and statement. Seeing other
// people's pay needs finance:view; assigning work needs finance:work:manage.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { FinancePermission } from '../finance/permissions.js'
import { checkFile, FileCheckError, newStorageKey, type FileStore } from '../finance/files.js'
import { statementCsv } from '../finance/exports.js'

export interface TeamRouteContext {
  can: (request: FastifyRequest, perm: FinancePermission) => boolean
  need: (perm: FinancePermission) => (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>
  call: (request: FastifyRequest, fn: string, p?: Record<string, unknown>) => Promise<any>
  actor: (request: FastifyRequest) => string
  files: FileStore
}

const uuid = z.string().uuid()
const money = z.number().int().min(0).max(900_000_000_000_000)
const positive = money.refine(n => n > 0, 'must be more than zero')
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')
const currency = z.string().regex(/^[A-Z]{3}$/)
const text = (max: number) => z.string().trim().max(max)
const optText = (max: number) => z.string().trim().max(max).optional().nullable()
const page = { limit: z.coerce.number().int().min(1).max(200).optional(), offset: z.coerce.number().int().min(0).optional() }
const method = z.enum(['per_hour', 'per_day', 'per_scene', 'per_video', 'per_deliverable', 'per_milestone', 'fixed', 'percent', 'bonus', 'salary', 'custom'])
const payMethod = z.enum(['mpesa', 'bank', 'cash', 'other'])
const itemRef = z.object({ type: z.enum(['contribution', 'expense']), id: uuid })

const s = {
  person: z.object({ userId: uuid.optional().nullable(), name: text(120).optional(), kind: z.enum(['founder', 'employee', 'contractor', 'freelancer', 'partner', 'other']).optional(),
    payMethod: payMethod.optional().nullable(), payNote: optText(120), notes: optText(1000), status: z.enum(['active', 'archived']).optional(), reason: optText(300) }),
  people: z.object({ status: z.enum(['active', 'archived', 'all']).optional(), q: text(80).optional() }),
  range: z.object({ from: isoDate.optional(), to: isoDate.optional() }),
  workType: z.object({ name: text(80).min(1).optional(), accountId: uuid.optional(), defaultMethod: method.optional(), defaultUnit: optText(30), active: z.boolean().optional() }),
  rateCard: z.object({ workTypeId: uuid, personId: uuid.optional().nullable(), method, unit: optText(30), rate: money, currency, effectiveFrom: isoDate, note: optText(300) }),
  rateEnd: z.object({ effectiveTo: isoDate }),
  suggest: z.object({ workTypeId: uuid, personId: uuid.optional(), date: isoDate.optional() }),
  work: z.object({
    personId: uuid.optional().nullable(), projectId: uuid.optional().nullable(), workTypeId: uuid.optional(), description: text(300).min(1).optional(),
    method: method.optional(), unit: optText(30), quantity: z.number().min(0).max(100_000).optional(), rate: money.optional(), baseAmount: money.optional().nullable(),
    currency: currency.optional(), assignedOn: isoDate.optional(), workFrom: isoDate.optional().nullable(), workTo: isoDate.optional().nullable(),
    dueOn: isoDate.optional().nullable(), notes: optText(1000), agree: z.boolean().optional(), submit: z.boolean().optional(), reason: optText(500),
  }),
  workList: z.object({ personId: uuid.optional(), projectId: uuid.optional(), workTypeId: uuid.optional(), q: text(80).optional(),
    status: z.enum(['assigned', 'agreed', 'submitted', 'approved', 'rejected', 'cancelled', 'unpaid', 'open', 'all']).optional(),
    from: isoDate.optional(), to: isoDate.optional(), mine: z.enum(['1', 'true']).optional(), ...page }),
  step: z.object({ action: z.enum(['agree', 'submit']) }),
  decide: z.object({ decision: z.enum(['approve', 'reject']), reason: optText(500), approvedAmount: positive.optional() }),
  reason: z.object({ reason: text(500).min(3) }),
  payout: z.object({ personId: uuid, accountId: uuid, method: payMethod, plannedOn: isoDate.optional(), note: optText(500),
    items: z.array(itemRef.extend({ amount: positive.optional() })).max(100).optional(), amount: positive.optional(), advance: z.boolean().optional() }),
  payouts: z.object({ personId: uuid.optional(), status: z.enum(['planned', 'approved', 'paid', 'cancelled', 'void', 'open', 'all']).optional(), ...page }),
  pay: z.object({ paidOn: isoDate.optional(), reference: optText(80), confirmed: z.literal(true, { message: 'confirm the money has left the account' }) }),
  advance: z.object({ personId: uuid, date: isoDate.optional(), items: z.array(itemRef.extend({ amount: positive })).min(1).max(50) }),
  file: z.object({ fileName: text(200).min(1), mime: z.string().max(60), dataBase64: z.string().min(4) }),
}

const notFound = (reply: FastifyReply, what: string) => reply.code(404).send({ code: 'NOT_FOUND', statusMessage: `${what} not found.` })

export function teamRoutes(fastify: FastifyInstance, ctx: TeamRouteContext) {
  const { can, need, call, actor, files } = ctx
  const params = (r: FastifyRequest) => z.object({ id: uuid }).parse(r.params).id
  const seesAll = (r: FastifyRequest) => can(r, 'finance:view') || can(r, 'finance:work:manage') || can(r, 'finance:pay:approve')
  const myPerson = async (r: FastifyRequest): Promise<string | null> => {
    const rows: any[] = await call(r, 'fin_people_list', { status: 'all' })
    return rows.find(p => p.userId === actor(r))?.id ?? null
  }

  // ── Me ─────────────────────────────────────────────────────────────────
  fastify.get('/me/earnings', { preHandler: need('finance:earnings:own') }, async (request) => {
    const pid = await myPerson(request)
    if (!pid) return { person: null }
    return { person: await call(request, 'fin_person_statement', { id: pid, ...s.range.parse(request.query ?? {}) }) }
  })
  fastify.get('/me/earnings.csv', { preHandler: need('finance:earnings:own') }, async (request, reply) => {
    const pid = await myPerson(request)
    if (!pid) return notFound(reply, 'Statement')
    const st = await call(request, 'fin_person_statement', { id: pid, ...s.range.parse(request.query ?? {}) })
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="my-statement.csv"').send(statementCsv(st))
  })
  // What the work form needs: kinds of work, open projects, and people (when you may assign work)
  fastify.get('/team/options', { preHandler: need('finance:earnings:own') }, async (request) => {
    const [workTypes, projects, people] = await Promise.all([
      call(request, 'fin_work_types_list', { activeOnly: true }),
      call(request, 'fin_projects_list', { status: 'open', limit: 200 }),
      can(request, 'finance:work:manage') ? call(request, 'fin_people_list', {}) : Promise.resolve([]),
    ])
    return {
      me: await myPerson(request),
      workTypes: workTypes.map((w: any) => ({ id: w.id, name: w.name, defaultMethod: w.defaultMethod, defaultUnit: w.defaultUnit })),
      projects: projects.rows.map((p: any) => ({ id: p.id, number: p.number, name: p.name, currency: p.currency, contractValue: p.contractValue })),
      people: people.map((p: any) => ({ id: p.id, name: p.name, kind: p.kind })),
    }
  })
  fastify.get('/team/rate', { preHandler: need('finance:earnings:own') }, async (request) => {
    const q = s.suggest.parse(request.query ?? {})
    const personId = can(request, 'finance:work:manage') ? q.personId : (await myPerson(request)) ?? undefined
    return { card: (await call(request, 'fin_rate_suggest', { ...q, personId })) ?? null }
  })
  fastify.get('/team/summary', { preHandler: need('finance:view') }, async (request) => call(request, 'fin_team_summary'))

  // ── People ─────────────────────────────────────────────────────────────
  fastify.get('/people', { preHandler: need('finance:view') }, async (request) => call(request, 'fin_people_list', s.people.parse(request.query ?? {})))
  fastify.post('/people', { preHandler: need('finance:people:manage') }, async (request, reply) => {
    const b = s.person.parse(request.body ?? {})
    if (!b.userId && !b.name) return reply.code(422).send({ code: 'INVALID', statusMessage: 'Pick a team member or type a name.' })
    return reply.code(201).send(await call(request, 'fin_person_save', b))
  })
  fastify.patch('/people/:id', { preHandler: need('finance:people:manage') }, async (request) => {
    const { userId: _ignored, ...b } = s.person.parse(request.body ?? {})
    return call(request, 'fin_person_save', { ...b, id: params(request) })
  })
  fastify.get('/people/:id/statement', { preHandler: need('finance:earnings:own') }, async (request, reply) => {
    const pid = params(request)
    if (!can(request, 'finance:view') && pid !== (await myPerson(request))) return notFound(reply, 'Person')
    return call(request, 'fin_person_statement', { id: pid, ...s.range.parse(request.query ?? {}) })
  })
  fastify.get('/people/:id/statement.csv', { preHandler: need('finance:earnings:own') }, async (request, reply) => {
    const pid = params(request)
    if (!can(request, 'finance:view') && pid !== (await myPerson(request))) return notFound(reply, 'Person')
    const st = await call(request, 'fin_person_statement', { id: pid, ...s.range.parse(request.query ?? {}) })
    const name = String(st.name ?? 'person').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="statement-${name}.csv"`).send(statementCsv(st))
  })
  fastify.get('/people/:id/payable', { preHandler: need('finance:payments:record') }, async (request) =>
    call(request, 'fin_payable_items', { personId: params(request), currency: (request.query as any)?.currency }))

  // ── Kinds of work and default rates ────────────────────────────────────
  fastify.get('/work-types', { preHandler: need('finance:earnings:own') }, async (request) => {
    const list: any[] = await call(request, 'fin_work_types_list', {})
    // Other people's personal rates are pay details: only finance sees them
    return can(request, 'finance:view') ? list : list.map(w => ({ ...w, rates: w.rates.filter((r: any) => !r.personId) }))
  })
  fastify.post('/work-types', { preHandler: need('finance:people:manage') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_work_type_save', s.workType.parse(request.body ?? {}))))
  fastify.patch('/work-types/:id', { preHandler: need('finance:people:manage') }, async (request) =>
    call(request, 'fin_work_type_save', { ...s.workType.parse(request.body ?? {}), id: params(request) }))
  fastify.post('/rate-cards', { preHandler: need('finance:people:manage') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_rate_card_add', s.rateCard.parse(request.body ?? {}))))
  fastify.post('/rate-cards/:id/end', { preHandler: need('finance:people:manage') }, async (request) =>
    call(request, 'fin_rate_card_end', { ...s.rateEnd.parse(request.body ?? {}), id: params(request) }))

  // ── Work ───────────────────────────────────────────────────────────────
  const loadWork = async (request: FastifyRequest, reply: FastifyReply) => {
    const w = await call(request, 'fin_contribution_get', { id: params(request) })
    if (!w || (!seesAll(request) && w.personUserId !== actor(request))) { notFound(reply, 'Work record'); return null }
    return w
  }
  fastify.get('/work', { preHandler: need('finance:earnings:own') }, async (request) => {
    const q = s.workList.parse(request.query ?? {})
    if (!seesAll(request) || q.mine) {
      const pid = await myPerson(request)
      if (!pid) return { total: 0, rows: [] }
      return call(request, 'fin_contributions_list', { ...q, personId: pid })
    }
    return call(request, 'fin_contributions_list', q)
  })
  fastify.get('/work/:id', { preHandler: need('finance:earnings:own') }, async (request, reply) => {
    const w = await loadWork(request, reply)
    if (!w) return reply
    return can(request, 'finance:view') ? w : { ...w, entries: [] }
  })
  fastify.post('/work', { preHandler: need('finance:earnings:own') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_contribution_save', { ...s.work.parse(request.body ?? {}), _elevated: can(request, 'finance:work:manage') })))
  fastify.put('/work/:id', { preHandler: need('finance:earnings:own') }, async (request) =>
    call(request, 'fin_contribution_save', { ...s.work.parse(request.body ?? {}), id: params(request), _elevated: can(request, 'finance:work:manage') }))
  fastify.post('/work/:id/step', { preHandler: need('finance:earnings:own') }, async (request) =>
    call(request, 'fin_contribution_step', { ...s.step.parse(request.body ?? {}), id: params(request), _elevated: can(request, 'finance:work:manage') }))
  fastify.post('/work/:id/decide', { preHandler: need('finance:pay:approve') }, async (request) =>
    call(request, 'fin_contribution_decide', { ...s.decide.parse(request.body ?? {}), id: params(request), actorName: (request as any).staff?.displayName }))
  fastify.post('/work/:id/cancel', { preHandler: need('finance:earnings:own') }, async (request) =>
    call(request, 'fin_contribution_cancel', { ...s.reason.parse(request.body ?? {}), id: params(request), _elevated: can(request, 'finance:pay:approve') }))

  // ── Payouts and advances ───────────────────────────────────────────────
  fastify.get('/payouts', { preHandler: need('finance:view') }, async (request) => call(request, 'fin_payouts_list', s.payouts.parse(request.query ?? {})))
  fastify.get('/payouts/:id', { preHandler: need('finance:earnings:own') }, async (request, reply) => {
    const po = await call(request, 'fin_payout_get', { id: params(request) })
    if (!po || (!can(request, 'finance:view') && po.personUserId !== actor(request))) return notFound(reply, 'Payout')
    return po
  })
  fastify.post('/payouts', { preHandler: need('finance:payments:record') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_payout_create', s.payout.parse(request.body ?? {}))))
  fastify.post('/payouts/:id/decide', { preHandler: need('finance:pay:approve') }, async (request) =>
    call(request, 'fin_payout_decide', { ...s.decide.omit({ approvedAmount: true }).parse(request.body ?? {}), id: params(request), actorName: (request as any).staff?.displayName }))
  fastify.post('/payouts/:id/pay', { preHandler: need('finance:payments:record') }, async (request) =>
    call(request, 'fin_payout_pay', { ...s.pay.parse(request.body ?? {}), id: params(request) }))
  fastify.post('/payouts/:id/void', { preHandler: need('finance:payments:record') }, async (request) =>
    call(request, 'fin_payout_void', { ...s.reason.parse(request.body ?? {}), id: params(request) }))
  fastify.post('/advances/apply', { preHandler: need('finance:payments:record') }, async (request) =>
    call(request, 'fin_advance_apply', s.advance.parse(request.body ?? {})))
  fastify.post('/advances/:id/undo', { preHandler: need('finance:payments:record') }, async (request) =>
    call(request, 'fin_advance_unapply', { ...s.reason.parse(request.body ?? {}), id: params(request) }))

  // ── Evidence for work, and payment slips for payouts ───────────────────
  const upload = (entity: 'contribution' | 'payout') => async (request: FastifyRequest, reply: FastifyReply) => {
    if (entity === 'contribution') { if (!(await loadWork(request, reply))) return reply }
    else if (!can(request, 'finance:payments:record') || !(await call(request, 'fin_payout_get', { id: params(request) }))) return notFound(reply, 'Payout')
    if (!files.ready) return reply.code(503).send({ code: 'STORAGE_NOT_SET_UP', statusMessage: 'File storage is not set up yet. Ask an administrator to set FINANCE_FILES_BUCKET.' })
    const f = s.file.parse(request.body ?? {})
    let checked
    try { checked = checkFile(f.mime, f.dataBase64) } catch (err) {
      if (err instanceof FileCheckError) return reply.code(422).send({ code: 'BAD_FILE', statusMessage: err.message })
      throw err
    }
    const key = newStorageKey(entity, checked.ext)
    await files.put(key, checked.body, f.mime)
    return reply.code(201).send(await call(request, 'fin_file_add', {
      entityType: entity, entityId: params(request), storageKey: key, fileName: f.fileName, mime: f.mime, size: checked.body.length, sha256: checked.sha256,
    }))
  }
  fastify.post('/work/:id/files', { preHandler: need('finance:earnings:own') }, upload('contribution'))
  fastify.post('/payouts/:id/files', { preHandler: need('finance:payments:record') }, upload('payout'))
}
