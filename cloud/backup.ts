import { createReadStream, existsSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { backup, DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

const name = z.enum(['chat', 'gateway']).parse(process.argv[2])
const directory = process.env.DATA_DIR || './data/' + name
const db = new DatabaseSync(join(directory, name + '.sqlite'), { readOnly: true })
const file = join(directory, '.backup-' + randomUUID())
if (process.stdout.isTTY) {
  throw new Error('Redirect the backup to a file')
}
try {
  await backup(db, file)
  const copy = new DatabaseSync(file)
  copy.exec('PRAGMA journal_mode=DELETE')
  // Restoring a snapshot must not reactivate old sessions.
  if (name === 'chat') {
    copy.exec('DELETE FROM logins')
  }
  if (copy.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
    throw new Error('Invalid backup')
  }
  copy.close()
  await pipeline(createReadStream(file), process.stdout)
} finally {
  db.close()
  if (existsSync(file)) {
    unlinkSync(file)
  }
}
