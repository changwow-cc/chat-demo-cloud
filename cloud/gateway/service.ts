import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  httpService,
  healthProbe,
  timedOut,
  timeoutFrame,
  upstreamJson,
  Problem,
  MiB,
  digest,
  equal,
  deadline,
  errorFrame,
  eventFrame,
  events,
  filePurpose,
  inputFile,
  safeFetch,
  speech,
  uploadName,
  usage,
} from '../common.js'
import { type EstimateDetails, estimateChat, estimateFile, imageTokens } from './estimate.js'
import { createLedger, policy, tokenCharge } from './quota.js'

const base = 'https://api.deepseek.com'
const beta = { 'anthropic-beta': 'files-api-2025-04-14' }
const fileSource = z.object({ type: z.literal('file'), file_id: z.uuid() })
const text = z.object({ type: z.literal('text'), text: z.string() })
const userBlock = z.union([
  text,
  z.object({ type: z.enum(['image', 'document']), source: fileSource }),
])
const assistantBlock = z.union([
  text,
  z.object({ type: z.literal('thinking'), thinking: z.string(), signature: z.string() }),
  z.object({
    type: z.literal('server_tool_use'),
    id: z.string(),
    name: z.literal('deepseek_read_url'),
    input: z.object({ action: z.literal('read_link'), url: z.string() }),
    kind: z.literal('read_link'),
  }),
  z.object({
    type: z.literal('web_fetch_tool_result'),
    tool_use_id: z.string(),
    kind: z.literal('read_link'),
    signature: z.string().optional(),
    content: z.union([
      z.object({ type: z.literal('web_fetch_tool_result_error'), error_code: z.string() }),
      z.object({
        type: z.literal('web_fetch_result'),
        url: z.string(),
        published_at: z.string().nullable().optional(),
        content: z.object({
          type: z.literal('document'),
          title: z.string().nullable().optional(),
          source: z.object({
            type: z.literal('text'),
            media_type: z.literal('text/plain'),
            data: z.string(),
          }),
        }),
      }),
    ]),
  }),
])

const chat = z.strictObject({
  model: z.literal('deepseek-flash'),
  thinking: z.boolean(),
  search: z.boolean(),
  title: z.boolean(),
  messages: z
    .array(
      z.discriminatedUnion('role', [
        z.object({ role: z.literal('latest_reminder'), content: z.string().max(1024) }),
        z.object({
          role: z.literal('user'),
          content: z.union([z.string(), z.array(userBlock).max(51)]),
        }),
        z.object({ role: z.literal('assistant'), content: z.array(assistantBlock) }),
      ])
    )
    .min(1)
    .max(4096),
})

export function gateway(
  db: DatabaseSync,
  keyHash: string,
  official: string,
  config = policy.parse(process.env),
  transport = fetch
) {
  const app = httpService()
  const ledger = createLedger(db, config)
  db.exec(
    'CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY, upstream TEXT NOT NULL, expires INTEGER NOT NULL, tokens INTEGER)'
  )
  if (
    !db
      .prepare('PRAGMA table_info(uploads)')
      .all()
      .some((column) => column.name === 'tokens')
  ) {
    db.exec('ALTER TABLE uploads ADD COLUMN tokens INTEGER')
  }
  app.get('/healthz', async (req, reply) => {
    if (!healthProbe(req)) {
      throw new Problem(404)
    }
    db.prepare('SELECT 1 FROM ledger LIMIT 1').get()
    return reply.code(204).send()
  })
  app.addHook('onRequest', async (req) => {
    if (healthProbe(req)) {
      return
    }
    const auth = req.headers.authorization
    if (!auth?.startsWith('Bearer ') || !equal(digest(auth.slice(7)), keyHash)) {
      throw new Problem(401)
    }
  })

  // Only these four operations can spend the shared budget. Never forward caller headers or URLs.
  async function call(
    reply: FastifyReply,
    path: string,
    hold: number,
    body: BodyInit,
    headers: Record<string, string> = {},
    details?: EstimateDetails
  ) {
    const signal = deadline(reply)
    const finish = ledger.reserve(path, hold, Date.now(), details)
    reply.raw.once('close', () => finish())
    let response: Response
    try {
      response = await safeFetch(
        base + path,
        {
          method: 'POST',
          signal,
          body,
          headers: { ...headers, Authorization: 'Bearer ' + official },
        },
        transport
      )
    } catch (error) {
      finish()
      throw error
    }
    if (!response.ok || !response.body) {
      finish(response.status >= 400 && response.status < 500 ? 0 : undefined)
      const status = [400, 402, 413, 429, 504].includes(response.status) ? response.status : 502
      if (status === 400 && path.endsWith('/messages')) {
        const message = await response.text().catch(() => '')
        if (/file_ids do not exist|file data not found|invalid file_id/i.test(message)) {
          throw new Problem(400, 'invalid_file')
        }
      } else {
        await response.body?.cancel()
      }
      throw new Problem(status, 'provider_error')
    }
    return { response, finish, signal }
  }

  app.post('/v1/messages', async (req, reply) => {
    const { model, thinking, search, title, messages } = chat.parse(req.body)
    const expired = new Set<string>()
    let fileTokens = 0
    for (const message of messages) {
      if (message.role !== 'user' || typeof message.content === 'string') {
        continue
      }
      for (const block of message.content) {
        if (block.type === 'text') {
          continue
        }
        const row = db
          .prepare('SELECT upstream,tokens FROM uploads WHERE id=? AND expires>?')
          .get(block.source.file_id, Date.now())
        if (!row) {
          expired.add(block.source.file_id)
        } else {
          // Include every reference, including repeated files from earlier turns.
          fileTokens += block.type === 'image' ? imageTokens : Number(row.tokens ?? 65536)
          block.source.file_id = String(row.upstream)
        }
      }
    }
    if (expired.size) {
      // Limit reuploads to expired handles and keep provider file IDs private.
      throw new Problem(400, 'invalid_file', [...expired])
    }
    const tools = ['deepseek_read_url', ...(search ? ['deepseek_web_search'] : [])]
    const body = JSON.stringify({
      model,
      messages,
      stream: true,
      system: '该助手为DeepSeek，由深度求索公司创造。',
      thinking: { type: thinking ? 'enabled' : 'disabled' },
      tools: tools.map((type) => ({ type, name: type })),
      safety_check: { level: 'high' },
      max_tokens: config.MAX_OUTPUT_TOKENS,
      ...(title ? { title: { enabled: true } } : {}),
    })
    const { hold, details } = estimateChat(body, fileTokens, search, config.MAX_OUTPUT_TOKENS)
    const { response, signal, finish } = await call(
      reply,
      '/anthropic/v1/messages',
      hold,
      body,
      {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...(fileTokens ? beta : {}),
      },
      details
    )
    async function* stream() {
      let tokens: z.infer<typeof usage> | undefined
      try {
        for await (const event of events(response, signal, official)) {
          if (event.type === 'message_delta') {
            const result = usage.safeParse(event.usage)
            if (result.success) {
              tokens = result.data
            }
          }
          if (event.type === 'message_stop') {
            finish(tokens ? tokenCharge(tokens) : undefined, tokens)
          }
          yield eventFrame(event)
        }
      } catch {
        yield timedOut(signal) ? timeoutFrame : errorFrame
      } finally {
        finish(tokens ? tokenCharge(tokens) : undefined, tokens)
      }
    }
    return reply.type('text/event-stream').send(Readable.from(stream()))
  })

  app.post('/v1/files', { bodyLimit: 16 * MiB }, async (req, reply) => {
    const purpose = filePurpose.parse(req.headers['x-file-purpose'])
    const name = uploadName(req.headers['x-file-name'])
    const bytes = inputFile(req.body)
    const { hold, tokens, details } = estimateFile(
      bytes,
      name,
      purpose,
      config.DOCUMENT_FALLBACK_PAGES
    )
    const form = new FormData()
    form.append('purpose', purpose === 'image' ? 'user_data' : purpose)
    form.append('expires_after[anchor]', 'created_at')
    form.append('expires_after[seconds]', '604800')
    form.append('file', new Blob([bytes]), name)
    const { response, finish } = await call(reply, '/files', hold, form, {}, details)
    try {
      const file = await upstreamJson(response, z.object({ id: z.string().regex(/^file-[\w-]+$/) }))
      const id = randomUUID()
      db.prepare('DELETE FROM uploads WHERE expires<=?').run(Date.now())
      db.prepare('INSERT INTO uploads(id,upstream,expires,tokens) VALUES(?,?,?,?)').run(
        id,
        file.id,
        Date.now() + 604800000,
        tokens
      )
      finish(hold)
      return { id }
    } finally {
      finish()
    }
  })

  app.post('/v1/asr', { bodyLimit: 8 * MiB }, async (req, reply) => {
    const form = new FormData()
    form.append('file', new Blob([inputFile(req.body)]), 'recording.wav')
    const { response, finish } = await call(
      reply,
      '/v1/tools/asr',
      26000,
      form,
      {},
      { basis: 'asr', seconds: 120 }
    )
    try {
      const { text } = await upstreamJson(response, z.object({ text: z.string() }))
      if (text.includes(official)) {
        throw new Problem(502)
      }
      finish(26000) // 120-second maximum at list price
      return { text }
    } finally {
      finish()
    }
  })

  app.post('/v1/tts', { bodyLimit: 64 * 1024 }, async (req, reply) => {
    const request = speech.parse(req.body)
    let chars = 0
    for (const c of request.text) {
      chars += /\p{Script=Han}/u.test(c) ? 2 : 1
    }
    if (chars > 10000) {
      throw new Problem(413)
    }
    const { response, finish } = await call(
      reply,
      '/v1/tools/tts',
      chars * 300,
      JSON.stringify({ ...request, format: 'pcm', filter_markdown: true }),
      { 'Content-Type': 'application/json' },
      { basis: 'tts', characters: chars }
    )
    if (!response.headers.get('content-type')?.match(/^(audio\/|application\/octet-stream)/i)) {
      finish()
      await response.body?.cancel()
      throw new Problem(502)
    }
    reply.raw.once('finish', () => finish(chars * 300))
    return reply.type('application/octet-stream').send(response.body)
  })
  return app
}
