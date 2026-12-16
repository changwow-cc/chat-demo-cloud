import { argon2, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { Problem, digest, equal, transaction } from '../common.js'

const username = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,39}$/)
const password = z.string().min(12).max(256)
const credentials = z.object({ username, password })
const random = () => randomBytes(32).toString('base64url')
const hash = async (message: string, nonce = random()) => {
  const value = await promisify(argon2)('argon2id', {
    message,
    nonce,
    memory: 32768,
    passes: 3,
    parallelism: 1,
    tagLength: 32,
  })
  return nonce + '.' + value.toString('hex')
}

export function accounts(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS logins(
      token TEXT PRIMARY KEY, uid INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS activity(
      uid INTEGER NOT NULL REFERENCES users(id), kind TEXT NOT NULL, day TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(uid,kind,day));
  `)
  function manage(action: string, name: string, encoded?: string) {
    username.parse(name)
    transaction(db, () => {
      if (action === 'create' && encoded) {
        db.prepare('INSERT INTO users(username,password) VALUES(?,?)').run(name, encoded)
        return
      }
      const user = db.prepare('SELECT id FROM users WHERE username=?').get(name)
      if (!user) {
        throw new Error('Unknown account')
      }
      if (action === 'passwd' && encoded) {
        db.prepare('UPDATE users SET password=? WHERE id=?').run(encoded, user.id)
      } else if (action === 'disable' || action === 'enable') {
        db.prepare('UPDATE users SET disabled=? WHERE id=?').run(
          Number(action === 'disable'),
          user.id
        )
      } else if (action !== 'revoke') {
        throw new Error('Unknown action')
      }
      db.prepare('DELETE FROM logins WHERE uid=?').run(user.id)
    })
  }
  return {
    manage: async (action: string, name: string, newPassword?: string) =>
      manage(
        action,
        name,
        newPassword === undefined ? undefined : await hash(password.parse(newPassword))
      ),
    list: () => db.prepare('SELECT username,disabled FROM users ORDER BY username').all(),
    usage: () =>
      db
        .prepare(`SELECT username,day,kind,calls,input,output FROM activity
       JOIN users ON uid=id ORDER BY day DESC, username`)
        .all(),
  }
}

const who = new WeakMap<
  FastifyRequest,
  { uid: number; username: string; nonce: string; token: string }
>()
export function identity(req: FastifyRequest) {
  const account = who.get(req)
  if (!account) {
    throw new Problem(401)
  }
  return account
}
export function authRoutes(app: FastifyInstance, db: DatabaseSync, origin: string) {
  accounts(db)
  const secure = origin.startsWith('https://')
  const cookie = secure ? '__Host-chat' : 'chat-dev'
  const attrs = '; Path=/; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : '')
  const lifetime = 7 * 86400
  const attempts = new Map<string, number[]>()
  let verifying = 0
  function throttle(bucket: string, max: number) {
    const now = Date.now()
    const list = (attempts.get(bucket) ?? []).filter((t) => t > now - 60000)
    if (list.length >= max || verifying >= 2) {
      throw new Problem(429)
    }
    attempts.set(bucket, [...list, now])
    if (attempts.size > 512) {
      for (const [id, times] of attempts) {
        if (times[times.length - 1] < now - 60000) {
          attempts.delete(id)
        }
      }
    }
  }
  app.addHook('onRequest', async (req) => {
    if (
      req.method !== 'GET' &&
      (req.headers.origin !== origin || req.headers['x-chat-client'] !== '1')
    ) {
      throw new Problem(403)
    }
    if (req.url === '/api/login' && req.method === 'POST') {
      return
    }
    const raw = req.headers.cookie
      ?.split(';')
      .map((v) => v.trim())
      .find((v) => v.startsWith(cookie + '='))
      ?.slice(cookie.length + 1)
    if (!raw) {
      throw new Problem(401)
    }
    const token = digest(raw)
    const row = db
      .prepare(`SELECT uid,username FROM logins JOIN users ON users.id=uid
       WHERE token=? AND expires>? AND disabled=0`)
      .get(token, Date.now())
    // An old tab must not write its cached conversations into a newly logged-in account.
    const nonce = digest('tab:' + raw)
    if (!row || (req.url !== '/api/me' && req.headers['x-chat-session'] !== nonce)) {
      throw new Problem(401)
    }
    who.set(req, { uid: Number(row.uid), username: String(row.username), nonce, token })
  })

  app.post('/login', { bodyLimit: 2048 }, async (req, reply) => {
    const input = credentials.parse(req.body)
    throttle('global', 40)
    throttle('ip:' + req.ip, 12)
    throttle('user:' + input.username, 6)
    const user = db.prepare('SELECT * FROM users WHERE username=?').get(input.username)
    const stored = String(user?.password ?? random() + '.' + '0'.repeat(64))
    verifying++
    let valid = false
    try {
      valid = equal(await hash(input.password, stored.split('.')[0]), stored)
    } finally {
      verifying--
    }
    if (!user || !valid || user.disabled) {
      throw new Problem(401)
    }
    const raw = random()
    db.prepare('DELETE FROM logins WHERE expires<=?').run(Date.now())
    const result = db
      .prepare(`INSERT INTO logins(token,uid,expires)
      SELECT ?,id,? FROM users WHERE id=? AND password=? AND disabled=0`)
      .run(digest(raw), Date.now() + lifetime * 1000, user.id, stored)
    if (!result.changes) {
      throw new Problem(401)
    }
    reply.header('Set-Cookie', cookie + '=' + raw + attrs + '; Max-Age=' + lifetime)
    return { username: input.username, nonce: digest('tab:' + raw) }
  })
  app.get('/me', async (req) => {
    const { username, nonce } = identity(req)
    return { username, nonce }
  })
  app.post('/logout', async (req, reply) => {
    db.prepare('DELETE FROM logins WHERE token=?').run(identity(req).token)
    reply.header('Set-Cookie', cookie + '=' + attrs + '; Max-Age=0')
    return { ok: true }
  })
  app.post('/password', { bodyLimit: 2048 }, async (req, reply) => {
    const { uid, username, token } = identity(req)
    const body = z.object({ current: password, password }).parse(req.body)
    throttle('password:' + username, 6)
    const stored = String(db.prepare('SELECT password FROM users WHERE id=?').get(uid)?.password)
    verifying++
    try {
      if (!equal(await hash(body.current, stored.split('.')[0]), stored)) {
        throw new Problem(403)
      }
      const encoded = await hash(body.password)
      transaction(db, () => {
        // Revocation or an administrator reset during either hash takes precedence.
        const result = db
          .prepare(`UPDATE users SET password=?
          WHERE id=? AND password=? AND disabled=0 AND EXISTS(
            SELECT 1 FROM logins WHERE token=? AND uid=? AND expires>?)`)
          .run(encoded, uid, stored, token, uid, Date.now())
        if (!result.changes) {
          throw new Problem(401)
        }
        db.prepare('DELETE FROM logins WHERE uid=?').run(uid)
      })
    } finally {
      verifying--
    }
    reply.header('Set-Cookie', cookie + '=' + attrs + '; Max-Age=0')
    return { ok: true }
  })
}
