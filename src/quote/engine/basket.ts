// Several properties in one request (Phase B).
//
// Each property is priced on its own by price(): its own rates, pack
// discounts and minimum. There is no discount for mixing types (the rate
// card has none, so the engine invents none). The properties are then added
// up tier by tier into one quote with one deposit:
//
//   - travel is charged once per distinct travel zone: three flats in one
//     estate pay one trip, Kilimani + Nyali pay two
//   - the quote's mode is the least certain one: a property staff must price
//     makes the whole quote a staff draft; a range makes it an estimate
//   - every line carries `item` (1-based) so the quote, PDF and admin can
//     group lines under their property
//
// One property returns price()'s result untouched, so single-property
// quotes are exactly what they were before.

import { assemble, planCheck, price } from './price.js'
import type { Answers, BasketItem, IndustryModule, Line, PriceContext, PriceOption, PriceResult, RateTable, ResultMode, Tier } from './types.js'

export const MAX_BASKET_ITEMS = 10

export interface BasketEntry {
  module: IndustryModule
  answers: Answers
}

const RANK: Record<ResultMode, number> = { instant: 0, range: 1, custom: 2 }

// The option of one property's result that goes into the combined tier
function optionFor(r: PriceResult, tier: Tier): PriceOption | undefined {
  if (r.mode === 'instant') return r.options.find(o => o.tier === tier)
  return r.options[0]   // estimate (range) or draft (custom)
}

// Tag lines with their property and drop repeat trips to a zone already charged
function combineLines(parts: Array<{ item: number; lines: Line[] }>): Line[] {
  const charged = new Set<string>()
  const out: Line[] = []
  for (const { item, lines } of parts) {
    for (const l of lines) {
      if (l.kind === 'travel') {
        if (charged.has(l.key)) continue
        charged.add(l.key)
      }
      out.push({ ...l, item })
    }
  }
  return out
}

export function priceBasket(entries: BasketEntry[], table: RateTable, ctx: PriceContext = {}): PriceResult {
  if (!entries.length) throw new Error('priceBasket: no properties')
  if (entries.length > MAX_BASKET_ITEMS) throw new Error(`priceBasket: at most ${MAX_BASKET_ITEMS} properties`)
  const results = entries.map(e => price(e.module, e.answers, table, ctx))
  if (results.length === 1) return results[0]

  const first = results[0]
  const s = table.settings
  const vatBp = first.vat.charged ? first.vat.rateBp : 0

  const items: BasketItem[] = results.map((r, i) => {
    const o = optionFor(r, 'standard')
    return {
      item: i + 1,
      moduleKey: r.moduleKey,
      moduleVersion: r.moduleVersion,
      mode: r.mode,
      total: r.mode === 'custom' || !o ? null : o.total,
      ...(o?.totalHigh !== undefined ? { totalHigh: o.totalHigh } : {}),
      travelZone: r.travelZone,
      missing: r.missing,
    }
  })

  // An unanswered price question on any property: nothing can be priced yet
  const blocked = results.some(r => !r.options.length)
  let mode: ResultMode = results.reduce<ResultMode>((m, r) => (RANK[r.mode] > RANK[m] ? r.mode : m), 'instant')
  if (blocked) mode = 'custom'

  const scenes = results.every(r => r.planCheck.scenes === null) ? null
    : results.reduce((sum, r) => sum + (r.planCheck.scenes ?? 0), 0)
  const renewals = results.map(r => r.hosting.renewal)

  const combined = (tier: Tier, pick: Tier): PriceOption =>
    assemble(tier, combineLines(results.map((r, i) => ({ item: i + 1, lines: optionFor(r, pick)?.lines ?? [] }))), vatBp, s.depositBp)

  let options: PriceOption[]
  if (blocked) options = []
  else if (mode === 'instant') options = (['essential', 'standard', 'premium'] as const).map(t => combined(t, t))
  else if (mode === 'range') {
    // Low end: every property's low lines. High end: add each property's own spread on top.
    const option = combined('estimate', 'standard')
    const spread = results.reduce((sum, r) => {
      const o = optionFor(r, 'standard')
      return sum + (o?.totalHigh !== undefined ? o.totalHigh - o.total : 0)
    }, 0)
    option.totalHigh = option.total + spread
    options = [option]
  } else options = [combined('draft', 'standard')]

  return {
    ...first,
    mode,
    options,
    missing: results.flatMap((r, i) => r.missing.map(id => (i === 0 ? id : `${i + 1}:${id}`))),
    warnings: results.flatMap((r, i) => r.warnings.map(w => ({ ...w, data: { ...w.data, item: i + 1 } }))),
    planCheck: planCheck(table, scenes, ctx.plan),
    travelZone: first.travelZone,
    hosting: {
      includedMonths: first.hosting.includedMonths,
      renewal: renewals.every(x => x === null) ? null : renewals.reduce<number>((sum, x) => sum + (x ?? 0), 0),
    },
    flags: [...new Set(results.flatMap(r => r.flags))],
    items,
  }
}
