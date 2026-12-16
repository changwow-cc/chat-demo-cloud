import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { accounts } from '../app/auth.js'
import { policy, createLedger } from '../gateway/quota.js'

test('backups preserve accounts and reservations, revoke old sessions and refuse overwrites', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'chat-snapshot-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const snapshot = join(root, 'snapshot')
  const target = join(root, 'restored')
  mkdirSync(snapshot)
  mkdirSync(target)
  for (const name of ['chat', 'gateway']) {
    const live = new DatabaseSync(join(root, name + '.sqlite'))
    live.exec('PRAGMA journal_mode=WAL')
    if (name === 'chat') {
      accounts(live)
      live.exec(
        "INSERT INTO users VALUES(1,'alex','placeholder',0); INSERT INTO logins VALUES('obsolete',1,1)"
      )
    } else {
      createLedger(live, policy.parse({})).reserve('messages', 184)
    }
    const data = execFileSync(process.execPath, ['build/cloud/backup.js', name], {
      env: { ...process.env, DATA_DIR: root },
    })
    writeFileSync(join(snapshot, name + '.sqlite'), data)
    live.close()
    const restore = () =>
      execFileSync(process.execPath, ['build/cloud/restore.js', name], {
        env: { ...process.env, DATA_DIR: target },
        input: data,
        stdio: 'pipe',
      })
    restore()
    assert.throws(restore, /Destination already/)
    const restored = new DatabaseSync(join(target, name + '.sqlite'))
    if (name === 'chat') {
      assert.equal(accounts(restored).list()[0].username, 'alex')
      assert.equal(restored.prepare('SELECT count(*) AS n FROM logins').get()?.n, 0)
    } else {
      assert.equal(restored.prepare('SELECT micros FROM ledger').get()?.micros, 184)
    }
    restored.close()
  }
})
