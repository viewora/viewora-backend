// The PDF for an invoice or receipt. Anything the company or template left
// empty is simply not printed: no blank lines, no "N/A".

import PDFDocument from 'pdfkit'
import { formatKes } from './desk.js'
import { INTER_REGULAR, INTER_SEMIBOLD } from './pdfFonts.js'
import type { Company, DocTemplate, DocumentKind, InvoicePart } from './documents.js'

const INK = '#141414'
const DIM = '#5c5c5c'
const RULE = '#dcdcdc'
const M = 48
const W = 595.28 - M * 2

export interface DocumentView {
  kind: DocumentKind
  number: string | null              // null on a preview
  status: 'issued' | 'void' | 'preview'
  issuedOn: string                   // YYYY-MM-DD
  company: Company
  template: DocTemplate
  client: { name: string | null; organisation: string | null; email: string | null; phone: string | null }
  jobRef: string
  description: string                // e.g. "Standard virtual tour, Homes and real estate"
  part: InvoicePart | null
  amount: number
  currency: 'KES' | 'USD'
  jobPrice: number
  paidSoFar: number
  dueDate: string | null
  note: string | null
  payment: { paidAt: string | null; channel: string | null; reference: string; kind: 'deposit' | 'balance' } | null
  vatIncluded: boolean
}

const PART_LABEL: Record<InvoicePart, string> = { deposit: 'Deposit', balance: 'Balance', full: 'Full amount' }
const CHANNEL: Record<string, string> = { card: 'Card', mobile_money: 'M-Pesa', mpesa: 'M-Pesa', cash: 'Cash', bank: 'Bank transfer', bank_transfer: 'Bank transfer' }
const longDate = (iso: string) =>
  new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-KE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Nairobi' })
const has = (s: string | null | undefined): s is string => !!s && !!s.trim()

export function renderDocumentPdf(v: DocumentView): Promise<Buffer> {
  const money = (n: number) => formatKes(n, v.currency)
  const title = v.template.title
  const doc = new PDFDocument({ size: 'A4', margin: M, bufferPages: true, info: { Title: `${title} ${v.number ?? ''}`.trim(), Author: v.company.name } })
  doc.registerFont('r', INTER_REGULAR)
  doc.registerFont('b', INTER_SEMIBOLD)
  const num = { features: ['tnum'] as any }
  const chunks: Buffer[] = []
  doc.on('data', c => chunks.push(c))
  const done = new Promise<Buffer>((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject) })
  const rule = () => { doc.moveTo(M, doc.y).lineTo(M + W, doc.y).lineWidth(0.6).strokeColor(RULE).stroke() }

  // ── Header: logo (or name) on the left, title and number on the right ──
  const c = v.company
  let leftBottom = M
  if (c.logoData) {
    try {
      doc.image(Buffer.from(c.logoData, 'base64'), M, M, { fit: [160, 56] })
      leftBottom = M + 60
    } catch { /* a broken image falls back to the name */ }
  }
  if (leftBottom === M) {
    doc.font('b').fontSize(18).fillColor(INK).text(c.name, M, M, { width: W / 2 })
    leftBottom = doc.y + 4
  }
  doc.font('b').fontSize(16).fillColor(INK).text(title, M, M, { width: W, align: 'right' })
  doc.font('r').fontSize(9.5).fillColor(DIM)
  if (v.number) doc.text(v.number, M, doc.y + 2, { width: W, align: 'right', ...num })
  doc.text(longDate(v.issuedOn), M, doc.y, { width: W, align: 'right' })
  if (v.status === 'void') doc.font('b').fillColor('#b91c1c').text('CANCELLED', M, doc.y + 2, { width: W, align: 'right' })
  if (v.status === 'preview') doc.font('b').fillColor(DIM).text('PREVIEW: NOT ISSUED', M, doc.y + 2, { width: W, align: 'right' })

  // ── From and To ──
  const top = Math.max(leftBottom, doc.y) + 18
  const colW = W / 2 - 12
  doc.font('b').fontSize(8.5).fillColor(DIM).text('FROM', M, top)
  doc.font('b').fontSize(10.5).fillColor(INK).text(c.name, M, doc.y + 2, { width: colW })
  doc.font('r').fontSize(9.5).fillColor(DIM)
  for (const line of [c.address, c.phone, c.email, c.website, has(c.kraPin) ? `KRA PIN ${c.kraPin}` : null]) if (has(line)) doc.text(line, M, doc.y, { width: colW })
  const fromBottom = doc.y

  const x2 = M + W / 2 + 12
  doc.font('b').fontSize(8.5).fillColor(DIM).text(v.kind === 'receipt' ? 'RECEIVED FROM' : 'BILL TO', x2, top)
  doc.font('b').fontSize(10.5).fillColor(INK).text(v.client.organisation || v.client.name || 'Client details deleted', x2, doc.y + 2, { width: colW })
  doc.font('r').fontSize(9.5).fillColor(DIM)
  if (v.client.organisation && v.client.name) doc.text(`Attention: ${v.client.name}`, x2, doc.y, { width: colW })
  for (const line of [v.client.phone, v.client.email]) if (has(line)) doc.text(line, x2, doc.y, { width: colW })
  doc.y = Math.max(fromBottom, doc.y) + 18
  doc.x = M

  if (has(v.template.intro)) {
    doc.font('r').fontSize(10.5).fillColor(INK).text(v.template.intro, M, doc.y, { width: W })
    doc.moveDown(1)
  }

  // ── The amount ──
  rule()
  doc.moveDown(0.6)
  const row = (label: string, value: string, bold = false, sub?: string) => {
    const y = doc.y
    doc.font(bold ? 'b' : 'r').fontSize(bold ? 11 : 10).fillColor(INK).text(label, M, y, { width: W - 140 })
    const after = doc.y
    if (has(sub)) doc.font('r').fontSize(8.5).fillColor(DIM).text(sub, M, doc.y, { width: W - 140 })
    const end = doc.y
    doc.font(bold ? 'b' : 'r').fontSize(bold ? 11 : 10).fillColor(INK).text(value, M, y, { width: W, align: 'right', ...num })
    doc.y = Math.max(end, after) + 6
  }
  const what = v.kind === 'receipt'
    ? `${v.payment?.kind === 'balance' ? 'Balance' : 'Deposit'} for ${v.description}`
    : `${v.part ? PART_LABEL[v.part] : 'Payment'} for ${v.description}`
  row(what, money(v.amount), false, `Job ${v.jobRef}`)
  doc.moveDown(0.2)
  rule()
  doc.moveDown(0.6)
  row(v.kind === 'receipt' ? 'Amount received' : 'Amount due', money(v.amount), true)
  doc.font('r').fontSize(8.5).fillColor(DIM)
  if (v.vatIncluded) doc.text('Amounts include VAT.', M, doc.y, { width: W })
  if (v.kind === 'invoice') {
    doc.text(`Total for the job ${money(v.jobPrice)}. Paid so far ${money(v.paidSoFar)}.`, M, doc.y, { width: W, ...num })
    if (v.dueDate) doc.font('b').fontSize(10).fillColor(INK).text(`Please pay by ${longDate(v.dueDate)}`, M, doc.y + 6, { width: W })
  } else if (v.payment) {
    const how = [v.payment.paidAt ? `Paid ${longDate(v.payment.paidAt)}` : null, v.payment.channel ? (CHANNEL[v.payment.channel] ?? v.payment.channel) : null, `Reference ${v.payment.reference}`].filter(Boolean).join(' · ')
    doc.text(how, M, doc.y, { width: W })
    const left = v.jobPrice - v.paidSoFar
    doc.text(left > 0 ? `Still to pay on this job: ${money(left)}.` : 'This job is fully paid.', M, doc.y, { width: W, ...num })
  }
  doc.moveDown(1.2)

  if (has(v.note)) {
    doc.font('b').fontSize(10).fillColor(INK).text('Note', M, doc.y)
    doc.font('r').fontSize(10).fillColor(INK).text(v.note, M, doc.y, { width: W })
    doc.moveDown(1)
  }
  if (v.kind === 'invoice' && has(c.paymentDetails)) {
    doc.font('b').fontSize(10).fillColor(INK).text('How to pay', M, doc.y)
    doc.font('r').fontSize(10).fillColor(INK).text(c.paymentDetails, M, doc.y, { width: W })
    doc.moveDown(1)
  }
  if (has(v.template.terms)) {
    doc.font('r').fontSize(9).fillColor(DIM).text(v.template.terms, M, doc.y, { width: W })
    doc.moveDown(0.5)
  }

  // Footer on every page
  const range = doc.bufferedPageRange()
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i)
    doc.page.margins.bottom = 0
    doc.font('r').fontSize(8).fillColor(DIM)
    if (has(c.footer)) doc.text(c.footer, M, doc.page.height - M - 10, { width: W - 60, lineBreak: false })
    if (range.count > 1) doc.text(`${i + 1} / ${range.count}`, M, doc.page.height - M - 10, { width: W, align: 'right', lineBreak: false })
  }
  doc.end()
  return done
}
