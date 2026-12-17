import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import * as db from '../../src/services/chat/db.js'
import { importArchive } from '../../src/services/chat/history/importArchive.js'
import { writeArchive } from '../../src/services/chat/history/zipWriter.js'
import type { Session } from '../../src/services/chat/types.js'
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

test('staging streams >32 MiB of sessions in bounded chunks, retries busy 429, and commits count', async (t) => {
  db.remember([])
  const requests: { url: string; method: string; bytes: number }[] = []
  let busyOnce = true
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const method = init.method ?? 'GET'
    const bodyText = typeof init.body === 'string' ? init.body : ''
    const bytes = new TextEncoder().encode(bodyText).byteLength
    requests.push({ url, method, bytes })
    if (url.endsWith('/chats') && busyOnce) {
      busyOnce = false
      return Response.json({ error: { message: 'busy' } }, { status: 429 })
    }
    if (url.endsWith('/chats')) {
      const parsed = JSON.parse(bodyText) as { sessions: Session[] }
      return Response.json({ count: parsed.sessions.length })
    }
    if (url.endsWith('/file-types')) {
      return Response.json({ ok: true })
    }
    if (url.endsWith('/commit')) {
      const parsed = JSON.parse(bodyText) as { count: number }
      assert.equal(parsed.count, 18)
      return Response.json([])
    }
    return Response.json({ ok: true })
  })

  const makeSession = (index: number): Session => ({
    id: 'session-' + index,
    title: '对话 ' + index,
    createdAt: 1,
    updatedAt: 2,
    rootMessageId: '1',
    messages: [
      {
        id: '1',
        role: 'user',
        createdAt: 1,
        parentId: null,
        content: '中'.repeat(700 * 1024),
        files: [],
      },
    ],
  })

  await db.clearStaging()
  // 18 sessions * ~2.1 MiB UTF-8 each = ~37.8 MiB (> old 32 MiB client limit)
  for (let i = 0; i < 18; i += 3) {
    await db.addStagingSessions([makeSession(i), makeSession(i + 1), makeSession(i + 2)])
  }
  await db.updateStagingFileTypes(new Map([['f1', 'image/png']]), new Set(['session-0']))
  await db.commitStaging()

  const chatPosts = requests.filter((r) => r.url.endsWith('/chats'))
  assert.ok(chatPosts.length > 6)
  assert.ok(chatPosts.every((r) => r.bytes <= 4 * 1024 * 1024))
  assert.equal(requests.filter((r) => r.url.endsWith('/file-types')).length, 1)
  assert.equal(requests.filter((r) => r.url.endsWith('/commit')).length, 1)
})

test('importArchive fills known image MIME types inline and backfills cross-session shared images', async (t) => {
  db.remember([])
  const stagedSessions = new Map<string, Session>()
  const patchedCalls: { sessionIds: string[]; types: Record<string, string> }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/chats')) {
      const parsed = JSON.parse(String(init.body)) as { sessions: Session[] }
      for (const s of parsed.sessions) {
        stagedSessions.set(s.id, s)
      }
      return Response.json({ count: parsed.sessions.length })
    }
    if (url.endsWith('/file-types')) {
      const parsed = JSON.parse(String(init.body)) as {
        sessionIds: string[]
        types: Record<string, string>
      }
      patchedCalls.push(parsed)
      return Response.json({ ok: true })
    }
    if (url.endsWith('/commit')) {
      return Response.json([])
    }
    return Response.json({ ok: true })
  })

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])
  const iso = '2026-12-16T00:00:00.000Z'
  const sessionA = {
    id: 'sess-a',
    title: 'A',
    pinned: false,
    current_message_id: 1,
    inserted_at: iso,
    updated_at: iso,
    messages: [
      {
        id: 1,
        parent_id: null,
        role: 'USER',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: iso,
        fragments: [
          {
            type: 'FILE',
            files: [
              {
                id: 'img-own',
                file_name: 'own.png',
                file_size: pngBytes.length,
                token_usage: null,
                inserted_at: iso,
                export_path: 'chat_sessions/sess-a_files/img-own_own.png',
                is_image: true,
                width: null,
                height: null,
              },
              {
                id: 'img-later',
                file_name: 'later.jpg',
                file_size: jpgBytes.length,
                token_usage: null,
                inserted_at: iso,
                export_path: null,
                is_image: true,
                width: null,
                height: null,
              },
            ],
          },
        ],
      },
    ],
  }
  const sessionB = {
    id: 'sess-b',
    title: 'B',
    pinned: false,
    current_message_id: 1,
    inserted_at: iso,
    updated_at: iso,
    messages: [
      {
        id: 1,
        parent_id: null,
        role: 'USER',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: iso,
        fragments: [
          {
            type: 'FILE',
            files: [
              {
                id: 'img-later',
                file_name: 'later.jpg',
                file_size: jpgBytes.length,
                token_usage: null,
                inserted_at: iso,
                export_path: 'chat_sessions/sess-b_files/img-later_later.jpg',
                is_image: true,
                width: null,
                height: null,
              },
            ],
          },
        ],
      },
    ],
  }
  const index = [
    { id: 'sess-a', title: 'A', pinned: false, message_count: 1, inserted_at: iso, updated_at: iso },
    { id: 'sess-b', title: 'B', pinned: false, message_count: 1, inserted_at: iso, updated_at: iso },
  ]
  const jsonBlob = (value: unknown) => new Blob([JSON.stringify(value)])
  const blob = await writeArchive([
    { name: 'manifest.json', blob: jsonBlob({ export_format_version: 3 }) },
    { name: 'chat_sessions/sess-a.json', blob: jsonBlob(sessionA) },
    { name: 'chat_sessions/sess-b.json', blob: jsonBlob(sessionB) },
    { name: 'chat_session_index.json', blob: jsonBlob(index) },
    { name: 'chat_sessions/sess-a_files/img-own_own.png', blob: new Blob([pngBytes]) },
    { name: 'chat_sessions/sess-b_files/img-later_later.jpg', blob: new Blob([jpgBytes]) },
  ])
  const archive = new File([blob], 'deepseek_data-2026-12-16.zip', { type: 'application/zip' })

  await db.clearStaging()
  await importArchive(archive)
  await db.commitStaging()

  const aMsg = stagedSessions.get('sess-a')?.messages[0]
  assert.ok(aMsg?.role === 'user')
  // img-own was known inline before staging sess-a
  assert.equal(aMsg.files[0].mimeType, 'image/png')
  // sess-b had img-later known inline too
  const bMsg = stagedSessions.get('sess-b')?.messages[0]
  assert.ok(bMsg?.role === 'user')
  assert.equal(bMsg.files[0].mimeType, 'image/jpeg')
  // Only sess-a needed cross-session backfill for img-later!
  assert.equal(patchedCalls.length, 1)
  assert.deepEqual(patchedCalls[0].sessionIds, ['sess-a'])
  assert.equal(patchedCalls[0].types['img-later'], 'image/jpeg')
})
