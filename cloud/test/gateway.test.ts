import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { digest } from '../common.js'
import { gateway } from '../gateway/service.js'
import { policy, tokenCharge } from '../gateway/quota.js'
import { counts, mockStream, official, privateKey } from './fixture.js'

const auth = { authorization: 'Bearer ' + privateKey }
function site(
  t: TestContext,
  fetchProvider: typeof fetch,
  config = {},
  db = new DatabaseSync(':memory:')
) {
  const app = gateway(db, digest(privateKey), official, policy.parse(config), fetchProvider)
  t.after(async () => {
    await app.close()
    db.close()
  })
  const send = (ids: string[] = [], type = 'document') =>
    app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: auth,
      payload: {
        model: 'deepseek-flash',
        title: false,
        thinking: false,
        search: false,
        messages: [
          {
            role: 'user',
            content: [
              ...ids.map((file_id) => ({ type, source: { type: 'file', file_id } })),
              { type: 'text', text: 'private chat message' },
            ],
          },
        ],
      },
    })
  const upload = (purpose = 'image', data = 'example') =>
    app.inject({
      method: 'POST',
      url: '/v1/files',
      headers: {
        ...auth,
        'x-file-purpose': purpose,
        'x-file-name': 'private-name.pdf',
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from(data),
    })
  return { app, db, send, upload }
}

const provider: typeof fetch = async (url) =>
  String(url).endsWith('/files') ? Response.json({ id: 'file-' + randomUUID() }) : mockStream()

test('three small PDFs and a chat fit the 5 CNY budget, with traceable, private estimates', async (t) => {
  const { db, send, upload } = site(t, provider)
  assert.equal(policy.parse({}).DAILY_CNY, 5000000)
  const ids: string[] = []
  const page = '%PDF-1.4\n<< /Type /Pages /Count 1 >>\n<< /Type/Page >>\n%%EOF'
  for (let n = 0; n < 3; n++) {
    ids.push((await upload('rich_layout_recognition', page)).json().id)
  }
  assert.equal(db.prepare('SELECT SUM(micros) AS n FROM ledger').get()?.n, 4500)
  const result = await send(ids)
  assert.equal(result.statusCode, 200)
  const rows = db.prepare('SELECT * FROM ledger ORDER BY id').all()
  assert.equal(rows.length, 4)
  const chat = rows[3]
  assert.equal(chat.status, 'settled')
  assert.equal(chat.micros, tokenCharge(counts))
  assert.ok(Number(chat.hold_micros) > Number(chat.micros))
  assert.equal(JSON.parse(String(chat.details)).fileTokens, 3 * 2048)
  assert.deepEqual(JSON.parse(String(chat.details)).usage, counts)
  assert.doesNotMatch(JSON.stringify(rows), /private-name|private chat|file-|fake-official/)
  const file = await upload(
    'rich_layout_recognition',
    '%PDF-1.7 /Type /ObjStm /Type /Page /Count 1'
  )
  assert.equal(file.statusCode, 200)
  const estimate = db.prepare('SELECT details,micros FROM ledger ORDER BY id DESC').get()
  assert.deepEqual(JSON.parse(String(estimate?.details)), { basis: 'fallback', pages: 100 })
  assert.equal(estimate?.micros, 150000)
})

test('charges each image reference and allows five concurrent image chats under 1 CNY', async (t) => {
  const { db, upload, send } = site(t, provider, { DAILY_CNY: 1 })
  const image = (await upload()).json().id
  const results = await Promise.all(Array.from({ length: 5 }, () => send([image, image], 'image')))
  assert.ok(results.every((r) => r.statusCode === 200))
  const rows = db.prepare("SELECT * FROM ledger WHERE operation LIKE '%messages'").all()
  assert.equal(rows.length, 5)
  for (const row of rows) {
    assert.equal(JSON.parse(String(row.details)).fileTokens, 2048)
    assert.ok(Number(row.hold_micros) < 100000)
  }
})

test(
  'parsed bodies release capacity while ten SSE streams are active',
  { timeout: 5000 },
  async (t) => {
    const firstEight = Promise.withResolvers<undefined>()
    const streams: ReadableStreamDefaultController<Uint8Array>[] = []
    const started = Promise.withResolvers<undefined>()
    const { app, send } = site(
      t,
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              streams.push(controller)
              if (streams.length === 8) {
                firstEight.resolve(undefined)
              }
              if (streams.length === 10) {
                started.resolve(undefined)
              }
            },
          }),
          { headers: { 'Content-Type': 'Text/Event-Stream; charset=utf-8' } }
        ),
      { CONCURRENCY: 10 }
    )
    const initial = Promise.all(Array.from({ length: 8 }, () => send()))
    await firstEight.promise
    const extra = Promise.all([send(), send()])
    await started.promise
    try {
      assert.equal((await send()).statusCode, 429)
      assert.equal(
        (await app.inject({ url: '/healthz', remoteAddress: '127.0.0.1' })).statusCode,
        204
      )
      assert.equal(
        (await app.inject({ url: '/healthz', remoteAddress: '192.0.2.1' })).statusCode,
        401
      )
    } finally {
      const chunk = new TextEncoder().encode(await mockStream().text())
      for (const stream of streams) {
        stream.enqueue(chunk)
        stream.close()
      }
    }
    const results = [...(await initial), ...(await extra)]
    assert.ok(results.every((r) => r.statusCode === 200 && r.body.includes('message_stop')))
  }
)

test(
  'binary uploads retain a separate memory limit without blocking chat',
  { timeout: 5000 },
  async (t) => {
    const gate = Promise.withResolvers<undefined>()
    const started = Promise.withResolvers<undefined>()
    let uploads = 0
    const { upload, send } = site(t, async (url, init) => {
      if (String(url).endsWith('/files')) {
        if (++uploads === 3) {
          started.resolve(undefined)
        }
        await gate.promise
      }
      return provider(url, init)
    })
    const pending = Promise.all([upload(), upload(), upload()])
    await started.promise
    try {
      assert.equal((await upload()).statusCode, 429)
      assert.equal((await send()).statusCode, 200)
    } finally {
      gate.resolve(undefined)
    }
    await pending
    assert.equal((await upload()).statusCode, 200)
  }
)

test('bad upstream schemas and malformed JSON are both 502, client input errors remain 400', async (t) => {
  let malformed = false
  const { app, upload } = site(t, async () =>
    malformed ? new Response(official) : Response.json({ unexpected: official })
  )
  for (malformed of [false, true]) {
    const res = await upload()
    assert.equal(res.statusCode, 502)
    assert.equal(res.body.includes(official), false)
    const voice = await app.inject({
      method: 'POST',
      url: '/v1/asr',
      headers: { ...auth, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('wav'),
    })
    assert.equal(voice.statusCode, 502)
    assert.equal(voice.body.includes(official), false)
  }
  assert.equal((await upload('unknown')).statusCode, 400)
})

test('upgrade keeps existing ledger entries and valid legacy upload handles', async (t) => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE ledger(id INTEGER PRIMARY KEY, started INTEGER NOT NULL, day TEXT NOT NULL,operation TEXT NOT NULL,micros INTEGER NOT NULL,status TEXT NOT NULL);
    INSERT INTO ledger VALUES(1,0,date('now','+8 hours'),'old',3800000,'running');
    CREATE TABLE uploads(id TEXT PRIMARY KEY,upstream TEXT NOT NULL,expires INTEGER NOT NULL);
  `)
  const id = randomUUID()
  db.prepare('INSERT INTO uploads VALUES(?,?,?)').run(id, 'file-old', Date.now() + 60000)
  const { send, upload } = site(t, provider, { DOCUMENT_FALLBACK_PAGES: 1000 }, db)
  assert.equal((await send([id])).statusCode, 200)
  assert.equal((await upload('rich_layout_recognition')).statusCode, 402)
  assert.equal(db.prepare('SELECT status FROM ledger WHERE id=1').get()?.status, 'uncertain')
  assert.equal(db.prepare('SELECT micros FROM ledger WHERE id=1').get()?.micros, 3800000)
})
