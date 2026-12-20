import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parseWithSchema } from '../utils/validation.js'
import { requireAdmin, auditLog } from './admin.js'
import {
  forgetStaff, permissionsOf, ROLE_LABELS, staffGuard, staffRoleSchema, STAFF_ROLES,
} from '../utils/staffRoles.js'
import { PERMISSIONS as QUOTE_PERMISSIONS, type Permission as QuotePermission } from '../quote/staffAuth.js'
import { financePermissionsOf } from '../finance/permissions.js'

// Who is signed in and what they may do, and the Team page: who has which role.
// People get into the admin by profiles.is_admin; this only decides what they may do there.

const userParams = z.object({ userId: z.string().uuid() })
const addBody = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: staffRoleSchema,
  display_name: z.string().trim().min(1).max(80),
})
const staffBody = z.object({
  role: staffRoleSchema,
  display_name: z.string().trim().min(1).max(80),
  active: z.boolean().default(true),
})

export default async function adminStaffRoutes(fastify: FastifyInstance) {
  const guard = staffGuard(fastify)
  fastify.addHook('preHandler', async (request, reply) => {
    await requireAdmin(fastify, request, reply)
    if (reply.sent) return
    await guard(request, reply)
  })

  // GET /admin/me: the role and permissions the admin UI uses to show or hide things.
  // Hiding is only for tidiness: every route checks the permission again.
  fastify.get('/me', async (request, reply) => {
    const me = request.staff!
    // The quote engine reads roles the same way, except that an admin with no
    // staff row is read-only there (its rule from before platform roles)
    const quoteRole = me.inactive ? null : me.legacy ? 'viewer' : me.role
    const quote = quoteRole
      ? (Object.keys(QUOTE_PERMISSIONS) as QuotePermission[]).filter(p => QUOTE_PERMISSIONS[p].includes(quoteRole)).map(p => `quote:${p}`)
      : []
    return reply.send({
      success: true,
      data: {
        id: me.id,
        role: me.role,
        role_label: ROLE_LABELS[me.role].label,
        legacy: me.legacy,
        display_name: me.displayName,
        permissions: [...permissionsOf(me), ...quote, ...(me.inactive ? [] : financePermissionsOf(me.role))],
      },
    })
  })

  // GET /admin/staff: everyone who can sign in to the admin, with their role
  fastify.get('/staff', async (_request, reply) => {
    const [{ data: admins, error }, { data: rows, error: rowsError }] = await Promise.all([
      fastify.supabase.from('profiles').select('id, email, full_name, created_at').eq('is_admin', true).order('created_at'),
      fastify.supabase.from('qe_staff').select('user_id, display_name, role, active, created_at'),
    ])
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Could not load the team' })
    }
    const byId = new Map((rows ?? []).map((r: any) => [r.user_id, r]))
    return reply.send({
      success: true,
      data: {
        // Without the staff table nobody can be given a role yet
        roles_ready: !rowsError,
        roles: STAFF_ROLES.map(r => ({ value: r, ...ROLE_LABELS[r] })),
        people: (admins ?? []).map((p: any) => {
          const row: any = byId.get(p.id)
          return {
            id: p.id,
            email: p.email,
            name: row?.display_name ?? p.full_name ?? null,
            role: row ? row.role : null,           // null = no role yet: full access, as before roles
            active: row ? row.active !== false : true,
            since: p.created_at,
          }
        }),
      },
    })
  })

  // PUT /admin/staff/:userId: give someone a role (administrators only)
  fastify.put('/staff/:userId', async (request, reply) => {
    const params = parseWithSchema(reply, userParams, request.params)
    if (!params) return
    const body = parseWithSchema(reply, staffBody, request.body)
    if (!body) return
    const me = request.staff!
    if (params.userId === me.id && (body.role !== 'admin' || !body.active)) {
      return reply.code(409).send({ code: 'SELF_DEMOTE', statusMessage: 'You cannot take away your own administrator role. Ask another administrator.' })
    }
    const { data: profile } = await fastify.supabase.from('profiles').select('id, is_admin').eq('id', params.userId).maybeSingle()
    if (!profile || !(profile as any).is_admin) {
      return reply.code(404).send({ statusMessage: 'That person cannot sign in to the admin. Mark them as staff first.' })
    }
    const { data: before } = await fastify.supabase.from('qe_staff').select('role, active').eq('user_id', params.userId).maybeSingle()
    const { error } = await fastify.supabase.from('qe_staff')
      .upsert({ user_id: params.userId, role: body.role, display_name: body.display_name, active: body.active }, { onConflict: 'user_id' })
    if (error) {
      fastify.log.error(error)
      if ((error as any).code === '23514') return reply.code(503).send({ statusMessage: 'This role needs a database update first (migration-staff-roles.sql).' })
      if ((error as any).code === '42P01' || (error as any).code === 'PGRST205') return reply.code(503).send({ statusMessage: 'Roles need the quote engine staff table first (migration-quote-engine-001.sql).' })
      return reply.code(500).send({ statusMessage: 'Could not save the role. Nothing was changed.' })
    }
    forgetStaff(params.userId)
    await auditLog(fastify, request, 'set_staff_role', 'user', params.userId, { before: before ?? null, after: body })
    return reply.send({ success: true, data: { id: params.userId, ...body } })
  })

  // POST /admin/staff: give an existing Viewora account admin access, with a role
  fastify.post('/staff', async (request, reply) => {
    const body = parseWithSchema(reply, addBody, request.body)
    if (!body) return
    const { data: profile } = await fastify.supabase.from('profiles')
      .select('id, email, is_admin').ilike('email', body.email).maybeSingle()
    if (!profile) {
      return reply.code(404).send({ code: 'NO_ACCOUNT', statusMessage: `No Viewora account uses ${body.email}. Ask them to sign up at app.viewora.software first, then add them here.` })
    }
    const p = profile as any
    // Role first: if it fails, they never get in with full (no-role) access
    const { error: roleError } = await fastify.supabase.from('qe_staff')
      .upsert({ user_id: p.id, role: body.role, display_name: body.display_name, active: true }, { onConflict: 'user_id' })
    if (roleError) {
      fastify.log.error(roleError)
      if ((roleError as any).code === '23514') return reply.code(503).send({ statusMessage: 'This role needs a database update first (migration-staff-roles.sql). Nothing was changed.' })
      return reply.code(500).send({ statusMessage: 'Could not save the role. Nothing was changed.' })
    }
    if (!p.is_admin) {
      const { error } = await fastify.supabase.from('profiles').update({ is_admin: true }).eq('id', p.id)
      if (error) {
        fastify.log.error(error)
        return reply.code(500).send({ statusMessage: 'The role was saved but admin access was not given. Try again.' })
      }
    }
    forgetStaff(p.id)
    await auditLog(fastify, request, 'add_staff', 'user', p.id, { email: p.email, role: body.role, was_admin: !!p.is_admin })
    return reply.send({ success: true, data: { id: p.id, email: p.email, role: body.role, already_admin: !!p.is_admin } })
  })

  // DELETE /admin/staff/:userId: take away admin access (their Viewora account stays)
  fastify.delete('/staff/:userId', async (request, reply) => {
    const params = parseWithSchema(reply, userParams, request.params)
    if (!params) return
    if (params.userId === request.staff!.id) {
      return reply.code(409).send({ code: 'SELF_REMOVE', statusMessage: 'You cannot remove your own admin access. Ask another administrator.' })
    }
    const { data: profile } = await fastify.supabase.from('profiles').select('id, email, is_admin').eq('id', params.userId).maybeSingle()
    if (!profile || !(profile as any).is_admin) return reply.code(404).send({ statusMessage: 'That person does not have admin access.' })
    const { error } = await fastify.supabase.from('profiles').update({ is_admin: false }).eq('id', params.userId)
    if (error) {
      fastify.log.error(error)
      return reply.code(500).send({ statusMessage: 'Could not remove admin access. Nothing was changed.' })
    }
    // Switch off the staff row too, so quote-engine work they own shows them as inactive
    await fastify.supabase.from('qe_staff').update({ active: false }).eq('user_id', params.userId)
    forgetStaff(params.userId)
    await auditLog(fastify, request, 'remove_staff', 'user', params.userId, { email: (profile as any).email })
    return reply.send({ success: true, data: { removed: true } })
  })
}
