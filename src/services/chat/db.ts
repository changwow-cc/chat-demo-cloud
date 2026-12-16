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
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await call(path, init)
  if (response.status === 409) {
    throw new Conflict()
  }
  if (!response.ok) {
    throw new Error('Cloud storage error ' + response.status)
  }
  return (await response.json()) as T
}
const remember = (list: Summary[]) => {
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
export const loadSessionSummaries = async () => remember(await api<Summary[]>('chats'))

export async function loadSession(id: string, forExport = false) {
  await pending.get(id)
  for (;;) {
    const result = await api<{ session: Session; revision: string; active: boolean }>(chatPath(id))
    if (!result.active || forExport) {
      if (!forExport) {
        revisions.set(id, result.revision)
      }
      return result.session
    }
    // Another device is generating. Never turn its live reply into a stopped one.
    await new Promise((resolve) => setTimeout(resolve, 1200))
  }
}

async function sendFile(file: StoredFile, query = '') {
  await api('originals/' + encodeURIComponent(file.id) + query, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Media-Type': file.blob.type },
    body: file.blob,
  })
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

// Upload ZIP entries into a separate namespace. The final transaction checks the snapshot
// seen by this tab, so a replacement cannot silently delete changes on another device.
let stage = ''
const imported = new Map<string, Session>()
let stagedSize = 0
export async function clearStaging() {
  await Promise.allSettled(pending.values())
  if (stage) {
    await api('staging/' + stage, { method: 'DELETE' })
  }
  stage = crypto.randomUUID()
  imported.clear()
  stagedSize = 0
}
export async function addStagingSessions(sessions: Session[]) {
  stagedSize += JSON.stringify(sessions).length
  if (stagedSize > 32 * 1024 * 1024) {
    throw new Error('History too large')
  }
  for (const session of sessions) {
    imported.set(session.id, session)
  }
}
export async function saveStagingFiles(files: StoredFile[]) {
  for (const file of files) {
    await sendFile(file, '?stage=' + stage)
  }
}
export async function updateStagingFileTypes(
  types: ReadonlyMap<string, string>,
  sessionIds: ReadonlySet<string>
) {
  for (const id of sessionIds) {
    for (const message of imported.get(id)?.messages ?? []) {
      if (message.role === 'user') {
        for (const file of message.files) {
          file.mimeType = types.get(file.id) ?? ''
        }
      }
    }
  }
}
export async function commitStaging() {
  for (const session of imported.values()) {
    await api(chatPath(session.id) + '?stage=' + stage, json({ session, revision: null }, 'PUT'))
  }
  const list = await api<Summary[]>(
    'staging/' + stage + '/commit',
    json({
      versions: Object.fromEntries(revisions),
      count: imported.size,
    })
  )
  stage = ''
  imported.clear()
  return remember(list)
}
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('[storage]', action, error)
}
