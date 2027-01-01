import fs from 'node:fs'
import path from 'node:path'
import cookie from '@fastify/cookie'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify'
import { assetRoutes } from './assets/routes.js'
import { LoginLimiter } from './auth/login-limiter.js'
import * as accounts from './auth/users.js'
import type { Config } from './config.js'
import { openDb, type Db } from './db/index.js'
import { Importer } from './import/importer.js'
import { Library } from './library/ingest.js'
import { ThumbnailQueue } from './media/thumbnails.js'
import { Transfers, UPLOAD_PATH } from './uploads/transfers.js'

declare module 'fastify' {
  interface FastifyRequest {
    user: accounts.User
  }
}

const COOKIE = 'self_transfer_session'
const PUBLIC_ROUTES = new Set(['/api/login', '/api/health'])
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

export interface App {
  server: FastifyInstance
  db: Db
  library: Library
  importer: Importer
  transfers: Transfers
  thumbnails: ThumbnailQueue
}

export async function createApp(config: Config): Promise<App> {
  for (const dir of [config.libraryDir, config.dataDir]) fs.mkdirSync(dir, { recursive: true })
  // Scratch files from an earlier run are never needed again.
  fs.rmSync(path.join(config.dataDir, 'tmp'), { recursive: true, force: true })

  const db = openDb(config.dataDir)
  const thumbnails = new ThumbnailQueue(db, config.dataDir, config.libraryDir)
  const library = new Library(db, config.libraryDir, () => thumbnails.wake())
  await library.prepare()
  const transfers = new Transfers(db, library, config.dataDir, config.maxUploadBytes)
  const importer = new Importer(db, library, config.importDir)
  const limiter = new LoginLimiter()
  const secure = !!config.publicOrigin?.startsWith('https:')

  const server = Fastify({ logger: false, bodyLimit: 1024 * 1024, forceCloseConnections: true })
  await server.register(cookie)
  server.decorateRequest('user', null as unknown as accounts.User)
  // Leave upload bodies unread so they stream to disk.
  server.addContentTypeParser('application/offset+octet-stream', (_req, _body, done) => done(null))

  server.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    })
    const route = req.routeOptions.url
    if (!route?.startsWith('/api/')) return
    reply.header('Cache-Control', 'no-store')

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin
      const host = origin && URL.canParse(origin) ? new URL(origin).host : null
      if (!host || (host !== req.headers.host && origin !== config.publicOrigin)) {
        return reply.code(403).send({ error: 'Request blocked: unexpected origin' })
      }
    }
    if (PUBLIC_ROUTES.has(route)) return
    const user = accounts.sessionUser(db, req.cookies[COOKIE])
    if (!user) return reply.code(401).send({ error: 'Sign in first' })
    req.user = user
    if (route.startsWith('/api/admin/') && !user.isAdmin) {
      return reply.code(403).send({ error: 'Only an admin can do this' })
    }
  })

  server.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof accounts.InputError) return reply.code(400).send({ error: err.message })
    const status = err.statusCode ?? 500
    if (status >= 500) console.error(err)
    return reply.code(status).send({ error: status >= 500 ? 'Something went wrong on the PC' : err.message })
  })

  const startSession = (reply: FastifyReply, user: accounts.User) => {
    const { token, maxAge } = accounts.createSession(db, user.id)
    return reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', secure, maxAge })
  }

  server.get('/api/health', () => {
    db.prepare('SELECT 1').get()
    fs.accessSync(config.libraryDir, fs.constants.W_OK)
    return { ok: true }
  })

  server.post<{ Body: { username?: unknown; password?: unknown } }>('/api/login', async (req, reply) => {
    const username = String(req.body?.username ?? '').trim().toLowerCase().slice(0, 64)
    const password = String(req.body?.password ?? '').slice(0, 200)
    if (!limiter.tryAcquire(username)) {
      return reply.code(429).send({ error: 'Too many attempts. Try again in 15 minutes.' })
    }
    const user = await accounts.authenticate(db, username, password)
    if (!user) return reply.code(401).send({ error: 'Wrong username or password' })
    limiter.succeeded(username)
    return startSession(reply, user).send({ user })
  })

  server.post('/api/logout', (req, reply) => {
    accounts.endSession(db, req.cookies[COOKIE])
    return reply.clearCookie(COOKIE, { path: '/' }).send({ ok: true })
  })

  server.get('/api/me', (req) => ({ user: req.user, devices: accounts.listDevices(db, req.user.id) }))

  server.post<{ Body: { current?: unknown; password?: unknown } }>('/api/me/password', async (req, reply) => {
    if (!limiter.tryAcquire(req.user.username)) {
      return reply.code(429).send({ error: 'Too many attempts. Try again in 15 minutes.' })
    }
    if (!(await accounts.authenticate(db, req.user.username, String(req.body?.current ?? '').slice(0, 200)))) {
      return reply.code(400).send({ error: 'Your current password is not correct' })
    }
    limiter.succeeded(req.user.username)
    await accounts.setPassword(db, req.user.id, req.body?.password)
    return startSession(reply, req.user).send({ ok: true })
  })

  server.post<{ Body: { name?: unknown } }>('/api/devices', (req) =>
    accounts.findOrCreateDevice(db, req.user.id, req.body?.name),
  )

  server.post<{ Body: { sha256?: unknown; size?: unknown } }>('/api/transfers/check', (req, reply) => {
    const { sha256, size } = req.body ?? {}
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || typeof size !== 'number') {
      return reply.code(400).send({ error: 'Missing file details' })
    }
    return transfers.check(req.user.id, sha256, size)
  })

  server.get<{ Params: { id: string } }>('/api/transfers/:id', async (req, reply) => {
    const status = await transfers.status(req.user.id, req.params.id)
    return status ?? reply.code(404).send({ error: 'Not found' })
  })

  server.route<{ Params: { id?: string } }>({
    method: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'],
    url: `${UPLOAD_PATH}/:id?`,
    handler: async (req, reply) => {
      const { id } = req.params
      // Partial uploads are written and resumed here, but never read back or replaced once finished.
      const allowed = id
        ? ['HEAD', 'PATCH', 'DELETE'].includes(req.method) &&
          transfers.owns(req.user.id, id) &&
          (req.method === 'HEAD' || transfers.isUploading(id))
        : req.method === 'POST'
      if (!allowed || req.headers['x-http-method-override']) return reply.code(404).send({ error: 'Not found' })
      reply.hijack()
      await transfers.handle(req.user, req.raw, reply.raw, id)
    },
  })

  assetRoutes(server, db, config)

  server.get('/api/admin/users', () =>
    db.prepare('SELECT id, username, is_admin AS isAdmin FROM users ORDER BY username').all(),
  )
  server.post<{ Body: { username?: unknown; password?: unknown } }>('/api/admin/users', (req) =>
    accounts.createUser(db, req.body?.username, req.body?.password, false),
  )
  server.post<{ Params: { id: string }; Body: { password?: unknown } }>(
    '/api/admin/users/:id/password',
    async (req, reply) => {
      const id = Number(req.params.id)
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) return reply.code(404).send({ error: 'Not found' })
      await accounts.setPassword(db, id, req.body?.password)
      return { ok: true }
    },
  )
  server.get('/api/admin/import', () => importer.report())
  server.post('/api/admin/import/start', (_req, reply) =>
    importer.start() ? { ok: true } : reply.code(409).send({ error: 'An import is already running' }),
  )
  server.post('/api/admin/import/stop', () => {
    importer.requestStop()
    return { ok: true }
  })

  if (config.webDir) {
    await server.register(fastifyStatic, { root: config.webDir })
    server.setNotFoundHandler((req, reply) =>
      req.method === 'GET' && !req.url.startsWith('/api/')
        ? reply.sendFile('index.html')
        : reply.code(404).send({ error: 'Not found' }),
    )
  }

  const cleanup = setInterval(() => void transfers.cleanUp().catch(console.error), 3600 * 1000)
  cleanup.unref()
  server.addHook('onClose', async () => {
    clearInterval(cleanup)
    await Promise.all([importer.stop(), transfers.stop(), thumbnails.stop()])
    db.close()
  })

  transfers.resumeProcessing()
  thumbnails.wake()
  return { server, db, library, importer, transfers, thumbnails }
}
