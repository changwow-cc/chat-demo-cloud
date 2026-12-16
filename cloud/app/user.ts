import { randomBytes } from 'node:crypto'
import { openDatabase } from '../common.js'
import { accounts } from './auth.js'

const db = openDatabase('chat')
const directory = accounts(db)
const [action, username] = process.argv.slice(2)
try {
  if (action === 'list' || action === 'usage') {
    process.stdout.write(
      JSON.stringify(action === 'list' ? directory.list() : directory.usage(), null, 2) + '\n'
    )
  } else if (username && ['create', 'passwd', 'disable', 'enable', 'revoke'].includes(action)) {
    const password = ['create', 'passwd'].includes(action)
      ? randomBytes(18).toString('base64url')
      : undefined
    await directory.manage(action, username, password)
    process.stdout.write(password ? 'New password (shown once)  ' + password + '\n' : 'OK\n')
  } else {
    throw new Error('Invalid command')
  }
} catch {
  process.stderr.write(
    'Check user and operation. Use list | usage | create/passwd/disable/enable/revoke USER\n'
  )
  process.exitCode = 1
} finally {
  db.close()
}
