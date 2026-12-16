import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { MiB, Problem, inputFile, transaction } from '../common.js'
import { identity } from './auth.js'
import { settleReply } from '../../src/services/chat/reply.js'
import { normalizeSession } from '../../src/services/chat/branches.js'
import type { Session } from '../../src/services/chat/types.js'

export const id = z
  .string()
  .regex(/^[A-Za-z0-9_-][\w.-]{0,127}$/)
  .refine((v) => !Object.hasOwn(Object.prototype, v))
const branch = {
  id,
  createdAt: z.int(),
  parentId: id.nullable().optional(),
  selectedChildId: id.optional(),
}
const file = z.object({
  id,
  serverId: z.uuid().nullable(),
  name: z.string().max(1024),
  size: z.int().nonnegative(),
  mimeType: z.string().max(256),
  isImage: z.boolean(),
  imageSizeChecked: z.boolean().optional(),
})
const message = z.discriminatedUnion('role', [
  z.object({
    ...branch,
    role: z.literal('user'),
    content: z.string(),
    files: z.array(file).max(50),
  }),
  z.looseObject({
    ...branch,
    role: z.literal('assistant'),
    model: z.enum(['deepseek-flash', 'deepseek-v4-pro']).nullable(),
    thinking: z.boolean().optional(),
    search: z.boolean().optional(),
    prefix: z.boolean(),
    latestReminder: z.string().max(1024).optional(),
    status: z.enum(['pending', 'streaming', 'done', 'stopped', 'error']),
    blocks: z.array(
      z.looseObject({
        type: z.string(),
        text: z.string().optional(),
        thinking: z.string().optional(),
      })
    ),
  }),
])
const sessionSchema = z.object({
  id,
  title: z.string().max(4096),
  createdAt: z.int(),
  updatedAt: z.int(),
  rootMessageId: id.nullable().optional(),
  messages: z.array(message).max(10000),
})
const path = z.object({ id })
const stageQuery = z.object({ stage: z.uuid().optional() })
const version = z.uuid().nullable()
const MB_PER_USER = 384

export function historyRoutes(app: FastifyInstance, db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chats(
      uid INTEGER NOT NULL, stage TEXT NOT NULL, id TEXT NOT NULL, revision TEXT NOT NULL,
      title TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      data TEXT NOT NULL, written INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(uid,stage,id));
    CREATE TABLE IF NOT EXISTS originals(
      uid INTEGER NOT NULL, stage TEXT NOT NULL, id TEXT NOT NULL, media TEXT NOT NULL,
      data BLOB NOT NULL, written INTEGER NOT NULL, PRIMARY KEY(uid,stage,id));
    CREATE TABLE IF NOT EXISTS refs(
      uid INTEGER NOT NULL, stage TEXT NOT NULL, chat TEXT NOT NULL, file TEXT NOT NULL,
      PRIMARY KEY(uid,stage,chat,file), FOREIGN KEY(uid,stage,chat) REFERENCES chats(uid,stage,id)
        ON DELETE CASCADE ON UPDATE CASCADE);
    CREATE TABLE IF NOT EXISTS receipts(
      uid INTEGER NOT NULL, handle TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(uid,handle));
  `)
  // A seven-day upstream expiry does not invalidate the owner's local copy.
  // Backfill references once so old chats remain editable after cleanup.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='receipt_refs'").get()) {
    transaction(db, () =>
      db.exec(`
      CREATE TABLE receipt_refs(
        uid INTEGER NOT NULL, stage TEXT NOT NULL, chat TEXT NOT NULL, handle TEXT NOT NULL,
        PRIMARY KEY(uid,stage,chat,handle),
        FOREIGN KEY(uid,stage,chat) REFERENCES chats(uid,stage,id) ON DELETE CASCADE ON UPDATE CASCADE);
      CREATE INDEX by_receipt ON receipt_refs(uid,handle);
      INSERT OR IGNORE INTO receipt_refs
        SELECT c.uid,c.stage,c.id,json_extract(f.value,'$.serverId')
          FROM chats c, json_each(c.data,'$.messages') m, json_each(m.value,'$.files') f
         WHERE json_extract(m.value,'$.role')='user' AND f.type='object'
           AND json_extract(f.value,'$.serverId') IS NOT NULL;
    `)
    )
  }
  // Exactly one app process per database. Do not hold a SQLite transaction while generating.
  const running = new Map<string, Set<string>>()
  function busy(uid: number, chat?: string) {
    const set = running.get(String(uid))
    if (chat === undefined ? set?.size : set?.has(chat)) {
      throw new Problem(409, 'generating')
    }
  }
  function begin(uid: number, chat: string) {
    busy(uid, chat)
    const set = running.get(String(uid)) ?? new Set<string>()
    set.add(chat)
    running.set(String(uid), set)
    return () => set.delete(chat)
  }
  function cleanStale() {
    const cutoff = Date.now() - 86400000
    db.prepare("DELETE FROM chats WHERE stage<>'' AND written<?").run(cutoff)
    db.prepare(`DELETE FROM originals WHERE written<? AND (stage<>'' OR NOT EXISTS(
      SELECT 1 FROM refs WHERE uid=originals.uid AND stage='' AND file=originals.id))`).run(cutoff)
    db.prepare(`DELETE FROM receipts WHERE created<? AND NOT EXISTS(
      SELECT 1 FROM receipt_refs WHERE uid=receipts.uid AND handle=receipts.handle)`).run(
      Date.now() - 7 * 86400000
    )
  }
  cleanStale()
  const cleanup = setInterval(cleanStale, 3600000)
  cleanup.unref()
  app.addHook('onClose', async () => {
    clearInterval(cleanup)
  })

  function storageCap(uid: number) {
    const rows = db
      .prepare(`SELECT (SELECT count(*) FROM chats WHERE uid=?) +
      (SELECT count(*) FROM originals WHERE uid=?) AS n`)
      .get(uid, uid)
    if (Number(rows?.n) > 20000) {
      throw new Problem(413, 'storage_full')
    }
    const bytes = db
      .prepare(`SELECT
      (SELECT coalesce(sum(length(data)),0) FROM originals WHERE uid=?) +
      (SELECT coalesce(sum(bytes),0) FROM chats WHERE uid=?) AS n`)
      .get(uid, uid)
    if (Number(bytes?.n) > MB_PER_USER * MiB) {
      throw new Problem(413, 'storage_full')
    }
  }
  function list(uid: number) {
    return db
      .prepare(
        "SELECT id,revision,title,createdAt,updatedAt FROM chats WHERE uid=? AND stage='' ORDER BY updatedAt DESC"
      )
      .all(uid)
  }
  function read(uid: number, chat: string, expected?: string) {
    const row = db
      .prepare("SELECT data,revision FROM chats WHERE uid=? AND stage='' AND id=?")
      .get(uid, chat)
    if (!row) {
      throw new Problem(404)
    }
    if (expected !== undefined && row.revision !== expected) {
      throw new Problem(409, 'conflict')
    }
    return { session: JSON.parse(String(row.data)) as Session, revision: String(row.revision) }
  }
  function write(
    uid: number,
    stage: string,
    session: Session,
    expected: string | null,
    revision = randomUUID()
  ) {
    return transaction(db, () => {
      const { id, title, createdAt, updatedAt } = session
      const old = db
        .prepare('SELECT revision FROM chats WHERE uid=? AND stage=? AND id=?')
        .get(uid, stage, id)
      if ((old?.revision ?? null) !== expected) {
        throw new Problem(409, 'conflict')
      }
      const data = JSON.stringify(session)
      db.prepare(`INSERT INTO chats VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(uid,stage,id) DO UPDATE SET revision=excluded.revision,title=excluded.title,
        updatedAt=excluded.updatedAt,data=excluded.data,written=excluded.written,bytes=excluded.bytes`).run(
        uid,
        stage,
        id,
        revision,
        title,
        createdAt,
        updatedAt,
        data,
        Date.now(),
        Buffer.byteLength(data)
      )
      db.prepare('DELETE FROM refs WHERE uid=? AND stage=? AND chat=?').run(uid, stage, id)
      const insert = db.prepare('INSERT OR IGNORE INTO refs VALUES(?,?,?,?)')
      db.prepare('DELETE FROM receipt_refs WHERE uid=? AND stage=? AND chat=?').run(uid, stage, id)
      const remember = db.prepare('INSERT OR IGNORE INTO receipt_refs VALUES(?,?,?,?)')
      const owns = db.prepare('SELECT 1 FROM receipts WHERE uid=? AND handle=?')
      const ids = new Set<string>()
      for (const item of session.messages) {
        if (ids.has(item.id)) {
          throw new Problem(400)
        }
        ids.add(item.id)
        if (item.role === 'user') {
          for (const f of item.files) {
            if (f.serverId && (stage || !owns.get(uid, f.serverId))) {
              throw new Problem(403, 'invalid_file')
            }
            if (f.serverId) {
              remember.run(uid, stage, id, f.serverId)
            }
            insert.run(uid, stage, id, f.id)
          }
        }
      }
      storageCap(uid)
      return { revision }
    })
  }

  app.get('/chats', async (req) => list(identity(req).uid))
  app.get('/chats/:id', async (req) => {
    const { uid } = identity(req)
    const { id } = path.parse(req.params)
    const record = read(uid, id)
    const active = running.get(String(uid))?.has(id) ?? false
    // A crash leaves a pending record. Recover in the read view without writing stale snapshots.
    if (!active) {
      record.session.messages = record.session.messages.map((item) =>
        item.role === 'assistant' && ['pending', 'streaming'].includes(item.status)
          ? settleReply(item, 'stopped', Date.now())
          : item
      )
    }
    return { ...record, active }
  })
  app.put('/chats/:id', async (req) => {
    const { uid } = identity(req)
    const { stage = '' } = stageQuery.parse(req.query)
    const data = z.object({ revision: version, session: sessionSchema }).parse(req.body)
    if (path.parse(req.params).id !== data.session.id) {
      throw new Problem(400)
    }
    if (!stage) {
      busy(uid, data.session.id)
    }
    return write(uid, stage, normalizeSession(data.session as Session), data.revision)
  })
  app.patch('/chats/:id', async (req) => {
    const { uid } = identity(req)
    const { id } = path.parse(req.params)
    const { title, revision } = z
      .object({ title: z.string().max(4096), revision: z.uuid() })
      .parse(req.body)
    busy(uid, id)
    const { session } = read(uid, id, revision)
    return write(uid, '', { ...session, title }, revision)
  })
  app.delete('/chats/:id', async (req) => {
    const { uid } = identity(req)
    const { id } = path.parse(req.params)
    busy(uid, id)
    const revision = z.uuid().parse(req.headers['if-match'])
    return transaction(db, () => {
      read(uid, id, revision)
      const files = db
        .prepare("SELECT file FROM refs WHERE uid=? AND stage='' AND chat=?")
        .all(uid, id)
      db.prepare("DELETE FROM chats WHERE uid=? AND stage='' AND id=?").run(uid, id)
      const remove = db.prepare(`DELETE FROM originals WHERE uid=? AND stage='' AND id=?
        AND NOT EXISTS(SELECT 1 FROM refs WHERE uid=? AND stage='' AND file=?)`)
      for (const { file } of files) {
        remove.run(uid, file, uid, file)
      }
      return { ok: true }
    })
  })

  app.put('/originals/:id', { bodyLimit: 16 * MiB }, async (req) => {
    const { uid } = identity(req)
    const { id } = path.parse(req.params)
    const { stage = '' } = stageQuery.parse(req.query)
    const data = inputFile(req.body)
    const media = z
      .string()
      .max(256)
      .parse(req.headers['x-media-type'] ?? '')
    return transaction(db, () => {
      db.prepare('INSERT OR IGNORE INTO originals VALUES(?,?,?,?,?,?)').run(
        uid,
        stage,
        id,
        media,
        data,
        Date.now()
      )
      storageCap(uid)
      return { ok: true }
    })
  })
  app.get('/originals/:id', async (req, reply) => {
    const row = db
      .prepare("SELECT media,data FROM originals WHERE uid=? AND stage='' AND id=?")
      .get(identity(req).uid, path.parse(req.params).id)
    if (!row) {
      throw new Problem(404)
    }
    return reply
      .type('application/octet-stream')
      .header('Content-Disposition', 'attachment')
      .header('X-Media-Type', String(row.media))
      .send(Buffer.from(row.data as Uint8Array))
  })
  app.delete('/staging/:stage', async (req) => {
    const { uid } = identity(req)
    const { stage } = z.object({ stage: z.uuid() }).parse(req.params)
    db.prepare('DELETE FROM chats WHERE uid=? AND stage=?').run(uid, stage)
    db.prepare('DELETE FROM originals WHERE uid=? AND stage=?').run(uid, stage)
    return { ok: true }
  })
  app.post('/staging/:stage/commit', async (req) => {
    const { uid } = identity(req)
    const { stage } = z.object({ stage: z.uuid() }).parse(req.params)
    const { versions, count } = z
      .object({ versions: z.record(id, z.uuid()), count: z.int().nonnegative() })
      .parse(req.body)
    busy(uid)
    return transaction(db, () => {
      const current = list(uid)
      if (
        current.length !== Object.keys(versions).length ||
        current.some((row) => versions[String(row.id)] !== row.revision) ||
        db.prepare('SELECT count(*) AS n FROM chats WHERE uid=? AND stage=?').get(uid, stage)?.n !==
          count
      ) {
        throw new Problem(409, 'conflict')
      }
      db.prepare("DELETE FROM chats WHERE uid=? AND stage=''").run(uid)
      db.prepare("DELETE FROM originals WHERE uid=? AND stage=''").run(uid)
      db.prepare("UPDATE chats SET stage='' WHERE uid=? AND stage=?").run(uid, stage)
      db.prepare("UPDATE originals SET stage='' WHERE uid=? AND stage=?").run(uid, stage)
      return list(uid)
    })
  })
  return { read, write, begin, busy }
}
