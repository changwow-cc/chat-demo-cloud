import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { eventFrame } from '../common.js'
import { mockStream } from './fixture.js'
import { getVisibleMessages } from '../../src/services/chat/branches.js'
import { revisionOf } from '../../src/services/chat/db.js'
import { setDraftText } from '../../src/services/chat/drafts.js'
import { getReplyText } from '../../src/services/chat/reply.js'
import {
  continueReply,
  retrySaveSessions,
  sendMessage,
  stopReply,
  useChatStore,
} from '../../src/services/chat/store.js'
import type { Session } from '../../src/services/chat/types.js'

// Flush stream events synchronously in this Node test process.
Object.assign(globalThis, { document: { visibilityState: 'hidden' }, cancelAnimationFrame() {} })

const state = useChatStore.getState
function until(ready: () => boolean) {
  return new Promise<void>((resolve) => {
    const check = () => {
      if (ready()) {
        unsubscribe()
        resolve()
      }
    }
    const unsubscribe = useChatStore.subscribe(check)
    check()
  })
}

async function stopAfterFirstChunk(
  t: TestContext,
  options: {
    active?: boolean
    revision?: string
    stopped?: boolean
    failReadOnce?: boolean
  } = {}
) {
  useChatStore.setState({ ready: true })
  const writes: Session[] = []
  let attempts = 0
  let active = options.active
  let reads = 0
  let generations = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/generate') {
      if (++generations > 1) {
        const response = mockStream('C')
        response.headers.set('X-Chat-Revision', 'next')
        return response
      }
      const chunk = eventFrame({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: 'A' },
      })
      return new Response(
        new ReadableStream({
          start(out) {
            out.enqueue(new TextEncoder().encode(chunk))
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream', 'X-Chat-Revision': 'generated' } }
      )
    }
    // The server finishes as the next request arrives. The browser missed the final delta.
    const busy = writes.length > 0 && active
    if (busy) {
      active = false
    }
    if (init.method === 'PUT') {
      attempts++
      const { session, revision } = JSON.parse(String(init.body))
      if (writes.length && busy) {
        return Response.json({ error: { message: 'generating' } }, { status: 409 })
      }
      if (writes.length && revision !== (options.revision ?? 'generated')) {
        return Response.json({ error: { message: 'conflict' } }, { status: 409 })
      }
      writes.push(session)
      return Response.json({ revision: 'saved' })
    }
    reads++
    if (reads === 1 && options.failReadOnce) {
      return new Response(null, { status: 503 })
    }
    const session = structuredClone(writes[0])
    if (!busy) {
      session.title = 'Cloud title'
      Object.assign(session.messages[1], {
        blocks: [{ type: 'text', text: 'AB' }],
        status: options.stopped ? 'stopped' : 'done',
      })
    }
    return Response.json({
      session,
      active: busy ?? false,
      revision: busy ? 'saved' : (options.revision ?? 'generated'),
    })
  })
  setDraftText(null, 'First')
  assert.ok(sendMessage(null))
  const id = state().activeId
  assert.ok(id)
  const local = () => state().sessionCache[id]
  await until(() => {
    const reply = local().messages[1]
    return reply.role === 'assistant' && reply.status === 'streaming'
  })
  stopReply(id)
  await until(() => !state().streaming[id])
  return { id, local, writes, reads: () => reads, attempts: () => attempts }
}

for (const active of [true, false]) {
  test(
    'a follow-up keeps the full reply when the generation lock is ' +
      (active ? 'held' : 'released'),
    { timeout: 5000 },
    async (t) => {
      const { id, local, writes, reads } = await stopAfterFirstChunk(t, { active })
      setDraftText(id, 'Follow-up')
      assert.ok(sendMessage(id))
      await until(() => !state().streaming[id])
      assert.equal(writes.length, 2)
      for (const session of [writes[1], local()]) {
        const path = getVisibleMessages(session)
        assert.equal(path.length, 4)
        assert.ok(path[1].role === 'assistant')
        assert.equal(getReplyText(path[1]), 'AB')
        assert.equal(path[1].status, 'done')
        assert.ok(path[2].role === 'user')
        assert.equal(path[2].content, 'Follow-up')
        assert.equal(session.title, 'Cloud title')
      }
      assert.equal(reads(), active ? 2 : 1)
      assert.equal(state().sessionSaveErrors[id], undefined)
    }
  )
}

test(
  'continuation uses the stopped reply saved by the server as its prefix',
  { timeout: 5000 },
  async (t) => {
    const { id, local, writes } = await stopAfterFirstChunk(t, { stopped: true })
    continueReply(id, local().messages[1].id)
    await until(() => writes.length > 1 && !state().streaming[id])
    const reply = local().messages[1]
    assert.ok(reply.role === 'assistant')
    assert.equal(getReplyText(reply), 'ABC')
  }
)

test(
  'a different revision after stop is a conflict and is never adopted for writing',
  { timeout: 5000 },
  async (t) => {
    t.mock.method(console, 'error', () => {})
    const { id, attempts, reads } = await stopAfterFirstChunk(t, { revision: 'other-device' })
    setDraftText(id, 'Follow-up')
    assert.ok(sendMessage(id))
    await until(() => !state().streaming[id] && state().sessionSaveErrors[id] === 'conflict')
    assert.equal(reads(), 1)
    assert.equal(attempts(), 1)
    assert.equal(revisionOf(id), 'generated')
  }
)

test(
  'a failed read blocks stale writes until retry can recover the reply',
  { timeout: 5000 },
  async (t) => {
    t.mock.method(console, 'error', () => {})
    const { id, local, writes, attempts, reads } = await stopAfterFirstChunk(t, {
      failReadOnce: true,
    })
    setDraftText(id, 'Follow-up')
    assert.ok(sendMessage(id))
    await until(() => !state().streaming[id])
    assert.equal(state().sessionSaveErrors[id], 'failed')
    assert.equal(attempts(), 1)
    assert.equal(local().messages.length, 4)
    retrySaveSessions()
    await until(() => !state().sessionSaveErrors[id])
    assert.equal(reads(), 2)
    assert.equal(attempts(), 2)
    const reply = writes[1].messages[1]
    assert.ok(reply.role === 'assistant')
    assert.equal(getReplyText(reply), 'AB')
  }
)
