import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createLedger, policy, tokenCharge } from '../gateway/quota.js'
import { counts, fixture, mockStream, official, privateKey, password } from './fixture.js'
import type { Session } from '../../src/services/chat/types.js'

const sample = (file?: string): Session => ({
  id: 'chat1',
  title: '',
  createdAt: 1,
  updatedAt: 1,
  rootMessageId: 'question',
  messages: [
    {
      id: 'question',
      role: 'user',
      createdAt: 1,
      content: 'Hello',
      parentId: null,
      selectedChildId: 'reply',
      files: file
        ? [
            {
              id: 'f',
              serverId: file,
              name: 'original.png',
              isImage: true,
              size: 4,
              mimeType: 'image/png',
            },
          ]
        : [],
    },
    {
      id: 'reply',
      role: 'assistant',
      createdAt: 2,
      prefix: true,
      blocks: [],
      model: 'deepseek-flash',
      thinking: true,
      search: true,
      latestReminder: '2026-11-10,Tuesday,,Web,English',
      status: 'pending',
      parentId: 'question',
    },
  ],
})
const checks = (raw: string) => {
  assert.equal(raw.includes(privateKey), false)
  assert.equal(raw.includes(official), false)
}
type Client = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['client']>>
async function save(client: Client, session = sample(), stage = '') {
  const res = await client.post('chats/chat1' + stage, { session, revision: null }, 'PUT')
  assert.equal(res.status, 200)
  return ((await res.json()) as { revision: string }).revision
}
const fire = (client: Client, revision: string) =>
  client.post('generate', { chat: 'chat1', replyId: 'reply', revision })

test('session cookies, origin validation, stale tabs and revocation', async (t) => {
  const env = await fixture()
  t.after(env.close)
  assert.equal((await fetch(env.address + '/api/chats')).status, 401)
  const a = await env.client('alice')
  const b = await env.client('bob')
  assert.match(a.cookie, /__Host-chat=.*HttpOnly; SameSite=Strict; Secure/)
  assert.equal((await a.send('chats')).status, 200)
  assert.equal((await a.send('chats', { headers: { cookie: b.credentials.cookie } })).status, 401)
  assert.equal(
    (await a.send('logout', { method: 'POST', headers: { origin: 'https://elsewhere.invalid' } }))
      .status,
    403
  )
  assert.equal((await a.send('me')).status, 200)
  await env.directory.manage('disable', 'alice')
  assert.equal((await a.send('me')).status, 401)
  assert.equal(
    (await b.post('password', { current: password, password: 'a-new-long-password' })).status,
    200
  )
  assert.equal((await b.send('me')).status, 401)
  assert.equal(env.calls.length, 0)
})

test('stream persists the complete answer and title before message_stop and records usage', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  const revision = await save(a)
  const res = await fire(a, revision)
  const raw = await res.text()
  assert.equal(res.status, 200)
  assert.match(raw, /A cloud reply/)
  assert.match(raw, /event: message_stop/)
  checks(raw + JSON.stringify([...res.headers]))
  const record = await (await a.send('chats/chat1')).json()
  assert.equal(record.revision, res.headers.get('x-chat-revision'))
  assert.equal(record.session.title, 'Demo chat')
  assert.equal(record.session.messages[1].blocks[0].text, 'A cloud reply')
  assert.equal(record.session.messages[1].status, 'done')
  assert.equal((await fire(a, revision)).status, 409)
  assert.equal((await a.post('chats/chat1', { session: sample(), revision }, 'PUT')).status, 409)
  assert.equal(env.calls.length, 1)
  const call = env.calls[0]
  assert.equal(call.url, 'https://api.deepseek.com/anthropic/v1/messages')
  const headers = new Headers(call.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer ' + official)
  assert.equal(headers.has('cookie'), false)
  assert.equal(call.init.redirect, 'error')
  const body = JSON.parse(String(call.init.body))
  assert.equal(body.messages[0].role, 'latest_reminder')
  assert.equal(body.tools[1].type, 'deepseek_web_search')
  assert.equal(body.safety_check.level, 'high')
  assert.equal(body.title.enabled, true)
  assert.equal(body.max_tokens, 8192)
  assert.equal(env.directory.usage()[0].input, 26)
  assert.equal(
    env.gatewayDB.prepare('SELECT micros FROM ledger').get()?.micros,
    tokenCharge(counts)
  )
})

test('private attachments, stale archive protection, atomic replacement and deletion', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  const b = await env.client('bob')
  const headers = {
    'Content-Type': 'application/octet-stream',
    'x-file-name': 'photo.png',
    'x-file-purpose': 'image',
  }
  const upload = await a.send('files', { method: 'POST', headers, body: 'file' })
  const raw = await upload.text()
  checks(raw)
  assert.equal(raw.includes('file-api-test'), false)
  const session = sample(JSON.parse(raw).id)
  await a.send('originals/f', { method: 'PUT', headers, body: 'file' })
  assert.equal(await (await a.send('originals/f')).text(), 'file')
  assert.equal((await b.send('originals/f')).status, 404)
  const revision = await save(a, session)
  assert.equal((await b.send('chats/chat1')).status, 404)
  assert.equal((await b.post('chats/chat1', { session, revision: null }, 'PUT')).status, 403)
  assert.equal(
    (await b.send('chats/chat1', { method: 'DELETE', headers: { 'If-Match': revision } })).status,
    404
  )
  assert.equal((await fire(b, revision)).status, 404)
  assert.deepEqual(await (await b.send('chats')).json(), [])
  await (await fire(a, revision)).text()
  assert.match(String(env.calls.at(-1)?.init.body), /file-api-test/)
  const current = (await (await a.send('chats/chat1')).json()).revision
  const stage = randomUUID()
  await save(a, sample(), '?stage=' + stage)
  const commit = (v: string) =>
    a.post('staging/' + stage + '/commit', { versions: { chat1: v }, count: 1 })
  assert.equal((await commit(revision)).status, 409)
  assert.equal(await (await a.send('originals/f')).text(), 'file')
  assert.equal((await commit(current)).status, 200)
  assert.equal((await a.send('originals/f')).status, 404)
  const version = (await (await a.send('chats/chat1')).json()).revision
  assert.equal(
    (await a.send('chats/chat1', { method: 'DELETE', headers: { 'If-Match': version } })).status,
    200
  )
  assert.deepEqual(await (await a.send('chats')).json(), [])
})

test('speech is proxied with limited responses and the gateway refuses unknown operations and models', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  const post = (path: string, body: unknown, key = privateKey) =>
    fetch(env.gatewayUrl + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  assert.equal((await post('/v1/messages', {}, 'wrong')).status, 401)
  assert.equal((await post('/v1/models', {})).status, 404)
  assert.equal((await post('/v1/messages', { model: 'deepseek-v4-pro' })).status, 400)
  assert.equal(env.calls.length, 0)
  const transcribed = await a.send('asr', {
    method: 'POST',
    body: 'voice',
    headers: { 'content-type': 'application/octet-stream' },
  })
  assert.deepEqual(await transcribed.json(), { text: 'voice' })
  const audio = await a.post('tts', { text: '你好', voice_id: 'stella' })
  assert.equal(audio.status, 200)
  assert.deepEqual([...new Uint8Array(await audio.arrayBuffer())], [10, 20])
  assert.equal(env.gatewayDB.prepare('SELECT sum(micros) AS total FROM ledger').get()?.total, 27200)
})

test('unexpected provider error and stream interruption do not expose credentials or release an uncertain reservation', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  env.mock.handle = () => new Response(official + privateKey, { status: 401 })
  const revision = await save(a)
  const res = await fire(a, revision)
  assert.equal(res.status, 502)
  checks(await res.text())
  env.mock.handle = () => mockStream('partial', 'error')
  const raw = await (await fire(a, revision)).text()
  checks(raw)
  assert.match(raw, /stream_interrupted/)
  const stored = await (await a.send('chats/chat1')).json()
  assert.equal(stored.session.messages[1].status, 'error')
  checks(JSON.stringify(stored))
  const row = env.gatewayDB.prepare('SELECT * FROM ledger ORDER BY id DESC').get()
  assert.equal(row?.status, 'uncertain')
  assert.ok(Number(row?.micros) > 0)
})

test('shared budget reserves before issuing requests and survives a service restart', () => {
  const db = new DatabaseSync(':memory:')
  const config = policy.parse({ DAILY_CNY: '1', MONTHLY_CNY: '1.20', CONCURRENCY: '2' })
  const { reserve } = createLedger(db, config)
  const now = Date.parse('2026-12-02T00:00:00Z')
  const settle = reserve('messages', 700000, now)
  assert.throws(() => reserve('messages', 400000, now), { status: 402 })
  settle(200000)
  settle(0)
  reserve('messages', 800000, now)
  const restarted = createLedger(db, config)
  assert.throws(() => restarted.reserve('files', 1, now), { status: 402 })
  assert.throws(() => restarted.reserve('files', 210000, now + 86400000), { status: 402 })
  restarted.reserve('files', 200000, now + 86400000)(100000)
  assert.equal(db.prepare("SELECT count(*) AS n FROM ledger WHERE status='uncertain'").get()?.n, 1)
  db.close()
})

test('shared limits reject concurrent, excessive and over-budget calls before the provider', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const { reserve } = createLedger(
    db,
    policy.parse({ CONCURRENCY: 1, REQUESTS_PER_MINUTE: 2, DAILY_REQUESTS: 2 })
  )
  const now = Date.parse('2026-12-05T00:00:00Z')
  const settle = reserve('messages', 1000, now)
  assert.throws(() => reserve('asr', 1, now), { status: 429 })
  settle(1000)
  reserve('tts', 1, now)(1)
  assert.throws(() => reserve('tts', 1, now), { status: 429 })
  assert.throws(() => reserve('messages', 1, now + 60001), { status: 402 })
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  const b = await env.client('bob')
  const one = await save(a)
  const two = await save(b)
  env.gatewayDB.exec(`INSERT INTO ledger(started,day,operation,micros,status)
       VALUES(0,date('now','+8 hours'),'messages',5000000,'settled')`)
  assert.equal((await fire(a, one)).status, 402)
  assert.equal((await fire(b, two)).status, 402)
  assert.equal(env.calls.length, 0)
})

test('a second tab cannot overwrite a live stream and disconnect leaves a stopped partial answer', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  const revision = await save(a)
  let cancelled = false
  env.mock.handle = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          const chunk = {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: 'unfinished' },
          }
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\n'))
        },
        cancel() {
          cancelled = true
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } }
    )
  const res = await fire(a, revision)
  const reader = res.body?.getReader()
  const first = await reader?.read()
  assert.match(new TextDecoder().decode(first?.value), /unfinished/)
  assert.equal((await (await a.send('chats/chat1')).json()).active, true)
  assert.equal((await a.post('chats/chat1', { revision, session: sample() }, 'PUT')).status, 409)
  await reader?.cancel()
  for (let i = 0; i < 50 && !cancelled; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.ok(cancelled)
  const row = await (await a.send('chats/chat1')).json()
  assert.equal(row.active, false)
  assert.equal(row.session.messages[1].status, 'stopped')
  assert.equal(row.session.messages[1].blocks[0].text, 'unfinished')
  assert.equal(env.gatewayDB.prepare('SELECT status FROM ledger').get()?.status, 'uncertain')
})

test('logout revokes credentials and failed login attempts are throttled', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  assert.equal((await a.send('logout', { method: 'POST' })).status, 200)
  assert.equal((await a.send('me')).status, 401)
  for (let i = 0; i < 5; i++) {
    assert.equal(
      (await a.post('login', { username: 'alice', password: 'bad-password-value' })).status,
      401
    )
  }
  assert.equal((await a.post('login', { username: 'alice', password })).status, 429)
})

test('expired handles identify only the originals to retry and never expose provider file IDs', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  async function upload(name: string, purpose: string) {
    const res = await a.send('files', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(name),
        'x-file-purpose': purpose,
      },
      body: 'example',
    })
    assert.equal(res.status, 200)
    return (await res.json()).id as string
  }
  const image = await upload('image.png', 'image')
  const doc = await upload('测试.pdf', 'rich_layout_recognition')
  assert.equal((env.calls[0].init.body as FormData).get('purpose'), 'user_data')
  const data = env.calls[1].init.body as FormData
  assert.equal(data.get('purpose'), 'rich_layout_recognition')
  assert.equal(data.get('expires_after[seconds]'), '604800')
  assert.equal(
    env.gatewayDB.prepare('SELECT sum(micros) AS total FROM ledger').get()?.total,
    150000
  )
  const session = sample(image)
  const question = session.messages[0]
  assert.ok(question.role === 'user')
  question.files.push({
    ...question.files[0],
    id: 'doc',
    serverId: doc,
    isImage: false,
    name: '测试.pdf',
    mimeType: 'application/pdf',
  })
  env.gatewayDB.prepare('UPDATE uploads SET expires=0 WHERE id=?').run(image)
  const res = await fire(a, await save(a, session))
  assert.equal(res.status, 400)
  assert.deepEqual(await res.json(), { error: { message: 'invalid_file', invalidFiles: [image] } })
  assert.equal(env.calls.length, 2)
})

test('zero budget pauses even a free upload, and daily request limits reset at Beijing midnight', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const paused = createLedger(db, policy.parse({ DAILY_CNY: '0' }))
    assert.throws(() => paused.reserve('files', 0), { status: 402 })
    const { reserve } = createLedger(db, policy.parse({ DAILY_REQUESTS: 1, MONTHLY_REQUESTS: 2 }))
    const now = Date.parse('2026-12-05T15:59:59Z')
    reserve('files', 0, now)(0)
    assert.throws(() => reserve('messages', 1, now + 999), { status: 402 })
    reserve('messages', 20, now + 1000)(10)
    assert.throws(() => reserve('files', 0, now + 86401000), { status: 402 })
    reserve('files', 0, Date.parse('2026-12-31T16:00:00Z'))(0)
  } finally {
    db.close()
  }
})

test('failed final save never acknowledges a durable reply and keeps the old revision usable', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  const revision = await save(a)
  env.appDB.exec(
    "CREATE TRIGGER simulate_full BEFORE UPDATE ON chats BEGIN SELECT RAISE(FAIL,'full'); END"
  )
  const res = await fire(a, revision)
  const raw = await res.text()
  assert.match(raw, /save_failed/)
  assert.doesNotMatch(raw, /message_stop/)
  const row = await (await a.send('chats/chat1')).json()
  assert.equal(row.active, false)
  assert.equal(row.revision, revision)
  env.appDB.exec('DROP TRIGGER simulate_full')
  assert.equal((await a.post('chats/chat1', { revision, session: sample() }, 'PUT')).status, 200)
})

test('a deadline sends the same error that is saved, keeping earlier content', async (t) => {
  const env = await fixture(false, 250)
  t.after(env.close)
  const a = await env.client('alice')
  env.mock.handle = () =>
    new Response(
      new ReadableStream({
        start(out) {
          const event = {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: 'before the timeout' },
          }
          out.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'))
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    )
  const raw = await (await fire(a, await save(a))).text()
  assert.match(raw, /upstream_timeout/)
  const row = await (await a.send('chats/chat1')).json()
  assert.equal(row.active, false)
  assert.equal(row.session.messages[1].status, 'error')
  assert.equal(row.session.messages[1].error.message, 'upstream_timeout')
  assert.equal(row.session.messages[1].blocks[0].text, 'before the timeout')
})

test('staging updates and deleting a chat cascade to attachment references', async (t) => {
  const env = await fixture()
  t.after(env.close)
  assert.equal(env.appDB.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
  const a = await env.client('alice')
  const stage = randomUUID()
  const chat = sample(randomUUID())
  const first = chat.messages[0]
  assert.ok(first.role === 'user')
  first.files[0].serverId = null
  const rev = await save(a, chat, '?stage=' + stage)
  const refs = () =>
    env.appDB
      .prepare('SELECT stage FROM refs')
      .all()
      .map((row) => row.stage)
  assert.deepEqual(refs(), [stage])
  assert.equal(
    (await a.post('staging/' + stage + '/commit', { versions: {}, count: 1 })).status,
    200
  )
  assert.deepEqual(refs(), [''])
  assert.equal(
    (await a.send('chats/chat1', { method: 'DELETE', headers: { 'if-match': rev } })).status,
    200
  )
  assert.deepEqual(refs(), [])
  assert.deepEqual(env.appDB.prepare('PRAGMA foreign_key_check').all(), [])
})

test('login and password validation have independent attempt limits', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  for (let i = 0; i < 7; i++) {
    assert.equal((await a.post('password', {})).status, 400)
  }
  assert.equal(
    (await a.post('password', { current: password, password: 'changed-user-password' })).status,
    200
  )
})

test('batch staging handles >4 MiB sessions, backfills image MIME types, and commits cleanly', async (t) => {
  const env = await fixture()
  t.after(env.close)
  const a = await env.client('alice')
  const stage = randomUUID()
  const big = sample()
  big.id = 'big-chat'
  const first = big.messages[0]
  assert.ok(first.role === 'user')
  first.content = 'x'.repeat(5 * 1024 * 1024)
  first.files = [
    {
      id: 'img1',
      serverId: null,
      name: 'photo.png',
      isImage: true,
      size: 8,
      mimeType: '',
    },
  ]
  const small = sample()
  small.id = 'small-chat'
  const staged = await a.post('staging/' + stage + '/chats', { sessions: [big, small] })
  assert.equal(staged.status, 200)
  assert.deepEqual(await staged.json(), { count: 2 })
  const patched = await a.post(
    'staging/' + stage + '/file-types',
    { sessionIds: ['big-chat'], types: { img1: 'image/png' } },
    'PATCH'
  )
  assert.equal(patched.status, 200)
  const committed = await a.post('staging/' + stage + '/commit', { versions: {}, count: 2 })
  assert.equal(committed.status, 200)
  const loaded = await (await a.send('chats/big-chat')).json()
  assert.equal(loaded.session.messages[0].content.length, 5 * 1024 * 1024)
  assert.equal(loaded.session.messages[0].files[0].mimeType, 'image/png')
  // Saving an updated >4 MiB session after import also succeeds.
  const updated = await a.post(
    'chats/big-chat',
    { session: loaded.session, revision: loaded.revision },
    'PUT'
  )
  assert.equal(updated.status, 200)
})

test('staging quota does not double-count live data, evicts abandoned stages, and enforces per-stage limits', async (t) => {
  const env = await fixture(false, undefined, { maxStorageBytes: 100 * 1024 })
  t.after(env.close)
  const a = await env.client('alice')
  const makeSized = (chatId: string, bytes: number): Session => {
    const s = sample()
    s.id = chatId
    const first = s.messages[0]
    assert.ok(first.role === 'user')
    first.content = 'a'.repeat(bytes)
    return s
  }
  const liveRev = await save(a, makeSized('chat1', 70 * 1024))
  // Staging a 70 KiB replacement alongside 70 KiB live must succeed.
  const abandonedStage = randomUUID()
  assert.equal(
    (
      await a.post('staging/' + abandonedStage + '/chats', {
        sessions: [makeSized('abandoned', 70 * 1024)],
      })
    ).status,
    200
  )
  // Starting a fresh import evicts the abandoned stage instead of failing with 413.
  const freshStage = randomUUID()
  assert.equal(
    (
      await a.post('staging/' + freshStage + '/chats', {
        sessions: [makeSized('replacement', 70 * 1024)],
      })
    ).status,
    200
  )
  assert.equal(
    env.appDB.prepare('SELECT count(*) AS n FROM chats WHERE stage=?').get(abandonedStage)?.n,
    0
  )
  // A single stage exceeding the quota is still rejected.
  const oversizedStage = randomUUID()
  assert.equal(
    (
      await a.post('staging/' + oversizedStage + '/chats', {
        sessions: [makeSized('too-big', 110 * 1024)],
      })
    ).status,
    413
  )
  // Committing the valid replacement succeeds and replaces live data.
  assert.equal(
    (await a.post('staging/' + freshStage + '/commit', { versions: { chat1: liveRev }, count: 1 }))
      .status,
    200
  )
  const list = (await (await a.send('chats')).json()) as { id: string }[]
  assert.deepEqual(
    list.map((row) => row.id),
    ['replacement']
  )
})
