// Finance ledger: the SQL functions in migration-finance-001/002, run on a real
// Postgres (PGlite) with the quote-engine schema underneath.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { PGlite } from '@electric-sql/pglite'
import { freshDb } from '../finance/testDb.js'
import { pgFinDb, FinError, type FinDb } from '../finance/db.js'
import { addInvoice, addJob, addPayment, addStaff, accountByCode, systemAccount } from '../finance/testFixtures.js'

interface Ctx { pg: PGlite; db: FinDb; admin: string; fin: string; sales: string }

async function setup(): Promise<Ctx> {
  const pg = await freshDb()
  const admin = await addStaff(pg, 'admin', 'Cosmas')
  const fin = await addStaff(pg, 'finance', 'Cecilia')
  const sales = await addStaff(pg, 'sales', 'Peter')
  return { pg, db: pgFinDb(pg), admin, fin, sales }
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
const balCode = async (c: Ctx, code: string) => Number((await c.pg.query<any>(`SELECT fin_balance(id) AS b FROM fin_accounts WHERE code = $1`, [code])).rows[0].b)
const trialBalanced = async (c: Ctx) => {
  const tb: any = await c.db.call('fin_trial_balance', {}, c.admin)
  assert.equal(Number(tb.debit), Number(tb.credit), 'trial balance debits equal credits')
  return tb
}

async function moneyAccount(c: Ctx, name: string, currency = 'KES', moneyKind = 'mpesa', opening?: number, openingDate = '2026-10-01') {
  const a: any = await c.db.call('fin_account_save', { kind: 'money', name, currency, moneyKind, ...(opening ? { openingBalance: opening, openingDate } : {}) }, c.admin)
  return a.id as string
}

test('posting: balanced entries only, never edited, never twice', async () => {
  const c = await setup()
  try {
    const cash = await moneyAccount(c, 'Cash box', 'KES', 'cash')
    const equity = await systemAccount(c.pg, 'owner_capital')
    const entry = (amount: number, credit = amount, key?: string) => ({
      date: '2026-11-03', kind: 'money_in', memo: 'Founder puts money in', idempotencyKey: key,
      lines: [{ accountId: cash, side: 'debit', amount }, { accountId: equity, side: 'credit', amount: credit }],
    })
    const first: any = await c.db.call('fin_post', entry(10_000, 10_000, 'k1'), c.admin)
    const again: any = await c.db.call('fin_post', entry(10_000, 10_000, 'k1'), c.admin)
    assert.equal(again.id, first.id)
    assert.equal(again.duplicate, true)
    assert.equal(await bal(c, 'owner_capital'), 10_000, 'the duplicate posted nothing')

    await rejects(c.db.call('fin_post', entry(10_000, 9_000), c.admin), 'unbalanced')
    await rejects(c.db.call('fin_post', { ...entry(10_000), lines: [{ accountId: cash, side: 'debit', amount: 10.5 }, { accountId: equity, side: 'credit', amount: 10.5 }] }, c.admin), 'invalid', /whole number/)
    await rejects(c.db.call('fin_post', { ...entry(1), date: '2099-01-01' }, c.admin), 'invalid', /future/)
    const group = await systemAccount(c.pg, 'g_money')
    await rejects(c.db.call('fin_post', { ...entry(1), lines: [{ accountId: group, side: 'debit', amount: 1 }, { accountId: equity, side: 'credit', amount: 1 }] }, c.admin), 'invalid', /heading/)

    await assert.rejects(c.pg.query(`UPDATE fin_journal_lines SET debit = debit + 1`), /fin:immutable/)
    await assert.rejects(c.pg.query(`DELETE FROM fin_journal WHERE id = $1`, [first.id]), /fin:immutable/)
    await assert.rejects(c.pg.query(`UPDATE fin_audit_log SET action = 'x'`), /fin:immutable/)
    // Writing lines by hand that do not balance fails when the transaction commits
    await assert.rejects(c.pg.transaction(async tx => {
      const j = (await tx.query<any>(`INSERT INTO fin_journal (entry_date, kind, memo) VALUES ('2026-11-04', 'adjustment', 'x') RETURNING id`)).rows[0]
      await tx.query(`INSERT INTO fin_journal_lines (journal_id, line_no, side, account_id, debit, amount, currency, fx_rate) VALUES ($1, 1, 'D', $2, 5, 5, 'KES', 1)`, [j.id, cash])
    }), /fin:unbalanced/)

    const rev: any = await c.db.call('fin_reverse', { entryId: first.id, reason: 'Recorded on the wrong account' }, c.admin)
    assert.equal(await bal(c, 'owner_capital'), 0)
    await rejects(c.db.call('fin_reverse', { entryId: first.id, reason: 'again' }, c.admin), 'already_reversed')
    await rejects(c.db.call('fin_reverse', { entryId: rev.id, reason: 'undo the undo' }, c.admin), 'invalid', /cannot be reversed/)
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('Scenario F: a correction after a month is locked goes into an open month', async () => {
  const c = await setup()
  try {
    const cash = await moneyAccount(c, 'M-Pesa till', 'KES', 'mpesa', 20_000, '2026-10-01')
    const income = await systemAccount(c.pg, 'revenue_other')
    const wrong: any = await c.db.call('fin_money_move', { direction: 'in', accountId: cash, counterAccountId: income, amount: 7_000,
      date: '2026-10-15', memo: 'Training session' }, c.admin)

    await rejects(c.db.call('fin_period_set', { month: '2026-10-01', action: 'reopen', reason: 'short' }, c.admin), 'invalid', /why/)
    await c.db.call('fin_period_set', { month: '2026-10-01', action: 'lock' }, c.admin)
    await rejects(c.db.call('fin_money_move', { direction: 'in', accountId: cash, counterAccountId: income, amount: 1, date: '2026-10-20', memo: 'Late one' }, c.admin), 'period_locked')
    await rejects(c.db.call('fin_reverse', { entryId: wrong.id, reason: 'Wrong amount', date: '2026-10-31' }, c.admin), 'period_locked')

    // October stays as it was; the correction is dated today
    const rev: any = await c.db.call('fin_reverse', { entryId: wrong.id, reason: 'Wrong amount: it was 6,000' }, c.admin)
    const revDate = (await c.pg.query<any>(`SELECT entry_date::text AS d FROM fin_journal WHERE id = $1`, [rev.id])).rows[0].d
    assert.ok(revDate >= '2026-11-01')
    const oct = (await c.pg.query<any>(`SELECT sum(credit - debit) AS v FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id
                                        WHERE l.account_id = $1 AND j.entry_date <= '2026-10-31'`, [income])).rows[0].v
    assert.equal(Number(oct), 7_000, 'October income is unchanged after the lock')
    await c.db.call('fin_money_move', { direction: 'in', accountId: cash, counterAccountId: income, amount: 6_000, memo: 'Training session (corrected)' }, c.admin)
    assert.equal(await balCode(c, '4900'), 6_000)

    await c.db.call('fin_period_set', { month: '2026-10-01', action: 'reopen', reason: 'Accountant asked for a fix to October' }, c.admin)
    const events = (await c.pg.query<any>(`SELECT action, reason FROM fin_period_events ORDER BY id`)).rows
    assert.deepEqual(events.map((e: any) => e.action), ['lock', 'reopen'])
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('Scenario A (part 1): deposit, invoice and balance from the quote engine reconcile', async () => {
  const c = await setup()
  try {
    const mpesa = await moneyAccount(c, 'M-Pesa paybill')
    await c.db.call('fin_settings_update', { channelAccounts: { mpesa } }, c.admin)
    const job = await addJob(c.pg, { price: 100_000, vat: 13_793, deposit: 50_000, client: 'Lakeview Hotel', location: 'Naivasha', source: 'instagram', ref: 'J-0042' })
    await addPayment(c.pg, { quoteId: job.quoteId, jobId: job.jobId, kind: 'deposit', amount: 50_000, paidAt: '2026-10-05T09:00:00Z' })
    await addPayment(c.pg, { quoteId: job.quoteId, jobId: job.jobId, kind: 'deposit', amount: 50_000, paidAt: '2026-10-05T09:00:00Z', live: false }) // test mode
    await addPayment(c.pg, { quoteId: job.quoteId, jobId: job.jobId, kind: 'balance', amount: 50_000, paidAt: '2026-10-06T09:00:00Z', status: 'failed' })

    let s: any = await c.db.call('fin_sync', {}, null)
    assert.equal(s.projects, 1)
    assert.equal(s.receipts, 1, 'only the live, successful payment is money')
    assert.equal(await bal(c, 'deposits_held'), 50_000, 'a deposit with no invoice is client money held')
    assert.equal(await bal(c, 'revenue_production'), 0)

    const inv = await addInvoice(c.pg, { jobId: job.jobId, amount: 100_000, issuedAt: '2026-10-06T10:00:00Z', due: '2026-10-20' })
    s = await c.db.call('fin_sync', {}, null)
    assert.equal(s.invoices, 1)
    assert.equal(s.matched, 1, 'the deposit is matched to the invoice')
    assert.equal(await bal(c, 'revenue_production'), 86_207)
    assert.equal(await bal(c, 'vat_payable'), 13_793)
    assert.equal(await bal(c, 'receivables'), 50_000)
    assert.equal(await bal(c, 'deposits_held'), 0)

    await addPayment(c.pg, { quoteId: job.quoteId, jobId: job.jobId, kind: 'balance', amount: 50_000, provider: 'manual', channel: 'mpesa', paidAt: '2026-11-02T08:00:00Z' })
    s = await c.db.call('fin_sync', {}, null)
    assert.equal(s.receipts, 1)
    assert.equal(await bal(c, 'receivables'), 0)
    assert.equal(Number((await c.pg.query<any>(`SELECT fin_balance($1) AS b`, [mpesa])).rows[0].b), 50_000, 'balance landed on the mapped M-Pesa account')
    assert.equal(await bal(c, 'paystack'), 50_000)

    s = await c.db.call('fin_sync', {}, null)
    assert.deepEqual([s.projects, s.receipts, s.invoices, s.matched], [0, 0, 0, 0], 'running again changes nothing')

    const r: any = await c.db.call('fin_receivables', {}, c.admin)
    const row = r.invoices.find((i: any) => i.documentId === inv)
    assert.equal(row.outstanding, 0)
    assert.equal(row.status, 'paid')

    // A capture cost on the project
    const transport = await accountByCode(c.pg, '5010')
    const project = (await c.pg.query<any>(`SELECT id FROM fin_projects WHERE job_id = $1`, [job.jobId])).rows[0].id
    const e: any = await c.db.call('fin_expense_save', { title: 'Matatu and boda to Naivasha', categoryId: transport, amount: 3_000, currency: 'KES',
      incurredOn: '2026-10-07', funding: 'account', accountId: mpesa, projectId: project, submit: true }, c.sales)
    await c.db.call('fin_expense_decide', { id: e.id, decision: 'approve' }, c.fin)

    const p: any = await c.db.call('fin_project_get', { id: project }, c.admin)
    assert.equal(p.figures.revenue, 86_207)
    assert.equal(p.figures.directCosts, 3_000)
    assert.equal(p.figures.collected, 100_000)
    assert.equal(p.figures.receivable, 0)
    assert.equal(p.clientName, 'Lakeview Hotel')
    assert.deepEqual(p.openItems, {})

    const o: any = await c.db.call('fin_overview', { from: '2026-10-01', to: '2026-11-30' }, c.admin)
    assert.equal(o.revenue, 86_207)
    assert.equal(o.directCosts, 3_000)
    assert.equal(o.grossProfit, 83_207)
    assert.equal(o.cash, 97_000)
    assert.equal(o.collected, 100_000)
    assert.equal(o.available, 97_000 - 13_793, 'VAT owed is not free to spend')
    assert.equal(o.revenueBySource[0].source, 'instagram')
    await trialBalanced(c)

    await c.db.call('fin_project_close', { projectId: project }, c.fin)
    await rejects(c.db.call('fin_expense_save', { title: 'Late cost', categoryId: transport, amount: 100, currency: 'KES', incurredOn: '2026-11-03',
      funding: 'account', accountId: mpesa, projectId: project }, c.sales), 'invalid', /closed/)
  } finally { await c.pg.close() }
})

test('Scenario C: a founder pays a cost personally and is paid back once', async () => {
  const c = await setup()
  try {
    const mpesa = await moneyAccount(c, 'M-Pesa paybill', 'KES', 'mpesa', 50_000)
    const transport = await accountByCode(c.pg, '5010')
    const project: any = await c.db.call('fin_project_save', { name: 'Westlands office survey', clientName: 'Acme Ltd' }, c.admin)
    const e: any = await c.db.call('fin_expense_save', { title: 'Uber to three site visits', categoryId: transport, amount: 5_000, currency: 'KES',
      incurredOn: '2026-11-10', funding: 'personal', paidByUser: c.sales, projectId: project.id, submit: true }, c.sales)

    // Without approval rights a claim is always for yourself, whatever name is sent
    const forOther: any = await c.db.call('fin_expense_save', { title: 'Lunch', categoryId: transport, amount: 900, currency: 'KES',
      incurredOn: '2026-11-10', funding: 'personal', paidByUser: c.fin, paidByName: 'Someone else' }, c.sales)
    assert.equal(forOther.paid_by_user, c.sales)
    assert.equal(forOther.paid_by_name, null)

    await rejects(c.db.call('fin_expense_decide', { id: e.id, decision: 'approve' }, c.sales), 'self_approval')
    await rejects(c.db.call('fin_expense_settle', { id: e.id, accountId: mpesa }, c.fin), 'invalid', /approved/)
    const d: any = await c.db.call('fin_expense_decide', { id: e.id, decision: 'approve' }, c.fin)
    assert.equal(d.status, 'approved')
    assert.equal(await bal(c, 'owed_people'), 5_000)
    assert.equal(await balCode(c, '5010'), 5_000)

    await c.db.call('fin_expense_settle', { id: e.id, accountId: mpesa, date: '2026-11-15', reference: 'SKF12ABC9' }, c.fin)
    assert.equal(await bal(c, 'owed_people'), 0)
    assert.equal(await balCode(c, '5010'), 5_000, 'the cost is counted once')
    assert.equal(Number((await c.pg.query<any>(`SELECT fin_balance($1) AS b`, [mpesa])).rows[0].b), 45_000)
    await rejects(c.db.call('fin_expense_settle', { id: e.id, accountId: mpesa }, c.fin), 'invalid')

    // Voiding it reverses both the cost and the payment back
    await c.db.call('fin_expense_void', { id: e.id, reason: 'Client is paying transport', _elevated: true }, c.fin)
    assert.equal(await balCode(c, '5010'), 0)
    assert.equal(Number((await c.pg.query<any>(`SELECT fin_balance($1) AS b`, [mpesa])).rows[0].b), 50_000)
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('Scenario E: TZS and USD with historical rates kept', async () => {
  const c = await setup()
  try {
    const kes = await moneyAccount(c, 'Equity Bank', 'KES', 'bank', 100_000)
    const tzs = await moneyAccount(c, 'Dar petty cash', 'TZS', 'petty_cash')
    const transport = await accountByCode(c.pg, '5010')
    const hosting = await accountByCode(c.pg, '6110')

    // No rate yet: refused with a clear reason
    await rejects(c.db.call('fin_account_opening', { accountId: tzs, amount: 500_000, date: '2026-11-01' }, c.admin), 'no_rate', /TZS/)
    await c.db.call('fin_rate_add', { currency: 'TZS', date: '2026-11-01', rate: '0.0485', source: 'CBK' }, c.fin)
    await c.db.call('fin_rate_add', { currency: 'USD', date: '2026-11-01', rate: '129.50', source: 'CBK' }, c.fin)
    await c.db.call('fin_account_opening', { accountId: tzs, amount: 500_000, date: '2026-11-01' }, c.admin)
    assert.equal(Number((await c.pg.query<any>(`SELECT fin_native_balance($1) AS b, fin_balance($1) AS r`, [tzs])).rows[0].b), 500_000)

    const project: any = await c.db.call('fin_project_save', { name: 'Zanzibar resort tour', currency: 'TZS' }, c.admin)
    const t: any = await c.db.call('fin_expense_save', { title: 'Ferry and taxis', categoryId: transport, amount: 200_000, currency: 'TZS',
      incurredOn: '2026-11-05', funding: 'account', accountId: tzs, projectId: project.id, submit: true }, c.sales)
    await c.db.call('fin_expense_decide', { id: t.id, decision: 'approve' }, c.fin)
    assert.equal(await balCode(c, '5010'), 9_700, '200,000 TZS at 0.0485')
    assert.equal(Number((await c.pg.query<any>(`SELECT fin_native_balance($1) AS b`, [tzs])).rows[0].b), 300_000)

    // A USD 20.00 hosting bill, paid later from a KES account at a new rate
    const bill: any = await c.db.call('fin_expense_save', { title: 'Server hosting, November', categoryId: hosting, vendor: 'Railway', amount: 2_000,
      currency: 'USD', incurredOn: '2026-11-03', funding: 'bill', submit: true }, c.admin)
    await c.db.call('fin_expense_decide', { id: bill.id, decision: 'approve' }, c.fin)
    assert.equal(await balCode(c, '6110'), 2_590)
    assert.equal(await bal(c, 'payables'), 2_590)
    await c.db.call('fin_rate_add', { currency: 'USD', date: '2026-11-10', rate: '135', source: 'CBK' }, c.fin)
    await rejects(c.db.call('fin_expense_settle', { id: bill.id, accountId: kes, date: '2026-11-12' }, c.fin), 'invalid', /paidAmount/)
    await c.db.call('fin_expense_settle', { id: bill.id, accountId: kes, date: '2026-11-12', paidAmount: 2_700 }, c.fin)
    assert.equal(await bal(c, 'payables'), 0)
    assert.equal(await balCode(c, '6110'), 2_590, 'the cost keeps the rate of the day it was incurred')
    assert.equal(await bal(c, 'fx_difference'), 110, 'the extra 110 KES is an exchange loss')

    // The rate stored on the original line is the one used then, whatever was added later
    const line = (await c.pg.query<any>(`SELECT l.fx_rate::text AS r, l.fx_source AS s FROM fin_journal_lines l JOIN fin_journal j ON j.id = l.journal_id
                                         WHERE j.source_id = $1 AND j.kind = 'expense' AND l.side = 'D'`, [bill.id])).rows[0]
    assert.equal(Number(line.r), 129.5)
    await assert.rejects(c.pg.query(`UPDATE fin_fx_rates SET rate = 1`), /fin:immutable/)
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('transfers move money without making income or cost', async () => {
  const c = await setup()
  try {
    const mpesa = await moneyAccount(c, 'M-Pesa paybill', 'KES', 'mpesa', 30_000)
    const bank = await moneyAccount(c, 'Equity Bank', 'KES', 'bank')
    await c.db.call('fin_transfer', { fromId: mpesa, toId: bank, amount: 20_000, fee: 55, date: '2026-11-20', reference: 'SKL0001' }, c.fin)
    const o: any = await c.db.call('fin_overview', { from: '2026-11-01', to: '2026-11-30' }, c.admin)
    assert.equal(o.revenue, 0)
    assert.equal(o.operatingCosts, 55, 'only the fee is a cost')
    assert.equal(o.cash, 29_945)
    await rejects(c.db.call('fin_transfer', { fromId: mpesa, toId: mpesa, amount: 1 }, c.fin), 'invalid')
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('receivables: partial payments, one payment for two invoices, overpayment, refund and credit note', async () => {
  const c = await setup()
  try {
    const mpesa = await moneyAccount(c, 'M-Pesa paybill')
    const inv1 = await addInvoice(c.pg, { amount: 20_000, issuedAt: '2026-11-01T08:00:00Z', due: '2026-11-15', client: { organisation: 'Sarit Centre' } })
    const inv2 = await addInvoice(c.pg, { amount: 10_000, issuedAt: '2026-11-02T08:00:00Z', due: '2026-11-16', client: { organisation: 'Sarit Centre' }, subtotal: 8_621, vatAmount: 1_379 })
    await c.db.call('fin_sync', {}, null)
    assert.equal(await bal(c, 'receivables'), 30_000)
    assert.equal(await bal(c, 'revenue_other'), 28_621)
    assert.equal(await bal(c, 'vat_payable'), 1_379)

    // Two instalments on the first invoice
    const r1: any = await c.db.call('fin_receipt_record', { date: '2026-11-03', amount: 8_000, accountId: mpesa, method: 'mpesa', reference: 'SKA111', documentId: inv1 }, c.fin)
    assert.equal(Number((await c.pg.query<any>(`SELECT fin_invoice_outstanding($1) AS o`, [inv1])).rows[0].o), 12_000)
    await rejects(c.db.call('fin_receipt_record', { date: '2026-11-03', amount: 8_000, accountId: mpesa, method: 'mpesa', reference: 'ska111' }, c.fin), 'duplicate_reference')

    // One payment covers the rest of the first and all of the second, with 3,000 too much
    const r2: any = await c.db.call('fin_receipt_record', { date: '2026-11-05', amount: 25_000, accountId: mpesa, method: 'mpesa', reference: 'SKA222' }, c.fin)
    await c.db.call('fin_allocate', { receiptId: r2.id, documentId: inv1, amount: 12_000 }, c.fin)
    await rejects(c.db.call('fin_allocate', { receiptId: r2.id, documentId: inv2, amount: 13_000 }, c.fin), 'invalid', /still due/)
    await c.db.call('fin_allocate', { receiptId: r2.id, documentId: inv2, amount: 10_000 }, c.fin)
    assert.equal(await bal(c, 'receivables'), 0)
    assert.equal(await bal(c, 'deposits_held'), 3_000, 'the overpayment is held for the client')

    await rejects(c.db.call('fin_refund', { receiptId: r2.id, amount: 3_001, reason: 'Overpaid' }, c.fin), 'invalid')
    await c.db.call('fin_refund', { receiptId: r2.id, amount: 3_000, reason: 'Overpaid by mistake', reference: 'SKR999', date: '2026-11-06' }, c.fin)
    assert.equal(await bal(c, 'deposits_held'), 0)
    assert.equal(Number((await c.pg.query<any>(`SELECT fin_balance($1) AS b`, [mpesa])).rows[0].b), 30_000)
    assert.equal(await bal(c, 'revenue_other'), 28_621, 'a refund of extra money is not lost revenue')

    // A discount after the fact: undo the match, credit note, refund
    const alloc = (await c.pg.query<any>(`SELECT id FROM fin_allocations WHERE document_id = $1`, [inv2])).rows[0].id
    await c.db.call('fin_unallocate', { allocationId: alloc, reason: 'Agreed 2,000 discount' }, c.fin)
    await c.db.call('fin_credit_note', { documentId: inv2, amount: 2_000, reason: 'Agreed discount for late delivery', date: '2026-11-07' }, c.fin)
    assert.equal(Number((await c.pg.query<any>(`SELECT fin_invoice_outstanding($1) AS o`, [inv2])).rows[0].o), 8_000)
    assert.equal(await bal(c, 'vat_payable'), 1_379 - 276)
    await c.db.call('fin_allocate', { receiptId: r2.id, documentId: inv2, amount: 8_000 }, c.fin)
    assert.equal(await bal(c, 'deposits_held'), 2_000)
    await rejects(c.db.call('fin_receipt_void', { receiptId: r1.id, reason: 'mistake' }, c.fin), 'invalid', /match/)

    const rv: any = await c.db.call('fin_receivables', { status: 'all' }, c.admin)
    assert.equal(rv.invoices.length, 2)
    assert.ok(rv.invoices.every((i: any) => i.outstanding === 0))
    assert.equal(rv.receipts.find((x: any) => x.id === r2.id).unallocated, 2_000)
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('an invoice voided in Documents is reversed and its money goes back to held', async () => {
  const c = await setup()
  try {
    const mpesa = await moneyAccount(c, 'M-Pesa paybill')
    const inv = await addInvoice(c.pg, { amount: 15_000, issuedAt: '2026-11-01T08:00:00Z', client: { name: 'Jane' } })
    await c.db.call('fin_sync', {}, null)
    await c.db.call('fin_receipt_record', { date: '2026-11-02', amount: 15_000, accountId: mpesa, method: 'mpesa', documentId: inv }, c.fin)
    await c.pg.query(`UPDATE qe_documents SET status = 'void', void_reason = 'wrong client' WHERE id = $1`, [inv])
    const s: any = await c.db.call('fin_sync', {}, null)
    assert.equal(s.voided, 1)
    assert.equal(await bal(c, 'receivables'), 0)
    assert.equal(await bal(c, 'revenue_other'), 0)
    assert.equal(await bal(c, 'deposits_held'), 15_000)
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('expenses: splits add up, approvals follow the limits, edits need new approvals', async () => {
  const c = await setup()
  try {
    const mpesa = await moneyAccount(c, 'M-Pesa paybill', 'KES', 'mpesa', 200_000)
    const transport = await accountByCode(c.pg, '5010')
    const ads = await accountByCode(c.pg, '6210')
    const ps = []
    for (const name of ['Hotel A', 'Hotel B', 'Hotel C']) ps.push(((await c.db.call('fin_project_save', { name }, c.admin)) as any).id)

    await rejects(c.db.call('fin_expense_save', { title: 'Van hire', categoryId: transport, amount: 9_000, currency: 'KES', incurredOn: '2026-11-10',
      funding: 'account', accountId: mpesa, allocations: [{ projectId: ps[0], amount: 3_000 }, { projectId: ps[1], amount: 3_000 }] }, c.sales), 'invalid', /adds up/)
    const e: any = await c.db.call('fin_expense_save', { title: 'Van hire for three site visits', categoryId: transport, amount: 9_000, currency: 'KES',
      incurredOn: '2026-11-10', funding: 'account', accountId: mpesa, submit: true,
      allocations: ps.map(projectId => ({ projectId, amount: 3_000 })) }, c.sales)
    await c.db.call('fin_expense_decide', { id: e.id, decision: 'approve' }, c.fin)
    for (const id of ps) {
      const p: any = await c.db.call('fin_project_get', { id }, c.admin)
      assert.equal(p.figures.directCosts, 3_000)
    }
    assert.equal(await balCode(c, '5010'), 9_000, 'split, not counted three times')
    await rejects(c.db.call('fin_expense_save', { id: e.id, title: 'x', categoryId: transport, amount: 1, currency: 'KES', incurredOn: '2026-11-10',
      funding: 'account', accountId: mpesa }, c.sales), 'invalid', /cannot be changed/)

    // Over 50,000 needs two different approvers
    await c.db.call('fin_settings_update', { secondApprovalOver: 50_000, reason: 'Two people for big spends' }, c.admin)
    const big: any = await c.db.call('fin_expense_save', { title: 'Meta ads, December', categoryId: ads, amount: 60_000, currency: 'KES',
      incurredOn: '2026-11-12', funding: 'account', accountId: mpesa, submit: true }, c.sales)
    let d: any = await c.db.call('fin_expense_decide', { id: big.id, decision: 'approve' }, c.fin)
    assert.deepEqual([d.status, d.approvals, d.needed], ['submitted', 1, 2])
    await rejects(c.db.call('fin_expense_decide', { id: big.id, decision: 'approve' }, c.fin), 'invalid', /already/)
    assert.equal(await balCode(c, '6210'), 0, 'nothing posted on one approval')
    d = await c.db.call('fin_expense_decide', { id: big.id, decision: 'approve' }, c.admin)
    assert.equal(d.status, 'approved')
    assert.equal(await balCode(c, '6210'), 60_000)

    // A rejected claim edited and sent again starts a new round
    const claim: any = await c.db.call('fin_expense_save', { title: 'Lunch with client', categoryId: await accountByCode(c.pg, '5030'), amount: 2_500,
      currency: 'KES', incurredOn: '2026-11-13', funding: 'personal', paidByName: 'Peter', submit: true }, c.sales)
    await rejects(c.db.call('fin_expense_decide', { id: claim.id, decision: 'reject' }, c.fin), 'invalid', /reason/)
    await c.db.call('fin_expense_decide', { id: claim.id, decision: 'reject', reason: 'Attach the receipt' }, c.fin)
    const resent: any = await c.db.call('fin_expense_save', { id: claim.id, title: 'Lunch with client (receipt attached)', categoryId: await accountByCode(c.pg, '5030'),
      amount: 2_500, currency: 'KES', incurredOn: '2026-11-13', funding: 'personal', paidByName: 'Peter', submit: true }, c.sales)
    assert.equal(resent.round, 2)
    d = await c.db.call('fin_expense_decide', { id: claim.id, decision: 'approve' }, c.fin)
    assert.equal(d.status, 'approved')
    await trialBalanced(c)
  } finally { await c.pg.close() }
})

test('hand-made entries cannot touch accounts other records keep', async () => {
  const c = await setup()
  try {
    const ar = await systemAccount(c.pg, 'receivables')
    const other = await systemAccount(c.pg, 'revenue_other')
    await rejects(c.db.call('fin_journal_manual', { date: '2026-11-01', memo: 'x', reason: 'Tidying up the books',
      lines: [{ accountId: ar, side: 'debit', amount: 5 }, { accountId: other, side: 'credit', amount: 5 }] }, c.admin), 'invalid', /own forms/)
    await rejects(c.db.call('fin_journal_manual', { date: '2026-11-01', memo: 'x', reason: 'short',
      lines: [{ accountId: other, side: 'debit', amount: 5 }, { accountId: other, side: 'credit', amount: 5 }] }, c.admin), 'invalid', /reason/)
  } finally { await c.pg.close() }
})

test('a project cannot close with money open unless someone gives a reason', async () => {
  const c = await setup()
  try {
    const job = await addJob(c.pg, { price: 40_000, client: 'Kilimani Apartments' })
    await addInvoice(c.pg, { jobId: job.jobId, amount: 40_000, issuedAt: '2026-11-01T08:00:00Z', due: '2026-11-10' })
    await c.db.call('fin_sync', {}, null)
    const project = (await c.pg.query<any>(`SELECT id FROM fin_projects WHERE job_id = $1`, [job.jobId])).rows[0].id
    await rejects(c.db.call('fin_project_close', { projectId: project }, c.fin), 'open_items', /receivable/)
    await rejects(c.db.call('fin_project_close', { projectId: project, force: true, reason: 'short' }, c.fin), 'invalid')
    const r: any = await c.db.call('fin_project_close', { projectId: project, force: true, reason: 'Client went bust; writing off later' }, c.fin)
    assert.equal(r.openItems.receivable, 40_000)
    const p: any = await c.db.call('fin_project_get', { id: project }, c.admin)
    assert.equal(p.financialStatus, 'closed')
    assert.equal(p.closeExceptions.receivable, 40_000, 'what was open is kept with the close')
    assert.equal(p.jobStatus, 'booked', 'delivery and money are tracked separately')
  } finally { await c.pg.close() }
})

test('migrations roll back cleanly and apply again', async () => {
  const { readFileSync } = await import('node:fs')
  const { join, dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'utils')
  const sql = (f: string) => readFileSync(join(dir, f), 'utf8')
  const pg = await freshDb()
  try {
    await pg.exec(sql('migration-finance-003.down.sql'))
    await pg.exec(sql('migration-finance-002.down.sql'))
    await pg.exec(sql('migration-finance-001.down.sql'))
    const left = (await pg.query<any>(`SELECT (SELECT count(*) FROM pg_proc WHERE proname LIKE 'fin\\_%') AS f,
      (SELECT count(*) FROM pg_tables WHERE tablename LIKE 'fin\\_%') AS t`)).rows[0]
    assert.deepEqual([Number(left.f), Number(left.t)], [0, 0])
    assert.ok((await pg.query(`SELECT 1 FROM qe_jobs LIMIT 1`)), 'quote-engine tables untouched')
    for (let i = 0; i < 2; i++) {   // and running them a second time is harmless
      await pg.exec(sql('migration-finance-001.sql'))
      await pg.exec(sql('migration-finance-002.sql'))
      await pg.exec(sql('migration-finance-003.sql'))
    }
    assert.equal(Number((await pg.query<any>(`SELECT count(*) AS n FROM fin_work_types WHERE code = 'capture'`)).rows[0].n), 1)
    assert.equal(Number((await pg.query<any>(`SELECT count(*) AS n FROM fin_accounts WHERE code = '1110'`)).rows[0].n), 1)
  } finally { await pg.close() }
})
