import { openDatabase, secret } from '../common.js'
import { gateway } from './service.js'

const keyHash = secret('GATEWAY_KEY_HASH')
if (!/^[a-f0-9]{64}$/.test(keyHash)) {
  throw new Error('Expected a SHA-256 digest')
}
const db = openDatabase('gateway')
const app = gateway(db, keyHash, secret('DEEPSEEK_API_KEY'))
await app.listen({ host: process.env.HOST || '127.0.0.1', port: Number(process.env.PORT || 3001) })
