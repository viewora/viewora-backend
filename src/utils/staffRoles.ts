import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

/**
 * Staff roles for the whole admin. One role per person, stored in qe_staff.role
 * (the quote engine's staff table; migration-staff-roles.sql widens its roles).
 *
 * Every admin request is already checked twice before it gets here: the admin
 * server checks the Supabase session and profiles.is_admin, and the backend checks
 * the shared admin secret. This adds the third check: what this person's role may do.
 *
 * An admin with NO staff row keeps full access, exactly as before roles existed,
 * so turning this on locks nobody out. Give them a role on the Team page to narrow it.
 */
export const STAFF_ROLES = ['admin', 'operations', 'sales', 'finance', 'capture', 'editor', 'developer', 'viewer'] as const
export type StaffRoleName = typeof STAFF_ROLES[number]
export const staffRoleSchema = z.enum(STAFF_ROLES)

export type PlatformPermission =
  | 'platform:read'   // dashboard, users, tours, media, analytics (read only)
  | 'enquiries:read'  // tour enquiries and capture requests: visitors' personal data
  | 'enquiries:write' // change, delete or export enquiries and capture requests
  | 'users:write'     // profiles, suspension, sessions, emails to one user, notes, moving tours
  | 'billing:write'   // subscriptions, gifts, plans
  | 'tours:write'     // publish, transfer, delete tours; scenes; content reports
  | 'media:write'     // reprocess, delete, purge files
  | 'queue:write'     // pause, resume, retry, clear processing jobs
  | 'system:read'     // system health, clean-up health, queue internals
  | 'audit:read'
  | 'email:broadcast' // email every user
  | 'staff:write'     // give people roles
  | 'partners:manage' // Partner API keys and listings
  | 'selfhost:manage' // self-hosting licences

const ALL: StaffRoleName[] = [...STAFF_ROLES]
export const PLATFORM_PERMISSIONS: Record<PlatformPermission, StaffRoleName[]> = {
  'platform:read': ALL,
  'enquiries:read': ['admin', 'operations', 'sales'],
  'enquiries:write': ['admin', 'operations', 'sales'],
  'users:write': ['admin', 'operations'],
  'billing:write': ['admin', 'finance'],
  'tours:write': ['admin', 'operations', 'editor'],
  'media:write': ['admin', 'operations', 'editor', 'developer'],
  'queue:write': ['admin', 'operations', 'developer'],
  'system:read': ['admin', 'operations', 'developer'],
  'audit:read': ['admin'],
  'email:broadcast': ['admin'],
  'staff:write': ['admin'],
  'partners:manage': ['admin'],
  'selfhost:manage': ['admin', 'operations'],
}

export const ROLE_LABELS: Record<StaffRoleName, { label: string; summary: string }> = {
  admin: { label: 'Administrator', summary: 'Everything, including roles, broadcasts and the audit log. For the CEO and system admins.' },
  operations: { label: 'Operations', summary: 'Users, tours, scenes, media, the queue, enquiries and capture jobs. For the COO.' },
  sales: { label: 'Sales & office', summary: 'Enquiries, capture requests and quote leads. Reads the rest.' },
  finance: { label: 'Finance', summary: 'Subscriptions, plans, recording job payments and exports. Reads the rest.' },
  capture: { label: 'Capture team', summary: 'Reads tours and capture jobs (addresses, dates). Changes nothing.' },
  editor: { label: 'Editing team', summary: 'Tours, scenes and media; reads capture jobs and marks tours delivered.' },
  developer: { label: 'Developer', summary: 'Processing queue, media fixes and system health. No personal data.' },
  viewer: { label: 'Read only', summary: 'Can look at tours, users and reports but change nothing.' },
}

/** Which permission a platform route needs. Unlisted writes are admin-only (fail closed). */
const ROUTES: Record<string, PlatformPermission> = {
  'GET /admin/overview': 'platform:read',
  'GET /admin/users': 'platform:read',
  'GET /admin/users/:id': 'platform:read',
  'GET /admin/users/:id/notes': 'platform:read',
  'GET /admin/users/:id/subscription-history': 'platform:read',
  'PATCH /admin/users/:id/profile': 'users:write',
  'PATCH /admin/users/:id/suspend': 'users:write',
  'DELETE /admin/users/:id': 'staff:write',
  'POST /admin/users/:id/send-reset-email': 'users:write',
  'POST /admin/users/:id/transfer-spaces': 'users:write',
  'POST /admin/users/:id/notes': 'users:write',
  'DELETE /admin/users/:id/notes/:noteId': 'users:write',
  'POST /admin/users/:id/recalculate-usage': 'users:write',
  'POST /admin/users/:id/revoke-sessions': 'users:write',
  'POST /admin/users/:id/verify-email': 'users:write',
  'GET /admin/subscriptions': 'platform:read',
  'PATCH /admin/users/:id/subscription': 'billing:write',
  'POST /admin/users/:id/subscription/gift': 'billing:write',
  'DELETE /admin/users/:id/subscription': 'billing:write',
  'GET /admin/plans': 'platform:read',
  'POST /admin/plans': 'billing:write',
  'PATCH /admin/plans/:id': 'billing:write',
  'DELETE /admin/plans/:id': 'billing:write',
  'GET /admin/spaces': 'platform:read',
  'GET /admin/spaces/:id': 'platform:read',
  'PATCH /admin/spaces/:id': 'tours:write',
  'DELETE /admin/spaces/:id': 'tours:write',
  'POST /admin/spaces/:id/transfer': 'tours:write',
  'GET /admin/spaces/:id/scenes': 'platform:read',
  'GET /admin/spaces/:id/sibling-tours': 'platform:read',
  'PUT /admin/spaces/:id/scenes/order': 'tours:write',
  'PUT /admin/spaces/:id/start-scene': 'tours:write',
  'PATCH /admin/scenes/:sceneId': 'tours:write',
  'POST /admin/spaces/:id/scenes/transfer': 'tours:write',
  'POST /admin/scenes/retile': 'media:write',
  'GET /admin/media': 'platform:read',
  'POST /admin/media/:id/reprocess': 'media:write',
  'DELETE /admin/media/:id': 'media:write',
  'POST /admin/media/purge-orphans': 'media:write',
  'POST /admin/failed-media/cleanup': 'media:write',
  'GET /admin/cleanup-health': 'system:read',
  'GET /admin/failed-jobs': 'platform:read',
  'GET /admin/queue-stats': 'platform:read',
  'GET /admin/queue/job/:jobId': 'system:read',
  'POST /admin/queue/pause': 'queue:write',
  'POST /admin/queue/resume': 'queue:write',
  'POST /admin/retry-all-failed': 'queue:write',
  'DELETE /admin/failed-jobs/all': 'queue:write',
  'GET /admin/leads': 'enquiries:read',
  'GET /admin/leads/export': 'enquiries:write',
  'DELETE /admin/leads/:id': 'enquiries:write',
  'POST /admin/leads/bulk-delete': 'enquiries:write',
  'GET /admin/capture-requests': 'enquiries:read',
  'PATCH /admin/capture-requests/:id': 'enquiries:write',
  'DELETE /admin/capture-requests/:id': 'enquiries:write',
  'GET /admin/reports': 'platform:read',
  'PATCH /admin/reports/:id': 'tours:write',
  'DELETE /admin/reports/:id': 'tours:write',
  'POST /admin/email/send': 'users:write',
  'POST /admin/email/broadcast': 'email:broadcast',
  'GET /admin/analytics/platform': 'platform:read',
  'GET /admin/analytics/storage': 'platform:read',
  'GET /admin/system-health': 'system:read',
  'GET /admin/audit-log': 'audit:read',
  'GET /admin/me': 'platform:read',
  'GET /admin/staff': 'platform:read',
  'PUT /admin/staff/:userId': 'staff:write',
  'POST /admin/staff': 'staff:write',
  'DELETE /admin/staff/:userId': 'staff:write',
}

export function permissionFor(method: string, url: string | undefined): PlatformPermission {
  const hit = url ? ROUTES[`${method.toUpperCase()} ${url}`] : undefined
  if (hit) return hit
  return method.toUpperCase() === 'GET' ? 'platform:read' : 'staff:write'
}

export interface StaffIdentity { id: string; role: StaffRoleName; legacy: boolean; displayName: string | null; inactive?: boolean }

declare module 'fastify' {
  interface FastifyRequest { staff?: StaffIdentity }
}

const uuid = z.string().uuid()
const cache = new Map<string, { at: number; value: StaffIdentity }>()
const TTL_MS = 30_000

export function forgetStaff(userId?: string) {
  if (userId) cache.delete(userId); else cache.clear()
}

/**
 * The caller's role. No staff row, or no staff table yet, means legacy full access
 * (what every admin had before roles). Any other lookup failure returns null:
 * the request is refused rather than risk giving a restricted person more.
 */
export async function loadStaff(fastify: FastifyInstance, adminId: string): Promise<StaffIdentity | null> {
  const hit = cache.get(adminId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  const legacy: StaffIdentity = { id: adminId, role: 'admin', legacy: true, displayName: null }
  let value = legacy
  if ((fastify as any).supabase) {
    let data: any, error: any
    try {
      ({ data, error } = await fastify.supabase.from('qe_staff')
        .select('role, display_name, active').eq('user_id', adminId).maybeSingle())
    } catch (err) { error = err }
    if (error) {
      const missingTable = ['42P01', 'PGRST205'].includes(error.code)
      if (!missingTable) {
        fastify.log.error({ error }, 'staff role lookup failed')
        return null
      }
    } else if (data) {
      const role = staffRoleSchema.safeParse(data.role)
      // An unknown role is read only; a deactivated person keeps nothing (see can())
      value = { id: adminId, role: role.success ? role.data : 'viewer', legacy: false, displayName: data.display_name ?? null }
      if (data.active === false) value.inactive = true
    }
  }
  cache.set(adminId, { at: Date.now(), value })
  return value
}

export function can(staff: StaffIdentity | undefined, permission: PlatformPermission): boolean {
  if (!staff || staff.inactive) return false
  return PLATFORM_PERMISSIONS[permission].includes(staff.role)
}

export function permissionsOf(staff: StaffIdentity): PlatformPermission[] {
  return (Object.keys(PLATFORM_PERMISSIONS) as PlatformPermission[]).filter(p => can(staff, p))
}

/**
 * preHandler for /admin plugins: run after the admin secret check.
 * `fixed` = every route in the plugin needs this permission (partners, self-hosting).
 */
export function staffGuard(fastify: FastifyInstance, fixed?: PlatformPermission) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (reply.sent) return
    const adminId = uuid.safeParse(request.headers['x-admin-id'])
    if (!adminId.success) {
      return reply.code(401).send({ code: 'NO_STAFF_ID', statusMessage: 'Sign in again: your staff identity was missing.' })
    }
    const staff = await loadStaff(fastify, adminId.data)
    if (!staff) return reply.code(503).send({ code: 'ROLE_CHECK_FAILED', statusMessage: 'Could not check your role just now. Try again in a minute.' })
    request.staff = staff
    const permission = fixed ?? permissionFor(request.method, request.routeOptions.url)
    if (!can(staff, permission)) {
      return reply.code(403).send({
        code: 'FORBIDDEN',
        permission,
        statusMessage: `Your role (${ROLE_LABELS[staff.role].label}) cannot do this. Ask an administrator if you need it.`,
      })
    }
  }
}
