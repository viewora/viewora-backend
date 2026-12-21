// Finance team pay: migration-finance-003 (work records, rates, payouts, advances,
// claims paid through payouts, statements), run on a real Postgres (PGlite).
import test from 'node:test'
import assert from 'node:assert/strict'
import type { PGlite } from '@electric-sql/pglite'
import { freshDb } from '../finance/testDb.js'
import { pgFinDb, FinError, type FinDb } from '../finance/db.js'
import { addInvoice, addJob, addPayment, addStaff, accountByCode } from '../finance/testFixtures.js'

interface Ctx { pg: PGlite; db: FinDb; admin: string; fin: string; sales: string; editor: string; mpesa: string }

async function setup(): Promise<Ctx> {
  const pg = await freshDb()
  const admin = await addStaff(pg, 'admin', 'Cosmas')
  const fin = await addStaff(pg, 'finance', 'Cecilia')
  const sales = await addStaff(pg, 'sales', 'Peter')
  const editor = await addStaff(pg, 'editor', 'Wanjiru')
  const db = pgFinDb(pg)
  const a: any = await db.call('fin_account_save', { kind: 'money', name: 'M-Pesa paybill', currency: 'KES', moneyKind: 'mpesa', openingBalance: 200_000, openingDate: '2026-10-01' }, admin)
  return { pg, db, admin, fin, sales, editor, mpesa: a.id }
}

async function rejects(p: Promise<unknown>, code: string, detail?: RegExp) {
  await assert.rejects(p, (err: any) => {
    assert.ok(err instanceof FinError, `expected FinError ${code}, got ${err?.message}`)
    assert.equal(err.code, code, err.detail)
    if (detail) assert.match(err.detail, detail)
    return true
  })
}

const bal = async (c: Ctx, key: string) => Number((await c.pg.query<any>(`SELECT fin_balance(id) AS b FROM fin_accounts WHERE system_key = $1`, [key])).rows[0].b)
const cash = async (c: Ctx) => Number((await c.pg.query<any>(`SELECT fin_balance($1) AS b`, [c.mpesa])).rows[0].b)
const trialBalanced = async (c: Ctx) => {
  const tb: any = await c.db.call('fin_trial_balance', {}, c.admin)
  assert.equal(Number(tb.debit), Number(tb.credit), 'trial balance debits equal credits')
}
const workType = async (c: Ctx, code: string) => (await c.pg.query<any>(`SELECT id FROM fin_work_types WHERE code = $1`, [code])).rows[0].id as string
const person = async (c: Ctx, userId: string, kind = 'employee') => ((await c.db.call('fin_person_save', { userId, kind }, c.admin)) as any).id as string

/** Assign, submit and approve one piece of work */
async function approvedWork(c: Ctx, personId: string, wt: string, rate: number, opts: Record<string, unknown> = {}, approver = c.fin) {
  const w: any = await c.db.call('fin_contribution_save', { _elevated: true, personId, workTypeId: wt, description: opts.description ?? 'Work',
    method: opts.method ?? 'fixed', rate, currency: 'KES', submit: true, ...opts }, c.admin)
  const d: any = await c.db.call('fin_contribution_decide', { id: w.id, decision: 'approve' }, approver)
  assert.equal(d.status, 'approved')
  return w.id as string
}

test('Scenario A: a founder captures, a team member edits, the client pays in two parts, each is paid separately', async () => {
  const c = await setup()
  try {
    await c.db.call('fin_settings_update', { channelAccounts: { paystack: c.mpesa } }, c.admin)
    const job = await addJob(c.pg, { price: 58_000, vat: 8_000, deposit: 29_000, client: 'Acme Hotel', location: 'Westlands', ref: 'J-A1' })
    await addPayment(c.pg, { quoteId: job.quoteId, jobId: job.jobId, kind: 'deposit', amount: 29_000, paidAt: '2026-11-02T09:00:00Z' })
    await addInvoice(c.pg, { jobId: job.jobId, amount: 58_000, issuedAt: '2026-11-03T09:00:00Z', due: '2026-11-20', number: 'INV-A1' })
    await addPayment(c.pg, { quoteId: job.quoteId, jobId: job.jobId, kind: 'balance', amount: 29_000, paidAt: '2026-11-15T09:00:00Z' })
    await c.db.call('fin_sync', {}, null)
    const project = (await c.pg.query<any>(`SELECT id FROM fin_projects WHERE job_id = $1`, [job.jobId])).rows[0].id

    const peter = await person(c, c.sales, 'founder')
    const wanjiru = await person(c, c.editor)
    // Default rates: capture per scene; Wanjiru has her own editing rate
    await c.db.call('fin_rate_card_add', { workTypeId: await workType(c, 'capture'), method: 'per_scene', unit: 'scene', rate: 1_500, currency: 'KES', effectiveFrom: '2026-01-01' }, c.admin)
    await c.db.call('fin_rate_card_add', { workTypeId: await workType(c, 'panorama_editing'), method: 'per_scene', unit: 'scene', rate: 500, currency: 'KES', effectiveFrom: '2026-01-01' }, c.admin)
    await c.db.call('fin_rate_card_add', { workTypeId: await workType(c, 'panorama_editing'), personId: wanjiru, method: 'per_scene', unit: 'scene', rate: 600, currency: 'KES', effectiveFrom: '2026-01-01' }, c.admin)

    // Peter logs his own capture: the default rate is used, he cannot approve it
    const cap: any = await c.db.call('fin_contribution_save', { workTypeId: await workType(c, 'capture'), projectId: project, description: 'Capture, 12 scenes',
      quantity: 12, assignedOn: '2026-11-05', workTo: '2026-11-05', submit: true }, c.sales)
    assert.equal(cap.estimated_amount, 18_000)
    assert.equal(cap.rate_overridden, false)
    await rejects(c.db.call('fin_contribution_decide', { id: cap.id, decision: 'approve' }, c.sales), 'self_approval')
    // A non-approver cannot record work for someone else: the work becomes their own
    const other: any = await c.db.call('fin_contribution_save', { personId: wanjiru, workTypeId: await workType(c, 'capture'), description: 'x', quantity: 1 }, c.sales)
    assert.equal(other.person_id, peter)
    await c.db.call('fin_contribution_cancel', { id: other.id, reason: 'logged by mistake' }, c.sales)

    await c.db.call('fin_contribution_decide', { id: cap.id, decision: 'approve' }, c.fin)
    // Wanjiru's editing: her own rate, agreed before work, then submitted
    const ed: any = await c.db.call('fin_contribution_save', { _elevated: true, personId: wanjiru, workTypeId: await workType(c, 'panorama_editing'),
      projectId: project, description: 'Edit 12 panoramas', quantity: 12, assignedOn: '2026-11-06', agree: true }, c.admin)
    assert.equal(ed.estimated_amount, 7_200)
    assert.equal(ed.status, 'agreed')
    await c.db.call('fin_contribution_step', { id: ed.id, action: 'submit' }, c.editor)
    await c.db.call('fin_contribution_decide', { id: ed.id, decision: 'approve' }, c.admin)

    assert.equal(await bal(c, 'pay_owed'), 25_200)
    const fig: any = await c.db.call('fin_project_get', { id: project }, c.admin)
    assert.equal(fig.figures.directCosts, 25_200, 'team pay is a project cost')
    assert.equal(fig.figures.revenue - fig.figures.directCosts, 50_000 - 25_200)

    // Separate payouts. Under the self-approval limit (0) every payout needs approval.
    const before = await cash(c)
    const p1: any = await c.db.call('fin_payout_create', { personId: peter, accountId: c.mpesa, method: 'mpesa', items: [{ type: 'contribution', id: cap.id }] }, c.fin)
    assert.equal(p1.amount, 18_000)
    assert.equal(p1.needs_approval, true)
    await rejects(c.db.call('fin_payout_pay', { id: p1.id, confirmed: true, reference: 'SKA1' }, c.fin), 'invalid', /approval/)
    await rejects(c.db.call('fin_payout_decide', { id: p1.id, decision: 'approve' }, c.fin), 'self_approval', /planned/)
    await rejects(c.db.call('fin_payout_decide', { id: p1.id, decision: 'approve' }, c.sales), 'self_approval', /to you/)
    await c.db.call('fin_payout_decide', { id: p1.id, decision: 'approve' }, c.admin)
    await rejects(c.db.call('fin_payout_pay', { id: p1.id, reference: 'SKA1' }, c.fin), 'invalid', /confirm/)
    await rejects(c.db.call('fin_payout_pay', { id: p1.id, confirmed: true }, c.fin), 'invalid', /reference/)
    await rejects(c.db.call('fin_payout_pay', { id: p1.id, confirmed: true, reference: 'SKA1' }, c.sales), 'self_approval')
    await c.db.call('fin_payout_pay', { id: p1.id, confirmed: true, reference: 'SKA1', paidOn: '2026-11-20' }, c.fin)
    const again: any = await c.db.call('fin_payout_pay', { id: p1.id, confirmed: true, reference: 'SKA1' }, c.fin)
    assert.equal(again.duplicate, true, 'paying twice records nothing twice')

    const p2: any = await c.db.call('fin_payout_create', { personId: wanjiru, accountId: c.mpesa, method: 'mpesa', items: [{ type: 'contribution', id: ed.id }] }, c.fin)
    await c.db.call('fin_payout_decide', { id: p2.id, decision: 'approve' }, c.admin)
    await c.db.call('fin_payout_pay', { id: p2.id, confirmed: true, reference: 'SKA2', paidOn: '2026-11-21' }, c.fin)

    assert.equal(await bal(c, 'pay_owed'), 0)
    assert.equal(await cash(c), before - 25_200)
    const st: any = await c.db.call('fin_person_statement', { id: wanjiru }, c.admin)
    assert.equal(st.summary.lifetimeEarned, 7_200)
    assert.deepEqual(st.owed, {})
    assert.equal(st.contributions[0].payStatus, 'paid')
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('one payment of KES 15,000 is spread over five unpaid pieces of work from three projects', async () => {
  const c = await setup()
  try {
    const cosmasP = await person(c, c.editor)
    const wt = await workType(c, 'scene_editing')
    const projects = []
    for (const n of ['One', 'Two', 'Three']) projects.push(((await c.db.call('fin_project_save', { name: `Project ${n}` }, c.admin)) as any).id)
    const amounts = [4_000, 3_000, 5_000, 2_500, 3_500]   // 18,000 in all
    const ids: string[] = []
    for (let i = 0; i < 5; i++) ids.push(await approvedWork(c, cosmasP, wt, amounts[i], { projectId: projects[i % 3], dueOn: `2026-11-${10 + i}` }))
    const items: any[] = await c.db.call('fin_payable_items', { personId: cosmasP }, c.admin) as any
    assert.equal(items.length, 5)

    const po: any = await c.db.call('fin_payout_create', { personId: cosmasP, accountId: c.mpesa, method: 'mpesa', amount: 15_000,
      items: ids.map(id => ({ type: 'contribution', id })) }, c.fin)
    const got: any = await c.db.call('fin_payout_get', { id: po.id }, c.admin)
    assert.deepEqual(got.items.map((i: any) => i.amount), [4_000, 3_000, 5_000, 2_500, 500], 'oldest first, the last one in part')
    // Those amounts are reserved: a second plan cannot take them again
    await rejects(c.db.call('fin_payout_create', { personId: cosmasP, accountId: c.mpesa, method: 'mpesa', items: [{ type: 'contribution', id: ids[0] }] }, c.fin),
      'invalid', /fully paid or on another payout/)
    await c.db.call('fin_payout_decide', { id: po.id, decision: 'approve' }, c.admin)
    await c.db.call('fin_payout_pay', { id: po.id, confirmed: true, reference: 'SKB1' }, c.fin)
    assert.equal(await bal(c, 'pay_owed'), 3_000)
    const ov: any = await c.db.call('fin_overview', {}, c.admin)
    assert.equal(ov.payOwed, 3_000, 'the overview counts team pay owed')

    const rest: any = await c.db.call('fin_payable_items', { personId: cosmasP }, c.admin)
    assert.deepEqual(rest.map((i: any) => i.available), [3_000])
    // Paying more than is owed is refused unless the rest is an advance
    await rejects(c.db.call('fin_payout_create', { personId: cosmasP, accountId: c.mpesa, method: 'cash', amount: 5_000,
      items: [{ type: 'contribution', id: ids[4] }] }, c.fin), 'invalid', /advance/)
    const po2: any = await c.db.call('fin_payout_create', { personId: cosmasP, accountId: c.mpesa, method: 'cash', items: [{ type: 'contribution', id: ids[4] }] }, c.fin)
    await c.db.call('fin_payout_decide', { id: po2.id, decision: 'approve' }, c.admin)
    await c.db.call('fin_payout_pay', { id: po2.id, confirmed: true }, c.fin)
    assert.equal(await bal(c, 'pay_owed'), 0)

    // A paid work record cannot be cancelled; voiding the payout makes it owed again
    await rejects(c.db.call('fin_contribution_cancel', { id: ids[4], reason: 'mistake', _elevated: true }, c.admin), 'invalid', /payout/)
    await c.db.call('fin_payout_void', { id: po2.id, reason: 'the cash was never handed over' }, c.admin)
    assert.equal(await bal(c, 'pay_owed'), 3_000)
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('a new default rate never changes work already recorded; agreed pay changes need a reason', async () => {
  const c = await setup()
  try {
    const p = await person(c, c.editor)
    const wt = await workType(c, 'video_editing')
    await c.db.call('fin_rate_card_add', { workTypeId: wt, method: 'per_video', rate: 3_000, currency: 'KES', effectiveFrom: '2026-01-01' }, c.admin)
    const w: any = await c.db.call('fin_contribution_save', { _elevated: true, personId: p, workTypeId: wt, description: 'Two reels', quantity: 2,
      assignedOn: '2026-11-01', agree: true }, c.admin)
    assert.equal(w.estimated_amount, 6_000)
    await c.db.call('fin_rate_card_add', { workTypeId: wt, method: 'per_video', rate: 4_000, currency: 'KES', effectiveFrom: '2026-12-01' }, c.admin)
    const still: any = await c.db.call('fin_contribution_get', { id: w.id }, c.admin)
    assert.equal(still.estimatedAmount, 6_000)
    const cards: any[] = (await c.pg.query<any>(`SELECT effective_from::text f, effective_to::text t, rate FROM fin_rate_cards WHERE work_type_id = $1 ORDER BY effective_from`, [wt])).rows
    assert.deepEqual(cards.map(x => [x.f, x.t, Number(x.rate)]), [['2026-01-01', '2026-11-30', 3_000], ['2026-12-01', null, 4_000]])
    await rejects(c.db.call('fin_rate_card_add', { workTypeId: wt, method: 'per_video', rate: 1, currency: 'KES', effectiveFrom: '2026-06-01' }, c.admin), 'invalid', /later date/)

    await rejects(c.db.call('fin_contribution_save', { id: w.id, quantity: 3 }, c.editor), 'invalid', /why/)
    const changed: any = await c.db.call('fin_contribution_save', { id: w.id, quantity: 3, reason: 'client added a third reel', submit: true }, c.editor)
    assert.equal(changed.estimated_amount, 9_000)
    // An approver may approve a different amount, with a reason
    await rejects(c.db.call('fin_contribution_decide', { id: w.id, decision: 'approve', approvedAmount: 8_000 }, c.fin), 'invalid', /why/)
    await c.db.call('fin_contribution_decide', { id: w.id, decision: 'approve', approvedAmount: 8_000, reason: 'third reel was short' }, c.fin)
    assert.equal(await bal(c, 'pay_owed'), 8_000)
    const hist: any = await c.db.call('fin_contribution_get', { id: w.id }, c.admin)
    assert.ok(hist.history.some((h: any) => h.action === 'contribution_adjust' && h.reason === 'client added a third reel'))
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('above the second-approval amount, pay for work needs two different approvers; sent-back work starts over', async () => {
  const c = await setup()
  try {
    await c.db.call('fin_settings_update', { secondApprovalOver: 20_000 }, c.admin)
    const p = await person(c, c.editor)
    const w: any = await c.db.call('fin_contribution_save', { _elevated: true, personId: p, workTypeId: await workType(c, 'tour_creation'),
      description: 'Hotel tour build', method: 'fixed', rate: 30_000, currency: 'KES', submit: true }, c.admin)
    const one: any = await c.db.call('fin_contribution_decide', { id: w.id, decision: 'approve' }, c.fin)
    assert.deepEqual([one.status, one.approvals, one.needed], ['submitted', 1, 2])
    await rejects(c.db.call('fin_contribution_decide', { id: w.id, decision: 'approve' }, c.fin), 'invalid', /already/)
    await c.db.call('fin_contribution_decide', { id: w.id, decision: 'reject', reason: 'split it by floor' }, c.admin)
    await c.db.call('fin_contribution_step', { id: w.id, action: 'submit' }, c.editor)
    const r: any = await c.db.call('fin_contribution_decide', { id: w.id, decision: 'approve' }, c.fin)
    assert.equal(r.status, 'submitted', 'the earlier approval belonged to the earlier round')
    const done: any = await c.db.call('fin_contribution_decide', { id: w.id, decision: 'approve' }, c.admin)
    assert.equal(done.status, 'approved')
  } finally { await c.pg.close() }
})

test('advances: paid ahead, set against approved work later, the rest paid normally', async () => {
  const c = await setup()
  try {
    const p = await person(c, c.editor)
    await rejects(c.db.call('fin_payout_create', { personId: p, accountId: c.mpesa, method: 'mpesa', amount: 5_000 }, c.fin), 'invalid', /advance/)
    const adv: any = await c.db.call('fin_payout_create', { personId: p, accountId: c.mpesa, method: 'mpesa', amount: 5_000, advance: true }, c.fin)
    assert.equal(adv.advance_amount, 5_000)
    await c.db.call('fin_payout_decide', { id: adv.id, decision: 'approve' }, c.admin)
    await c.db.call('fin_payout_pay', { id: adv.id, confirmed: true, reference: 'SKC1' }, c.fin)
    assert.equal(await bal(c, 'advances'), 5_000)

    const w = await approvedWork(c, p, await workType(c, 'content'), 8_000)
    await rejects(c.db.call('fin_advance_apply', { personId: p, items: [{ type: 'contribution', id: w, amount: 6_000 }] }, c.fin), 'invalid', /advance left/)
    await c.db.call('fin_advance_apply', { personId: p, items: [{ type: 'contribution', id: w, amount: 5_000 }] }, c.fin)
    assert.equal(await bal(c, 'advances'), 0)
    assert.equal(await bal(c, 'pay_owed'), 3_000)
    await rejects(c.db.call('fin_payout_void', { id: adv.id, reason: 'never paid' }, c.admin), 'invalid', /set against work/)

    const rest: any = await c.db.call('fin_payout_create', { personId: p, accountId: c.mpesa, method: 'mpesa', items: [{ type: 'contribution', id: w }] }, c.fin)
    assert.equal(rest.amount, 3_000)
    const st: any = await c.db.call('fin_person_statement', { id: p }, c.admin)
    assert.equal(st.contributions[0].payStatus, 'part_paid')
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('a claim for money someone spent is paid back on the same payout as their pay, once', async () => {
  const c = await setup()
  try {
    const p = await person(c, c.editor)
    const e: any = await c.db.call('fin_expense_save', { title: 'Fuel to site', categoryId: await accountByCode(c.pg, '5010'), amount: 2_000, currency: 'KES',
      incurredOn: '2026-11-10', funding: 'personal', paidByUser: c.editor, submit: true }, c.editor)
    await c.db.call('fin_expense_decide', { id: e.id, decision: 'approve' }, c.fin)
    const w = await approvedWork(c, p, await workType(c, 'capture'), 6_000)
    const items: any[] = await c.db.call('fin_payable_items', { personId: p }, c.admin) as any
    assert.deepEqual(items.map(i => i.type).sort(), ['contribution', 'expense'])

    const po: any = await c.db.call('fin_payout_create', { personId: p, accountId: c.mpesa, method: 'mpesa',
      items: [{ type: 'expense', id: e.id }, { type: 'contribution', id: w }] }, c.fin)
    assert.equal(po.amount, 8_000)
    // While it is on a payout it cannot be paid back another way or voided
    await rejects(c.db.call('fin_expense_settle', { id: e.id, accountId: c.mpesa }, c.fin), 'invalid', /payout/)
    await rejects(c.db.call('fin_expense_void', { id: e.id, reason: 'dup', _elevated: true }, c.admin), 'invalid', /payout/)
    await c.db.call('fin_payout_decide', { id: po.id, decision: 'approve' }, c.admin)
    await c.db.call('fin_payout_pay', { id: po.id, confirmed: true, reference: 'SKD1' }, c.fin)

    assert.equal(await bal(c, 'owed_people'), 0)
    assert.equal(await bal(c, 'pay_owed'), 0)
    assert.equal(await bal(c, 'team_pay_direct'), 6_000)
    assert.equal(Number((await c.pg.query<any>(`SELECT fin_balance(id) b FROM fin_accounts WHERE code = '5010'`)).rows[0].b), 2_000, 'the fuel is counted once')
    const ex: any = await c.db.call('fin_expense_get', { id: e.id }, c.admin)
    assert.equal(ex.settled, true)

    await c.db.call('fin_payout_void', { id: po.id, reason: 'M-Pesa reversed the payment' }, c.admin)
    const ex2: any = await c.db.call('fin_expense_get', { id: e.id }, c.admin)
    assert.equal(ex2.settled, false)
    assert.equal(await bal(c, 'owed_people'), 2_000)
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('people: one profile per login, names kept unique for people without a login', async () => {
  const c = await setup()
  try {
    await person(c, c.editor)
    await rejects(c.db.call('fin_person_save', { userId: c.editor }, c.admin), 'invalid', /already/)
    await c.db.call('fin_person_save', { name: 'Brian Otieno', kind: 'freelancer', payMethod: 'mpesa' }, c.admin)
    await rejects(c.db.call('fin_person_save', { name: 'brian otieno' }, c.admin), 'invalid', /name/)
    // Logging your own work makes your profile on first use
    const w: any = await c.db.call('fin_contribution_save', { workTypeId: await workType(c, 'other'), description: 'Drone permit run', rate: 1_000, currency: 'KES' }, c.sales)
    const pp = (await c.pg.query<any>(`SELECT name FROM fin_people WHERE id = $1`, [w.person_id])).rows[0]
    assert.equal(pp.name, 'Peter')
    const list: any[] = await c.db.call('fin_people_list', {}, c.admin) as any
    assert.equal(list.length, 3)
  } finally { await c.pg.close() }
})
