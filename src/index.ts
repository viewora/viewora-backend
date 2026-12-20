process.stdout.write('🚀 Node.js process started - evaluating src/index.ts\n')
process.stdout.write(`📦 Build timestamp: ${new Date().toISOString()}\n`)

import Fastify, { FastifyError } from 'fastify'
import cors from '@fastify/cors'
import compress from '@fastify/compress'
import dotenv from 'dotenv'
import rawBody from 'fastify-raw-body'
import { trustProxy } from './utils/trustedProxy.js'
import rateLimit from '@fastify/rate-limit'
import { randomUUID } from 'crypto'

import authPlugin from './plugins/auth.js'
import redisPlugin from './plugins/redis.js'
import supabasePlugin from './plugins/supabase.js'
import s3Plugin from './plugins/s3.js'
import whatsappPlugin from './plugins/whatsapp.js'

import spaceRoutes from './routes/spaces.js'
import billingRoutes from './routes/billing.js'
import uploadsRoutes from './routes/uploads.js'
import leadsRoutes from './routes/leads.js'
import routeGapsRoutes from './routes/routeGaps.js'
import reportsRoutes from './routes/reports.js'
import analyticsRoutes from './routes/analytics.js'
import dashboardRoutes from './routes/dashboard.js'
import profileRoutes from './routes/profile.js'
import maintenanceRoutes from './routes/maintenance.js'
import adminRoutes from './routes/admin.js'
import adminScenesRoutes from './routes/adminScenes.js'
import adminStaffRoutes from './routes/adminStaff.js'
import financeAdminRoutes from './routes/financeAdmin.js'
import scenesRoutes from './routes/scenes.js'
import sceneReplaceRoutes from './routes/sceneReplace.js'
import hotspotsRoutes from './routes/hotspots.js'
import aerialRoutes from './routes/aerial.js'
import floorPlanRoutes from './routes/floorPlans.js'
import mapIntelligenceRoutes from './routes/mapIntelligence.js'
import journeyRoutes from './routes/journeys.js'
import spotlightRoutes from './routes/spotlights.js'
import vehicleViewRoutes from './routes/vehicleViews.js'
import spinLookRoutes from './routes/spinLook.js'
import carTourRoutes from './routes/carTour.js'
import publicRoutes from './routes/public.js'
import sellersRoutes from './routes/sellers.js'
import cronRoutes from './routes/cron.js'
import emailPreferencesRoutes from './routes/emailPreferences.js'
import autolinkRoutes from './routes/autolink.js'
import aiAssistantRoutes from './routes/aiAssistant.js'
import retouchRoutes from './routes/retouch.js'
import lightRoutes from './routes/light.js'
import blurRoutes from './routes/blur.js'
import captureRoutes from './routes/capture.js'
import quoteRoutes from './routes/quote.js'
import quoteAdminRoutes from './routes/quoteAdmin.js'
import quoteStaffAppRoutes from './routes/quoteStaffApp.js'
import partnerApiRoutes from './routes/partnerApi.js'
import partnerAdminRoutes from './routes/partnerAdmin.js'
import partnerPublicRoutes from './routes/partnerPublic.js'
import selfHostRoutes from './routes/selfHost.js'
import selfHostAdminRoutes from './routes/selfHostAdmin.js'
import { keepsOwnShape } from './utils/ownShapeRoutes.js'
import tilesRoutes from './routes/tiles.js'
import whatsappRoutes from './routes/whatsapp.js'
import telegramRoutes from './routes/telegram.js'
import internalConversationsRoutes from './routes/internal/conversations.js'
import savedRoutes from './routes/saved.js'
import collectionRoutes from './routes/collections.js'
import claimRoutes from './routes/claim.js'
import { createUploadQueue } from './queues/upload.queue.js'
import type { Queue } from 'bullmq'
import { getMetrics } from './utils/metrics.js'
import { cleanupTasks, executeCleanupTask } from './utils/cleanup-scheduler.js'
import { initSentry } from './utils/sentry.js'
import { initMonitoring, captureException as captureMonitoringException } from './utils/monitoring.js'

dotenv.config()
// initSentry is async (dynamic ESM import) — fire-and-forget; errors are caught internally
void initSentry()
// initMonitoring initializes PostHog (if configured)
void initMonitoring()

// Extend FastifyInstance with uploadQueue decorator
declare module 'fastify' {
  interface FastifyInstance {
    uploadQueue?: Queue
    cleanupIntervals?: NodeJS.Timeout[]
  }
}

// Fail fast on startup if required env vars are missing
const REQUIRED_ENV = [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_KEY',
  'R2_ACCOUNT_ID',
  'R2_BUCKET_NAME',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
]
const missing = REQUIRED_ENV.filter(k => !process.env[k])
if (missing.length) {
  process.stdout.write(`❌ Missing required environment variables: ${missing.join(', ')}\n`)
  process.exit(1)
}

const fastify = Fastify({
  logger: true,
  bodyLimit: 262144000, // 250MB
  // request.ip = the visitor, not Railway's proxy (see utils/trustedProxy.ts)
  trustProxy,
})

type ApiSuccessEnvelope = {
  success: true
  data: unknown
  meta?: Record<string, unknown>
}

type ApiErrorEnvelope = {
  success: false
  code: string
  message: string
  fields?: Array<{ field: string; message: string }>
  meta?: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEnvelope(value: unknown): boolean {
  return isRecord(value) && typeof value.success === 'boolean'
}

function toErrorCode(statusCode: number, fallback?: string): string {
  if (fallback) return fallback
  if (statusCode === 400) return 'VALIDATION_ERROR'
  if (statusCode === 401) return 'UNAUTHORIZED'
  if (statusCode === 403) return 'FORBIDDEN'
  if (statusCode === 404) return 'NOT_FOUND'
  if (statusCode === 409) return 'CONFLICT'
  if (statusCode === 413) return 'FILE_TOO_LARGE'
  if (statusCode === 415) return 'UNSUPPORTED_MEDIA'
  if (statusCode === 422) return 'UNPROCESSABLE'
  if (statusCode === 429) return 'RATE_LIMITED'
  if (statusCode >= 500) return 'INTERNAL_ERROR'
  return 'ERROR'
}

function normalizeOriginPattern(value: string): string {
  return value.trim().toLowerCase()
}

function isOriginAllowed(origin: string, patterns: string[]): boolean {
  const normalizedOrigin = normalizeOriginPattern(origin)
  return patterns.some((pattern) => {
    if (!pattern) return false
    if (pattern.includes('*')) {
      const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)
      return regex.test(normalizedOrigin)
    }
    return normalizedOrigin === pattern
  })
}

const defaultCorsOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'https://viewora.software',
  'https://app.viewora.software',
  'https://view.viewora.software',
  'https://*.vercel.app',
].map(normalizeOriginPattern)

const configuredCorsOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map(normalizeOriginPattern).filter(Boolean)
  : defaultCorsOrigins

process.stdout.write('📦 Registering compression...\n')
fastify.register(compress, { global: true, encodings: ['br', 'gzip'] })

process.stdout.write('📦 Registering Redis plugin...\n')
fastify.register(redisPlugin)

process.stdout.write('📦 Registering CORS...\n')
fastify.register(cors, {
  origin: (origin, cb) => {
    // Allow non-browser clients and same-origin server-to-server requests.
    if (!origin) return cb(null, true)
    const allowed = isOriginAllowed(origin, configuredCorsOrigins)
    return cb(null, allowed)
  },
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type', 'Accept', 'Origin', 'X-Request-Id'],
  credentials: true,
  maxAge: 86400, // Cache preflight for 24h — eliminates repeated OPTIONS round-trips
})

fastify.register(rawBody, {
  field: 'rawBody',
  global: false,
  encoding: 'utf8',
  runFirst: true
})

process.stdout.write('📦 Registering auth/supabase/s3 plugins...\n')
fastify.register(authPlugin)
fastify.register(supabasePlugin)
fastify.register(s3Plugin)
fastify.register(whatsappPlugin)

process.stdout.write('📦 Registering health check route...\n')
fastify.get('/health', async () => {
  let redisStatus: 'connected' | 'unavailable' | 'disabled' = 'disabled'
  if (fastify.redis) {
    redisStatus = await fastify.redis.ping()
      .then(() => 'connected' as const)
      .catch(() => 'unavailable' as const)
  }
  return { status: 'ok', service: 'Viewora API', redis: redisStatus }
})

process.stdout.write('📦 Registering rate limit...\n')
fastify.register(rateLimit, {
  max: 100,
  timeWindow: '1 minute',
  // Rate limit per authenticated user (falls back to IP for unauthenticated requests)
  keyGenerator: (request: any) => {
    const user = request.user
    return user?.sub || user?.id || request.ip
  },
  // Exempt health checks from rate limiting
  allowList: (request: any) => request.url === '/health' || request.url === '/',
})

// Pre-declare cleanupIntervals BEFORE listen() — Fastify 5 forbids decorators after start.
// The array is populated in start() after fastify.listen() completes.
fastify.decorate('cleanupIntervals', [] as NodeJS.Timeout[])

// Initialize upload queue (only if REDIS_URL is available)
if (process.env.REDIS_URL) {
  process.stdout.write('📦 Initializing BullMQ upload queue...\n')
  const uploadQueue = createUploadQueue()
  // BullMQ emits 'error' for Redis connection failures. Without a listener
  // Node.js converts it to an uncaughtException which kills the process.
  uploadQueue.on('error', (err) => {
    fastify.log.error({ err }, 'BullMQ upload queue error')
    try { captureMonitoringException(err, { component: 'uploadQueue' }) } catch { /* noop */ }
  })
  fastify.decorate('uploadQueue', uploadQueue)
}

fastify.addHook('onRequest', async (request, reply) => {
  ;(request as any).receivedAt = Date.now()
  reply.header('X-Request-Id', request.id || randomUUID())
  // Security headers on every response
  reply.header('X-Content-Type-Options', 'nosniff')
  reply.header('X-Frame-Options', 'DENY')
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  reply.header('X-Permitted-Cross-Domain-Policies', 'none')
})

fastify.addHook('onResponse', async (request, reply) => {
  const receivedAt = Number((request as any).receivedAt || Date.now())
  const durationMs = Date.now() - receivedAt
  const userId = (request as any).identity?.id || (request.user as any)?.sub || null

  request.log.info({
    timestamp: new Date().toISOString(),
    level: 'info',
    service: 'viewora-backend',
    requestId: request.id,
    userId,
    route: `${request.method} ${request.routeOptions.url || request.url}`,
    statusCode: reply.statusCode,
    durationMs,
    message: 'Request completed',
    meta: {},
  })
})

fastify.addHook('onSend', async (request, reply, payload) => {
  const statusCode = reply.statusCode
  if (statusCode === 204 || statusCode === 304) return payload
  // Quote engine, partner API and embed policy keep their own shape (see utils/ownShapeRoutes.ts)
  if (keepsOwnShape(request.url)) return payload

  const contentTypeHeader = reply.getHeader('content-type')
  const contentType = typeof contentTypeHeader === 'string' ? contentTypeHeader.toLowerCase() : ''
  const isJsonLike = contentType.includes('application/json') || contentType === ''
  if (!isJsonLike) return payload

  if (typeof payload !== 'string') return payload

  let parsedPayload: unknown
  try {
    parsedPayload = JSON.parse(payload)
  } catch {
    return payload
  }

  if (isEnvelope(parsedPayload)) return payload

  if (statusCode >= 400) {
    const record = isRecord(parsedPayload) ? parsedPayload : {}
    const nestedError = isRecord(record.error) ? record.error : null
    const envelope: ApiErrorEnvelope = {
      success: false,
      code: typeof record.code === 'string'
        ? record.code
        : toErrorCode(
            statusCode,
            typeof record.error === 'string'
              ? record.error
              : typeof nestedError?.code === 'string'
                ? nestedError.code
                : undefined,
          ),
      message: typeof record.message === 'string'
        ? record.message
        : typeof record.statusMessage === 'string'
          ? record.statusMessage
          : typeof nestedError?.message === 'string'
            ? nestedError.message
          : 'Request failed',
    }

    if (Array.isArray(record.fields)) {
      envelope.fields = record.fields as Array<{ field: string; message: string }>
    }

    envelope.meta = {
      requestId: request.id,
      // Upstream failure detail (e.g. "Gemini 404: ...") from failureReason()
      ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
      ...(isRecord(record.meta) ? record.meta : {}),
    }

    return JSON.stringify(envelope)
  }

  const successEnvelope: ApiSuccessEnvelope = {
    success: true,
    data: parsedPayload,
    meta: {
      requestId: request.id,
    },
  }

  return JSON.stringify(successEnvelope)
})

// Global Error Handler for Standardization
fastify.setErrorHandler(function (error: FastifyError, request, reply) {
  this.log.error({ err: error, reqId: request.id }, 'System Error')

  const statusCode = error.statusCode || 500

  // Report unhandled 5xx errors to monitoring (Sentry + PostHog)
  if (statusCode >= 500) {
    try { captureMonitoringException(error, { requestId: request.id, url: request.url, method: request.method }) } catch { /* noop */ }
  }

  const code = statusCode === 429
    ? 'RATE_LIMITED'
    : toErrorCode(statusCode, error.code)

  reply.status(statusCode).send({
    success: false,
    code,
    message: error.message || 'An unexpected error occurred',
    meta: {
      requestId: request.id,
    },
  })
})

// Root
fastify.get('/', async () => {
  return { 
    message: 'Welcome to Viewora API', 
    status: 'online', 
    rebranded: true,
    version: '1.0.0'
  }
})

// Prometheus metrics endpoint — requires METRICS_TOKEN; returns 404 if unset (no token = not configured)
fastify.get('/metrics', async (request, reply) => {
  const allowedToken = process.env.METRICS_TOKEN
  if (!allowedToken) return reply.code(404).send()
  const authHeader = request.headers.authorization
  if (!authHeader || authHeader !== `Bearer ${allowedToken}`) {
    return reply.code(401).send({ error: 'Unauthorized' })
  }
  reply.header('Content-Type', 'text/plain; version=0.0.4')
  return getMetrics()
})

// Routes
process.stdout.write('📦 Registering domain routes...\n')
fastify.register(spaceRoutes, { prefix: '/spaces' })
fastify.register(billingRoutes, { prefix: '/billing' })
fastify.register(uploadsRoutes, { prefix: '/uploads' })
fastify.register(leadsRoutes, { prefix: '/leads' })
fastify.register(routeGapsRoutes, { prefix: '/route-gaps' })
fastify.register(reportsRoutes, { prefix: '/reports' })
fastify.register(analyticsRoutes, { prefix: '/analytics' })
fastify.register(dashboardRoutes, { prefix: '/dashboard' })
fastify.register(profileRoutes, { prefix: '/profile' })
fastify.register(maintenanceRoutes, { prefix: '/maintenance' })
fastify.register(adminRoutes, { prefix: '/admin' })
fastify.register(adminScenesRoutes, { prefix: '/admin' })
fastify.register(adminStaffRoutes, { prefix: '/admin' })
fastify.register(scenesRoutes)
fastify.register(sceneReplaceRoutes)
fastify.register(hotspotsRoutes)
fastify.register(aerialRoutes)
fastify.register(floorPlanRoutes)
fastify.register(mapIntelligenceRoutes)
fastify.register(journeyRoutes)
fastify.register(spotlightRoutes)
fastify.register(vehicleViewRoutes)
fastify.register(spinLookRoutes)
fastify.register(carTourRoutes)
fastify.register(publicRoutes)
fastify.register(sellersRoutes, { prefix: '/sellers' })
fastify.register(cronRoutes)
fastify.register(emailPreferencesRoutes)
fastify.register(autolinkRoutes)
fastify.register(aiAssistantRoutes)
fastify.register(retouchRoutes)
fastify.register(lightRoutes)
fastify.register(blurRoutes)
fastify.register(captureRoutes, { prefix: '/capture' })
// Quote engine: off in production until QUOTE_ENGINE_ENABLED=1
if (process.env.QUOTE_ENGINE_ENABLED === '1') {
  fastify.register(quoteRoutes, { prefix: '/quote' })
  fastify.register(quoteAdminRoutes, { prefix: '/admin/quote' })
  // Partners and commission for admins signed in to the main app (their own session, no admin secret)
  fastify.register(quoteStaffAppRoutes, { prefix: '/staff/quote' })
}
// Partner API: off until PARTNER_API_ENABLED=1. It runs each call as the
// agent through the existing routes, which needs INTERNAL_API_KEY.
if (process.env.PARTNER_API_ENABLED === '1') {
  if (!process.env.INTERNAL_API_KEY) {
    process.stdout.write('⚠️  PARTNER_API_ENABLED=1 but INTERNAL_API_KEY is not set: partner API NOT registered\n')
  } else {
    fastify.register(partnerApiRoutes, { prefix: '/v1' })
    fastify.register(partnerAdminRoutes, { prefix: '/admin/partners' })
    fastify.register(partnerPublicRoutes)
  }
}
// Finance (ledger, expenses, receivables): off until FINANCE_ENABLED=1.
// Needs migration-finance-001.sql and 002.sql. Receipts need FINANCE_FILES_BUCKET (a private R2 bucket).
if (process.env.FINANCE_ENABLED === '1') {
  fastify.register(financeAdminRoutes, {
    prefix: '/admin/finance',
    syncEveryMinutes: Number(process.env.FINANCE_SYNC_MINUTES ?? 15) || 0,
  })
}
// Self-hosted tour exports and licenses: off until SELF_HOST_ENABLED=1. Signing needs
// SELF_HOST_SIGNING_KEY (npm run selfhost:keygen); without it routes answer 503.
if (process.env.SELF_HOST_ENABLED === '1') {
  fastify.register(selfHostRoutes, { prefix: '/self-host' })
  fastify.register(selfHostAdminRoutes, { prefix: '/admin/self-host' })
}
fastify.register(tilesRoutes)
fastify.register(whatsappRoutes, { prefix: '/whatsapp' })
fastify.register(telegramRoutes, { prefix: '/telegram' })
fastify.register(internalConversationsRoutes, { prefix: '/internal/conversations' })
fastify.register(savedRoutes, { prefix: '/saved' })
fastify.register(collectionRoutes)
fastify.register(claimRoutes, { prefix: '/claim' })
process.stdout.write('✅ All plugins and routes registered\n')

// Alias for /plans (used by frontend dashboard) to avoid 404
fastify.get('/plans', async (request, reply) => {
  return reply.redirect('/billing/plans', 301)
})

fastify.setNotFoundHandler((request, reply) => {
  reply.code(404).send({
    success: false,
    code: 'NOT_FOUND',
    message: `The route ${request.method}:${request.url} was not found on this server.`,
    meta: {
      hint: 'If you just rebranded, ensure your deployment is using the latest code with /spaces and /billing routes.',
      timestamp: new Date().toISOString(),
      requestId: request.id,
    }
  })
})

// Catch unhandled async rejections. Log + capture to Sentry but do NOT exit
process.on('unhandledRejection', (reason) => {
  process.stdout.write(`⚠️ Unhandled promise rejection (non-fatal): ${reason}\n`)
  try { captureMonitoringException(reason instanceof Error ? reason : new Error(String(reason)), { fatal: false }) } catch { /* noop */ }
})

// Uncaught synchronous exceptions ARE fatal — log, capture, then exit.
process.on('uncaughtException', (err) => {
  process.stdout.write(`❌ Uncaught exception (fatal): ${err.stack || err}\n`)
  try { captureMonitoringException(err, { fatal: true }) } catch { /* noop */ }
  process.exit(1)
})

// Detect unexpected fastify.close() calls
fastify.addHook('onClose', async (instance) => {
  process.stdout.write('⚠️ fastify.close() was called - server is shutting down\n')
})

const start = async () => {
  // Startup timeout: if the process hasn't completed startup within 10 seconds, log a warning
  const startupTimeoutId = setTimeout(() => {
    process.stdout.write('⚠️ Startup timeout: server has not completed startup within 10 seconds\n')
  }, 10_000)

  try {
    process.stdout.write('🔄 start() called - beginning startup sequence\n')

    const port = parseInt(process.env.PORT || '3000')


    const CLEANUP_INTERVAL_MS: Record<string, number> = {
      'cleanup-failed-media': 24 * 60 * 60 * 1000,
      'cleanup-orphan-media': 7 * 24 * 60 * 60 * 1000,
      'cleanup-stale-pending-uploads': 6 * 60 * 60 * 1000,
      'recover-stuck-media': 10 * 60 * 1000,
      'recover-stuck-scenes': 10 * 60 * 1000,
      'quote-payment-recheck': 10 * 60 * 1000,
      'quote-followups': 5 * 60 * 1000,
    }

    const CLEANUP_LOCK_TTL_S: Record<string, number> = {
      'cleanup-failed-media': 23 * 60 * 60,
      'cleanup-orphan-media': 6 * 24 * 60 * 60 + 23 * 60 * 60,
      'cleanup-stale-pending-uploads': 5 * 60 * 60 + 50 * 60,
      'recover-stuck-media': 8 * 60,
      'recover-stuck-scenes': 8 * 60,
      'quote-payment-recheck': 8 * 60,
      'quote-followups': 4 * 60,
    }

    const cleanupIntervals: NodeJS.Timeout[] = []

    process.stdout.write(`🔄 Scheduling cleanup tasks... (${cleanupTasks.length} tasks)\n`)
    for (const task of cleanupTasks) {
      const intervalMs = CLEANUP_INTERVAL_MS[task.name] ?? 24 * 60 * 60 * 1000
      const lockTtlSeconds = CLEANUP_LOCK_TTL_S[task.name] ?? 82800

      const warmup = setTimeout(() => {
        fastify.log.info({ task: task.name }, 'Running initial cleanup task')
        executeCleanupTask(fastify, task, lockTtlSeconds).catch((err) => {
          fastify.log.error({ err, task: task.name }, 'Cleanup warmup threw unexpectedly')
        })
      }, 2 * 60 * 1000)

      const recurring = setInterval(() => {
        fastify.log.info({ task: task.name }, 'Running scheduled cleanup task')
        executeCleanupTask(fastify, task, lockTtlSeconds).catch((err) => {
          fastify.log.error({ err, task: task.name }, 'Cleanup interval threw unexpectedly')
        })
      }, intervalMs)

      cleanupIntervals.push(warmup, recurring)
    }

    cleanupIntervals.forEach(t => fastify.cleanupIntervals!.push(t))
    process.stdout.write(`✅ Cleanup tasks scheduled (${cleanupTasks.length} tasks)\n`)

    await fastify.listen({ port, host: '0.0.0.0' })
    process.stdout.write(`✅ fastify.listen() completed - server is running on port ${port}\n`)
    process.stdout.write(`🚀 Accessible at http://0.0.0.0:${port}\n`)

    clearTimeout(startupTimeoutId)
    process.stdout.write('✅ Startup complete\n')
  } catch (err) {
    clearTimeout(startupTimeoutId)
    process.stdout.write(`❌ Fatal start error: ${err instanceof Error ? err.stack : err}\n`)
    process.exit(1)
  }
}

start().catch((err) => {
  process.stdout.write(`❌ Fatal startup error: ${err.stack || err}\n`)
  process.exit(1)
})

// Graceful shutdown
const gracefulShutdown = async (signal: string) => {
  process.stdout.write(`\n⏹️ Received ${signal}, shutting down gracefully...\n`)

  try {
    if (fastify.cleanupIntervals) {
      for (const interval of fastify.cleanupIntervals) {
        clearInterval(interval)
      }
      process.stdout.write('✅ Cleanup intervals cleared\n')
    }

    if (fastify.uploadQueue) {
      await fastify.uploadQueue.close()
      process.stdout.write('✅ Upload queue closed\n')
    }

    await fastify.close()
    process.stdout.write('✅ Server closed\n')
    process.exit(0)
  } catch (error: any) {
    process.stdout.write(`❌ Error during shutdown: ${error?.message}\n`)
    process.exit(1)
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown('SIGINT'))
// Metadata update 2026-05-15
