import { mergePanoAssets } from '../utils/panoAssets.js'
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { searchTerm } from '../utils/searchTerm.js'
import { parseWithSchema } from '../utils/validation.js'
import { LISTING_SELECT_FRAGMENT, mapListingRow } from '../utils/listingMapper.js'
import { mergeSceneGroups, publicAerialMaps } from './aerial.js'
import { mergeScenePlanPins, publicFloorPlans } from './floorPlans.js'
import { publicMapModel } from './mapModels.js'
import { publicVehicleSpins } from './vehicleViews.js'
import { publicJourneys } from './journeys.js'
import { ownerEntitlements } from '../utils/quotas.js'
import { shareImageFor, shareMeta, shareMetaKey, type ShareMeta } from '../utils/shareImage.js'
import { attachNadirCover, readNadirCover } from '../utils/nadirCover.js'
import { attachViewerOptions, readViewerOptions } from '../utils/viewerOptions.js'
import { mergeSpotlightUrls } from '../utils/spotlights.js'

const tourParamsSchema = z.object({
  slug: z.string().min(3).max(120).regex(/^[a-z0-9-]+$/, 'Invalid slug'),
})

const idParamsSchema = z.object({
  id: z.string().uuid(),
})

const listingsQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  type: z.enum(['all', 'residential', 'commercial', 'hospitality', 'education', 'automotive', 'land', 'other']).optional(),
  status: z.enum(['all', 'available', 'sold', 'rented']).optional(),
  transaction: z.enum(['all', 'sale', 'rent']).optional(),
  sort: z.enum(['newest', 'price_asc', 'price_desc']).optional(),
  q: z.string().max(200).optional(),
  price_min: z.string().regex(/^\d+$/).optional(),
  price_max: z.string().regex(/^\d+$/).optional(),
  beds_min: z.string().regex(/^\d+$/).optional(),
  baths_min: z.string().regex(/^\d+$/).optional(),
  area_min: z.string().regex(/^\d+$/).optional(),
  // Comma-separated UUIDs — powers the shareable "Collection" view
  // (/view/collection?ids=...), an explicit, sender-picked set of listings
  // rather than a saved filter. Bypasses the type/status/search filters and
  // the 'available'-only default below: someone sharing "here's what I
  // looked at" should still see a since-sold listing, not have it vanish.
  ids: z.string().max(2000).optional(),
})

export default async function publicRoutes(fastify: FastifyInstance) {

  // ── OWNER CHECK ──────────────────────────────────────────────
  // Lets the public buyer-facing detail screen (view/p/[slug].vue) show
  // inline owner-only editing without ever learning the owner's actual
  // user_id — the public /p/:slug response deliberately never includes it
  // (see migration-fix-public-tour-leak.sql). Auth required, so an
  // anonymous buyer never even calls this.
  fastify.get('/p/:slug/is-owner', { preHandler: fastify.authenticate }, async (req, reply) => {
    const params = parseWithSchema(reply, tourParamsSchema, (req as any).params)
    if (!params) return
    const user = req.user as any
    const userId = user.sub

    const { data: space } = await fastify.supabase
      .from('properties')
      .select('id')
      .or(`slug.eq.${params.slug},id.eq.${params.slug}`)
      .eq('user_id', userId)
      .maybeSingle()

    return reply.send({ isOwner: !!space })
  })

  // ── AUTHENTICATED TOUR PREVIEW ─────────────────────────────
  // Requires auth. Allows owners to preview their tour even if it's not published.
  fastify.get('/p/preview/:id', { preHandler: fastify.authenticate }, async (req, reply) => {
    const params = parseWithSchema(reply, idParamsSchema, (req as any).params)
    if (!params) return
    const user = req.user as any
    const userId = user.sub

    // Verify ownership and get slug
    const { data: space, error: spaceError } = await fastify.supabase
      .from('properties')
      .select('slug')
      .eq('id', params.id)
      .eq('user_id', userId)
      .single()

    if (spaceError || !space) {
      return reply.code(404).send({ statusMessage: 'Tour not found or access denied' })
    }

    // Direct query to fetch tour data bypassing the is_published check
    const { data: spaceData, error: spaceDataError } = await fastify.supabase
      .from('properties')
      .select(`
        *,
        property_360_settings (id, hfov_default, pitch_default, yaw_default, auto_rotate_enabled),
        scenes (
          id,
          name,
          order_index,
          raw_image_url,
          tile_manifest_url,
          tile_medium_manifest_url,
          tile_medium_cols,
          tile_medium_rows,
          tile_medium_ktx2_manifest_url,
          thumbnail_url,
          status,
          initial_yaw,
          initial_pitch,
          tile_cols,
          tile_rows,
          tiles_ready,
          width,
          height,
          position_x,
          position_y,
          hotspots!scene_id (
            *
          )
        )
      `)
      .eq('id', params.id)
      .single()

    if (spaceDataError || !spaceData) {
      // Owner-only route: say why, so a failing tour can be diagnosed.
      if (spaceDataError) fastify.log.error({ err: spaceDataError, spaceId: params.id }, 'preview tour query failed')
      const why = spaceDataError ? ` (${spaceDataError.code ?? 'error'}: ${spaceDataError.message})` : ''
      return reply.code(404).send({ statusMessage: `Tour data unavailable${why}` })
    }

    // Map to match the get_tour_data RPC output shape
    const formattedSpace = {
      ...spaceData,
      space_type: (spaceData as any).property_type,
      property_type: undefined
    }

    const formattedData = {
      space: formattedSpace,
      scenes: (spaceData as any).scenes.sort((a: any, b: any) => (a.order_index || 0) - (b.order_index || 0))
    }

    // Same rule as the public tour, so the owner's preview matches what visitors see.
    if (formattedSpace.branding_enabled || formattedSpace.lead_form_enabled) {
      const ent = await ownerEntitlements(fastify, userId)
      if (ent) {
        formattedSpace.branding_enabled = Boolean(formattedSpace.branding_enabled) && ent.branding
        formattedSpace.lead_form_enabled = Boolean(formattedSpace.lead_form_enabled) && ent.leadCapture
      }
    }

    const aerial_maps = await publicAerialMaps(fastify, params.id)
    await mergeSceneGroups(fastify, params.id, formattedData.scenes)
    await mergePanoAssets(fastify.supabase, params.id, formattedData.scenes)
    attachNadirCover(formattedSpace, await readNadirCover(fastify, params.id))
    const floor_plans = await publicFloorPlans(fastify, params.id)
    if (floor_plans.length) await mergeScenePlanPins(fastify, params.id, formattedData.scenes)
    const journeys = await publicJourneys(fastify, params.id)
    const map_model = await publicMapModel(fastify, params.id, formattedData.scenes)
    reply.header('X-Cache', 'BYPASS')
    return reply.send({ tour: { ...formattedData, aerial_maps, floor_plans, journeys, map_model } })
  })

  // ── SITEMAP DATA ──────────────────────────────────────────
  // Returns all published, public tour slugs + last-modified dates for sitemap generation.
  // Lightweight: only reads two columns, no RPC, no per-row auth check.
  fastify.get('/sitemap-data', {
    config: {
      rateLimit: { max: 10, timeWindow: '1 minute' },
    },
  }, async (req, reply) => {
    const { data, error } = await fastify.supabase
      .from('properties')
      .select('slug, updated_at')
      .eq('is_published', true)
      .eq('visibility', 'public')
      .not('slug', 'is', null)
      .order('updated_at', { ascending: false })
      .limit(50000)

    if (error) {
      return reply.code(500).send({ statusMessage: 'Failed to fetch sitemap data' })
    }

    reply.header('Cache-Control', 'public, s-maxage=3600')
    return reply.send({
      slugs: (data ?? []).map((row: any) => ({
        slug: row.slug as string,
        updated_at: row.updated_at as string,
      })),
    })
  })

  // ── PUBLIC LISTINGS FEED ───────────────────────────────────
  // Backs the Home tab (VIEWORA_2_PRODUCT_SPEC.md §6) — the buyer-facing
  // discovery surface that didn't exist before this endpoint. No auth
  // required. price_kes IS NOT NULL is the "must have a price to appear"
  // rule from §3.1 — enforced here at the query level, not as a DB
  // constraint, so it applies uniformly regardless of how a listing was
  // created.
  fastify.get('/listings', {
    config: {
      rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: (request: any) => request.ip },
    },
  }, async (req, reply) => {
    const query = parseWithSchema(reply, listingsQuerySchema, (req as any).query)
    if (!query) return

    const limit = Math.min(Number(query.limit) || 20, 50)
    const page = Math.max(Number(query.page) || 1, 1)
    const from = (page - 1) * limit
    const to = from + limit - 1

    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    const idList = query.ids
      ? query.ids.split(',').map((s) => s.trim()).filter((id) => uuidRe.test(id)).slice(0, 30)
      : null

    let builder = fastify.supabase
      .from('properties')
      .select(LISTING_SELECT_FRAGMENT, { count: 'exact' })
      .eq('is_published', true)
      .eq('visibility', 'public')
      .not('price_kes', 'is', null)

    if (idList) {
      // Collection view — an explicit, sender-picked set. No pagination, no
      // status/type/search filters: whatever's in the list is what shows.
      builder = builder.in('id', idList)
    } else {
      if (query.type && query.type !== 'all') builder = builder.eq('property_type', query.type)
      if (query.transaction && query.transaction !== 'all') builder = builder.eq('transaction_type', query.transaction)
      // Default to 'available' only — a buyer browsing the feed isn't looking
      // for sold/rented listings unless they explicitly ask to see everything.
      if (query.status && query.status !== 'all') builder = builder.eq('listing_status', query.status)
      else if (!query.status) builder = builder.eq('listing_status', 'available')
      // Search tab (§7) matches on location or title — a buyer typing
      // "Kilimani" or a car's make/model should both work.
      const q = searchTerm(query.q)
      if (q) builder = builder.or(`location_text.ilike.%${q}%,title.ilike.%${q}%`)
      if (query.price_min) builder = builder.gte('price_kes', Number(query.price_min))
      if (query.price_max) builder = builder.lte('price_kes', Number(query.price_max))
      if (query.beds_min) builder = builder.gte('bedrooms', Number(query.beds_min))
      if (query.baths_min) builder = builder.gte('bathrooms', Number(query.baths_min))
      if (query.area_min) builder = builder.gte('area_sqm', Number(query.area_min))

      if (query.sort === 'price_asc') builder = builder.order('price_kes', { ascending: true })
      else if (query.sort === 'price_desc') builder = builder.order('price_kes', { ascending: false })
      else builder = builder.order('created_at', { ascending: false })

      builder = builder.range(from, to)
    }

    const { data, error, count } = await builder

    if (error) {
      fastify.log.error(error, 'Failed to fetch public listings')
      return reply.code(500).send({ statusMessage: 'Failed to fetch listings' })
    }

    const listings = (data || []).map(mapListingRow)

    reply.header('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120')
    return reply.send({ data: listings, total: count ?? listings.length, page, limit })
  })

  // ── PUBLIC TOUR VIEWER ────────────────────────────────────
  // No auth required. Calls the get_tour_data() RPC which checks
  // is_published=true AND visibility='public' before returning anything.
  // ── LINK PREVIEW ─────────────────────────────────────────────
  // Title, description and picture for WhatsApp / Facebook / X crawlers, which give up on slow
  // pages. Answered from Redis (written by every GET /p/:slug); on a miss the tour is loaded once
  // the normal way, which also fills the cache.
  fastify.get('/p/:slug/share', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (request: any) => request.ip } },
  }, async (req, reply) => {
    const params = parseWithSchema(reply, tourParamsSchema, (req as any).params)
    if (!params) return
    const hit = fastify.redis ? await fastify.redis.get(shareMetaKey(params.slug)).catch(() => null) : null
    let meta: ShareMeta | null = hit ? JSON.parse(hit) : null
    if (!meta) {
      const res = await fastify.inject({ method: 'GET', url: `/p/${params.slug}` })
      if (res.statusCode === 404) return reply.code(404).send({ statusMessage: 'Tour not found' })
      if (res.statusCode !== 200) return reply.code(502).send({ statusMessage: 'Tour unavailable' })
      const body = res.json() as any
      const tour = body?.tour ?? body?.data?.tour
      if (!tour?.space) return reply.code(404).send({ statusMessage: 'Tour not found' })
      meta = shareMeta(tour, params.slug)
    }
    reply.header('Cache-Control', 'public, max-age=60')
    return reply.send(meta)
  })

  // ── EMBED POSTER ────────────────────────────────────────────
  // A host website can paint this image before the tour iframe has returned
  // any HTML. Prefer the share metadata Redis already holds; on a cold tour,
  // use one small property lookup (and only then one first-scene lookup)
  // instead of assembling the complete public-tour payload.
  const embedPosterOptions = {
    config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (request: any) => request.ip } },
  }
  const serveEmbedPoster = async (req: any, reply: any) => {
    const params = parseWithSchema(reply, tourParamsSchema, (req as any).params)
    if (!params) return

    let posterUrl = ''
    const cached = fastify.redis ? await fastify.redis.get(shareMetaKey(params.slug)).catch(() => null) : null
    if (cached) {
      try {
        const meta = JSON.parse(cached) as ShareMeta
        posterUrl = typeof meta.image?.url === 'string' ? meta.image.url : ''
      } catch { /* a bad cache entry falls through to the source rows */ }
    }

    if (!posterUrl) {
      const { data: space, error } = await fastify.supabase
        .from('properties')
        .select('id, cover_image_url')
        .eq('slug', params.slug)
        .eq('is_published', true)
        .eq('visibility', 'public')
        .maybeSingle()

      if (error) {
        fastify.log.error({ error, slug: params.slug }, 'Embed poster lookup failed')
        return reply.code(500).send({ statusMessage: 'Poster unavailable' })
      }
      if (!space) return reply.code(404).send({ statusMessage: 'Tour not found' })

      posterUrl = typeof (space as any).cover_image_url === 'string' ? (space as any).cover_image_url : ''
      if (!posterUrl) {
        const { data: firstScene } = await fastify.supabase
          .from('scenes')
          .select('thumbnail_url')
          .eq('space_id', (space as any).id)
          .not('thumbnail_url', 'is', null)
          .order('order_index', { ascending: true })
          .limit(1)
          .maybeSingle()
        posterUrl = typeof (firstScene as any)?.thumbnail_url === 'string' ? (firstScene as any).thumbnail_url : ''
      }
    }

    let poster: URL
    try {
      poster = new URL(posterUrl)
    } catch {
      return reply.code(404).send({ statusMessage: 'Poster unavailable' })
    }

    // Proxy only Viewora-controlled media hosts. Besides avoiding third-party
    // hotlink failures, the allowlist keeps this route from becoming an SSRF
    // proxy if an old property row contains an arbitrary URL.
    const host = poster.hostname.toLowerCase()
    const safeHost = host === 'media.viewora.software'
      || host.endsWith('.r2.dev')
      || host.endsWith('.supabase.co')
    if (poster.protocol !== 'https:' || !safeHost) {
      return reply.code(404).send({ statusMessage: 'Poster unavailable' })
    }

    try {
      const image = await fetch(poster, { redirect: 'error' })
      const contentType = image.headers.get('content-type') || ''
      const mediaType = contentType.split(';', 1)[0].trim().toLowerCase()
      const safeType = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'].includes(mediaType)
      const advertisedSize = Number(image.headers.get('content-length') || 0)
      if (!image.ok || !safeType || advertisedSize > 10_000_000) {
        return reply.code(502).send({ statusMessage: 'Poster unavailable' })
      }
      const body = Buffer.from(await image.arrayBuffer())
      if (body.length > 10_000_000) return reply.code(502).send({ statusMessage: 'Poster unavailable' })

      reply.header('Content-Type', contentType)
      reply.header('Content-Length', String(body.length))
      reply.header('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800')
      return reply.send(body)
    } catch (error) {
      fastify.log.warn({ error, slug: params.slug }, 'Embed poster fetch failed')
      return reply.code(502).send({ statusMessage: 'Poster unavailable' })
    }
  }
  // Keep the extensionless route for existing snippets. New embeds use .jpg so
  // Cloudflare's default static-file policy treats the response as cacheable.
  fastify.get('/embed/:slug/poster', embedPosterOptions, serveEmbedPoster)
  fastify.get('/embed/:slug/poster.jpg', embedPosterOptions, serveEmbedPoster)
  fastify.get('/embed/:slug/poster-v1.jpg', embedPosterOptions, serveEmbedPoster)

  fastify.get('/p/:slug', {
    config: {
      rateLimit: {
        max: 60,
        timeWindow: '1 minute',
        keyGenerator: (request: any) => request.ip,
      },
    },
  }, async (req, reply) => {
    const params = parseWithSchema(reply, tourParamsSchema, (req as any).params)
    if (!params) return
    fastify.log.info({ slug: params.slug }, 'Public tour request')
    const cacheKey = `tour:${params.slug}`
    const assembledCacheKey = `tour:assembled:v1:${params.slug}`

    // This is the payload the browser actually consumes, after gallery, owner,
    // maps, vehicle views and other public extras have been attached. The older
    // tour:<slug> cache below only skips the base RPC and still leaves several
    // database round trips on every request.
    const assembledCached = fastify.redis
      ? await fastify.redis.get(assembledCacheKey).catch(() => null)
      : null
    if (assembledCached) {
      try {
        const assembledTour = JSON.parse(assembledCached)
        reply.header('X-Cache', 'ASSEMBLED-HIT')
        reply.header('Server-Timing', 'tour-cache;desc="assembled-hit"')
        return reply.send({ tour: assembledTour })
      } catch {
        // A partial or stale Redis write must never make the public tour fail.
        void fastify.redis?.del(assembledCacheKey).catch(() => {})
      }
    }

    let data: any
    let cacheStatus: 'HIT' | 'MISS'

    // Serve from Redis cache when available — skips the Supabase RPC entirely
    const cached = fastify.redis ? await fastify.redis.get(cacheKey).catch(() => null) : null
    if (cached) {
      data = JSON.parse(cached)
      cacheStatus = 'HIT'
      fastify.log.info({ slug: params.slug }, 'Public tour cache HIT')
    } else {
      const { data: rpcData, error } = await fastify.supabase
        .rpc('get_tour_data', { p_slug: params.slug })

      if (error) {
        fastify.log.error({ error, slug: params.slug }, 'Public tour RPC error')
        throw error
      }

      if (!rpcData) {
        fastify.log.warn({ slug: params.slug }, 'Public tour not found in DB')
        return reply.code(404).send({ statusMessage: 'Tour not found' })
      }

      fastify.log.info({ slug: params.slug }, 'Public tour DB HIT')
      data = rpcData

      // Map property_type to space_type for consistency with the frontend
      if (data.space) {
        data.space.space_type = data.space.property_type
        delete data.space.property_type
      }

      cacheStatus = 'MISS'

      // Cache tour data for 1h — safe because invalidateSpaceCache() is called on every
      // publish, unpublish, scene update, hotspot change, and tile completion.
      if (fastify.redis) {
        void fastify.redis.setEx(cacheKey, 3600, JSON.stringify(data)).catch(() => {})
      }
    }

    // Social links, fresh like the gallery (the cached blob above has no hook for
    // them). Before the migration has run the column is missing: no icons.
    if (data.space?.id) {
      const { data: social } = await fastify.supabase
        .from('properties')
        .select('social_links')
        .eq('id', data.space.id)
        .maybeSingle()
      data.space.social_links = (social as any)?.social_links ?? {}
    }

    // Gallery photos are fetched fresh on every request rather than folded
    // into the cached RPC blob above — uploads.ts has no cache-invalidation
    // hook, so caching this would mean a newly processed gallery photo
    // could take up to an hour to appear.
    if (data.space?.id) {
      // These lookups don't depend on each other, so they run together. Run one
      // after another they cost ~2.5 s per request (a database round trip each);
      // in parallel the slowest one sets the time.
      const spaceId = data.space.id
      const [galleryRes, ownerRes, aerialMaps, floorPlans, vehicleSpins, journeys, , nadirCover, , viewerOptions, , mapModel] = await Promise.all([
        fastify.supabase
          .from('property_media')
          .select('id, public_url, is_primary, sort_order')
          .eq('property_id', spaceId)
          .eq('media_type', 'gallery_image')
          .eq('processing_status', 'complete')
          .order('is_primary', { ascending: false })
          .order('sort_order', { ascending: true }),
        // Same "fetch fresh, don't bake into the cached RPC blob" reasoning as
        // gallery — a seller editing their profile shouldn't wait for the tour
        // cache to expire to see it reflected. get_tour_data()'s 'space' object
        // deliberately never includes user_id (see migration-fix-public-tour-leak.sql)
        // so it's looked up here instead, never handed to the client directly — only
        // these public-safe profile fields are. No "Verified" or license fields:
        // Viewora has no verification/brokerage-licensing system to back them honestly.
        fastify.supabase
          .from('properties')
          .select('user_id, profiles:profiles!properties_user_id_fkey ( id, full_name, avatar_url, bio, company_name )')
          .eq('id', spaceId)
          .maybeSingle(),
        // Aerial plot maps — own table, not in the cached RPC blob.
        publicAerialMaps(fastify, spaceId),
        // Floor plans — same.
        publicFloorPlans(fastify, spaceId),
        // Exterior spins of a single car (each with its photos) — same.
        data.space.space_type === 'automotive' ? publicVehicleSpins(fastify, spaceId) : Promise.resolve([]),
        // Published guided visits (patient journeys) — same.
        publicJourneys(fastify, spaceId),
        // Scene categories — merged onto the scene objects (different field from the pins below).
        mergeSceneGroups(fastify, spaceId, data.scenes),
        // Tripod cover — same (and skipped before migration-nadir-cover.sql has run).
        readNadirCover(fastify, spaceId),
        // Object Spotlights: each scene that has some gets the URL of its file
        // (fetched by the tour only when that scene opens). Skipped before
        // migration-spotlights.sql has run.
        mergeSpotlightUrls(fastify, spaceId, data.scenes),
        // Viewer options (dock open or folded on arrival) — same, skipped before migration-viewer-options.sql.
        readViewerOptions(fastify, spaceId),
        // Single-image versions (panoAssets.ts) — merged onto the scenes; skipped before migration-add-pano-assets.sql.
        mergePanoAssets(fastify.supabase, spaceId, data.scenes),
        // 3D floor map (map_models) — null when FEATURE_MAP3D is off or before migration-map-models.sql.
        publicMapModel(fastify, spaceId, data.scenes),
      ])
      attachNadirCover(data.space, nadirCover)
      attachViewerOptions(data.space, viewerOptions)

      data.gallery = (galleryRes.data || []).map((r: any) => ({ id: r.id, url: r.public_url, is_primary: r.is_primary }))
      // Names of a car's detail photos ("Wheels"): own query, so a database without the
      // caption column (migration-car-tour-photos.sql not run yet) still serves the photos.
      if (data.space.space_type === 'automotive' && data.gallery.length) {
        const { data: caps, error: capsError } = await fastify.supabase
          .from('property_media').select('id, caption').in('id', data.gallery.map((g: any) => g.id))
        if (!capsError) {
          const byId = new Map((caps ?? []).map((c: any) => [c.id, c.caption ?? null]))
          data.gallery = data.gallery.map((g: any) => ({ ...g, caption: byId.get(g.id) ?? null }))
        }
      }
      // A car's VIN, make, model and trim: own query, so a database without these columns
      // (migration-vehicle-identity.sql not run yet) still serves the tour.
      if (data.space.space_type === 'automotive') {
        const { data: ident, error: identError } = await fastify.supabase
          .from('properties').select('vehicle_vin, vehicle_make, vehicle_model, vehicle_trim').eq('id', spaceId).maybeSingle()
        if (!identError && ident) data.space = { ...data.space, ...(ident as any) }
      }
      const ownerRow = ownerRes.data
      data.seller = (ownerRow as any)?.profiles ?? null
      data.aerial_maps = aerialMaps
      data.floor_plans = floorPlans
      data.map_model = mapModel
      data.journeys = journeys
      data.vehicle_spins = vehicleSpins
      // Older app builds read one flat list: give them the first spin.
      data.vehicle_views = (vehicleSpins as any[])[0]?.views ?? []

      // White-label and the lead form only while the owner's plan still includes
      // them. user_id is used here and never sent to the client.
      const ownerId = (ownerRow as any)?.user_id as string | undefined
      if ((data.space.branding_enabled || data.space.lead_form_enabled) && ownerId) {
        const ent = await ownerEntitlements(fastify, ownerId)
        if (ent) {
          data.space = {
            ...data.space,
            branding_enabled: Boolean(data.space.branding_enabled) && ent.branding,
            lead_form_enabled: Boolean(data.space.lead_form_enabled) && ent.leadCapture,
          }
        }
      }
      // Scene pins only exist when there are floor plans.
      if (data.floor_plans.length) await mergeScenePlanPins(fastify, spaceId, data.scenes)
      // Link-preview picture (1200×630, cached on the media CDN). Null on a first
      // render that takes too long; the page then uses its own image.
      data.share_image = await shareImageFor(fastify, data)
    } else {
      data.gallery = []
      data.seller = null
      data.aerial_maps = []
      data.floor_plans = []
      data.map_model = null
    }

    // Link-preview details for crawlers (GET /p/:slug/share), refreshed by every visit.
    if (fastify.redis && data.space) {
      void fastify.redis.setEx(shareMetaKey(params.slug), 7 * 86400, JSON.stringify(shareMeta(data, params.slug))).catch(() => {})
      // Keep the fully assembled view briefly. Mutations clear this key through
      // invalidateTourCache; the short TTL also bounds profile/entitlement drift.
      void fastify.redis.setEx(assembledCacheKey, 120, JSON.stringify(data)).catch(() => {})
    }

    reply.header('X-Cache', cacheStatus)
    reply.header('Server-Timing', `tour-cache;desc="assembled-miss", base-cache;desc="${cacheStatus.toLowerCase()}"`)
    return reply.send({ tour: data })
  })
}
