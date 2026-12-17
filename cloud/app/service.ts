import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { DatabaseSync } from 'node:sqlite'
import fastifyStatic from '@fastify/static'
import type { FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  Problem,
  MiB,
  deadline,
  errorFrame,
  eventFrame,
  events,
  filePurpose,
  httpService,
  healthProbe,
  timedOut,
  timeoutFrame,
  mediaType,
  upstreamJson,
  inputFile,
  safeFetch,
  speech,
  uploadName,
  usage,
} from '../common.js'
import { authRoutes, identity } from './auth.js'
import { historyRoutes, id, type HistoryLimits } from './history.js'
import { getVisibleMessages } from '../../src/services/chat/branches.js'
import { applyEvent, settleReply, toRequestMessages } from '../../src/services/chat/reply.js'
import type { AssistantMessage } from '../../src/services/chat/types.js'

type Config = {
  origin: string
  gateway: string
  key: string
  staticRoot?: string
  trustedProxy?: string
  requestTimeoutMs?: number
  historyLimits?: HistoryLimits
}

export function application(db: DatabaseSync, config: Config) {
  const app = httpService(config.trustedProxy)
  const origin = new URL(config.origin)
  const target = new URL(config.gateway)
  if (
    origin.origin !== config.origin ||
    !(
      origin.protocol === 'https:' ||
      (origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname))
    )
  ) {
    throw new Error('APP_ORIGIN must be an HTTPS origin or local development origin')
  }
  if (
    target.origin !== config.gateway ||
    !(
      target.protocol === 'https:' ||
      (target.protocol === 'http:' &&
        ['localhost', '127.0.0.1', 'gateway'].includes(target.hostname))
    )
  ) {
    throw new Error('Invalid gateway origin')
  }
  app.get('/healthz', async (req, reply) => {
    if (!healthProbe(req)) {
      throw new Problem(404)
    }
    db.prepare('SELECT 1 FROM chats LIMIT 1').get()
    return reply.code(204).send()
  })
  if (config.staticRoot) {
    app.addHook('onSend', async (req, reply, payload) => {
      if (
        ['GET', 'HEAD'].includes(req.method) &&
        [200, 304].includes(reply.statusCode) &&
        /^\/static\/(?:[\w-]+\/)*[\w.-]+\.[a-f0-9]{8}\.[\w]+$/.test(req.url.split('?', 1)[0])
      ) {
        reply.header('Cache-Control', 'public, max-age=31536000, immutable')
      }
      return payload
    })
    app.register(fastifyStatic, { root: config.staticRoot, cacheControl: false, dotfiles: 'deny' })
  }
  app.register(
    async (api) => {
      authRoutes(api, db, config.origin)
      const history = historyRoutes(api, db, config.historyLimits)
      const calls =
        db.prepare(`INSERT INTO activity(uid,kind,day,calls,input,output) VALUES(?,?,?,?,?,?)
      ON CONFLICT(uid,kind,day) DO UPDATE SET calls=calls+excluded.calls,input=input+excluded.input,output=output+excluded.output`)
      const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
      const request = async (
        uid: number,
        reply: FastifyReply,
        kind: string,
        body: BodyInit,
        headers: Record<string, string> = { 'Content-Type': 'application/json' }
      ) => {
        const signal = deadline(reply, config.requestTimeoutMs)
        const day = today()
        const response = await safeFetch(config.gateway + '/v1/' + kind, {
          method: 'POST',
          body,
          headers: { ...headers, Authorization: 'Bearer ' + config.key },
          signal,
        })
        if (!response.ok) {
          const status = [400, 402, 413, 429, 504].includes(response.status) ? response.status : 502
          if (status === 400) {
            const invalid = z
              .object({
                error: z.object({
                  message: z.literal('invalid_file'),
                  invalidFiles: z.array(z.uuid()).optional(),
                }),
              })
              .safeParse(await response.json().catch(() => null))
            if (invalid.success) {
              throw new Problem(400, 'invalid_file', invalid.data.error.invalidFiles)
            }
          }
          if (!response.bodyUsed) {
            await response.body?.cancel()
          }
          if (status === 504) {
            throw new Problem(504, 'upstream_timeout')
          }
          throw new Problem(status, status === 402 ? 'quota_exceeded' : 'gateway_error')
        }
        calls.run(uid, kind, day, 1, 0, 0)
        return { response, signal, day }
      }
      api.post('/files', { bodyLimit: 16 * MiB }, async (req, reply) => {
        const { uid } = identity(req)
        const { response } = await request(uid, reply, 'files', inputFile(req.body), {
          'Content-Type': 'application/octet-stream',
          'x-file-purpose': filePurpose.parse(req.headers['x-file-purpose']),
          'x-file-name': encodeURIComponent(uploadName(req.headers['x-file-name'])),
        })
        const { id } = await upstreamJson(response, z.object({ id: z.uuid() }))
        db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(uid, id, Date.now())
        return { id }
      })
      api.post('/asr', { bodyLimit: 8 * MiB }, async (req, reply) => {
        const { response } = await request(identity(req).uid, reply, 'asr', inputFile(req.body), {
          'Content-Type': 'application/octet-stream',
        })
        const { text } = await upstreamJson(response, z.object({ text: z.string() }))
        if (text.includes(config.key)) {
          throw new Problem(502)
        }
        return { text }
      })
      api.post('/tts', { bodyLimit: 64 * 1024 }, async (req, reply) => {
        const { response } = await request(
          identity(req).uid,
          reply,
          'tts',
          JSON.stringify(speech.parse(req.body))
        )
        if (mediaType(response.headers.get('content-type')) !== 'application/octet-stream') {
          await response.body?.cancel()
          throw new Problem(502)
        }
        return reply.type('application/octet-stream').send(response.body)
      })
      api.post('/generate', async (req, reply) => {
        const { uid } = identity(req)
        const { chat, replyId, revision } = z
          .object({ chat: id, replyId: id, revision: z.uuid() })
          .parse(req.body)
        const { session } = history.read(uid, chat, revision)
        const path = getVisibleMessages(session)
        const last = path.at(-1)
        const question = path.at(-2)
        if (
          last?.role !== 'assistant' ||
          last.id !== replyId ||
          last.status !== 'pending' ||
          question?.role !== 'user'
        ) {
          throw new Problem(409, 'conflict')
        }
        const messages = toRequestMessages(
          path.slice(0, -2),
          question,
          last.blocks.length ? last : undefined,
          last.thinking,
          last.latestReminder
        )
        const payload = JSON.stringify({
          messages,
          model: 'deepseek-flash',
          thinking: !!last.thinking,
          search: !!last.search,
          title: !session.title,
        })
        const release = history.begin(uid, chat)
        let result
        try {
          result = await request(uid, reply, 'messages', payload)
        } catch (error) {
          release()
          throw error
        }
        const { signal, response, day } = result
        const next = randomUUID()
        let current: AssistantMessage = last
        const indexes = new Map<number, number>()
        let completed = false
        let saved = false
        const finish = (status: 'done' | 'error' | 'stopped', message = 'stream_interrupted') => {
          if (completed) {
            return
          }
          completed = true
          try {
            const settled = settleReply(
              current,
              status,
              Date.now(),
              status === 'error' ? { kind: 'interrupted', message } : undefined
            )
            session.messages = session.messages.map((item) =>
              item.id === replyId ? settled : item
            )
            history.write(uid, '', session, revision, next)
            saved = true
          } catch {
            process.stderr.write('Could not persist generation\n')
          } finally {
            release()
          }
        }
        // A client closing the page must not leave a permanently generating reply.
        reply.raw.once('close', () => finish('stopped'))
        const saveError = 'event: error\ndata: {"error":{"message":"save_failed"}}\n\n'
        async function* stream() {
          try {
            for await (const event of events(response, signal, config.key)) {
              if (completed) {
                return
              }
              current = applyEvent(current, event, Date.now(), indexes)
              if (event.type === 'message_delta') {
                const title = event.delta.title?.trim()
                if (
                  title &&
                  !session.title &&
                  ['end_turn', 'max_tokens'].includes(event.delta.stop_reason)
                ) {
                  session.title = title.slice(0, 4096)
                }
                const value = usage.safeParse(event.usage)
                if (value.success) {
                  const u = value.data
                  calls.run(
                    uid,
                    'messages',
                    day,
                    0,
                    u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens,
                    u.output_tokens
                  )
                }
              }
              if (event.type === 'message_stop') {
                finish('done')
                if (!saved) {
                  yield saveError
                  return
                }
              }
              yield eventFrame(event)
            }
          } catch (error) {
            if (completed) {
              return
            }
            const timeout = timedOut(signal) || (error instanceof Problem && error.status === 504)
            finish('error', timeout ? 'upstream_timeout' : 'stream_interrupted')
            yield !saved ? saveError : timeout ? timeoutFrame : errorFrame
          } finally {
            finish('stopped')
          }
        }
        return reply
          .header('X-Chat-Revision', next)
          .type('text/event-stream')
          .send(Readable.from(stream()))
      })
    },
    { prefix: '/api' }
  )
  return app
}
