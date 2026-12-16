import type { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../common.js'

function report(db: DatabaseSync, day?: string) {
  if (day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      throw new Error('Expected YYYY-MM-DD (Beijing time)')
    }
    return db
      .prepare(`
      SELECT id,datetime(started/1000,'unixepoch','+8 hours') AS beijingTime,operation,
             round(hold_micros/1000000.0,6) AS reservedCny,
             round(micros/1000000.0,6) AS estimatedCny, status, details
        FROM ledger WHERE day=? ORDER BY id`)
      .all(day)
      .map(({ details, ...row }) => ({
        ...row,
        details: details ? JSON.parse(String(details)) : null,
      }))
  }
  return db
    .prepare(`
    SELECT day,operation,count(*) AS requests,
           round(sum(micros)/1000000.0,6) AS estimatedCny,
           round(sum(sum(micros)) OVER (PARTITION BY day)/1000000.0,6) AS dailyCny,
           sum(status='running') AS active, sum(status='uncertain') AS uncertain
      FROM ledger GROUP BY day,operation ORDER BY day DESC LIMIT 128`)
    .all()
}
const db = openDatabase('gateway')
try {
  process.stdout.write(JSON.stringify(report(db, process.argv[2]), null, 2) + '\n')
} finally {
  db.close()
}
