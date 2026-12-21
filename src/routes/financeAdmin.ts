// /admin/finance: the money side of Viewora (behind FINANCE_ENABLED=1).
//
// Each request is checked three times: the admin server checks the Supabase
// session and profiles.is_admin; this plugin checks the shared admin secret;
// then each route checks the caller's finance permission (finance/permissions.ts).
// Inputs are validated here with zod and again inside the SQL functions.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAdmin } from './admin.js'
import { loadStaff as loadStaffDefault, type StaffIdentity } from '../utils/staffRoles.js'
import { FinError, supabaseFinDb, type FinDb } from '../finance/db.js'
import { FINANCE_PERMISSIONS, financePermissionsOf, type FinancePermission } from '../finance/permissions.js'
import { checkFile, FileCheckError, newStorageKey, r2FileStore, type FileStore } from '../finance/files.js'
import { ledgerCsv } from '../finance/exports.js'
import { teamRoutes } from './financeTeam.js'

export interface FinanceRouteOptions {
  db?: FinDb
  files?: FileStore
  loadStaff?: (fastify: FastifyInstance, adminId: string) => Promise<StaffIdentity | null>
  /** Bring in quote-engine payments and invoices every N minutes (0 = never) */
  syncEveryMinutes?: number
}

const uuid = z.string().uuid()
const money = z.number().int().min(0).max(900_000_000_000_000)
const positive = money.refine(n => n > 0, 'must be more than zero')
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')
const currency = z.string().regex(/^[A-Z]{3}$/)
const text = (max: number) => z.string().trim().max(max)
const optText = (max: number) => z.string().trim().max(max).optional().nullable()

const idParams = z.object({ id: uuid })
const page = { limit: z.coerce.number().int().min(1).max(200).optional(), offset: z.coerce.number().int().min(0).optional() }

const schemas = {
  range: z.object({ from: isoDate.optional(), to: isoDate.optional() }),
  ledger: z.object({ from: isoDate.optional(), to: isoDate.optional(), kind: text(30).optional(), accountId: uuid.optional(),
    projectId: uuid.optional(), q: text(80).optional(), ...page }),
  account: z.object({
    kind: z.enum(['money', 'category', 'ledger']), name: text(120).min(1), parentId: uuid.optional(), currency: currency.optional(),
    moneyKind: z.enum(['bank', 'mpesa', 'cash', 'petty_cash', 'platform', 'other']).optional(), institution: optText(80),
    numberHint: optText(20), description: optText(300), isGroup: z.boolean().optional(),
    openingBalance: money.optional(), openingDate: isoDate.optional(),
  }),
  accountPatch: z.object({ name: text(120).min(1).optional(), description: optText(300), institution: optText(80),
    numberHint: optText(20), status: z.enum(['active', 'archived']).optional(), parentId: uuid.optional(), reason: optText(300) }),
  access: z.object({ userIds: z.array(uuid).max(50) }),
  opening: z.object({ amount: positive, date: isoDate, rate: z.string().regex(/^\d+(\.\d+)?$/).optional() }),
  rate: z.object({ currency, date: isoDate, rate: z.string().regex(/^\d{1,7}(\.\d{1,10})?$/, 'a number like 129.45'), source: text(80).min(1), note: optText(200) }),
  settings: z.object({
    selfApproveLimit: money.optional(), secondApprovalOver: money.nullable().optional(), lowCashAlert: money.nullable().optional(),
    channelAccounts: z.record(z.string().regex(/^[a-z_]+(:[A-Z]{3})?$/), uuid).optional(), syncFrom: isoDate.nullable().optional(),
    reason: optText(300),
  }),
  period: z.object({ month: z.string().regex(/^\d{4}-\d{2}(-01)?$/), action: z.enum(['lock', 'reopen']), reason: optText(500) }),
  transfer: z.object({ fromId: uuid, toId: uuid, amount: positive, amountIn: positive.optional(), fee: money.optional(),
    date: isoDate.optional(), reference: optText(80), memo: optText(300), idempotencyKey: z.string().max(80).optional() }),
  moneyMove: z.object({ direction: z.enum(['in', 'out']), accountId: uuid, counterAccountId: uuid, amount: positive, date: isoDate.optional(),
    memo: text(300).min(3), reference: optText(80), counterpartyName: optText(160), idempotencyKey: z.string().max(80).optional() }),
  manual: z.object({
    date: isoDate, memo: text(300).min(1), reason: text(500).min(10), idempotencyKey: z.string().max(80).optional(),
    lines: z.array(z.object({ accountId: uuid, side: z.enum(['debit', 'credit']), amount: positive, currency: currency.optional(),
      projectId: uuid.optional(), memo: optText(300), reference: optText(80) })).min(2).max(50),
  }),
  reverse: z.object({ reason: text(500).min(3), date: isoDate.optional() }),
  receivables: z.object({ status: z.enum(['open', 'paid', 'overdue', 'all']).optional(), projectId: uuid.optional(), q: text(80).optional() }),
  receipt: z.object({ date: isoDate, amount: positive, accountId: uuid, method: z.enum(['mpesa', 'bank', 'cash', 'card', 'paystack', 'cheque', 'other']),
    reference: optText(80), payerName: optText(160), projectId: uuid.optional().nullable(), documentId: uuid.optional().nullable(),
    note: optText(500), allowDuplicateReference: z.boolean().optional(), idempotencyKey: z.string().max(80).optional() }),
  allocate: z.object({ receiptId: uuid, documentId: uuid, amount: positive }),
  reason: z.object({ reason: text(500).min(3) }),
  creditNote: z.object({ documentId: uuid, amount: positive, reason: text(500).min(3), date: isoDate.optional() }),
  refund: z.object({ receiptId: uuid, amount: positive, accountId: uuid.optional(), date: isoDate.optional(), reference: optText(80), reason: text(500).min(3) }),
  expenses: z.object({ status: z.enum(['draft', 'submitted', 'approved', 'rejected', 'void', 'unpaid', 'all']).optional(),
    mine: z.enum(['1', 'true']).optional(), projectId: uuid.optional(), q: text(80).optional(), ...page }),
  expense: z.object({
    title: text(160).min(1), description: optText(1000), categoryId: uuid, vendor: optText(160), amount: positive, currency,
    taxAmount: money.optional(), taxNote: optText(200), incurredOn: isoDate, dueOn: isoDate.optional().nullable(),
    funding: z.enum(['account', 'bill', 'personal']), accountId: uuid.optional().nullable(), paidAmount: positive.optional().nullable(),
    paidByUser: uuid.optional().nullable(), paidByName: optText(120), department: optText(80), reference: optText(80), notes: optText(1000),
    projectId: uuid.optional().nullable(),
    allocations: z.array(z.object({ projectId: uuid.optional().nullable(), department: optText(80), amount: positive })).max(50).optional(),
    submit: z.boolean().optional(),
  }),
  decide: z.object({ decision: z.enum(['approve', 'reject']), reason: optText(500) }),
  settle: z.object({ accountId: uuid, date: isoDate.optional(), paidAmount: positive.optional(), reference: optText(80) }),
  file: z.object({ fileName: text(200).min(1), mime: z.string().max(60), dataBase64: z.string().min(4) }),
  projects: z.object({ q: text(80).optional(), status: z.enum(['open', 'closed', 'all']).optional(), ...page }),
  project: z.object({ jobId: uuid.optional(), name: text(160).min(1).optional(), clientName: optText(160), service: optText(60),
    currency: currency.optional(), contractValue: money.nullable().optional(), revenueAccountId: uuid.optional(),
    stage: z.enum(['draft', 'quoted', 'approved', 'in_progress', 'delivered', 'cancelled']).optional(), managerId: uuid.nullable().optional(),
    acquisitionSource: optText(80), notes: optText(2000), reason: optText(300) }),
  budget: z.object({ lines: z.array(z.object({ accountId: uuid, label: optText(120), amount: money })).max(60), reason: optText(300) }),
  close: z.object({ reason: optText(1000), force: z.boolean().optional() }),
  audit: z.object({ entityType: text(30).optional(), entityId: text(80).optional(), ...page }),
  exportRange: z.object({ from: isoDate, to: isoDate }),
}

const STATUS: Record<string, number> = {
  invalid: 422, unbalanced: 422, no_rate: 422, not_found: 404, forbidden: 403, self_approval: 403,
  period_locked: 409, already_reversed: 409, duplicate_reference: 409, open_items: 409, immutable: 409, setup: 500,
}
const DEFAULT_MESSAGE: Record<string, string> = {
  open_items: 'This project still has money open. Close it anyway with a reason, or settle these first.',
  setup: 'Finance is not set up correctly. Run the finance migrations.',
}

function sendFinError(reply: FastifyReply, err: FinError) {
  const detail = err.detail?.trim()
  let extra: Record<string, unknown> = {}
  if (err.code === 'open_items' && detail) { try { extra = { openItems: JSON.parse(detail) } } catch { /* plain text */ } }
  const message = DEFAULT_MESSAGE[err.code] ?? (detail ? detail[0].toUpperCase() + detail.slice(1) + (/[.!?]$/.test(detail) ? '' : '.') : 'That could not be done.')
  return reply.code(STATUS[err.code] ?? 400).send({ code: err.code.toUpperCase(), statusMessage: message, ...extra })
}

export default async function financeAdmin(fastify: FastifyInstance, opts: FinanceRouteOptions = {}) {
  const db = opts.db ?? supabaseFinDb(fastify.supabase as any)
  const files = opts.files ?? r2FileStore((fastify as any).s3)
  const loadStaff = opts.loadStaff ?? loadStaffDefault

  fastify.addHook('preHandler', async (request, reply) => {
    await requireAdmin(fastify, request, reply)
    if (reply.sent) return
    const adminId = uuid.safeParse(request.headers['x-admin-id'])
    if (!adminId.success) return reply.code(401).send({ code: 'NO_STAFF_ID', statusMessage: 'Sign in again: your staff identity was missing.' })
    const staff = await loadStaff(fastify, adminId.data)
    if (!staff) return reply.code(503).send({ code: 'ROLE_CHECK_FAILED', statusMessage: 'Could not check your role just now. Try again in a minute.' })
    request.staff = staff
  })

  fastify.setErrorHandler((err: any, request, reply) => {
    if (err instanceof FinError) return sendFinError(reply, err)
    if (err instanceof z.ZodError) {
      return reply.code(422).send({ code: 'INVALID', statusMessage: 'Some fields need fixing.',
        fields: err.issues.map(i => ({ path: i.path.join('.'), message: i.message })) })
    }
    if (err.validation || err.statusCode === 400) return reply.code(400).send({ code: 'BAD_REQUEST', statusMessage: err.message })
    request.log.error({ err }, 'finance route failed')
    return reply.code(500).send({ code: 'SERVER_ERROR', statusMessage: 'Something went wrong. Nothing was saved. Try again.' })
  })

  const can = (request: FastifyRequest, perm: FinancePermission) => {
    const s = request.staff
    return Boolean(s && !s.inactive && FINANCE_PERMISSIONS[perm].includes(s.role))
  }
  const need = (perm: FinancePermission) => async (request: FastifyRequest, reply: FastifyReply) => {
    if (!can(request, perm)) {
      return reply.code(403).send({ code: 'FORBIDDEN', permission: perm, statusMessage: 'Your role cannot do this in Finance. Ask an administrator if you need it.' })
    }
  }
  const actor = (request: FastifyRequest) => request.staff!.id
  const call = (request: FastifyRequest, fn: string, p: Record<string, unknown> = {}) => db.call(fn, p, actor(request))
  const body = <T extends z.ZodTypeAny>(schema: T, request: FastifyRequest): z.infer<T> => schema.parse(request.body ?? {})
  const query = <T extends z.ZodTypeAny>(schema: T, request: FastifyRequest): z.infer<T> => schema.parse(request.query ?? {})
  const id = (request: FastifyRequest) => idParams.parse(request.params).id

  // ── Who am I ───────────────────────────────────────────────────────────
  fastify.get('/me', async (request) => {
    const s = request.staff!
    return { id: s.id, role: s.inactive ? null : s.role, displayName: s.displayName, permissions: s.inactive ? [] : financePermissionsOf(s.role) }
  })

  // ── Team pay: people, work, payouts, statements (financeTeam.ts) ────────
  teamRoutes(fastify, { can, need, call, actor, files })

  // ── Overview and the quote-engine sync ─────────────────────────────────
  fastify.get('/overview', { preHandler: need('finance:view') }, async (request) =>
    call(request, 'fin_overview', query(schemas.range, request)))
  fastify.post('/sync', { preHandler: need('finance:payments:record') }, async (request) => call(request, 'fin_sync'))

  // ── Accounts ───────────────────────────────────────────────────────────
  fastify.get('/accounts', { preHandler: need('finance:view') }, async (request) =>
    call(request, 'fin_accounts_list', query(schemas.range.pick({ to: true }), request)))
  // What the expense form needs; no balances, for anyone who records expenses
  fastify.get('/options', { preHandler: need('finance:expenses:own') }, async (request) => {
    const accounts: any[] = await call(request, 'fin_accounts_list')
    const projects: any = await call(request, 'fin_projects_list', { status: 'open', limit: 200 })
    const strip = ({ balance, nativeBalance, lines, ...a }: any) => a
    return {
      moneyAccounts: accounts.filter(a => a.isMoney && a.status === 'active').map(strip),
      categories: accounts.filter(a => a.type === 'expense' && a.status === 'active' && a.systemKey !== 'fx_difference').map(strip),
      ledgerAccounts: can(request, 'finance:journal') ? accounts.filter(a => a.status === 'active').map(strip) : [],
      projects: (projects.rows as any[]).map(p => ({ id: p.id, number: p.number, name: p.name, clientName: p.clientName, currency: p.currency })),
    }
  })
  fastify.post('/accounts', { preHandler: need('finance:accounts:manage') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_account_save', body(schemas.account, request))))
  fastify.patch('/accounts/:id', { preHandler: need('finance:accounts:manage') }, async (request) =>
    call(request, 'fin_account_save', { ...body(schemas.accountPatch, request), id: id(request) }))
  fastify.put('/accounts/:id/access', { preHandler: need('finance:accounts:manage') }, async (request) =>
    call(request, 'fin_account_access_set', { ...body(schemas.access, request), accountId: id(request) }))
  fastify.post('/accounts/:id/opening', { preHandler: need('finance:accounts:manage') }, async (request) =>
    call(request, 'fin_account_opening', { ...body(schemas.opening, request), accountId: id(request) }))

  // ── Ledger ─────────────────────────────────────────────────────────────
  fastify.get('/ledger', { preHandler: need('finance:view') }, async (request) => call(request, 'fin_ledger', query(schemas.ledger, request)))
  fastify.get('/entries/:id', { preHandler: need('finance:view') }, async (request, reply) => {
    const entry = await call(request, 'fin_entry_get', { id: id(request) })
    return entry ?? reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'Entry not found.' })
  })
  fastify.post('/entries', { preHandler: need('finance:journal') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_journal_manual', body(schemas.manual, request))))
  fastify.post('/entries/:id/reverse', { preHandler: need('finance:journal') }, async (request) =>
    call(request, 'fin_reverse', { ...body(schemas.reverse, request), entryId: id(request) }))
  fastify.post('/transfers', { preHandler: need('finance:transfer') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_transfer', body(schemas.transfer, request))))
  fastify.post('/money-moves', { preHandler: need('finance:journal') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_money_move', body(schemas.moneyMove, request))))
  fastify.get('/trial-balance', { preHandler: need('finance:view') }, async (request) =>
    call(request, 'fin_trial_balance', query(schemas.range.pick({ to: true }), request)))

  // ── Receivables ────────────────────────────────────────────────────────
  fastify.get('/receivables', { preHandler: need('finance:view') }, async (request) =>
    call(request, 'fin_receivables', query(schemas.receivables, request)))
  fastify.post('/receipts', { preHandler: need('finance:payments:record') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_receipt_record', body(schemas.receipt, request))))
  fastify.post('/receipts/:id/void', { preHandler: need('finance:payments:record') }, async (request) =>
    call(request, 'fin_receipt_void', { ...body(schemas.reason, request), receiptId: id(request) }))
  fastify.post('/allocations', { preHandler: need('finance:payments:record') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_allocate', body(schemas.allocate, request))))
  fastify.post('/allocations/:id/undo', { preHandler: need('finance:payments:record') }, async (request) =>
    call(request, 'fin_unallocate', { ...body(schemas.reason, request), allocationId: id(request) }))
  fastify.post('/credit-notes', { preHandler: need('finance:payments:record') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_credit_note', body(schemas.creditNote, request))))
  fastify.post('/refunds', { preHandler: need('finance:payments:record') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_refund', body(schemas.refund, request))))

  // ── Expenses ───────────────────────────────────────────────────────────
  const loadExpense = async (request: FastifyRequest, reply: FastifyReply) => {
    const e = await call(request, 'fin_expense_get', { id: id(request) })
    const mine = e && (e.created_by === actor(request) || e.paid_by_user === actor(request))
    if (!e || (!mine && !can(request, 'finance:view') && !can(request, 'finance:expenses:approve'))) {
      reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'Expense not found.' })
      return null
    }
    return e
  }
  fastify.get('/expenses', { preHandler: need('finance:expenses:own') }, async (request) => {
    const q = query(schemas.expenses, request)
    const seesAll = can(request, 'finance:view') || can(request, 'finance:expenses:approve')
    return call(request, 'fin_expenses_list', { ...q, mine: !seesAll || q.mine !== undefined })
  })
  fastify.get('/expenses/:id', { preHandler: need('finance:expenses:own') }, async (request, reply) => {
    const e = await loadExpense(request, reply)
    if (!e) return reply
    // Someone who only records expenses does not see the ledger entries behind theirs
    return can(request, 'finance:view') ? e : { ...e, entries: [] }
  })
  fastify.post('/expenses', { preHandler: need('finance:expenses:own') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_expense_save', { ...body(schemas.expense, request), _elevated: can(request, 'finance:expenses:approve') })))
  fastify.put('/expenses/:id', { preHandler: need('finance:expenses:own') }, async (request) =>
    call(request, 'fin_expense_save', { ...body(schemas.expense, request), id: id(request), _elevated: can(request, 'finance:expenses:approve') }))
  fastify.post('/expenses/:id/submit', { preHandler: need('finance:expenses:own') }, async (request) =>
    call(request, 'fin_expense_submit', { id: id(request), _elevated: can(request, 'finance:expenses:approve') }))
  fastify.post('/expenses/:id/decide', { preHandler: need('finance:expenses:approve') }, async (request) =>
    call(request, 'fin_expense_decide', { ...body(schemas.decide, request), id: id(request), actorName: request.staff!.displayName }))
  fastify.post('/expenses/:id/settle', { preHandler: need('finance:payments:record') }, async (request) =>
    call(request, 'fin_expense_settle', { ...body(schemas.settle, request), id: id(request) }))
  fastify.post('/expenses/:id/void', { preHandler: need('finance:expenses:own') }, async (request) =>
    call(request, 'fin_expense_void', { ...body(schemas.reason, request), id: id(request), _elevated: can(request, 'finance:expenses:approve') }))

  // Receipts for an expense: anyone who can see the expense may add one
  fastify.post('/expenses/:id/files', { preHandler: need('finance:expenses:own') }, async (request, reply) => {
    const e = await loadExpense(request, reply)
    if (!e) return reply
    if (!files.ready) {
      return reply.code(503).send({ code: 'STORAGE_NOT_SET_UP', statusMessage: 'Receipt storage is not set up yet. Ask an administrator to set FINANCE_FILES_BUCKET.' })
    }
    const f = body(schemas.file, request)
    let checked
    try { checked = checkFile(f.mime, f.dataBase64) } catch (err) {
      if (err instanceof FileCheckError) return reply.code(422).send({ code: 'BAD_FILE', statusMessage: err.message })
      throw err
    }
    const key = newStorageKey('expense', checked.ext)
    await files.put(key, checked.body, f.mime)
    return reply.code(201).send(await call(request, 'fin_file_add', {
      entityType: 'expense', entityId: e.id, storageKey: key, fileName: f.fileName, mime: f.mime, size: checked.body.length, sha256: checked.sha256,
    }))
  })
  fastify.get('/files/:id', { preHandler: need('finance:expenses:own') }, async (request, reply) => {
    const f = await call(request, 'fin_file_get', { id: id(request) })
    if (!f) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'File not found.' })
    if (f.entity_type === 'expense') {
      const e = await call(request, 'fin_expense_get', { id: f.entity_id })
      const mine = e && (e.created_by === actor(request) || e.paid_by_user === actor(request))
      if (!mine && !can(request, 'finance:view') && !can(request, 'finance:expenses:approve')) {
        return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'File not found.' })
      }
    } else if (f.entity_type === 'contribution' || f.entity_type === 'payout') {
      const owner = f.entity_type === 'contribution'
        ? (await call(request, 'fin_contribution_get', { id: f.entity_id }))?.personUserId
        : (await call(request, 'fin_payout_get', { id: f.entity_id }))?.personUserId
      const staffSide = can(request, 'finance:view') || (f.entity_type === 'contribution' && can(request, 'finance:work:manage'))
      if (!staffSide && owner !== actor(request)) return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'File not found.' })
    } else if (!can(request, 'finance:view')) {
      return reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'File not found.' })
    }
    return { url: await files.url(f.storage_key, f.file_name, f.mime), fileName: f.file_name, mime: f.mime }
  })
  fastify.post('/files/:id/remove', { preHandler: need('finance:expenses:approve') }, async (request) =>
    call(request, 'fin_file_remove', { ...body(schemas.reason, request), id: id(request) }))

  // ── Projects ───────────────────────────────────────────────────────────
  fastify.get('/projects', { preHandler: need('finance:projects:read') }, async (request) =>
    call(request, 'fin_projects_list', query(schemas.projects, request)))
  fastify.get('/projects/:id', { preHandler: need('finance:projects:read') }, async (request, reply) => {
    const p = await call(request, 'fin_project_get', { id: id(request) })
    return p ?? reply.code(404).send({ code: 'NOT_FOUND', statusMessage: 'Project not found.' })
  })
  fastify.post('/projects', { preHandler: need('finance:projects:manage') }, async (request, reply) => {
    const b = body(schemas.project, request)
    if (!b.jobId && !b.name) return reply.code(422).send({ code: 'INVALID', statusMessage: 'Give the project a name.', fields: [{ path: 'name', message: 'required' }] })
    return reply.code(201).send(await call(request, 'fin_project_save', b))
  })
  fastify.patch('/projects/:id', { preHandler: need('finance:projects:manage') }, async (request) => {
    const { jobId, ...rest } = body(schemas.project, request)
    return call(request, 'fin_project_save', { ...rest, id: id(request) })
  })
  fastify.put('/projects/:id/budget', { preHandler: need('finance:projects:manage') }, async (request) =>
    call(request, 'fin_project_budget_set', { ...body(schemas.budget, request), projectId: id(request) }))
  fastify.post('/projects/:id/close', { preHandler: need('finance:projects:close') }, async (request) =>
    call(request, 'fin_project_close', { ...body(schemas.close, request), projectId: id(request) }))
  fastify.post('/projects/:id/reopen', { preHandler: need('finance:projects:close') }, async (request) =>
    call(request, 'fin_project_reopen', { ...body(schemas.reason, request), projectId: id(request) }))

  // ── Periods, settings, rates, audit, exports ───────────────────────────
  fastify.get('/periods', { preHandler: need('finance:view') }, async (request) => call(request, 'fin_periods_list'))
  fastify.post('/periods', { preHandler: need('finance:periods:lock') }, async (request) => {
    const b = body(schemas.period, request)
    return call(request, 'fin_period_set', { ...b, month: b.month.length === 7 ? `${b.month}-01` : b.month })
  })
  fastify.get('/settings', { preHandler: need('finance:view') }, async (request) => call(request, 'fin_settings_get'))
  fastify.patch('/settings', { preHandler: need('finance:settings') }, async (request) =>
    call(request, 'fin_settings_update', body(schemas.settings, request)))
  fastify.post('/rates', { preHandler: need('finance:rates') }, async (request, reply) =>
    reply.code(201).send(await call(request, 'fin_rate_add', body(schemas.rate, request))))
  fastify.get('/audit', { preHandler: need('finance:audit') }, async (request) => call(request, 'fin_audit_list', query(schemas.audit, request)))
  fastify.get('/export/ledger.csv', { preHandler: need('finance:export') }, async (request, reply) => {
    const q = query(schemas.exportRange, request)
    const csv = await ledgerCsv(db, actor(request), q.from, q.to)
    return reply.header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="viewora-ledger-${q.from}-to-${q.to}.csv"`).send(csv)
  })

  // Bring in quote-engine payments and invoices on a timer. Safe to run on
  // several servers at once: the SQL takes a lock and keys every record.
  const minutes = opts.syncEveryMinutes ?? 0
  if (minutes > 0) {
    const timer = setInterval(() => {
      db.call('fin_sync', {}, null).then((r: any) => {
        if (r?.receipts || r?.invoices || r?.voided || r?.problems?.length) fastify.log.info({ finance_sync: r }, 'finance sync')
      }).catch(err => fastify.log.error({ err }, 'finance sync failed'))
    }, minutes * 60_000)
    timer.unref()
    fastify.addHook('onClose', async () => clearInterval(timer))
  }
}
