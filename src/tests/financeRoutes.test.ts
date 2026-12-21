// /admin/finance over HTTP: who may do what, input checks, receipts, exports.
import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import financeAdmin from '../routes/financeAdmin.js'
import { freshDb } from '../finance/testDb.js'
import { pgFinDb } from '../finance/db.js'
import { memoryFileStore } from '../finance/files.js'
import { addStaff, accountByCode } from '../finance/testFixtures.js'
import { csvCell } from '../finance/exports.js'
import type { StaffIdentity, StaffRoleName } from '../utils/staffRoles.js'

process.env.ADMIN_SECRET = 'test-secret'
const AUTH = { authorization: 'Bearer test-secret' }
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex').toString('base64')

async function app() {
  const pg = await freshDb()
  const people: Record<string, StaffIdentity> = {}
  const person = async (role: StaffRoleName, name: string, inactive = false) => {
    const id = await addStaff(pg, role, name)
    people[id] = { id, role, legacy: false, displayName: name, ...(inactive ? { inactive: true } : {}) }
    return id
  }
  const files = memoryFileStore()
  const f = Fastify()
  f.decorate('supabase', {} as any)
  await f.register(financeAdmin, { prefix: '/admin/finance', db: pgFinDb(pg), files, loadStaff: async (_f: unknown, id: string) => people[id] ?? null })
  const as = (id: string) => ({ ...AUTH, 'x-admin-id': id })
  return { pg, f, person, as, files }
}

test('every request needs the admin secret and a staff identity', async () => {
  const { pg, f, person } = await app()
  try {
    const admin = await person('admin', 'Cosmas')
    assert.equal((await f.inject({ url: '/admin/finance/me', headers: { 'x-admin-id': admin } })).statusCode, 401)
    assert.equal((await f.inject({ url: '/admin/finance/me', headers: AUTH })).statusCode, 401)
    assert.equal((await f.inject({ url: '/admin/finance/me', headers: { ...AUTH, 'x-admin-id': '00000000-0000-4000-8000-00000000dead' } })).statusCode, 503)
  } finally { await f.close(); await pg.close() }
})

test('roles: staff record their own expenses; only finance and admins see the company\'s money', async () => {
  const { pg, f, person, as } = await app()
  try {
    const admin = await person('admin', 'Cosmas')
    const finance = await person('finance', 'Cecilia')
    const peter = await person('sales', 'Peter')
    const editor = await person('editor', 'Wanjiru')
    const viewer = await person('viewer', 'Auditor')
    const gone = await person('finance', 'Left the company', true)

    for (const who of [peter, editor, viewer, gone]) {
      assert.equal((await f.inject({ url: '/admin/finance/overview', headers: as(who) })).statusCode, 403)
      assert.equal((await f.inject({ url: '/admin/finance/ledger', headers: as(who) })).statusCode, 403)
    }
    assert.equal((await f.inject({ url: '/admin/finance/overview', headers: as(finance) })).statusCode, 200)
    assert.deepEqual((await f.inject({ url: '/admin/finance/me', headers: as(gone) })).json().permissions, [])

    // Accounts: admin only
    const acc = await f.inject({ method: 'POST', url: '/admin/finance/accounts', headers: as(finance), payload: { kind: 'money', name: 'Bank', currency: 'KES', moneyKind: 'bank' } })
    assert.equal(acc.statusCode, 403)
    const mpesa = (await f.inject({ method: 'POST', url: '/admin/finance/accounts', headers: as(admin),
      payload: { kind: 'money', name: 'M-Pesa paybill', currency: 'KES', moneyKind: 'mpesa', openingBalance: 40_000, openingDate: '2026-11-01' } })).json()
    assert.ok(mpesa.id)

    // The expense form's options carry no balances
    const opts = await f.inject({ url: '/admin/finance/options', headers: as(peter) })
    assert.equal(opts.statusCode, 200)
    assert.ok(opts.json().moneyAccounts.length >= 1)
    assert.equal(opts.json().moneyAccounts[0].balance, undefined)
    assert.deepEqual(opts.json().ledgerAccounts, [])
    assert.equal((await f.inject({ url: '/admin/finance/options', headers: as(viewer) })).statusCode, 403)

    const transport = await accountByCode(pg, '5010')
    const expense = (by: string, extra: Record<string, unknown> = {}) => f.inject({ method: 'POST', url: '/admin/finance/expenses', headers: as(by),
      payload: { title: 'Taxi to Karen', categoryId: transport, amount: 1_800, currency: 'KES', incurredOn: '2026-11-20', funding: 'account', accountId: mpesa.id, submit: true, ...extra } })
    const mine = await expense(peter)
    assert.equal(mine.statusCode, 201, mine.body)
    const theirs = await expense(editor, { title: 'Hard drive' })
    assert.equal((await expense(viewer)).statusCode, 403)

    const bad = await expense(peter, { amount: 10.5 })
    assert.equal(bad.statusCode, 422)
    assert.ok(bad.json().fields.some((x: any) => x.path === 'amount'))

    // Peter sees his own, not Wanjiru's; finance sees both
    const peterList = (await f.inject({ url: '/admin/finance/expenses', headers: as(peter) })).json()
    assert.deepEqual(peterList.rows.map((r: any) => r.title), ['Taxi to Karen'])
    assert.equal((await f.inject({ url: `/admin/finance/expenses/${theirs.json().id}`, headers: as(peter) })).statusCode, 404)
    assert.equal((await f.inject({ url: '/admin/finance/expenses?status=all', headers: as(finance) })).json().total, 2)
    const own = (await f.inject({ url: `/admin/finance/expenses/${mine.json().id}`, headers: as(peter) })).json()
    assert.deepEqual(own.entries, [], 'no ledger detail for someone who cannot see the ledger')

    // Approving
    assert.equal((await f.inject({ method: 'POST', url: `/admin/finance/expenses/${mine.json().id}/decide`, headers: as(peter), payload: { decision: 'approve' } })).statusCode, 403)
    const ok = await f.inject({ method: 'POST', url: `/admin/finance/expenses/${mine.json().id}/decide`, headers: as(finance), payload: { decision: 'approve' } })
    assert.equal(ok.statusCode, 200, ok.body)
    assert.equal(ok.json().status, 'approved')

    // Periods and settings: admin only
    assert.equal((await f.inject({ method: 'POST', url: '/admin/finance/periods', headers: as(finance), payload: { month: '2026-10', action: 'lock' } })).statusCode, 403)
    assert.equal((await f.inject({ method: 'POST', url: '/admin/finance/periods', headers: as(admin), payload: { month: '2026-10', action: 'lock' } })).statusCode, 200)
    assert.equal((await f.inject({ method: 'PATCH', url: '/admin/finance/settings', headers: as(finance), payload: { selfApproveLimit: 5000 } })).statusCode, 403)

    // Operations reads projects but not the ledger
    const ops = await person('operations', 'Ops')
    assert.equal((await f.inject({ url: '/admin/finance/projects', headers: as(ops) })).statusCode, 200)
    assert.equal((await f.inject({ url: '/admin/finance/receivables', headers: as(ops) })).statusCode, 403)
  } finally { await f.close(); await pg.close() }
})

test('errors from the ledger come back as plain reasons with the right status', async () => {
  const { pg, f, person, as } = await app()
  try {
    const admin = await person('admin', 'Cosmas')
    const finance = await person('finance', 'Cecilia')
    const mpesa = (await f.inject({ method: 'POST', url: '/admin/finance/accounts', headers: as(admin), payload: { kind: 'money', name: 'M-Pesa', currency: 'KES', moneyKind: 'mpesa' } })).json()
    const pay = { date: '2026-11-20', amount: 5_000, accountId: mpesa.id, method: 'mpesa', reference: 'SKX123', payerName: 'Jane' }
    assert.equal((await f.inject({ method: 'POST', url: '/admin/finance/receipts', headers: as(finance), payload: pay })).statusCode, 201)
    const dup = await f.inject({ method: 'POST', url: '/admin/finance/receipts', headers: as(finance), payload: pay })
    assert.equal(dup.statusCode, 409)
    assert.equal(dup.json().code, 'DUPLICATE_REFERENCE')
    assert.match(dup.json().statusMessage, /SKX123 is already recorded as PAY-0001/)

    const nf = await f.inject({ method: 'POST', url: '/admin/finance/allocations', headers: as(finance),
      payload: { receiptId: '00000000-0000-4000-8000-000000000001', documentId: '00000000-0000-4000-8000-000000000002', amount: 1 } })
    assert.equal(nf.statusCode, 404)
    assert.equal((await f.inject({ url: '/admin/finance/entries/not-a-uuid', headers: as(finance) })).statusCode, 422)
  } finally { await f.close(); await pg.close() }
})

test('receipts: real images and PDFs only, seen only by those who can see the expense', async () => {
  const { pg, f, person, as, files } = await app()
  try {
    const admin = await person('admin', 'Cosmas')
    const peter = await person('sales', 'Peter')
    const mary = await person('capture', 'Mary')
    const transport = await accountByCode(pg, '5010')
    const e = (await f.inject({ method: 'POST', url: '/admin/finance/expenses', headers: as(peter),
      payload: { title: 'Fuel', categoryId: transport, amount: 4_000, currency: 'KES', incurredOn: '2026-11-21', funding: 'personal', paidByUser: peter } })).json()
    const up = (who: string, mime: string, data: string) => f.inject({ method: 'POST', url: `/admin/finance/expenses/${e.id}/files`, headers: as(who),
      payload: { fileName: 'receipt.png', mime, dataBase64: data } })

    const fake = await up(peter, 'image/png', Buffer.from('<script>alert(1)</script>').toString('base64'))
    assert.equal(fake.statusCode, 422)
    assert.equal((await up(peter, 'text/html', PNG)).statusCode, 422)
    assert.equal((await up(mary, 'image/png', PNG)).statusCode, 404, 'not her expense')
    const good = await up(peter, 'image/png', PNG)
    assert.equal(good.statusCode, 201, good.body)
    assert.equal(files.files.size, 1)
    assert.match([...files.files.keys()][0], /^finance\/expense\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.png$/)

    const fileId = good.json().id
    assert.match((await f.inject({ url: `/admin/finance/files/${fileId}`, headers: as(peter) })).json().url, /^data:image\/png;base64,/)
    assert.equal((await f.inject({ url: `/admin/finance/files/${fileId}`, headers: as(mary) })).statusCode, 404)
    assert.equal((await f.inject({ url: `/admin/finance/files/${fileId}`, headers: as(admin) })).statusCode, 200)
  } finally { await f.close(); await pg.close() }
})

test('ledger CSV export', async () => {
  assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`)
  assert.equal(csvCell('-5'), `'-5`)
  assert.equal(csvCell(-5), '-5')
  assert.equal(csvCell('a,b'), '"a,b"')
  const { pg, f, person, as } = await app()
  try {
    const admin = await person('admin', 'Cosmas')
    const sales = await person('sales', 'Peter')
    await f.inject({ method: 'POST', url: '/admin/finance/accounts', headers: as(admin),
      payload: { kind: 'money', name: 'Cash, petty', currency: 'KES', moneyKind: 'cash', openingBalance: 1_000, openingDate: '2026-11-01' } })
    assert.equal((await f.inject({ url: '/admin/finance/export/ledger.csv?from=2026-11-01&to=2026-11-30', headers: as(sales) })).statusCode, 403)
    const res = await f.inject({ url: '/admin/finance/export/ledger.csv?from=2026-11-01&to=2026-11-30', headers: as(admin) })
    assert.equal(res.statusCode, 200)
    assert.match(String(res.headers['content-type']), /text\/csv/)
    const lines = res.body.replace(/^\ufeff/, '').trim().split('\r\n')
    assert.equal(lines.length, 3, 'header and two lines of the opening entry')
    assert.match(lines[1], /^JE-000001,2026-11-01,opening,"Opening balance: Cash, petty",1,/)
  } finally { await f.close(); await pg.close() }
})

test('team pay over HTTP: people see only their own pay; payouts need confirmation and the right role', async () => {
  const { pg, f, person, as } = await app()
  try {
    const admin = await person('admin', 'Cosmas')
    const finance = await person('finance', 'Cecilia')
    const editor = await person('editor', 'Wanjiru')
    const peter = await person('sales', 'Peter')
    const viewer = await person('viewer', 'Auditor')
    const wt = (await pg.query<any>(`SELECT id FROM fin_work_types WHERE code = 'scene_editing'`)).rows[0].id
    const post = (who: string, url: string, payload: unknown) => f.inject({ method: 'POST', url: `/admin/finance${url}`, headers: as(who), payload: payload as any })

    // Anyone on the team logs their own work; the viewer role cannot
    const mine = await post(editor, '/work', { workTypeId: wt, description: 'Edit 10 scenes', method: 'per_scene', quantity: 10, rate: 400, currency: 'KES', submit: true })
    assert.equal(mine.statusCode, 201, mine.body)
    assert.equal(mine.json().estimated_amount, 4_000)
    assert.equal((await post(viewer, '/work', { workTypeId: wt, description: 'x', rate: 1, currency: 'KES' })).statusCode, 403)
    // Others' work and statements stay hidden from non-finance staff
    const wid = mine.json().id
    assert.equal((await f.inject({ url: `/admin/finance/work/${wid}`, headers: as(peter) })).statusCode, 404)
    assert.equal((await f.inject({ url: `/admin/finance/work/${wid}`, headers: as(editor) })).statusCode, 200)
    const peterList = await f.inject({ url: '/admin/finance/work', headers: as(peter) })
    assert.equal(peterList.json().total, 0)
    assert.equal((await f.inject({ url: '/admin/finance/people', headers: as(peter) })).statusCode, 403)
    const me = await f.inject({ url: '/admin/finance/me/earnings', headers: as(editor) })
    assert.equal(me.json().person.name, 'Wanjiru')
    const pid = me.json().person.id
    assert.equal((await f.inject({ url: `/admin/finance/people/${pid}/statement`, headers: as(peter) })).statusCode, 404)
    // Only approvers decide, and never on their own work
    assert.equal((await post(peter, `/work/${wid}/decide`, { decision: 'approve' })).statusCode, 403)
    assert.equal((await post(finance, `/work/${wid}/decide`, { decision: 'approve' })).json().status, 'approved')

    const mpesa = (await post(admin, '/accounts', { kind: 'money', name: 'M-Pesa', currency: 'KES', moneyKind: 'mpesa' })).json().id
    assert.equal((await post(editor, '/payouts', { personId: pid, accountId: mpesa, method: 'mpesa', items: [{ type: 'work', id: wid }] })).statusCode, 403)
    const po = await post(finance, '/payouts', { personId: pid, accountId: mpesa, method: 'mpesa', items: [{ type: 'contribution', id: wid }] })
    assert.equal(po.statusCode, 201, po.body)
    assert.equal((await post(admin, `/payouts/${po.json().id}/decide`, { decision: 'approve' })).statusCode, 200)
    // "Mark paid" without ticking the confirmation is refused before it reaches the ledger
    assert.equal((await post(finance, `/payouts/${po.json().id}/pay`, { reference: 'SKX1' })).statusCode, 422)
    const paid = await post(finance, `/payouts/${po.json().id}/pay`, { reference: 'SKX1', confirmed: true })
    assert.equal(paid.statusCode, 200, paid.body)
    const csv = await f.inject({ url: '/admin/finance/me/earnings.csv', headers: as(editor) })
    assert.match(csv.headers['content-type'] as string, /text\/csv/)
    assert.match(csv.body, /W-0001/)
    assert.match(csv.body, /PO-0001/)
  } finally { await f.close(); await pg.close() }
})
