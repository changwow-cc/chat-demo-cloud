import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isIP } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { z } from 'zod'
import { readServerSentEvents } from '../src/services/api/sse.js'
import { readMessageEvent } from '../src/services/api/parseEvent.js'
import type { MessageStreamEvent } from '../src/services/api/types.js'

export const MiB = 1024 * 1024
export const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export const equal = (left: string, right: string) => {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export const secret = (name: string) => {
  const path = process.env[name + '_FILE']
  const value = (path ? readFileSync(path, 'utf8') : process.env[name])?.trim()
  if (!value || value.length < 24 || /\s/.test(value)) {
    throw new Error('Missing or invalid secret ' + name)
  }
  return value
}

export const openDatabase = (name: string) => {
  const dir = process.env.DATA_DIR || './data/' + name
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, name + '.sqlite'))
  db.exec(
    'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL'
  )
  return db
}

// Transactions never span network calls.
export const transaction = <T>(db: DatabaseSync, run: () => T): T => {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = run()
    db.exec('COMMIT')
    return value
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code = 'request_failed',
    readonly invalidFiles?: string[]
  ) {
    super(code)
  }
}

export const httpService = (trustedProxy?: string) => {
  if (trustedProxy && !isIP(trustedProxy)) {
    throw new Error('TRUSTED_PROXY_IP must identify one proxy address')
  }
  const app = Fastify({
    trustProxy: trustedProxy || false,
    logger: false,
    bodyLimit: 4 * MiB,
    requestTimeout: 90000,
    connectionTimeout: 0,
    onProtoPoisoning: 'error',
    onConstructorPoisoning: 'error',
  })
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) =>
    done(null, body)
  )
  app.addHook('onRequest', async (_req, reply) => {
    reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Frame-Options', 'DENY')
      .header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'"
      )
  })
  // Parser slots end before the handler starts. A binary body can stay live while
  // being forwarded, so it also needs a separate, longer-lived memory limit.
  const parsing = new Set<FastifyRequest>()
  const uploads = new Set<FastifyRequest>()
  const release = (req: FastifyRequest) => {
    parsing.delete(req)
    uploads.delete(req)
  }
  app.addHook('onRequest', async (req, reply) => {
    if (!['POST', 'PUT', 'PATCH'].includes(req.method)) {
      return
    }
    const binary = mediaType(req.headers['content-type']) === 'application/octet-stream'
    if (parsing.size >= 8 || (binary && uploads.size >= 3)) {
      throw new Problem(429, 'busy')
    }
    parsing.add(req)
    if (binary) {
      uploads.add(req)
    }
    reply.raw.once('close', () => release(req))
  })
  app.addHook('preHandler', async (req) => {
    parsing.delete(req)
  })
  app.addHook('onError', async (req) => {
    release(req)
  })
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { message: 'not_found' } }))
  app.setErrorHandler((error, _req, reply) => {
    const status =
      error instanceof Problem
        ? error.status
        : error instanceof z.ZodError
          ? 400
          : error instanceof Error &&
              'statusCode' in error &&
              typeof error.statusCode === 'number' &&
              error.statusCode >= 400 &&
              error.statusCode < 500
            ? error.statusCode
            : 500
    // Never serialize upstream errors, request headers or payloads.
    if (status === 500) {
      process.stderr.write('Internal service error\n')
    }
    const message = error instanceof Problem ? error.code : 'request_failed'
    const invalidFiles = error instanceof Problem ? error.invalidFiles : undefined
    reply.code(status).send({ error: { message, invalidFiles } })
  })
  return app
}

export const mediaType = (value: string | null | undefined) =>
  value?.split(';', 1)[0].trim().toLowerCase()

// Only request validation errors may be attributed to the caller.
export async function upstreamJson<T>(response: Response, schema: z.ZodType<T>) {
  try {
    return schema.parse(await response.json())
  } catch {
    throw new Problem(502, 'invalid_upstream_response')
  }
}

export const healthProbe = (req: FastifyRequest) =>
  req.method === 'GET' &&
  req.url === '/healthz' &&
  ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.raw.socket.remoteAddress ?? '')

export const uploadName = (value: unknown) => {
  try {
    const name = decodeURIComponent(z.string().max(2048).parse(value))
    if (!name || Buffer.byteLength(name) > 512 || /[/\\\r\n]/.test(name)) {
      throw new Problem(400)
    }
    return name
  } catch {
    throw new Problem(400)
  }
}

export const inputFile = (body: unknown) => {
  if (!Buffer.isBuffer(body) || !body.length) {
    throw new Problem(400)
  }
  return body as Buffer<ArrayBuffer>
}

export function deadline(reply: FastifyReply, milliseconds = 300_000) {
  const controller = new AbortController()
  reply.raw.once('close', () => controller.abort())
  return AbortSignal.any([controller.signal, AbortSignal.timeout(milliseconds)])
}

export const timedOut = (signal?: AbortSignal | null) =>
  signal?.aborted && signal.reason?.name === 'TimeoutError'

export const safeFetch = async (url: string, init: RequestInit, transport = fetch) => {
  try {
    return await transport(url, { ...init, redirect: 'error' })
  } catch {
    if (timedOut(init.signal)) {
      throw new Problem(504, 'upstream_timeout')
    }
    throw new Problem(502, 'upstream_unavailable')
  }
}

export const eventFrame = (event: MessageStreamEvent) =>
  'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n'
export const errorFrame = 'event: error\ndata: {"error":{"message":"stream_interrupted"}}\n\n'

export const timeoutFrame = 'event: error\ndata: {"error":{"message":"upstream_timeout"}}\n\n'

export async function* events(response: Response, signal: AbortSignal, forbidden: string) {
  if (!response.body || mediaType(response.headers.get('content-type')) !== 'text/event-stream') {
    throw new Problem(502)
  }
  for await (const frame of readServerSentEvents(response.body, signal)) {
    const payload: unknown = JSON.parse(frame.data)
    if (
      frame.event === 'error' &&
      (payload as { error?: { message?: string } } | null)?.error?.message === 'upstream_timeout'
    ) {
      throw new Problem(504, 'upstream_timeout')
    }
    if (
      frame.event === 'error' ||
      JSON.stringify(payload).includes(forbidden) ||
      (payload && typeof payload === 'object' && 'error' in payload)
    ) {
      throw new Problem(502)
    }
    const event = readMessageEvent(payload)
    if (event) {
      yield event
      if (event.type === 'message_stop') {
        return
      }
    }
  }
  throw new Problem(502)
}

export const usage = z.object({
  input_tokens: z.int().nonnegative(),
  cache_creation_input_tokens: z.int().nonnegative(),
  cache_read_input_tokens: z.int().nonnegative(),
  output_tokens: z.int().nonnegative(),
})

export const speech = z.object({
  text: z.string().min(1).max(20000),
  voice_id: z.enum(['stella', 'tide']),
})

export const filePurpose = z.enum(['image', 'user_data', 'rich_layout_recognition'])
