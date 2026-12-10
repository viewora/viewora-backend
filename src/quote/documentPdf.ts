// The PDF for a quote, invoice or receipt. Anything the company, template or
// client left empty is simply not printed: no blank lines, no "N/A".

import PDFDocument from 'pdfkit'
import { formatKes } from './desk.js'
import { INTER_REGULAR, INTER_SEMIBOLD } from './pdfFonts.js'
import type { Company, DocTemplate, DocumentKind } from './documents.js'

const INK = '#141414'
const DIM = '#5c5c5c'
const RULE = '#dcdcdc'
const M = 48
const W = 595.28 - M * 2

export interface DocLine {
  description: string
  sub?: string | null
  quantity?: number | null           // shown as a column when any line has one
  unitPrice?: number | null
  amount: number
}

export interface DocumentView {
  kind: DocumentKind
  number: string | null              // null on a preview
  status: 'issued' | 'void' | 'preview'
  issuedOn: string                   // YYYY-MM-DD
  company: Company
  template: DocTemplate
  /** null: no block at all; 'forgotten': the details were deleted */
  client: { name: string | null; organisation: string | null; email: string | null; phone: string | null; address?: string | null } | 'forgotten' | null
  currency: 'KES' | 'USD'
  lines: DocLine[]
  /** Rows above the total, e.g. Subtotal and VAT */
  summary: Array<{ label: string; amount: number }>
  totalLabel: string                 // "Total", "Amount due", "Amount received"
  total: number
  /** Small grey lines under the total */
  facts: string[]
  /** One bold line, e.g. "Please pay by 17 December 2026" */
  callout: string | null
  note: string | null
  showHowToPay: boolean
}

export const longDate = (iso: string) =>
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
  const room = (h: number) => { if (doc.y + h > doc.page.height - M - 24) { doc.addPage(); doc.y = M } }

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
  const cl = v.client
  const toLabel = v.kind === 'receipt' ? 'RECEIVED FROM' : v.kind === 'quote' ? 'PREPARED FOR' : 'BILL TO'
  const anyClient = cl === 'forgotten' || (!!cl && [cl.name, cl.organisation, cl.phone, cl.email, cl.address].some(has))
  if (anyClient) {
    doc.font('b').fontSize(8.5).fillColor(DIM).text(toLabel, x2, top)
    if (cl === 'forgotten') {
      doc.font('r').fontSize(10.5).fillColor(DIM).text('Client details deleted', x2, doc.y + 2, { width: colW })
    } else if (cl) {
      const head = has(cl.organisation) ? cl.organisation : has(cl.name) ? cl.name : null
      if (head) doc.font('b').fontSize(10.5).fillColor(INK).text(head, x2, doc.y + 2, { width: colW })
      doc.font('r').fontSize(9.5).fillColor(DIM)
      if (has(cl.organisation) && has(cl.name)) doc.text(`Attention: ${cl.name}`, x2, doc.y, { width: colW })
      for (const line of [cl.address, cl.phone, cl.email]) if (has(line)) doc.text(line, x2, doc.y, { width: colW })
    }
  }
  doc.y = Math.max(fromBottom, anyClient ? doc.y : top) + 18
  doc.x = M

  if (has(v.template.intro)) {
    doc.font('r').fontSize(10.5).fillColor(INK).text(v.template.intro, M, doc.y, { width: W })
    doc.moveDown(1)
  }

  // ── Lines ──
  const withQty = v.lines.some(l => l.quantity != null)
  const amtW = 100, unitW = 90, qtyW = 40
  const descW = withQty ? W - amtW - unitW - qtyW - 12 : W - amtW - 12
  const xQty = M + descW + 6, xUnit = xQty + qtyW, xAmt = M + W - amtW
  if (withQty) {
    doc.font('b').fontSize(8.5).fillColor(DIM)
    const y = doc.y
    doc.text('DESCRIPTION', M, y, { width: descW })
    doc.text('QTY', xQty, y, { width: qtyW, align: 'right' })
    doc.text('PRICE', xUnit, y, { width: unitW, align: 'right' })
    doc.text('AMOUNT', xAmt, y, { width: amtW, align: 'right' })
    doc.moveDown(0.4)
  }
  rule()
  doc.moveDown(0.6)
  for (const l of v.lines) {
    room(30)
    const y = doc.y
    doc.font('r').fontSize(10).fillColor(INK).text(l.description, M, y, { width: descW })
    if (has(l.sub)) doc.font('r').fontSize(8.5).fillColor(DIM).text(l.sub, M, doc.y, { width: descW })
    const end = doc.y
    doc.font('r').fontSize(10).fillColor(INK)
    if (withQty && l.quantity != null) doc.text(String(l.quantity), xQty, y, { width: qtyW, align: 'right', ...num })
    if (withQty && l.unitPrice != null) doc.text(money(l.unitPrice), xUnit, y, { width: unitW, align: 'right', ...num })
    doc.text(money(l.amount), xAmt, y, { width: amtW, align: 'right', ...num })
    doc.y = end + 6
  }
  doc.moveDown(0.2)
  rule()
  doc.moveDown(0.6)

  // ── Totals ──
  room(60)
  const sumRow = (label: string, value: string, bold: boolean) => {
    const y = doc.y
    doc.font(bold ? 'b' : 'r').fontSize(bold ? 11 : 10).fillColor(bold ? INK : DIM).text(label, M, y, { width: W - amtW - 12 })
    doc.text(value, xAmt, y, { width: amtW, align: 'right', ...num })
    doc.y = Math.max(doc.y, y + 14) + 3
  }
  for (const s of v.summary) sumRow(s.label, money(s.amount), false)
  sumRow(v.totalLabel, money(v.total), true)
  doc.font('r').fontSize(8.5).fillColor(DIM)
  for (const f of v.facts) if (has(f)) doc.text(f, M, doc.y, { width: W, ...num })
  if (has(v.callout)) doc.font('b').fontSize(10).fillColor(INK).text(v.callout, M, doc.y + 6, { width: W })
  doc.moveDown(1.2)

  if (has(v.note)) {
    room(40)
    doc.font('b').fontSize(10).fillColor(INK).text('Note', M, doc.y)
    doc.font('r').fontSize(10).fillColor(INK).text(v.note, M, doc.y, { width: W })
    doc.moveDown(1)
  }
  if (v.showHowToPay && has(c.paymentDetails)) {
    room(40)
    doc.font('b').fontSize(10).fillColor(INK).text('How to pay', M, doc.y)
    doc.font('r').fontSize(10).fillColor(INK).text(c.paymentDetails, M, doc.y, { width: W })
    doc.moveDown(1)
  }
  if (has(v.template.terms)) {
    room(30)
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
