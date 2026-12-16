import { createWriteStream, existsSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'

// Only restore to a fresh volume. Never overwrite an existing or live database.
const name = z.enum(['chat', 'gateway']).parse(process.argv[2])
const directory = process.env.DATA_DIR || '/data'
const target = join(directory, name + '.sqlite')
if (['', '-wal', '-shm'].some((ext) => existsSync(target + ext))) {
  throw new Error('Destination already contains database files')
}
const input = join(directory, '.restore-' + randomUUID())
try {
  await pipeline(process.stdin, createWriteStream(input, { flags: 'wx', mode: 0o600 }))
  const source = new DatabaseSync(input, { readOnly: true })
  if (source.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
    throw new Error('Corrupt backup')
  }
  source
    .prepare(name === 'chat' ? 'SELECT id FROM users LIMIT 1' : 'SELECT id FROM ledger LIMIT 1')
    .get()
  await backup(source, target)
  source.close()
  const db = new DatabaseSync(target)
  if (name === 'chat') {
    db.exec('DELETE FROM logins')
  }
  db.close()
} finally {
  if (existsSync(input)) {
    unlinkSync(input)
  }
}
