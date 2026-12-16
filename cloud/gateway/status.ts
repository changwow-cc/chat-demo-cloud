import { openDatabase } from '../common.js'

const db = openDatabase('gateway')
const data = db
  .prepare(`
  SELECT day,operation,count(*) AS requests,
         round(sum(micros)/1000000.0,6) AS estimatedCny,
         sum(status='running') AS active, sum(status='uncertain') AS uncertain
    FROM ledger GROUP BY day,operation ORDER BY day DESC LIMIT 128`)
  .all()
process.stdout.write(JSON.stringify(data, null, 2) + '\n')
db.close()
