import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import { call, json } from '../account.js'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'

export type StoredFile = { id: string; blob: Blob }
type Summary = SessionSummary & { revision: string }
const revisions = new Map<string, string>()
const pending = new Map<string, Promise<unknown>>()

// Keep local writes ordered, then compare the last known revision with the server's version.
function ordered<T>(id: string, run: () => Promise<T>) {
  const task = (pending.get(id) ?? Promise.resolve()).then(run, run)
  pending.set(id, task)
  const remove = () => {
    if (pending.get(id) === task) {
      pending.delete(id)
    }
  }
  void task.then(remove, remove)
  return task
}
export class Conflict extends Error {}
export class Generating extends Error {}

// Cancel the wait, not an already submitted write. Errors from that write are
// handled by its original caller, independently of this read.
function waitFor(task: number | Promise<unknown>, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => {
      clearTimeout(timer)
      if (signal) {
        reject(getAbortReason(signal))
      }
    }
    const done = () => {
      signal?.removeEventListener('abort', cancel)
      resolve()
    }
    if (signal?.aborted) {
      cancel()
      return
    }
    signal?.addEventListener('abort', cancel, { once: true })
    if (typeof task === 'number') {
      timer = setTimeout(done, task)
    } else {
      void task.then(done, done)
    }
  })
}

// Aborting fetch does not acknowledge that the server has committed the partial
// reply. Retry only a reported live lock, replaying the exact same revision.
const lockDelays = [80, 160, 320, 640]
const busyDelays = [100, 250, 500, 1000, 2000]
async function api<T>(
  path: string,
  init?: RequestInit,
  options: { retryBusy?: boolean } = {}
): Promise<T> {
  for (let lockAttempt = 0, busyAttempt = 0; ; ) {
    const response = await call(path, init)
    if (response.status === 409) {
      const body = await response.json().catch(() => null)
      if (body?.error?.message !== 'generating') {
        throw new Conflict()
      }
      if (lockAttempt >= lockDelays.length) {
        throw new Generating()
      }
      await waitFor(lockDelays[lockAttempt++], init?.signal)
      continue
    }
    if (options.retryBusy && response.status === 429) {
      const body = await response.json().catch(() => null)
      if (body?.error?.message === 'busy' && busyAttempt < busyDelays.length) {
        await waitFor(busyDelays[busyAttempt++], init?.signal)
        continue
      }
    }
    if (!response.ok) {
      throw new Error('Cloud storage error ' + response.status)
    }
    return (await response.json()) as T
  }
}

export const remember = (list: Summary[]) => {
  revisions.clear()
  for (const row of list) {
    revisions.set(row.id, row.revision)
  }
  return list.map(toSessionSummary)
}
const chatPath = (id: string) => 'chats/' + encodeURIComponent(id)
export const revisionOf = (id: string) => revisions.get(id)
export const setRevision = (id: string, value: string) => {
  revisions.set(id, value)
}
export const loadSessionSummaries = () => api<Summary[]>('chats')

type Snapshot = { session: Session; revision: string; active: boolean }

// A read never updates revisions. Only the store can tell whether a response
// still belongs to the selected conversation and the current history epoch.
export async function loadSession(
  id: string,
  options: { signal?: AbortSignal; forExport?: boolean; afterGeneration?: boolean } = {}
) {
  const controller = new AbortController()
  const { signal } = controller
  const abort = () => controller.abort()
  const timer = setTimeout(abort, options.afterGeneration ? 10000 : 315000)
  if (options.signal?.aborted) {
    abort()
  } else {
    options.signal?.addEventListener('abort', abort, { once: true })
  }
  try {
    let lockAttempt = 0
    for (;;) {
      throwIfAborted(signal)
      const write = pending.get(id)
      if (write) {
        await waitFor(write, signal)
        continue
      }
      const before = revisionOf(id)
      const result = await api<Snapshot>(chatPath(id), { signal })
      throwIfAborted(signal)
      if (options.forExport) {
        return result
      }
      if (pending.has(id) || before !== revisionOf(id)) {
        continue
      }
      if (!result.active) {
        return result
      }
      // Our interrupted stream should settle quickly. Keep a follow-up write
      // bounded even if the server hasn't observed the disconnect yet.
      if (options.afterGeneration && lockAttempt >= lockDelays.length) {
        throw new Generating()
      }
      await waitFor(options.afterGeneration ? lockDelays[lockAttempt++] : 1200, signal)
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
  }
}

async function sendFile(file: StoredFile, query = '', options?: { retryBusy?: boolean }) {
  await api(
    'originals/' + encodeURIComponent(file.id) + query,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Media-Type': file.blob.type },
      body: file.blob,
    },
    options
  )
}
export function saveSession(session: Session, files: StoredFile[] = []) {
  return ordered(session.id, async () => {
    for (const file of files) {
      await sendFile(file)
    }
    const { revision } = await api<{ revision: string }>(
      chatPath(session.id),
      json({ session, revision: revisions.get(session.id) ?? null }, 'PUT')
    )
    revisions.set(session.id, revision)
  })
}
export function renameSession(id: string, title: string) {
  return ordered(id, async () => {
    const { revision } = await api<{ revision: string }>(
      chatPath(id),
      json({ title, revision: revisions.get(id) }, 'PATCH')
    )
    revisions.set(id, revision)
  })
}
export function deleteSession(id: string) {
  return ordered(id, async () => {
    const revision = revisions.get(id)
    if (!revision) {
      return
    }
    await api(chatPath(id), { method: 'DELETE', headers: { 'If-Match': revision } })
    revisions.delete(id)
  })
}
export async function loadFile(id: string) {
  const response = await call('originals/' + encodeURIComponent(id))
  if (response.status === 404) {
    return undefined
  }
  if (!response.ok) {
    throw new Error('Unable to load attachment')
  }
  const blob = await response.blob()
  return blob.slice(0, blob.size, response.headers.get('X-Media-Type') ?? '')
}

// Stream ZIP entries directly into a separate server staging namespace instead of buffering
// sessions in browser memory. The final transaction checks the snapshot seen by this tab,
// so a replacement cannot silently delete changes on another device.
const STAGING_BATCH_BYTES = 4 * 1024 * 1024
const STAGING_BATCH_COUNT = 256
const encoder = new TextEncoder()
let stage = ''
let stageDirty = false
let stagedCount = 0
export async function clearStaging() {
  await Promise.allSettled(pending.values())
  if (stage && stageDirty) {
    await api('staging/' + stage, { method: 'DELETE' }, { retryBusy: true })
  }
  stage = crypto.randomUUID()
  stageDirty = false
  stagedCount = 0
}
export async function addStagingSessions(sessions: Session[]) {
  if (!sessions.length) {
    return
  }
  if (!stage) {
    stage = crypto.randomUUID()
  }
  stageDirty = true
  let chunk: string[] = []
  let chunkBytes = 16
  const flush = async () => {
    if (!chunk.length) {
      return
    }
    const count = chunk.length
    const body = '{"sessions":[' + chunk.join(',') + ']}'
    chunk = []
    chunkBytes = 16
    await api(
      'staging/' + stage + '/chats',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      },
      { retryBusy: true }
    )
    stagedCount += count
  }
  for (const session of sessions) {
    const serialized = JSON.stringify(session)
    const size = encoder.encode(serialized).byteLength + 1
    if (chunk.length > 0 && chunkBytes + size > STAGING_BATCH_BYTES) {
      await flush()
    }
    chunk.push(serialized)
    chunkBytes += size
    if (chunk.length >= STAGING_BATCH_COUNT || chunkBytes >= STAGING_BATCH_BYTES) {
      await flush()
    }
  }
  await flush()
}
export async function saveStagingFiles(files: StoredFile[]) {
  if (!files.length) {
    return
  }
  if (!stage) {
    stage = crypto.randomUUID()
  }
  stageDirty = true
  for (const file of files) {
    await sendFile(file, '?stage=' + stage, { retryBusy: true })
  }
}
export async function updateStagingFileTypes(
  types: ReadonlyMap<string, string>,
  sessionIds: ReadonlySet<string>
) {
  if (sessionIds.size === 0 || !stage) {
    return
  }
  const mapped: Record<string, string> = {}
  for (const [id, type] of types) {
    if (type) {
      mapped[id] = type
    }
  }
  if (Object.keys(mapped).length === 0) {
    return
  }
  stageDirty = true
  const ids = [...sessionIds]
  for (let offset = 0; offset < ids.length; offset += 500) {
    await api(
      'staging/' + stage + '/file-types',
      json({ sessionIds: ids.slice(offset, offset + 500), types: mapped }, 'PATCH'),
      { retryBusy: true }
    )
  }
}
export async function commitStaging() {
  if (!stage) {
    stage = crypto.randomUUID()
  }
  const list = await api<Summary[]>(
    'staging/' + stage + '/commit',
    json({
      versions: Object.fromEntries(revisions),
      count: stagedCount,
    }),
    { retryBusy: true }
  )
  stage = ''
  stageDirty = false
  stagedCount = 0
  return remember(list)
}
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('[storage]', action, error)
}
