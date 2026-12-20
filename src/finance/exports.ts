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
