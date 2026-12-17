import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { digest } from '../common.js'
import { application } from '../app/service.js'
import type { HistoryLimits } from '../app/history.js'
import { accounts } from '../app/auth.js'
import { gateway } from '../gateway/service.js'
import { policy } from '../gateway/quota.js'

export const privateKey = 'fake-private-virtual-key-for-testing'
export const official = 'fake-official-secret-only-for-provider'
export const password = 'local-test-password'
export const counts = {
  input_tokens: 16,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 10,
  output_tokens: 8,
}
export function mockStream(text = 'A cloud reply', behavior = 'normal') {
  const items: unknown[] = [
    {
      type: 'message_start',
      message: { id: 'm', model: 'deepseek-flash', usage: { ...counts, output_tokens: 0 } },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
  ]
  if (behavior === 'normal') {
    items.push(
      {
        type: 'message_delta',
        delta: { title: 'Demo chat', stop_reason: 'end_turn' },
        usage: counts,
      },
      { type: 'message_stop' }
    )
  } else if (behavior === 'error') {
    items.push({ type: 'error', error: { message: official } })
  }
  return new Response(
    items.map((value) => 'data: ' + JSON.stringify(value) + '\r\n\r\n').join(''),
    {
      headers: { 'Content-Type': 'text/event-stream', 'x-debug': official },
    }
  )
}
export type MockRequest = { url: string; init: RequestInit }
export async function fixture(
  serve = false,
  requestTimeoutMs?: number,
  historyLimits?: HistoryLimits
) {
  const appDB = new DatabaseSync(':memory:')
  const gatewayDB = new DatabaseSync(':memory:')
  const calls: MockRequest[] = []
  const mock = {
    handle: (path: string): Response => {
      if (path.endsWith('/asr')) {
        return Response.json({ text: 'voice' })
      }
      if (path.endsWith('/tts')) {
        return new Response(new Uint8Array([10, 20]), { headers: { 'Content-Type': 'audio/pcm' } })
      }
      if (path.endsWith('/files')) {
        return Response.json({ id: 'file-api-test', other: official })
      }
      return mockStream()
    },
  }
  const gw = gateway(
    gatewayDB,
    digest(privateKey),
    official,
    policy.parse({}),
    async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} })
      return mock.handle(String(url))
    }
  )
  const gatewayUrl = await gw.listen({ host: '127.0.0.1', port: 0 })
  const origin = serve ? 'http://127.0.0.1:17450' : 'https://demo.test'
  const app = application(appDB, {
    origin,
    gateway: gatewayUrl,
    key: privateKey,
    requestTimeoutMs,
    historyLimits,
    staticRoot: serve ? resolve('dist') : undefined,
  })
  const address = await app.listen({ host: '127.0.0.1', port: serve ? 17450 : 0 })
  const directory = accounts(appDB)
  await directory.manage('create', 'alice', password)
  await directory.manage('create', 'bob', password)
  const headers = { origin, 'X-Chat-Client': '1' }
  const client = async (username: string) => {
    const response = await fetch(address + '/api/login', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    const cookie = response.headers.get('set-cookie') ?? ''
    const { nonce } = (await response.json()) as { nonce: string }
    const credentials = { ...headers, cookie: cookie.split(';')[0], 'X-Chat-Session': nonce }
    const send = (path: string, init: RequestInit = {}) =>
      fetch(address + '/api/' + path, { ...init, headers: { ...credentials, ...init.headers } })
    const post = (path: string, body: unknown, method = 'POST') =>
      send(path, {
        method,
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      })
    return { send, post, credentials, cookie }
  }
  const close = async () => {
    await app.close()
    await gw.close()
    gatewayDB.close()
    appDB.close()
  }
  return { client, close, appDB, gatewayDB, calls, mock, origin, address, gatewayUrl, directory }
}
