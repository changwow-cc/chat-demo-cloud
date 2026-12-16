import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyReply } from 'fastify'
import { z } from 'zod'
import {
  httpService,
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
    'CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY, upstream TEXT NOT NULL, expires INTEGER NOT NULL)'
  )
  app.addHook('onRequest', async (req) => {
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
    headers: Record<string, string> = {}
  ) {
    const signal = deadline(reply)
    const finish = ledger.reserve(path, hold)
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
      const status = [400, 402, 413, 429].includes(response.status) ? response.status : 502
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
    let hasFiles = false
    for (const message of messages) {
      if (message.role !== 'user' || typeof message.content === 'string') {
        continue
      }
      for (const block of message.content) {
        if (block.type === 'text') {
          continue
        }
        hasFiles = true
        const row = db
          .prepare('SELECT upstream FROM uploads WHERE id=? AND expires>?')
          .get(block.source.file_id, Date.now())
        if (!row) {
          expired.add(block.source.file_id)
        } else {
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
    // Files and remote tools can add tokens not present in the request bytes.
    const inputEstimate = Math.min(
      1048576,
      Buffer.byteLength(body) + 4096 + (hasFiles ? 524288 : 0) + (search ? 65536 : 0)
    )
    const hold = inputEstimate * 2 + config.MAX_OUTPUT_TOKENS * 8
    const { response, signal, finish } = await call(reply, '/anthropic/v1/messages', hold, body, {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(hasFiles ? beta : {}),
    })
    async function* stream() {
      let charge: number | undefined
      try {
        for await (const event of events(response, signal, official)) {
          if (event.type === 'message_delta') {
            const result = usage.safeParse(event.usage)
            if (result.success) {
              charge = tokenCharge(result.data)
            }
          }
          if (event.type === 'message_stop') {
            finish(charge)
          }
          yield eventFrame(event)
        }
      } catch {
        yield errorFrame
      } finally {
        finish(charge)
      }
    }
    return reply.type('text/event-stream').send(Readable.from(stream()))
  })

  app.post('/v1/files', { bodyLimit: 16 * MiB }, async (req, reply) => {
    const purpose = filePurpose.parse(req.headers['x-file-purpose'])
    const name = uploadName(req.headers['x-file-name'])
    const form = new FormData()
    form.append('purpose', purpose === 'image' ? 'user_data' : purpose)
    form.append('expires_after[anchor]', 'created_at')
    form.append('expires_after[seconds]', '604800')
    form.append('file', new Blob([inputFile(req.body)]), name)
    // Page count is not reported in the upload response. Reserve the 1000-page upper bound.
    const hold = purpose === 'rich_layout_recognition' ? 1500000 : 0
    const { response, finish } = await call(reply, '/files', hold, form)
    try {
      const file = z.object({ id: z.string().regex(/^file-[\w-]+$/) }).parse(await response.json())
      const id = randomUUID()
      db.prepare('DELETE FROM uploads WHERE expires<=?').run(Date.now())
      db.prepare('INSERT INTO uploads VALUES(?,?,?)').run(id, file.id, Date.now() + 604800000)
      finish(hold)
      return { id }
    } finally {
      finish()
    }
  })

  app.post('/v1/asr', { bodyLimit: 8 * MiB }, async (req, reply) => {
    const form = new FormData()
    form.append('file', new Blob([inputFile(req.body)]), 'recording.wav')
    const { response, finish } = await call(reply, '/v1/tools/asr', 26000, form)
    try {
      const { text } = z.object({ text: z.string() }).parse(await response.json())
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
      { 'Content-Type': 'application/json' }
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
