// Rows the finance tests and the local dev server need in the quote-engine
// tables: staff, capture jobs, client payments and invoices. Real SQL, real
// constraints. Not used in production.
import crypto from 'node:crypto'
import type { PGlite } from '@electric-sql/pglite'

type Db = Pick<PGlite, 'query'>
const one = async <T = any>(db: Db, sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]

export async function addStaff(db: Db, role: string, name: string, id: string = crypto.randomUUID()): Promise<string> {
  await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, `${name.toLowerCase().replace(/\W+/g, '.')}@example.test`])
  await db.query(`INSERT INTO qe_staff (user_id, display_name, role) VALUES ($1, $2, $3)
                  ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, display_name = EXCLUDED.display_name`, [id, name, role])
  return id
}

export interface JobInput {
  price: number           // whole KES (or USD cents)
  vat?: number            // VAT included in price
  deposit?: number
  currency?: 'KES' | 'USD'
  client?: string         // organisation on the request
  location?: string
  industry?: string
  source?: string
  ref?: string
}

export async function addJob(db: Db, j: JobInput): Promise<{ jobId: string; quoteId: string; leadId: string }> {
  const lead = await one(db, `INSERT INTO qe_leads (first_name, source) VALUES ($1, $2) RETURNING id`, [j.client ?? 'Client', j.source ?? null])
  const req = await one(db, `INSERT INTO qe_quote_requests (lead_id, organisation, resume_token_hash) VALUES ($1, $2, $3) RETURNING id`, [lead.id, j.client ?? null, crypto.randomBytes(16).toString('hex')])
  const rt = await one(db, `SELECT id FROM qe_rate_tables ORDER BY version LIMIT 1`)
  const quote = await one(db, `INSERT INTO qe_quotes (request_id, rate_table_id, result_mode, currency, vat_charged, vat_rate_bp, status)
                               VALUES ($1, $2, 'instant', $3, $4, 1600, 'accepted') RETURNING id`, [req.id, rt.id, j.currency ?? 'KES', (j.vat ?? 0) > 0])
  const vat = j.vat ?? 0
  const deposit = j.deposit ?? Math.round(j.price / 2)
  const opt = await one(db, `INSERT INTO qe_quote_options (quote_id, tier, subtotal, net, vat, total, deposit, selected)
                             VALUES ($1, 'standard', $2, $2, $3, $4, $5, true) RETURNING id`, [quote.id, j.price - vat, vat, j.price, deposit])
  const job = await one(db, `INSERT INTO qe_jobs (quote_id, option_id, lead_id, price, currency, deposit_amount, balance_amount, location_text, industry, source, ref, status)
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'booked') RETURNING id`,
  [quote.id, opt.id, lead.id, j.price, j.currency ?? 'KES', deposit, j.price - deposit, j.location ?? null, j.industry ?? 'hotel', j.source ?? null, j.ref ?? null])
  return { jobId: job.id, quoteId: quote.id, leadId: lead.id }
}

export async function addPayment(db: Db, p: { quoteId: string; jobId?: string; kind: 'deposit' | 'balance'; amount: number; currency?: string;
  provider?: 'paystack' | 'manual'; live?: boolean; channel?: string; paidAt: string; status?: string }): Promise<string> {
  const row = await one(db, `INSERT INTO qe_payments (quote_id, job_id, kind, provider, reference, amount, currency, status, channel, paid_at, live)
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
  [p.quoteId, p.jobId ?? null, p.kind, p.provider ?? 'paystack', `qp_${crypto.randomBytes(9).toString('hex')}`, p.amount, p.currency ?? 'KES',
    p.status ?? 'success', p.channel ?? null, p.paidAt, p.live ?? true])
  return row.id
}

let invoiceNo = 0
export async function addInvoice(db: Db, d: { jobId?: string; amount: number; currency?: string; issuedAt: string; due?: string;
  client?: Record<string, string>; vatAmount?: number; subtotal?: number; number?: string }): Promise<string> {
  const company = await one(db, `SELECT id FROM qe_companies WHERE is_default`)
  invoiceNo += 1
  const row = await one(db, `INSERT INTO qe_documents (kind, number, company_id, job_id, amount, currency, due_date, source, client, vat_amount, subtotal, created_at)
                             VALUES ('invoice', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
  [d.number ?? `INV-T${String(invoiceNo).padStart(4, '0')}-${crypto.randomBytes(2).toString('hex')}`, company.id, d.jobId ?? null, d.amount,
    d.currency ?? 'KES', d.due ?? null, d.jobId ? 'job' : 'typed', d.client ? JSON.stringify(d.client) : null, d.vatAmount ?? null,
    d.subtotal ?? null, d.issuedAt])
  return row.id
}

export async function systemAccount(db: Db, key: string): Promise<string> {
  return (await one(db, `SELECT id FROM fin_accounts WHERE system_key = $1`, [key])).id
}
export async function accountByCode(db: Db, code: string): Promise<string> {
  return (await one(db, `SELECT id FROM fin_accounts WHERE code = $1`, [code])).id
}
