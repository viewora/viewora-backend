// Answers as staff read them: the module's own question and option wording.

import { modules } from './modules/index.js'
import { CLIENT_TYPE_LABELS, ORG_ROLE_LABELS, SECTORS, industryLabel, type OrgRole } from './industries.js'

const TIMING_LABELS: Record<string, string> = { this_week: 'This week', this_month: 'This month', planning: 'Just planning' }

export function answersView(request: Record<string, any>, itemLabel: (key: string) => string = k => k): Array<{ label: string; value: string }> {
  const module = request.moduleKey ? modules[request.moduleKey] : undefined
  const a = request.answers ?? {}
  const rows: Array<{ label: string; value: string }> = [
    { label: 'Industry', value: industryLabel(request.moduleKey, request.flags ?? [], module?.label) },
    // Organisations (migration 013): their role or own title says more than the client type
    { label: 'Who they are', value: request.contactRole
      ? (request.contactRole === 'other' && request.contactTitle ? request.contactTitle : ORG_ROLE_LABELS[request.contactRole as OrgRole] ?? request.contactRole)
      : request.clientType ? CLIENT_TYPE_LABELS[request.clientType] ?? request.clientType : 'Not given' },
  ]
  if (request.organisation) rows.push({ label: 'Organisation', value: request.organisation })
  for (const q of module?.questions ?? []) {
    const v = a.details?.[q.id]
    if (v === undefined || v === null || v === '') continue
    const option = q.options?.find(o => o.value === String(v))
    rows.push({ label: q.label, value: option?.label ?? (typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v)) })
  }
  const addons = Object.entries(a.addons ?? {}) as Array<[string, number]>
  if (addons.length) rows.push({ label: 'Extras', value: addons.map(([k, n]) => (n > 1 ? `${itemLabel(k)} × ${n}` : itemLabel(k))).join(', ') })
  const loc = a.location
  if (loc) {
    const parts = [loc.town, loc.lat !== undefined && loc.lng !== undefined ? `pin ${loc.lat}, ${loc.lng}` : null].filter(Boolean)
    rows.push({ label: 'Where', value: parts.join(' · ') })
  }
  // Properties after the first (Phase B), one row each: "Property 2", "Hotels and lodges: Hotel · 50 rooms · Extras … · Naivasha"
  ;(Array.isArray(a.items) ? a.items : []).forEach((it: any, i: number) => {
    const m = modules[it?.moduleKey]
    // A split module (hospitals, schools...) is named by the tile its place belongs to
    const sector = Object.entries(SECTORS).find(([, x]) => x.module === it?.moduleKey && (x.values as readonly string[]).includes(String(it.details?.[x.question] ?? '')))
    const answers = (m?.questions ?? []).flatMap(q => {
      const v = it.details?.[q.id]
      if (v === undefined || v === null || v === '') return []
      if (sector && sector[1].question === q.id && sector[1].values.length === 1) return []   // the tile already says it
      return [q.options?.find(o => o.value === String(v))?.label ?? (typeof v === 'boolean' ? (v ? 'Yes' : 'No') : `${q.label} ${v}`)]
    })
    const extras = Object.entries(it.addons ?? {}) as Array<[string, number]>
    const where = it.location ? it.location.town ?? `pin ${it.location.lat}, ${it.location.lng}` : 'same place as the one before'
    rows.push({
      label: `Property ${i + 2}`,
      value: [(sector ? industryLabel(null, [`industry:${sector[0]}`]) : m?.label) ?? it?.moduleKey ?? 'Unknown', ...answers,
        extras.length ? `Extras: ${extras.map(([k, n]) => (n > 1 ? `${itemLabel(k)} × ${n}` : itemLabel(k))).join(', ')}` : null, where]
        .filter(Boolean).join(' · '),
    })
  })
  if (a.timing) rows.push({ label: 'When', value: TIMING_LABELS[a.timing] ?? a.timing })
  if (a.note) rows.push({ label: 'Note', value: a.note })
  return rows
}

