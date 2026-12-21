// Local Finance API for building and testing the admin pages, with no Supabase:
//   npx tsx src/scripts/finance-dev-server.ts        (port 4020, ADMIN_SECRET dev-secret)
// It runs the real finance SQL on an in-memory Postgres (PGlite). The sample
// rows below are DEV-ONLY test data so the pages have something to show; they
// never touch a real database.
import Fastify from 'fastify'
import financeAdmin from '../routes/financeAdmin.js'
import { freshDb } from '../finance/testDb.js'
import { pgFinDb } from '../finance/db.js'
import { memoryFileStore } from '../finance/files.js'
import { addInvoice, addJob, addPayment, addStaff, accountByCode } from '../finance/testFixtures.js'
import type { StaffIdentity, StaffRoleName } from '../utils/staffRoles.js'

process.env.ADMIN_SECRET ??= 'dev-secret'
const PORT = Number(process.env.PORT ?? 4020)
const ADMIN = '00000000-0000-4000-8000-000000000001'
const SALES = '00000000-0000-4000-8000-000000000002'
const FINANCE = '00000000-0000-4000-8000-000000000003'

const pg = await freshDb()
const db = pgFinDb(pg)
const people: Record<string, StaffIdentity> = {}
for (const [id, role, name] of [[ADMIN, 'admin', 'Dev admin'], [SALES, 'sales', 'Dev sales'], [FINANCE, 'finance', 'Dev finance']] as const) {
  await addStaff(pg, role, name, id)
  people[id] = { id, role: role as StaffRoleName, legacy: false, displayName: name }
}

if (process.env.FINANCE_DEV_EMPTY !== '1') {
  const d = (n: number) => { const x = new Date(); x.setDate(x.getDate() - n); return x.toISOString().slice(0, 10) }
  const mpesa: any = await db.call('fin_account_save', { kind: 'money', name: 'M-Pesa paybill', currency: 'KES', moneyKind: 'mpesa', numberHint: '4021', openingBalance: 85_000, openingDate: d(70) }, ADMIN)
  const bank: any = await db.call('fin_account_save', { kind: 'money', name: 'Bank current account', currency: 'KES', moneyKind: 'bank', institution: 'Dev bank', numberHint: '0098', openingBalance: 240_000, openingDate: d(70) }, ADMIN)
  await db.call('fin_account_save', { kind: 'money', name: 'Petty cash', currency: 'KES', moneyKind: 'petty_cash', openingBalance: 6_000, openingDate: d(70) }, ADMIN)
  await db.call('fin_rate_add', { currency: 'USD', date: d(60), rate: '129.20', source: 'Dev sample rate' }, ADMIN)
  await db.call('fin_settings_update', { channelAccounts: { mpesa: mpesa.id } }, ADMIN)
  const j1 = await addJob(pg, { price: 58_000, vat: 8_000, deposit: 29_000, client: 'Dev Hotel A', location: 'Dev location 1', source: 'instagram', ref: 'J-DEV1' })
  await addPayment(pg, { quoteId: j1.quoteId, jobId: j1.jobId, kind: 'deposit', amount: 29_000, paidAt: `${d(40)}T09:00:00Z` })
  await addInvoice(pg, { jobId: j1.jobId, amount: 58_000, issuedAt: `${d(39)}T09:00:00Z`, due: d(25), number: 'INV-DEV1' })
  const j2 = await addJob(pg, { price: 35_000, deposit: 17_500, client: 'Dev Apartments B', location: 'Dev location 2', source: 'referral', ref: 'J-DEV2' })
  await addPayment(pg, { quoteId: j2.quoteId, jobId: j2.jobId, kind: 'deposit', amount: 17_500, paidAt: `${d(12)}T09:00:00Z` })
  await addPayment(pg, { quoteId: j2.quoteId, jobId: j2.jobId, kind: 'balance', amount: 17_500, provider: 'manual', channel: 'mpesa', paidAt: `${d(3)}T09:00:00Z` })
  await addInvoice(pg, { jobId: j2.jobId, amount: 35_000, issuedAt: `${d(11)}T09:00:00Z`, due: d(1), number: 'INV-DEV2' })
  await db.call('fin_sync', {}, null)
  const p1 = (await pg.query<any>(`SELECT id FROM fin_projects WHERE job_id = $1`, [j1.jobId])).rows[0].id
  const e1: any = await db.call('fin_expense_save', { title: 'Transport to site', categoryId: await accountByCode(pg, '5010'), amount: 3_400, currency: 'KES',
    incurredOn: d(38), funding: 'account', accountId: mpesa.id, projectId: p1, submit: true }, SALES)
  await db.call('fin_expense_decide', { id: e1.id, decision: 'approve' }, FINANCE)
  const e2: any = await db.call('fin_expense_save', { title: 'Server hosting', vendor: 'Dev host', categoryId: await accountByCode(pg, '6110'), amount: 2_000,
    currency: 'USD', incurredOn: d(20), funding: 'bill', dueOn: d(-5), submit: true }, ADMIN)
  await db.call('fin_expense_decide', { id: e2.id, decision: 'approve' }, FINANCE)
  await db.call('fin_expense_save', { title: 'Lunch at client meeting', categoryId: await accountByCode(pg, '5030'), amount: 1_850, currency: 'KES',
    incurredOn: d(2), funding: 'personal', paidByUser: SALES, submit: true }, SALES)
  await db.call('fin_transfer', { fromId: mpesa.id, toId: bank.id, amount: 40_000, fee: 55, date: d(15), reference: 'DEVTRF1' }, FINANCE)
  // DEV-ONLY team pay: sample rates, work records and one paid payout
  const wt = async (code: string) => (await pg.query<any>(`SELECT id FROM fin_work_types WHERE code = $1`, [code])).rows[0].id
  await db.call('fin_rate_card_add', { workTypeId: await wt('capture'), method: 'per_scene', unit: 'scene', rate: 1_500, currency: 'KES', effectiveFrom: d(90) }, ADMIN)
  await db.call('fin_rate_card_add', { workTypeId: await wt('panorama_editing'), method: 'per_scene', unit: 'scene', rate: 500, currency: 'KES', effectiveFrom: d(90) }, ADMIN)
  const sales: any = await db.call('fin_person_save', { userId: SALES, kind: 'employee', payMethod: 'mpesa' }, ADMIN)
  const ext: any = await db.call('fin_person_save', { name: 'Dev freelancer', kind: 'freelancer', payMethod: 'mpesa', payNote: 'Number held by finance' }, ADMIN)
  const w = async (personId: string, code: string, description: string, quantity: number, extra: Record<string, unknown> = {}) =>
    db.call('fin_contribution_save', { _elevated: true, personId, workTypeId: await wt(code), description, quantity, projectId: p1, assignedOn: d(20), ...extra }, ADMIN) as Promise<any>
  const c1 = await w(sales.id, 'capture', 'Capture, 12 scenes', 12, { submit: true, workTo: d(18) })
  await db.call('fin_contribution_decide', { id: c1.id, decision: 'approve' }, FINANCE)
  const c2 = await w(ext.id, 'panorama_editing', 'Edit 12 panoramas', 12, { submit: true, workTo: d(16) })
  await db.call('fin_contribution_decide', { id: c2.id, decision: 'approve' }, FINANCE)
  const c3 = await w(ext.id, 'panorama_editing', 'Re-edit lobby scenes', 4, { submit: true, workTo: d(5) })
  await db.call('fin_contribution_decide', { id: c3.id, decision: 'approve' }, FINANCE)
  await w(ext.id, 'video_editing', 'Walkthrough reel', 1, { method: 'per_video', rate: 3_500, currency: 'KES', submit: true, workTo: d(2) })
  await w(sales.id, 'site_survey', 'Survey for Dev Apartments B', 1, { method: 'fixed', rate: 2_000, currency: 'KES', agree: true })
  const po: any = await db.call('fin_payout_create', { personId: ext.id, accountId: mpesa.id, method: 'mpesa', items: [{ type: 'contribution', id: c2.id }] }, FINANCE)
  await db.call('fin_payout_decide', { id: po.id, decision: 'approve' }, ADMIN)
  await db.call('fin_payout_pay', { id: po.id, confirmed: true, reference: 'DEVPO1', paidOn: d(10) }, FINANCE)
}

const app = Fastify({ logger: { level: 'warn' } })
app.decorate('supabase', {} as any)
app.addHook('onRequest', async (req, reply) => {
  reply.header('access-control-allow-origin', '*')
})
await app.register(financeAdmin, { prefix: '/admin/finance', db, files: memoryFileStore(), loadStaff: async (_f: unknown, id: string) => people[id] ?? null })
// The admin's /admin/me, enough for the sidebar
app.get('/admin/me', async (req) => {
  const id = String(req.headers['x-admin-id'] ?? ADMIN)
  const s = people[id] ?? people[ADMIN]
  const { financePermissionsOf } = await import('../finance/permissions.js')
  return { success: true, data: { id: s.id, role: s.role, role_label: s.role, legacy: false, display_name: s.displayName,
    permissions: ['platform:read', 'audit:read', ...financePermissionsOf(s.role)] } }
})
await app.listen({ port: PORT, host: '127.0.0.1' })
process.stdout.write(`Finance dev API on http://127.0.0.1:${PORT} (ADMIN_SECRET=${process.env.ADMIN_SECRET}; admin ${ADMIN}, sales ${SALES}, finance ${FINANCE})\n`)
