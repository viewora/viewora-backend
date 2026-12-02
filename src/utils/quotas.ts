import { FastifyInstance } from 'fastify'

// Statuses that allow uploading and publishing new content
const ACTIVE_STATUSES = ['active', 'trialing', 'trial'] as const

// Statuses that allow reading/viewing but block new uploads and publishing
const GRACE_STATUSES = ['grace_period', 'past_due'] as const

type SubStatus = typeof ACTIVE_STATUSES[number] | typeof GRACE_STATUSES[number] | 'expired' | 'canceled' | 'unpaid' | 'pending_payment'

/**
 * The plan couldn't be read (database error or timeout). Never treated as
 * "no subscription": that silently showed paying users the Free plan.
 * Answered as 503 so the app retries and says what happened.
 */
export class PlanUnavailableError extends Error {
  statusCode = 503
  code = 'PLAN_UNAVAILABLE'
  constructor(cause?: string) {
    super("We couldn't load your plan just now. Please try again in a moment.")
    this.name = 'PlanUnavailableError'
    if (cause) (this as any).cause = cause
  }
}

/** PostgREST's "no rows" from .single(): the user really has no subscription. */
export function isNoRows(error: { code?: string } | null | undefined): boolean {
  return error?.code === 'PGRST116'
}

export interface QuotaContext {
  plan: Record<string, any>
  subscription: Record<string, any> | null
  /** true when user can upload and publish */
  canWrite: boolean
  /** true when user is in grace period (reads OK, writes blocked) */
  isGrace: boolean
  /** true when user has no paid subscription at all */
  isFree: boolean
}

export async function checkUserQuota(fastify: FastifyInstance, userId: string): Promise<QuotaContext> {
  // Read from the billing:status Redis cache (same key written by GET /billing/status,
  // invalidated by billing webhooks and space create/delete). Avoids 2 DB queries on
  // every upload, space create, publish, and dashboard load.
  const redis = (fastify as any).redis as ReturnType<typeof import('redis').createClient> | null
  if (redis) {
    try {
      const cached = await redis.get(`billing:status:${userId}`)
      if (cached) {
        const { subscription: sub, plan } = JSON.parse(cached) as { subscription: any; plan: any }
        if (plan) {
          const status = sub?.status as SubStatus | undefined
          let effectiveStatus = status
          if (status === 'grace_period' && sub?.grace_period_ends_at) {
            if (new Date(sub.grace_period_ends_at) < new Date()) effectiveStatus = 'expired' as SubStatus
          }
          const canWrite = effectiveStatus ? (ACTIVE_STATUSES as readonly string[]).includes(effectiveStatus) : true
          const isGrace = effectiveStatus ? (GRACE_STATUSES as readonly string[]).includes(effectiveStatus) : false
          return { plan, subscription: sub || null, canWrite, isGrace, isFree: !sub }
        }
      }
    } catch { /* fall through to DB */ }
  }

  const { data: sub, error: subError } = await fastify.supabase
    .from('subscriptions')
    .select('*, plans(*)')
    .eq('user_id', userId)
    .single()

  // A failed read is not "no subscription": say so instead of handing out Free.
  if (subError && !isNoRows(subError)) throw new PlanUnavailableError(subError.message)

  if (!sub) {
    // No subscription row: the user is on the Free plan.
    const { data: freePlan, error: planError } = await fastify.supabase
      .from('plans')
      .select('*')
      .eq('slug', 'free')
      .single()

    if (planError || !freePlan) throw new PlanUnavailableError(planError?.message ?? 'Free plan not found in database')

    return {
      plan: {
        ...freePlan,
        max_active_spaces: freePlan.max_active_properties,
        max_active_properties: undefined
      },
      subscription: null,
      canWrite: true,
      isGrace: false,
      isFree: true,
    }
  }

  const status = sub.status as SubStatus

  // Grace period: check if the grace window has already expired
  let effectiveStatus = status
  if (status === 'grace_period' && sub.grace_period_ends_at) {
    const graceEnds = new Date(sub.grace_period_ends_at)
    if (graceEnds < new Date()) {
      effectiveStatus = 'expired'
    }
  }

  const canWrite = (ACTIVE_STATUSES as readonly string[]).includes(effectiveStatus)
  const isGrace = (GRACE_STATUSES as readonly string[]).includes(effectiveStatus)

  return {
    plan: {
      ...sub.plans,
      max_active_spaces: sub.plans.max_active_properties,
      max_active_properties: undefined
    },
    subscription: sub,
    canWrite,
    isGrace,
    isFree: false,
  }
}

/**
 * Fast pre-check for the tour limit so the API can answer with a friendly 403 before
 * inserting. Counts the user's real tours (drafts included) rather than trusting
 * usage_counters. The authoritative, race-free check is the properties_enforce_tour_limit
 * trigger (migration-tour-quota-enforcement.sql) — see isTourLimitError().
 */
export async function canCreateSpace(fastify: FastifyInstance, userId: string, quota?: QuotaContext): Promise<boolean> {
  const { plan } = quota ?? await checkUserQuota(fastify, userId)

  // NULL max_active_spaces means unlimited (used for custom/Enterprise plans)
  if (plan.max_active_spaces === null || plan.max_active_spaces === undefined) return true

  const { count, error } = await fastify.supabase
    .from('properties')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)

  // Fail open here: the DB trigger still enforces the limit on insert.
  if (error) return true
  return (count ?? 0) < plan.max_active_spaces
}

/** True when an insert into properties was rejected by the tour-limit trigger. */
export function isTourLimitError(error: { code?: string; message?: string } | null | undefined): boolean {
  return !!error && error.code === 'P0001' && (error.message ?? '').includes('TOUR_LIMIT_REACHED')
}

/** Scenes-per-tour quota. NULL max_scenes_per_tour means unlimited (custom/Enterprise plans). */
export async function canCreateScene(fastify: FastifyInstance, spaceId: string, plan: Record<string, any>): Promise<boolean> {
  const max = plan.max_scenes_per_tour
  if (max === null || max === undefined) return true

  const { count } = await fastify.supabase
    .from('scenes')
    .select('id', { count: 'exact', head: true })
    .eq('space_id', spaceId)

  return (count ?? 0) < max
}

/** Slug → display name of the next tier up, for upgrade-nudge copy in quota-rejection errors. */
export const UPGRADE_PATH: Record<string, string> = {
  free: 'Creator',
  creator: 'Professional',
  professional: 'Business',
  business: 'Enterprise',
}

export function quotaLimitMessage(plan: Record<string, any>, dimension: 'tours' | 'scenes'): string {
  const upgrade = plan.slug ? UPGRADE_PATH[plan.slug] : undefined
  if (dimension === 'scenes') {
    const base = `You've reached the ${plan.max_scenes_per_tour}-scene limit for the ${plan.name} plan.`
    return upgrade ? `${base} Upgrade to ${upgrade} for more scenes per tour.` : base
  }
  const base = `You've reached the ${plan.max_active_spaces}-active-tour limit for the ${plan.name} plan.`
  return upgrade ? `${base} Upgrade to ${upgrade} for more active tours.` : base
}

/**
 * Checks a plan entitlement. Boolean columns on `plans` (e.g. lead_capture_enabled) take
 * precedence; falls back to the `features` jsonb column (array of keys, or {key: bool} map)
 * for entitlements that don't have a dedicated column.
 */
export function planHasFeature(plan: Record<string, any>, feature: string): boolean {
  if (Object.prototype.hasOwnProperty.call(plan, feature) && plan[feature] !== null) {
    return Boolean(plan[feature])
  }
  const features = plan.features
  if (Array.isArray(features)) return features.includes(feature)
  if (features && typeof features === 'object') return Boolean(features[feature])
  return false
}

export async function checkStorageQuota(
  fastify: FastifyInstance,
  userId: string,
  newFileSize: number,
  existingPlan?: Record<string, any>,
): Promise<boolean> {
  const plan = existingPlan ?? (await checkUserQuota(fastify, userId)).plan

  const { data: counter } = await fastify.supabase
    .from('usage_counters')
    .select('storage_used_bytes')
    .eq('user_id', userId)
    .single()

  const currentUsage = Number(counter?.storage_used_bytes || 0)
  const maxBytes = Number(plan.max_storage_bytes || 0)

  return (currentUsage + newFileSize) <= maxBytes
}

/** Check single-file size against plan's per-upload limit */
export function checkFileSizeLimit(plan: Record<string, any>, fileSize: number): boolean {
  const maxUpload = Number(plan.max_upload_bytes || 262144000) // default 250 MB
  return fileSize <= maxUpload
}

export function isValidFileType(contentType: string, mediaType: string): boolean {
  const allowedImages = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp']

  if (['panorama', 'gallery', 'gallery_image', 'thumb', 'thumbnail', 'logo', 'branding_logo', 'floor_plan', 'avatar', 'vehicle_view'].includes(mediaType)) {
    return allowedImages.includes(contentType)
  }

  if (mediaType === 'floor_plan_image') {
    return ['image/jpeg', 'image/jpg', 'image/png'].includes(contentType)
  }

  if (mediaType === 'audio') {
    return ['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/ogg', 'audio/mp4'].includes(contentType)
  }

  return false
}

/**
 * What a tour owner's plan includes *right now*, for features that a space
 * switches on itself (white-label, lead form). Those space flags are only
 * checked when the owner turns them on, so a later downgrade or lapsed
 * subscription would otherwise keep them for good. Public routes call this to
 * treat the flag as off in that case.
 *
 * Grace-period owners keep their features (they have paid and are still being
 * billed). Returns null when the plan can't be read: callers then leave the
 * stored flags alone rather than strip a paying customer's features because of
 * a short database outage.
 */
export interface OwnerEntitlements {
  branding: boolean
  leadCapture: boolean
}

export async function ownerEntitlements(fastify: FastifyInstance, userId: string): Promise<OwnerEntitlements | null> {
  try {
    const { plan, canWrite, isGrace } = await checkUserQuota(fastify, userId)
    const paid = canWrite || isGrace
    return {
      branding: Boolean(plan?.branding_customization_enabled) && paid,
      leadCapture: Boolean(plan?.lead_capture_enabled) && paid,
    }
  } catch (err: any) {
    fastify.log.warn({ err: err?.message, userId }, 'ownerEntitlements: could not read plan')
    return null
  }
}

/** White-label only: true/false, or null when the plan can't be read. */
export async function brandingEntitled(fastify: FastifyInstance, userId: string): Promise<boolean | null> {
  return (await ownerEntitlements(fastify, userId))?.branding ?? null
}
