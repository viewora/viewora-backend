// Industries that were on the form before they had a pricing module
// (Phase 4c gave each one). The form still falls back to "other" with an
// industry:<key> tag if a module is switched off, and requests made before
// 4c carry that tag, so the hints stay valid.
export const PLANNED_INDUSTRIES = ['restaurants', 'developers', 'malls', 'institutions', 'farms'] as const

// Form tiles that share a module and only narrow its first question
// (Phase C: "Offices, schools and clinics" split by the kind of place).
// Prices come from the module's own options, so nothing here costs anything.
export const SECTORS = {
  healthcare: { module: 'institutions', question: 'kind', values: ['clinic', 'vet', 'pharmacy', 'lab', 'hospital'] },
  schools: { module: 'institutions', question: 'kind', values: ['school'] },
  offices: { module: 'institutions', question: 'kind', values: ['office', 'coworking', 'government', 'museum'] },
  worship: { module: 'institutions', question: 'kind', values: ['worship'] },
} as const
export type SectorKey = keyof typeof SECTORS
export const SECTOR_KEYS = Object.keys(SECTORS) as SectorKey[]
// Every tag the form may put on a request as industry:<key>
export const INDUSTRY_HINTS = [...PLANNED_INDUSTRIES, ...SECTOR_KEYS] as const

// Who is asking, for organisations: wording and who staff talk to; never the price
export const ORG_ROLES = ['facilities', 'procurement', 'comms', 'leadership', 'other'] as const
export type OrgRole = typeof ORG_ROLES[number]
export const ORG_ROLE_LABELS: Record<OrgRole, string> = {
  facilities: 'Facilities or estates', procurement: 'Procurement or purchasing', comms: 'Marketing or communications',
  leadership: 'Administrator, director or owner', other: 'Something else',
}
// The client type the engine keys questions on, for each role
export const ROLE_CLIENT_TYPE: Record<OrgRole, 'owner' | 'manager' | 'other'> = {
  facilities: 'manager', procurement: 'manager', comms: 'manager', leadership: 'owner', other: 'other',
}

// Names staff see in alerts and the admin, the same as the form shows.
// (The form has its own translatable copy of these.)
const INDUSTRY_LABELS: Record<string, string> = {
  homes: 'Homes and real estate',
  airbnb: 'Airbnb and short-stay',
  hotels: 'Hotels and lodges',
  vehicles: 'Car dealers and hire',
  other: 'Something else',
  restaurants: 'Restaurants and venues',
  developers: 'Developers and land',
  malls: 'Malls and retail',
  institutions: 'Offices, schools and clinics',
  healthcare: 'Hospitals and clinics',
  schools: 'Schools and universities',
  offices: 'Offices and co-working',
  worship: 'Places of worship',
  farms: 'Farms and factories',
  wayfinding: 'Venue maps and wayfinding',
  floorplans: 'Floor plans',
}

export const CLIENT_TYPE_LABELS: Record<string, string> = {
  owner: 'Owner', agent: 'Agent', developer: 'Developer', manager: 'Manager',
  marketer: 'Marketing agency', other: 'Something else',
}

export const industryHint = (flags: string[]) => flags.find(f => f.startsWith('industry:'))?.slice('industry:'.length) ?? null

export function industryLabel(moduleKey: string | null | undefined, flags: string[], moduleLabel?: string): string {
  const key = industryHint(flags) ?? moduleKey
  return (key && INDUSTRY_LABELS[key]) || moduleLabel || 'Unknown'
}
