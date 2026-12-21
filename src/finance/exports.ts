// CSV exports. Amounts are whole numbers in each currency's smallest unit, as
// stored (KES and TZS whole shillings, USD cents), so a spreadsheet adds them exactly.
import type { FinDb } from './db.js'

/** A CSV cell. Text that a spreadsheet would run as a formula is prefixed with a quote. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return ''
  let s = typeof v === 'string' ? v : String(v)
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function toCsv(columns: { key: string; label: string }[], rows: Record<string, unknown>[]): string {
  const head = columns.map(c => csvCell(c.label)).join(',')
  const body = rows.map(r => columns.map(c => csvCell(r[c.key])).join(','))
  return '\ufeff' + [head, ...body].join('\r\n') + '\r\n'
}

export async function ledgerCsv(db: FinDb, actor: string, from: string, to: string): Promise<string> {
  const rows: any[] = await db.call('fin_ledger_lines', { from, to }, actor)
  return toCsv([
    { key: 'entry', label: 'Entry' }, { key: 'date', label: 'Date' }, { key: 'kind', label: 'Kind' }, { key: 'memo', label: 'Memo' },
    { key: 'line', label: 'Line' }, { key: 'accountCode', label: 'Account code' }, { key: 'accountName', label: 'Account' },
    { key: 'debit', label: 'Debit (reporting)' }, { key: 'credit', label: 'Credit (reporting)' },
    { key: 'amount', label: 'Original amount' }, { key: 'currency', label: 'Currency' }, { key: 'rate', label: 'Rate' },
    { key: 'rateDate', label: 'Rate date' }, { key: 'rateSource', label: 'Rate source' }, { key: 'project', label: 'Project' },
    { key: 'counterparty', label: 'Counterparty' }, { key: 'reference', label: 'Reference' }, { key: 'lineMemo', label: 'Line memo' },
    { key: 'reverses', label: 'Reverses' }, { key: 'reason', label: 'Reason' }, { key: 'createdBy', label: 'Recorded by' },
    { key: 'createdAt', label: 'Recorded at' },
  ], rows)
}

/** One person's statement as CSV: their work, claims, payouts and advances used, by date */
export function statementCsv(st: any): string {
  const rows: Record<string, unknown>[] = []
  for (const c of st.contributions ?? []) rows.push({ date: c.workTo ?? c.assignedOn, type: 'Work', number: c.number, description: c.description,
    project: c.projectNumber, workType: c.workType, currency: c.currency, earned: c.status === 'approved' ? c.approvedAmount : '',
    estimated: c.estimatedAmount, paid: c.paid, outstanding: c.outstanding, status: c.payStatus ?? c.status })
  for (const e of st.claims ?? []) rows.push({ date: e.incurredOn, type: 'Paid back (claim)', number: e.number, description: e.title,
    currency: e.currency, earned: e.status === 'approved' ? e.amount : '', estimated: e.amount, paid: e.status === 'approved' ? e.amount - e.outstanding : 0,
    outstanding: e.outstanding, status: e.settled ? 'paid' : e.status })
  for (const p of st.payouts ?? []) rows.push({ date: p.paidOn ?? p.plannedOn, type: p.advanceAmount === p.amount ? 'Advance' : 'Payout',
    number: p.number, description: `${p.method}${p.reference ? ` ${p.reference}` : ''}`, currency: p.currency, paid: p.status === 'paid' ? p.amount : '',
    status: p.status })
  for (const a of st.advanceUses ?? []) rows.push({ date: a.appliedOn, type: 'Advance set against', number: a.label, currency: a.currency,
    paid: a.reversed ? '' : a.amount, status: a.reversed ? 'undone' : 'applied' })
  rows.sort((x, y) => String(y.date ?? '').localeCompare(String(x.date ?? '')))
  return toCsv([
    { key: 'date', label: 'Date' }, { key: 'type', label: 'Type' }, { key: 'number', label: 'Number' }, { key: 'description', label: 'Description' },
    { key: 'project', label: 'Project' }, { key: 'workType', label: 'Work' }, { key: 'currency', label: 'Currency' },
    { key: 'estimated', label: 'Agreed' }, { key: 'earned', label: 'Approved' }, { key: 'paid', label: 'Paid' },
    { key: 'outstanding', label: 'Still owed' }, { key: 'status', label: 'Status' },
  ], rows)
}
