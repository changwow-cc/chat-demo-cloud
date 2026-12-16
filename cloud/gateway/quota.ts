import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { EstimateDetails } from './estimate.js'
import { Problem, transaction, usage } from '../common.js'

// Amounts are integer micro-yuan. Use peak rates, no temporary discounts.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
const yuan = z.coerce
  .number()
  .min(0)
  .max(1_000_000)
  .transform((x) => Math.floor(x * 1e6))
const limit = z.coerce.number().int().positive()
export const policy = z.object({
  DAILY_CNY: yuan.default(5_000_000),
  MONTHLY_CNY: yuan.default(50_000_000),
  DAILY_REQUESTS: limit.default(300),
  MONTHLY_REQUESTS: limit.default(5000),
  REQUESTS_PER_MINUTE: limit.default(20),
  CONCURRENCY: limit.max(10).default(5),
  DOCUMENT_FALLBACK_PAGES: limit.max(1000).default(100),
  MAX_OUTPUT_TOKENS: limit.max(65536).default(8192),
})

export const tokenCharge = (value: z.infer<typeof usage>) =>
  (value.input_tokens + value.cache_creation_input_tokens) * 2 +
  Math.ceil(value.cache_read_input_tokens / 25) +
  value.output_tokens * 8

// Asia/Shanghai has no seasonal clock changes.
const period = (now: number) => new Date(now + 8 * 3600000).toISOString().slice(0, 10)

export function createLedger(db: DatabaseSync, config: z.infer<typeof policy>) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ledger(
      id INTEGER PRIMARY KEY, started INTEGER NOT NULL, day TEXT NOT NULL,
      operation TEXT NOT NULL, micros INTEGER NOT NULL, status TEXT NOT NULL,
      hold_micros INTEGER, details TEXT);
    CREATE INDEX IF NOT EXISTS entries_day ON ledger(day);
    CREATE INDEX IF NOT EXISTS entries_start ON ledger(started);
    UPDATE ledger SET status='uncertain' WHERE status='running';
  `)
  // Existing reservations remain chargeable after an in-place upgrade.
  const columns = db.prepare('PRAGMA table_info(ledger)').all()
  if (!columns.some((column) => column.name === 'hold_micros')) {
    transaction(db, () => {
      db.exec(
        'ALTER TABLE ledger ADD COLUMN hold_micros INTEGER; ALTER TABLE ledger ADD COLUMN details TEXT'
      )
    })
  }
  let active = 0
  function totals(from: string) {
    return db
      .prepare(
        'SELECT count(*) AS count, coalesce(sum(micros),0) AS micros FROM ledger WHERE day>=?'
      )
      .get(from) as { count: number; micros: number }
  }
  function reserve(operation: string, hold: number, now = Date.now(), details?: EstimateDetails) {
    if (active >= config.CONCURRENCY) {
      throw new Problem(429, 'busy')
    }
    const id = transaction(db, () => {
      const day = period(now)
      const daily = totals(day)
      const monthly = totals(day.slice(0, 7))
      const minute = db.prepare('SELECT count(*) AS n FROM ledger WHERE started>?').get(now - 60000)
      if (Number(minute?.n) >= config.REQUESTS_PER_MINUTE) {
        throw new Problem(429, 'rate_limited')
      }
      if (
        daily.count >= config.DAILY_REQUESTS ||
        monthly.count >= config.MONTHLY_REQUESTS ||
        daily.micros + hold > config.DAILY_CNY ||
        monthly.micros + hold > config.MONTHLY_CNY ||
        daily.micros >= config.DAILY_CNY ||
        monthly.micros >= config.MONTHLY_CNY
      ) {
        throw new Problem(402, 'quota_exceeded')
      }
      return db
        .prepare(
          "INSERT INTO ledger(started,day,operation,micros,status,hold_micros,details) VALUES(?,?,?,?,'running',?,?)"
        )
        .run(now, day, operation, hold, hold, JSON.stringify(details ?? {})).lastInsertRowid
    })
    active++
    let complete = false
    return (cost?: number, tokens?: z.infer<typeof usage>) => {
      if (complete) {
        return
      }
      complete = true
      active--
      db.prepare('UPDATE ledger SET micros=?, status=?, details=? WHERE id=?').run(
        cost ?? hold,
        cost === undefined ? 'uncertain' : 'settled',
        JSON.stringify({ ...details, usage: tokens }),
        id
      )
    }
  }
  return { reserve }
}
