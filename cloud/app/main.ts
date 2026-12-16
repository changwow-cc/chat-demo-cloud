import { resolve } from 'node:path'
import { openDatabase, secret } from '../common.js'
import { application } from './service.js'

const app = application(openDatabase('chat'), {
  origin: process.env.APP_ORIGIN || 'http://localhost:3000',
  gateway: process.env.GATEWAY_BASE_URL || 'http://127.0.0.1:3001',
  key: secret('GATEWAY_KEY'),
  staticRoot: resolve('dist'),
  trustedProxy: process.env.TRUSTED_PROXY_IP,
})
await app.listen({ host: process.env.HOST || '127.0.0.1', port: Number(process.env.PORT || 3000) })
