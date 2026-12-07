// A request's properties, from what the form stored (Phase B).
//
// The first property is the request itself (module_key, answers.details,
// answers.addons, answers.location), as before Phase B. Any more are in
// answers.items, each with its own industry, answers and (optional)
// location. A property without a location is at the same place as the one
// before it.

import { SECTORS } from './industries.js'
import type { BasketEntry } from './engine/basket.js'
import type { Answers, ClientType, LocationAnswer } from './engine/types.js'
import { modules } from './modules/index.js'

export interface StoredItem {
  moduleKey: string
  moduleVersion: number
  details: Record<string, string | number | boolean>
  addons: Record<string, number>
  location?: LocationAnswer
}

export interface ItemTitle { item: number; title: string }

interface RequestLike {
  moduleKey: string | null
  clientType: ClientType | null
  answers: {
    details?: Record<string, string | number | boolean>
    addons?: Record<string, number>
    location?: LocationAnswer
    items?: StoredItem[]
  }
}

export function basketEntries(req: RequestLike): Array<BasketEntry & { moduleKey: string }> {
  const first = req.moduleKey ? modules[req.moduleKey] : undefined
  if (!first) return []
  const clientType = req.clientType ?? undefined
  const out: Array<BasketEntry & { moduleKey: string }> = [{
    moduleKey: first.key,
    module: first,
    answers: { clientType, details: req.answers.details ?? {}, addons: req.answers.addons ?? {}, location: req.answers.location },
  }]
  let location = req.answers.location
  for (const it of req.answers.items ?? []) {
    const module = modules[it.moduleKey]
    if (!module?.enabled) continue   // switched off since: staff see it in the answers and price it by hand
    if (it.location) location = it.location
    const answers: Answers = { clientType, details: it.details ?? {}, addons: it.addons ?? {}, location }
    out.push({ moduleKey: module.key, module, answers })
  }
  return out
}

// "Homes: 3 bedrooms / townhouse, Kilimani" for each property, used as the
// heading over its lines on the quote, the PDF and the editor
export function basketTitles(entries: Array<BasketEntry & { moduleKey: string }>): ItemTitle[] {
  if (entries.length < 2) return []
  return entries.map((e, i) => {
    const answered = e.module.questions.filter(q => q.type === 'choice' && e.answers.details[q.id] !== undefined)
    const labelOf = (q?: typeof answered[number]) => q?.options?.find(o => o.value === String(e.answers.details[q.id]))?.label
    // A place that is a tile of its own (a school) is named by the next answer ("Large primary or secondary school")
    const onlyPlace = (q: typeof answered[number]) => Object.values(SECTORS).some(x =>
      x.module === e.moduleKey && x.question === q.id && x.values.length === 1 && (x.values as readonly string[]).includes(String(e.answers.details[q.id])))
    const picked = labelOf(answered[0] && onlyPlace(answered[0]) && answered[1] ? answered[1] : answered[0])
    const where = e.answers.location?.town?.trim()
    // A module split into tiles (hospitals, schools, offices, worship) is named by the place itself
    const split = Object.values(SECTORS).some(x => x.module === e.moduleKey)
    const name = split && picked ? picked : e.module.label + (picked ? `: ${picked}` : '')
    const title = [name, where].filter(Boolean).join(', ')
    return { item: i + 1, title: title.slice(0, 120) }
  })
}
