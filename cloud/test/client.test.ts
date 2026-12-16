import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import * as db from '../../src/services/chat/db.js'
import {
  newChat,
  renameSession,
  retrySaveSessions,
  selectSession,
  useChatStore,
  replaceHistory,
} from '../../src/services/chat/store.js'

const busy = () => Response.json({ error: { message: 'generating' } }, { status: 409 })
const conflict = () => Response.json({ error: { message: 'conflict' } }, { status: 409 })
const snapshot = (id: string, revision: string) => ({
  id,
  title: 'old',
  createdAt: 1,
  updatedAt: 2,
  revision,
})
function reset(id: string) {
  const sessions = db.remember([snapshot(id, 'v1')])
  useChatStore.setState({
    ready: true,
    sessions,
    activeId: null,
    sessionCache: {},
    sessionSaveErrors: {},
    sessionLoadErrors: {},
  })
}

test('a late generation lock permits a bounded retry with the original If-Match, real conflicts stop immediately', async (t) => {
  db.setRevision('removing', 'first')
  const seen: string[] = []
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    const version = new Headers(init.headers).get('if-match')
    assert.ok(version)
    seen.push(version)
    if (seen.length === 1) {
      return busy()
    }
    if (seen.length === 2) {
      return Response.json({ ok: true })
    }
    return conflict()
  })
  await db.deleteSession('removing')
  assert.deepEqual(seen, ['first', 'first'])
  db.setRevision('removing', 'next')
  await assert.rejects(db.deleteSession('removing'), db.Conflict)
  assert.deepEqual(seen, ['first', 'first', 'next'])
  assert.equal(db.revisionOf('removing'), 'next')
})

test('polling aborts when switching chats and never publishes an obsolete revision after importing', async (t) => {
  const id = 'switch'
  reset(id)
  const received: AbortSignal[] = []
  const pending = Promise.withResolvers<Response>()
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/commit')) {
      return Response.json([snapshot(id, 'imported')])
    }
    assert.equal(url, '/api/chats/' + id)
    assert.ok(init.signal)
    received.push(init.signal)
    if (received.length === 1) {
      return Response.json({ active: true, revision: 'active' })
    }
    return pending.promise
  })
  selectSession(id)
  await delay(10)
  newChat()
  assert.ok(received[0].aborted)
  selectSession(id)
  await delay(10)
  await replaceHistory(async () => {})
  assert.ok(received[1].aborted)
  pending.resolve(
    Response.json({ session: { id, messages: [] }, active: false, revision: 'obsolete' })
  )
  await delay(10)
  assert.equal(db.revisionOf(id), 'imported')
  assert.equal(useChatStore.getState().sessionCache[id], undefined)
  assert.equal(received.length, 2)
})

test('a failed pending write does not prevent reading the last saved version', async (t) => {
  const id = 'reload'
  reset(id)
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    if (init.method === 'PATCH') {
      return new Response('', { status: 500 })
    }
    return Response.json({ session: { id, messages: [] }, revision: 'v1', active: false })
  })
  const save = db.renameSession(id, 'test')
  const read = db.loadSession(id)
  await assert.rejects(save, /500/)
  assert.equal((await read).session.id, id)
})

test('an unloaded title can be retried after 429 and retains a genuine conflict', async (t) => {
  const id = 'title'
  reset(id)
  const titles: string[] = []
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    assert.equal(init.method, 'PATCH')
    const body = JSON.parse(String(init.body))
    titles.push(body.title)
    if (titles.length === 1) {
      return new Response('', { status: 429 })
    }
    if (titles.length === 2) {
      return Response.json({ revision: 'v2' })
    }
    return conflict()
  })
  renameSession(id, 'saved on retry')
  await delay(10)
  assert.equal(useChatStore.getState().sessionSaveErrors[id], 'failed')
  retrySaveSessions()
  await delay(10)
  assert.equal(db.revisionOf(id), 'v2')
  assert.equal(useChatStore.getState().sessionSaveErrors[id], undefined)
  renameSession(id, 'conflict')
  await delay(10)
  assert.equal(useChatStore.getState().sessionSaveErrors[id], 'conflict')
  retrySaveSessions()
  await delay(10)
  assert.deepEqual(titles, ['saved on retry', 'saved on retry', 'conflict'])
})

test('cancelling a load while a write is pending never cancels that write', async (t) => {
  const id = 'inflight'
  reset(id)
  const response = Promise.withResolvers<Response>()
  t.mock.method(globalThis, 'fetch', () => response.promise)
  const controller = new AbortController()
  const write = db.renameSession(id, 'retained')
  const read = db.loadSession(id, { signal: controller.signal })
  controller.abort()
  await assert.rejects(read, { name: 'AbortError' })
  response.resolve(Response.json({ revision: 'v2' }))
  await write
  assert.equal(db.revisionOf(id), 'v2')
})
