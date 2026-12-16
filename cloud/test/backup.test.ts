import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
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

test(
  'backup failures publish no snapshot and a successful pair has valid checksums',
  { skip: process.platform !== 'linux' },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'chat-backup-shell-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, 'deploy'))
    copyFileSync('deploy/backup.sh', join(root, 'deploy/backup.sh'))
    writeFileSync(
      join(root, 'docker'),
      `#!/bin/sh
printf 'snapshot for %s' "$4"
if [ "$4" = "$FAIL" ]; then exit 2; fi
`,
      { mode: 0o700 }
    )
    const run = (fail: string) =>
      execFileSync('bash', ['deploy/backup.sh'], {
        cwd: root,
        env: { ...process.env, PATH: root + ':' + process.env.PATH, FAIL: fail },
        stdio: 'pipe',
      })
    const dest = join(root, 'backups')
    for (const fail of ['app', 'gateway']) {
      assert.throws(() => run(fail))
      assert.deepEqual(readdirSync(dest), [])
    }
    run('')
    const [snapshot] = readdirSync(dest)
    assert.match(snapshot, /^\d{8}T\d{6}Z$/)
    execFileSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: join(dest, snapshot) })
  }
)

test('per-day gateway report distinguishes reserved and settled amounts and pending usage', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'chat-report-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const db = new DatabaseSync(join(root, 'gateway.sqlite'))
  const ledger = createLedger(db, policy.parse({}))
  const now = Date.parse('2026-12-05T16:00:01Z')
  ledger.reserve('messages', 120000, now, {
    basis: 'chat',
    estimatedInput: 20480,
    fileTokens: 1024,
    search: false,
    outputLimit: 8192,
  })(8000)
  ledger.reserve('files', 150000, now + 1000, { basis: 'fallback', pages: 100 })()
  db.close()
  const report = (day: string) =>
    JSON.parse(
      execFileSync(process.execPath, ['build/cloud/gateway/status.js', day], {
        env: { ...process.env, DATA_DIR: root },
        encoding: 'utf8',
      })
    )
  const totals = JSON.parse(
    execFileSync(process.execPath, ['build/cloud/gateway/status.js'], {
      env: { ...process.env, DATA_DIR: root },
      encoding: 'utf8',
    })
  )
  assert.equal(totals.length, 2)
  assert.equal(totals[0].dailyCny, 0.158)
  assert.deepEqual(report('2026-12-05'), [])
  const entries = report('2026-12-06')
  assert.equal(entries[0].reservedCny, 0.12)
  assert.equal(entries[0].estimatedCny, 0.008)
  assert.equal(entries[0].details.fileTokens, 1024)
  assert.equal(entries[1].status, 'uncertain')
  assert.equal(entries[1].estimatedCny, 0.15)
})
