import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { httpService, upstreamJson } from '../common.js'
import { application } from '../app/service.js'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { privateKey } from './fixture.js'

const config = { origin: 'https://chat.test', gateway: 'http://gateway:3001', key: privateKey }
test('a trusted proxy carries the client address, all other peers ignore forwarded headers', async (t) => {
  assert.throws(() => httpService('true'), /one proxy address/)
  const app = httpService('172.30.73.1')
  app.get('/source', async (req) => req.ip)
  t.after(() => app.close())
  const source = async (remoteAddress: string) =>
    (
      await app.inject({
        url: '/source',
        remoteAddress,
        headers: { 'x-forwarded-for': '198.51.100.1, 192.0.2.51' },
      })
    ).body
  assert.equal(await source('172.30.73.1'), '192.0.2.51')
  assert.equal(await source('172.30.73.2'), '172.30.73.2')
})

test(
  'eight parsing slots cap incoming bodies, including after repeated parser errors',
  { timeout: 5000 },
  async (t) => {
    const app = httpService()
    t.after(() => app.close())
    const release = Promise.withResolvers<undefined>()
    const ready = Promise.withResolvers<undefined>()
    let n = 0
    app.post(
      '/body',
      {
        preParsing: async (req, _reply, payload) => {
          if (req.headers.hold) {
            if (++n === 8) {
              ready.resolve(undefined)
            }
            await release.promise
          }
          return payload
        },
      },
      async () => ({ ok: true })
    )
    const post = (hold = false, payload = '{}') =>
      app.inject({
        method: 'POST',
        url: '/body',
        headers: {
          'content-type': 'application/json',
          ...(hold ? { hold: '1' } : {}),
        },
        payload,
      })
    for (let i = 0; i < 10; i++) {
      assert.equal((await post(false, '{')).statusCode, 400)
    }
    const waiting = Promise.all(Array.from({ length: 8 }, () => post(true)))
    await ready.promise
    try {
      assert.equal((await post()).statusCode, 429)
    } finally {
      release.resolve(undefined)
    }
    assert.ok((await waiting).every((r) => r.statusCode === 200))
    assert.equal((await post()).statusCode, 200)
  }
)

test('only hashed assets are immutable and health data stays on loopback', async (t) => {
  const staticRoot = mkdtempSync(join(tmpdir(), 'chat-assets-'))
  mkdirSync(join(staticRoot, 'static'))
  for (const path of ['index.html', 'static/main.js', 'static/main.a38f91e6.js']) {
    writeFileSync(join(staticRoot, path), 'test')
  }
  const db = new DatabaseSync(':memory:')
  const app = application(db, { ...config, staticRoot })
  t.after(async () => {
    await app.close()
    db.close()
    rmSync(staticRoot, { recursive: true, force: true })
  })
  for (const path of ['/', '/static/main.js', '/api/me', '/static/missing.a38f91e6.js']) {
    assert.equal((await app.inject(path)).headers['cache-control'], 'no-store')
  }
  assert.match(
    String((await app.inject('/static/main.a38f91e6.js')).headers['cache-control']),
    /immutable/
  )
  assert.equal((await app.inject({ url: '/healthz', remoteAddress: '127.0.0.1' })).statusCode, 204)
  assert.equal(
    (await app.inject({ url: '/healthz', remoteAddress: '172.30.73.1' })).statusCode,
    404
  )
})

test('old receipt ownership is preserved across schema upgrade until its last reference disappears', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const old = application(db, config)
  await old.ready()
  await old.close()
  db.exec('DROP TABLE receipt_refs')
  const handle = randomUUID()
  const insert = db.prepare('INSERT INTO receipts VALUES(?,?,0)')
  insert.run(1, handle)
  insert.run(2, handle)
  insert.run(1, randomUUID())
  const data = JSON.stringify({ messages: [{ role: 'user', files: [{ serverId: handle }] }] })
  db.prepare("INSERT INTO chats VALUES(1,'','c','v','title',1,2,?,1,?)").run(data, data.length)
  const upgraded = application(db, config)
  await upgraded.ready()
  assert.deepEqual(
    db
      .prepare('SELECT uid FROM receipts')
      .all()
      .map((row) => row.uid),
    [1]
  )
  assert.equal(db.prepare('SELECT handle FROM receipt_refs').get()?.handle, handle)
  db.exec('DELETE FROM chats')
  await upgraded.close()
  const restarted = application(db, config)
  await restarted.ready()
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get()?.n, 0)
  await restarted.close()
})

test('invalid gateway JSON is translated to 502 without exposing upstream details', async () => {
  const schema = z.object({ id: z.uuid() })
  for (const data of ['{', JSON.stringify({ id: 'bad' })]) {
    await assert.rejects(upstreamJson(new Response(data), schema), {
      status: 502,
      code: 'invalid_upstream_response',
    })
  }
})
