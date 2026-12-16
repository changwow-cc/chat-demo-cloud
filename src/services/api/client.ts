import { translate, type TranslationMessage } from '../../i18n/index.js'
import { resizeUploadImage } from '../../utils/resizeUploadImage.js'
import { readMessageEvent } from './parseEvent.js'
import { readServerSentEvents } from './sse.js'
import type { ApiErrorBody, FileObject, FilePurpose, MessageStreamEvent } from './types.js'

import { call, json } from '../account.js'
import { revisionOf, setRevision } from '../chat/db.js'

export type ApiErrorKind =
  /** 非 2xx 响应 */
  | 'http'
  /** 流中返回的错误帧（如等待生成超时），随后连接关闭 */
  | 'stream'
  /** 请求没有到达服务端（断网、跨域被拦截等） */
  | 'network'
  /** 流在 message_stop 之前结束 */
  | 'interrupted'
  /** 响应不符合协议（如非 SSE 响应） */
  | 'protocol'

export class ApiError extends Error {
  readonly localMessage?: TranslationMessage

  constructor(
    readonly kind: ApiErrorKind,
    message: string | TranslationMessage,
    readonly status?: number,
    readonly invalidFiles?: string[]
  ) {
    super(typeof message === 'string' ? message : translate(message.key, message.params))
    this.name = 'ApiError'
    this.localMessage = typeof message === 'string' ? undefined : message
  }
}

const isErrorBody = (value: unknown): value is ApiErrorBody =>
  typeof value === 'object' &&
  value !== null &&
  'error' in value &&
  typeof (value as ApiErrorBody).error?.message === 'string'

const readErrorResponse = async (
  response: Response,
  kind: 'http' | 'protocol' = 'http',
  fallback = response.statusText
): Promise<ApiError> => {
  const text = await response.text().catch(() => '')
  const message = text || fallback
  try {
    const body: unknown = JSON.parse(text)
    if (isErrorBody(body)) {
      return new ApiError(kind, body.error.message, response.status, body.error.invalidFiles)
    }
  } catch {
    // 非 JSON 响应体直接展示原文
  }
  return new ApiError(kind, message, response.status)
}

export const request = async (url: string, init: RequestInit): Promise<Response> => {
  let response: Response
  try {
    response = await call(url, init)
  } catch (error) {
    if (init.signal?.aborted) {
      throw error
    }
    throw new ApiError('network', error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) {
    throw await readErrorResponse(response)
  }
  return response
}

export const uploadFile = async (
  file: File,
  purpose: FilePurpose | null,
  signal?: AbortSignal
): Promise<FileObject> => {
  const response = await request('files', {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Purpose': purpose ?? 'image',
      'X-File-Name': encodeURIComponent(file.name),
    },
    body: purpose === null ? await resizeUploadImage(file, signal) : file,
  })
  return (await response.json()) as FileObject
}

export async function* streamMessage(
  chat: string,
  replyId: string,
  signal: AbortSignal,
  onStart: () => void
): AsyncGenerator<MessageStreamEvent> {
  const previous = revisionOf(chat)
  const response = await request('generate', {
    ...json({ chat, replyId, revision: previous }),
    signal,
  })
  const revision = response.headers.get('X-Chat-Revision')
  if (!revision) {
    throw new ApiError('protocol', '')
  }
  setRevision(chat, revision)
  onStart()
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }
  for await (const { event: eventName, data } of readServerSentEvents(response.body, signal)) {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      if (eventName !== 'error') {
        continue
      }
    }
    if (isErrorBody(payload)) {
      if (previous && payload.error.message === 'save_failed') {
        // A failed server transaction never committed the advertised new revision.
        setRevision(chat, previous)
        throw new ApiError('stream', { key: 'sessionSaveFailed' })
      }
      throw new ApiError('stream', payload.error.message)
    }
    if (eventName === 'error') {
      throw new ApiError('stream', data)
    }
    const event = readMessageEvent(payload)
    if (!event) {
      continue
    }
    yield event
    if (event.type === 'message_stop') {
      return
    }
  }
  // 服务端没有提供错误内容时保持为空，不推测断流原因。
  throw new ApiError('interrupted', '')
}
