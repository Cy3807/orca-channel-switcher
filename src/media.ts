import { randomUUID } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, parse, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import { channelStore, validateChain } from './channel-store.ts'
import { mediaKinds, mediaProtocols, type CheckResult, type ImageBackground, type ImageFormat,
  type ImageQuality, type MediaChannel, type MediaDraft, type MediaKind, type MediaState } from './protocol.ts'
import { upstreamUrl } from './proxy.ts'

export async function loadMedia(orca: OrcaWorkerApi) {
  const initial = await orca.storage.get('media') as MediaState | null
  const store = await channelStore<MediaChannel, MediaState>(orca, 'media', 'media',
    initial ?? { channels: [], routes: { image: [], video: [] } })
  function prepare(input: MediaDraft) {
    if (!input || !mediaKinds.includes(input.kind) || !(mediaProtocols[input.kind] as readonly string[]).includes(input.protocol)) {
      throw new Error('媒体协议无效')
    }
    if (input.id !== undefined && store.find(input.id).kind !== input.kind) throw new Error('无法修改媒体类型')
    if (typeof input.defaultModel !== 'string' || !input.defaultModel.trim() || input.defaultModel.length > 160) {
      throw new Error('请输入默认模型')
    }
    const fields: Omit<MediaChannel, 'id' | 'name' | 'baseUrl' | 'maskedKey' | 'lastCheck' | 'updatedAt'> = {
      kind: input.kind, protocol: input.protocol, defaultModel: input.defaultModel.trim(),
    }
    if (input.defaultSize !== undefined && input.defaultSize !== '') {
      if (typeof input.defaultSize !== 'string' || input.defaultSize.length > 40) throw new Error('默认尺寸无效')
      fields.defaultSize = input.defaultSize.trim()
    }
    if (input.kind === 'image') {
      if (input.defaultQuality !== undefined) {
        if (!['low', 'medium', 'high'].includes(input.defaultQuality)) throw new Error('默认画质无效')
        fields.defaultQuality = input.defaultQuality
      }
      if (input.defaultBackground !== undefined) {
        if (!['transparent', 'opaque', 'auto'].includes(input.defaultBackground)) throw new Error('默认背景无效')
        fields.defaultBackground = input.defaultBackground
      }
      if (input.protocol === 'gemini-native' && input.auth !== undefined) {
        if (!['bearer', 'x-goog-api-key'].includes(input.auth)) throw new Error('认证方式无效')
        fields.auth = input.auth
      }
    } else if (input.defaultSeconds !== undefined) {
      if (!Number.isInteger(input.defaultSeconds) || input.defaultSeconds < 1 || input.defaultSeconds > 600) {
        throw new Error('默认视频秒数无效')
      }
      fields.defaultSeconds = input.defaultSeconds
    }
    return { input, fields, canKeepCheck: (previous: MediaChannel) =>
      previous.protocol === fields.protocol && previous.auth === fields.auth }
  }

  return {
    ...store,
    save(input: MediaDraft) {
      return store.saveMany([prepare(input)])
    },
    importChannels(drafts: MediaDraft[], preferredNames: string[], matchBaseUrl = false) {
      const existing = store.data().channels
      const saves = drafts.map((draft) => {
        const previous = existing.find(({ name, kind, baseUrl }) =>
          name === draft.name && kind === draft.kind && (!matchBaseUrl || baseUrl === draft.baseUrl))
        return prepare(previous ? { ...draft, id: previous.id } : draft)
      })
      return store.saveMany(saves, (state, saved) => {
        const routes = { ...state.routes }
        for (const kind of mediaKinds) {
          const preferred = saved.filter((channel) => channel.kind === kind && preferredNames.includes(channel.name))
          routes[kind] = [...new Set([...preferred.map(({ id }) => id), ...routes[kind]])]
        }
        return { ...state, routes }
      })
    },
    async setRoute(kind: MediaKind, channelIds: string[]) {
      if (!mediaKinds.includes(kind)) throw new Error('媒体类型无效')
      validateChain(channelIds, (id) => store.find(id).kind === kind && !!store.key(id))
      const data = store.data()
      await store.persist({ ...data, routes: { ...data.routes, [kind]: [...channelIds] } })
    },
    async remove(id: string) {
      const { kind } = store.find(id)
      const data = store.data()
      await store.remove(id, { ...data, routes: { ...data.routes, [kind]: data.routes[kind].filter((item) => item !== id) } })
    },
  }
}

export type MediaStore = Awaited<ReturnType<typeof loadMedia>>

export type Generation = {
  prompt: string
  output_path: string
  channel?: string
  model?: string
  size?: string
  quality?: ImageQuality
  background?: ImageBackground
  output_format?: ImageFormat
  seconds?: number
  timeout_seconds?: number
  reference_images?: string[]
  reference_image?: string
}

export type FetchVideo = {
  job_id: string
  output_path: string
  channel?: string
  timeout_seconds?: number
}

export type VideoJobErrorReason = 'timeout' | 'cancelled' | 'failed' | 'upstream' | 'download'

function sanitizeLabel(value: string, maxLen = 160) {
  return value.replace(/[\u0000-\u001f\u007f\r\n]+/g, ' ').trim().slice(0, maxLen)
}

function formatVideoJobMessage(
  jobId: string,
  channelName: string,
  reason: VideoJobErrorReason,
  httpStatus?: number,
  lastStatus?: string,
) {
  const safeId = sanitizeLabel(jobId, 200)
  const safeChannel = sanitizeLabel(channelName, 120)
  const statusNote = lastStatus ? `，状态：${sanitizeLabel(lastStatus, 40)}` : ''
  if (reason === 'timeout') {
    return `视频生成超时（渠道：${safeChannel}，任务 ID：${safeId}${statusNote}），任务可能仍在生成或已完成，请用 fetch_video 补取避免重复扣费`
  }
  if (reason === 'cancelled') {
    return `视频等待已取消（渠道：${safeChannel}，任务 ID：${safeId}），可用 fetch_video 补取`
  }
  if (reason === 'failed') {
    return `上游视频任务失败（渠道：${safeChannel}，任务 ID：${safeId}${statusNote}）`
  }
  if (reason === 'download') {
    const httpNote = httpStatus ? `（HTTP ${httpStatus}）` : ''
    return `视频下载失败${httpNote}（渠道：${safeChannel}，任务 ID：${safeId}），可用 fetch_video 补取`
  }
  const httpNote = httpStatus ? `HTTP ${httpStatus}，` : ''
  return `视频状态查询失败（${httpNote}渠道：${safeChannel}，任务 ID：${safeId}），可用 fetch_video 补取`
}

export class VideoJobError extends Error {
  constructor(
    readonly jobId: string,
    readonly channelName: string,
    readonly reason: VideoJobErrorReason,
    readonly httpStatus?: number,
    readonly lastStatus?: string,
  ) {
    super(formatVideoJobMessage(jobId, channelName, reason, httpStatus, lastStatus))
  }
}

type Asset = Buffer | Response
type Reference = { name: string; mime: string; bytes: Uint8Array<ArrayBuffer> }
const MiB = 1024 * 1024
const defaultVideoPollMs = 6000
const maxPollMs = 60_000
const maxAdaptivePollMs = 30_000
const retryableStatus = (status: number) => status === 429 || status === 408 || status === 425 || (status >= 500 && status <= 599)

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (!trimmed) return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(Math.ceil(seconds * 1000), 120_000)
  const at = Date.parse(trimmed)
  if (Number.isFinite(at)) {
    const delta = at - Date.now()
    if (delta > 0) return Math.min(Math.ceil(delta), 120_000)
  }
  return undefined
}

function positiveNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

function extractPollHintMs(result: unknown, responseHeaders?: Headers): number | undefined {
  const hints: number[] = []
  const headerMs = parseRetryAfterMs(responseHeaders?.get('retry-after') ?? null)
  if (headerMs) hints.push(headerMs)
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const record = result as Record<string, unknown>
    for (const key of ['poll_interval_ms', 'next_poll_ms', 'retry_after_ms']) {
      const ms = positiveNumber(record[key])
      if (ms) hints.push(Math.ceil(ms))
    }
    for (const key of ['poll_interval_seconds', 'poll_interval', 'poll_after_seconds', 'poll_after', 'retry_after_seconds', 'retry_after']) {
      const sec = positiveNumber(record[key])
      if (sec) hints.push(Math.ceil(sec * 1000))
    }
  }
  return hints.length ? Math.min(Math.max(...hints), maxPollMs) : undefined
}

function nextPollIntervalMs(baseMs: number, result: unknown, responseHeaders?: Headers) {
  const hint = extractPollHintMs(result, responseHeaders)
  return hint ? Math.min(Math.max(baseMs, hint), maxPollMs) : baseMs
}

class UpstreamError extends Error {
  constructor(readonly status: number, readonly retryAfterMs?: number) { super(`HTTP ${status}`) }
}

function headers(channel: MediaChannel, apiKey: string, alternate = false): Record<string, string> {
  const google = channel.protocol === 'gemini-native'
    && ((channel.auth ?? 'x-goog-api-key') === 'x-goog-api-key') !== alternate
  return google ? { 'x-goog-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }
}

function requestChannel(channel: MediaChannel, apiKey: string, signal: AbortSignal, onSubmit?: (headers: Headers) => void) {
  const origin = new URL(channel.baseUrl).origin
  return async (target: URL, body?: object | FormData) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const multipart = body instanceof FormData
      const sameOrigin = target.origin === origin
      const response = await fetch(target, {
        method: body ? 'POST' : 'GET',
        headers: {
          ...(sameOrigin ? headers(channel, apiKey, attempt === 1) : {}),
          ...(body && !multipart ? { 'content-type': 'application/json' } : {}),
        },
        body: multipart ? body : body && JSON.stringify(body),
        signal, redirect: 'manual',
      })
      if (response.ok || (!body && [301, 302, 303, 307, 308].includes(response.status))) {
        if (body && sameOrigin) onSubmit?.(response.headers)
        return response
      }
      await response.body?.cancel()
      if (!sameOrigin || channel.protocol !== 'gemini-native' || channel.auth || attempt
        || ![401, 403].includes(response.status)) {
        throw new UpstreamError(response.status, parseRetryAfterMs(response.headers.get('retry-after')))
      }
    }
    throw new Error('媒体认证失败')
  }
}

export async function probeMedia(channel: MediaChannel, apiKey: string, signal: AbortSignal): Promise<CheckResult> {
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const timeout = AbortSignal.timeout(8000)
  try {
    const request = requestChannel(channel, apiKey, AbortSignal.any([timeout, signal]))
    const response = await request(upstreamUrl(channel.baseUrl, channel.protocol === 'gemini-native' ? '/v1beta/models' : '/v1/models'))
    await response.body?.cancel()
    return { ok: response.ok, status: response.status, latencyMs: elapsed(), message: response.ok ? '连通' : `HTTP ${response.status}` }
  } catch (error) {
    const status = error instanceof UpstreamError ? error.status : null
    return {
      ok: false, status, latencyMs: elapsed(),
      message: status ? `HTTP ${status}` : timeout.aborted ? '测速超时' : signal.aborted ? '测速已取消' : '连接失败',
    }
  }
}

function localPath(path: string) {
  if (typeof path !== 'string' || !path.trim() || /[\u0000-\u001f\u007f]/.test(path)
    || /[/\\]$/.test(path) || /^(?:file|https?):/i.test(path)) throw new Error('文件路径无效')
  const absolute = resolve(path)
  if (absolute === parse(absolute).root || ['.', '..'].includes(basename(path))) throw new Error('文件路径无效')
  return absolute
}

async function readReferences(paths: string[]) {
  let remaining = 32 * MiB
  const images: Reference[] = []
  for (const path of paths) {
    const absolute = localPath(path)
    const file = await open(absolute, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || !stat.size || stat.size > remaining) throw new Error('参考图文件无效或超过 32 MiB')
      const name = basename(absolute)
      const mime = /\.jpe?g$/i.test(name) ? 'image/jpeg' : /\.webp$/i.test(name) ? 'image/webp' : 'image/png'
      const bytes = new Uint8Array(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw new Error('参考图在读取期间被修改')
        offset += bytesRead
      }
      remaining -= bytes.length
      images.push({ name, mime, bytes })
    } finally {
      await file.close()
    }
  }
  return images
}

async function* limitedBody(response: Response, limit: number) {
  if (!response.body) throw new Error('上游响应为空')
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      limit -= value.length
      if (limit < 0) throw new Error('上游响应超出大小限制')
      yield value
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function readJson(response: Response) {
  const body = []
  for await (const chunk of limitedBody(response, 64 * MiB)) body.push(chunk)
  return JSON.parse(Buffer.concat(body).toString())
}

function assetUrl(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:https?:\/\/|data:(?:image|video)\/)/i.test(value) ? value : undefined
}

function fromText(value: unknown, kind: MediaKind): string | undefined {
  if (typeof value !== 'string') return
  const markdown = /!?\[[^\]]*\]\(<?((?:https?:\/\/|data:)[^\s)>]+)>?(?:\s+"[^"]*")?\)/gi
  const links = [...value.matchAll(markdown)].map((match) => match[1])
  const raw = value.match(/(?:https?:\/\/|data:(?:image|video)\/)[^\s<>"`\]]+/gi) ?? []
  const candidates = [...links, ...raw.map((url) => url.replace(/[).,;]+$/, ''))].filter(assetUrl)
  const matches = kind === 'image' ? /\.(?:png|jpe?g|webp|gif)(?:[?#]|$)|^data:image\//i
    : /\.(?:mp4|webm|mov)(?:[?#]|$)|^data:video\//i
  return candidates.find((url) => matches.test(url)) ?? candidates[0]
}

function base64(data: string) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 === 1) throw new Error('上游 Base64 无效')
  return Buffer.from(data, 'base64')
}

type MediaRequest = ReturnType<typeof requestChannel>
async function download(url: string, request: MediaRequest, baseUrl: string, kind: MediaKind): Promise<Asset> {
  if (url.startsWith('data:')) {
    const match = /^data:(image|video)\/[\w.+-]+;base64,(.+)$/i.exec(url)
    if (!match || match[1].toLowerCase() !== kind) throw new Error('媒体 Data URL 无效')
    return base64(match[2])
  }
  let target = new URL(url, baseUrl)
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('媒体 URL 无效')
    const response = await request(target)
    if (response.ok) return response
    const location = response.headers.get('location')
    await response.body?.cancel()
    if (!location) break
    target = new URL(location, target)
  }
  throw new Error('无法下载媒体')
}

function supportsDownload(value: unknown): value is string {
  return typeof value === 'string' && (assetUrl(value) !== undefined || /^\/(?!\/)/.test(value))
}

function form(fields: Record<string, unknown>, images: Reference[], assetField: string) {
  const data = new FormData()
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined) data.append(name, String(value))
  }
  for (const { name, mime, bytes } of images) {
    data.append(assetField, new Blob([bytes], { type: mime }), name)
  }
  return data
}

async function image(channel: MediaChannel, model: string, input: Generation, refs: Reference[], request: MediaRequest) {
  const size = input.size ?? channel.defaultSize
  const quality = input.quality ?? channel.defaultQuality
  const background = input.background ?? channel.defaultBackground
  const endpoint = (path: string) => upstreamUrl(channel.baseUrl, path)
  if (channel.protocol === 'gemini-native') {
    const parts = refs.map((ref) => ({ inlineData: { mimeType: ref.mime, data: Buffer.from(ref.bytes).toString('base64') } }))
    const response = await request(endpoint(`/v1beta/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`), {
      contents: [{ role: 'user', parts: [...parts, { text: input.prompt }] }],
      generationConfig: { responseModalities: ['IMAGE'], ...(/^\d+:\d+$/.test(size ?? '') ? { imageConfig: { aspectRatio: size } } : {}) },
    })
    const result = await readJson(response)
    for (const candidate of result.candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        const inline = part.inlineData ?? part.inline_data
        if (typeof inline?.data === 'string') return base64(inline.data)
      }
    }
  } else if (channel.protocol === 'openai-images') {
    const fields = { model, prompt: input.prompt, size, quality, background, output_format: input.output_format }
    const body = refs.length ? form(fields, refs, refs.length > 1 ? 'image[]' : 'image') : fields
    const path = refs.length ? '/v1/images/edits' : '/v1/images/generations'
    const result = await readJson(await request(endpoint(path), body))
    for (const item of result.data ?? []) {
      if (typeof item.b64_json === 'string') return base64(item.b64_json)
      if (supportsDownload(item.url)) return download(item.url, request, channel.baseUrl, 'image')
    }
  } else {
    const result = await readJson(await request(endpoint('/v1/chat/completions'), {
      model, messages: [{ role: 'user', content: input.prompt }], size,
    }))
    const url = fromText(result.choices?.[0]?.message?.content, 'image')
    if (url) return download(url, request, channel.baseUrl, 'image')
  }
  throw new Error('上游没有返回图片')
}

async function downloadVideoWithRetry(
  url: string,
  request: MediaRequest,
  channel: MediaChannel,
  jobId: string | undefined,
  lastStatus: string,
  userSignal: AbortSignal,
  deadline: AbortSignal,
  pollMs: number,
): Promise<Asset> {
  let lastHttp: number | undefined
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await download(url, request, channel.baseUrl, 'video')
    } catch (error) {
      if (userSignal.aborted) {
        if (jobId) throw new VideoJobError(jobId, channel.name, 'cancelled', undefined, lastStatus)
        throw new Error('媒体请求已取消')
      }
      if (deadline.aborted) {
        if (jobId) throw new VideoJobError(jobId, channel.name, 'timeout', lastHttp, lastStatus)
        throw error
      }
      const retryable = error instanceof UpstreamError ? retryableStatus(error.status) : true
      if (error instanceof UpstreamError) lastHttp = error.status
      if (!retryable || attempt === 3) {
        if (jobId) throw new VideoJobError(jobId, channel.name, 'download', lastHttp, lastStatus)
        throw error
      }
      const retryAfterMs = error instanceof UpstreamError ? error.retryAfterMs : undefined
      const waitMs = Math.min(Math.max(retryAfterMs ?? 0, Math.round(Math.min(pollMs, 10_000) * Math.pow(1.5, attempt))), maxAdaptivePollMs)
      try {
        await delay(waitMs, undefined, { signal: deadline })
      } catch {
        if (jobId) throw new VideoJobError(jobId, channel.name, userSignal.aborted ? 'cancelled' : 'timeout', lastHttp, lastStatus)
        throw error
      }
    }
  }
  if (jobId) throw new VideoJobError(jobId, channel.name, 'download', lastHttp, lastStatus)
  throw new Error('无法下载媒体')
}

async function pollVideoJob(options: {
  channel: MediaChannel
  rawTaskId: string
  statusUrl: URL
  request: MediaRequest
  userSignal: AbortSignal
  deadline: AbortSignal
  pollMs: number
  initialPollMs?: number
  initialLastStatus?: string
  waitBeforeFirstPoll: boolean
}): Promise<{ asset: Asset; jobId: string }> {
  const { channel, rawTaskId, request, userSignal, deadline, pollMs } = options
  const endpoint = (path: string) => upstreamUrl(channel.baseUrl, path)
  let statusUrl = options.statusUrl
  let currentPollMs = options.initialPollMs ?? pollMs
  let lastStatus = options.initialLastStatus ?? ''
  let consecutiveRetries = 0
  let shouldWait = options.waitBeforeFirstPoll

  const sleepOrAbort = async (ms: number) => {
    try {
      await delay(ms, undefined, { signal: deadline })
    } catch {
      throw new VideoJobError(rawTaskId, channel.name, userSignal.aborted ? 'cancelled' : 'timeout', undefined, lastStatus)
    }
  }

  for (;;) {
    if (shouldWait) await sleepOrAbort(currentPollMs)
    shouldWait = true

    let response: Response
    let result: Record<string, unknown>
    try {
      response = await request(statusUrl)
      result = await readJson(response) as Record<string, unknown>
    } catch (error) {
      if (userSignal.aborted) throw new VideoJobError(rawTaskId, channel.name, 'cancelled', undefined, lastStatus)
      if (deadline.aborted) throw new VideoJobError(rawTaskId, channel.name, 'timeout', undefined, lastStatus)
      if (error instanceof UpstreamError) {
        if (!retryableStatus(error.status)) {
          throw new VideoJobError(rawTaskId, channel.name, 'upstream', error.status, lastStatus)
        }
        consecutiveRetries++
        if (error.status === 429) {
          currentPollMs = Math.min(Math.max(currentPollMs, Math.round(currentPollMs * 1.25), error.retryAfterMs ?? 0), maxAdaptivePollMs)
        }
        const expMs = Math.round(currentPollMs * Math.pow(1.5, Math.min(consecutiveRetries - 1, 5)))
        const waitMs = Math.min(Math.max(currentPollMs, error.retryAfterMs ?? 0, expMs), maxPollMs)
        await sleepOrAbort(waitMs)
        shouldWait = false
        continue
      }
      consecutiveRetries++
      const waitMs = Math.min(Math.round(currentPollMs * Math.pow(1.5, Math.min(consecutiveRetries - 1, 5))), maxPollMs)
      await sleepOrAbort(waitMs)
      shouldWait = false
      continue
    }

    consecutiveRetries = 0
    currentPollMs = nextPollIntervalMs(currentPollMs, result, response.headers)
    const status = String(result.status ?? result.state ?? '').toLowerCase()
    if (status) lastStatus = status
    if (['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(status)) {
      throw new VideoJobError(rawTaskId, channel.name, 'failed', undefined, status)
    }
    const url = result.video_url ?? result.url ?? (result.video as { url?: unknown } | undefined)?.url
      ?? (result.data as { url?: unknown }[] | undefined)?.[0]?.url
      ?? fromText((result.choices as { message?: { content?: unknown } }[] | undefined)?.[0]?.message?.content, 'video')
    if (supportsDownload(url)) {
      const asset = await downloadVideoWithRetry(url, request, channel, rawTaskId, lastStatus, userSignal, deadline, currentPollMs)
      return { asset, jobId: rawTaskId }
    }
    if (['completed', 'done', 'succeeded', 'success'].includes(status)) {
      const contentUrl = endpoint(`/v1/videos/${encodeURIComponent(rawTaskId)}/content`).href
      const asset = await downloadVideoWithRetry(contentUrl, request, channel, rawTaskId, lastStatus, userSignal, deadline, currentPollMs)
      return { asset, jobId: rawTaskId }
    }
    const pollUrl = result.status_url ?? result.poll_url
    if (supportsDownload(pollUrl)) {
      const nextUrl = new URL(pollUrl, channel.baseUrl)
      if (['http:', 'https:'].includes(nextUrl.protocol) && !nextUrl.username && !nextUrl.password) {
        statusUrl = nextUrl
      }
    }
  }
}

async function video(channel: MediaChannel, model: string, input: Generation, refs: Reference[],
  request: MediaRequest, userSignal: AbortSignal, deadline: AbortSignal, pollMs: number): Promise<{ asset: Asset; jobId?: string }> {
  const chat = channel.protocol === 'chat-completions'
  const endpoint = (path: string) => upstreamUrl(channel.baseUrl, path)
  const size = input.size ?? channel.defaultSize
  const seconds = input.seconds ?? channel.defaultSeconds
  const fields = { model, prompt: input.prompt, size, seconds }
  const chatContent = refs.length ? [
    { type: 'text', text: input.prompt },
    { type: 'image_url', image_url: { url: `data:${refs[0].mime};base64,${Buffer.from(refs[0].bytes).toString('base64')}` } },
  ] : input.prompt
  const body = chat ? { model, size, seconds, messages: [{ role: 'user', content: chatContent }] }
    : refs.length ? form(fields, refs, 'input_reference') : fields
  const submitResponse = await request(endpoint(chat ? '/v1/chat/completions' : '/v1/videos'), body)
  const result = await readJson(submitResponse) as Record<string, unknown>
  const status = String(result.status ?? result.state ?? '').toLowerCase()
  const taskIdValue = result.task_id ?? result.request_id ?? result.id
  const rawTaskId = typeof taskIdValue === 'string' && taskIdValue.trim() ? taskIdValue.trim() : undefined
  if (['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(status)) {
    if (rawTaskId) throw new VideoJobError(rawTaskId, channel.name, 'failed', undefined, status)
    throw new Error('上游视频任务失败')
  }
  const url = result.video_url ?? result.url ?? (result.video as { url?: unknown } | undefined)?.url
    ?? (result.data as { url?: unknown }[] | undefined)?.[0]?.url
    ?? fromText((result.choices as { message?: { content?: unknown } }[] | undefined)?.[0]?.message?.content, 'video')
  if (supportsDownload(url)) {
    const asset = await downloadVideoWithRetry(url, request, channel, rawTaskId, status, userSignal, deadline, pollMs)
    return { asset, jobId: rawTaskId }
  }
  if (rawTaskId && ['completed', 'done', 'succeeded', 'success'].includes(status)) {
    const contentUrl = endpoint(`/v1/videos/${encodeURIComponent(rawTaskId)}/content`).href
    const asset = await downloadVideoWithRetry(contentUrl, request, channel, rawTaskId, status, userSignal, deadline, pollMs)
    return { asset, jobId: rawTaskId }
  }
  const pollUrl = result.status_url ?? result.poll_url
  let statusUrl: URL | undefined
  if (supportsDownload(pollUrl)) statusUrl = new URL(pollUrl, channel.baseUrl)
  else if (rawTaskId) statusUrl = endpoint(`/v1/videos/${encodeURIComponent(rawTaskId)}`)
  if (!statusUrl || !['http:', 'https:'].includes(statusUrl.protocol) || statusUrl.username || statusUrl.password) {
    throw new Error('上游没有返回可轮询的视频任务')
  }
  const jobId = rawTaskId ?? statusUrl.pathname
  const initialPollMs = nextPollIntervalMs(pollMs, result, submitResponse.headers)
  return pollVideoJob({
    channel, rawTaskId: jobId, statusUrl, request, userSignal, deadline, pollMs,
    initialPollMs, initialLastStatus: status, waitBeforeFirstPoll: true,
  })
}

async function prepareOutput(output: string) {
  try {
    const target = await lstat(output).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (target && !target.isFile()) throw new Error('输出目标须为普通文件')
    await mkdir(dirname(output), { recursive: true })
  } catch {
    throw new Error('无法写入输出路径')
  }
}

async function saveAsset(asset: Asset, output: string, signal: AbortSignal) {
  const temporary = resolve(dirname(output), `.orca-media-${randomUUID()}`)
  let bytes = 0
  try {
    const chunks = Buffer.isBuffer(asset) ? [asset] : limitedBody(asset, 512 * MiB)
    await pipeline(Readable.from(chunks), async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length
        yield chunk
      }
    }, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal })
    if (!bytes) throw new Error('媒体文件为空')
    await rename(temporary, output)
    return bytes
  } finally {
    await rm(temporary, { force: true })
  }
}

export type MediaCompletion = {
  channel: MediaChannel
  model: string
  id?: string
  elapsed: number
  cost?: number
}

export function mediaTools(store: MediaStore, pollMs = defaultVideoPollMs, onCompletion?: (item: MediaCompletion) => void) {
  return {
    list() {
      const { channels, routes } = store.data()
      return channels.map(({ id, name, kind, protocol, defaultModel, defaultSize, defaultQuality, defaultBackground, defaultSeconds }) => ({
        id, name, kind, protocol, defaultModel, defaultSize, defaultQuality, defaultBackground, defaultSeconds,
        order: routes[kind].indexOf(id) + 1 || null,
      }))
    },
    async generate(kind: MediaKind, input: Generation, signal: AbortSignal) {
      const started = performance.now()
      const output = localPath(input.output_path)
      const { channels, routes } = store.data()
      const available = channels.filter((item) => item.kind === kind)
      const preferred = input.channel && (available.find(({ id }) => id === input.channel)
        ?? available.find(({ name }) => name === input.channel))
      if (input.channel && !preferred) throw new Error('指定媒体渠道不存在')
      const ids = new Set(preferred ? [preferred.id, ...routes[kind]] : routes[kind])
      const candidates = [...ids].flatMap((id) => {
        const channel = available.find((item) => item.id === id)
        const key = store.key(id)
        return channel && key ? [{ channel, key }] : []
      })
      if (!candidates.length) throw new Error('请在渠道切换面板配置媒体主备链')
      let refs: Reference[]
      try {
        refs = await readReferences(input.reference_images ?? (input.reference_image ? [input.reference_image] : []))
      } catch {
        throw new Error('参考图无法读取或超过 32 MiB')
      }

      await prepareOutput(output)
      let status: number | undefined
      for (const { channel, key } of candidates) {
        if (signal.aborted) throw new Error('媒体请求已取消')
        if (kind === 'image' && refs.length && channel.protocol === 'chat-completions') continue
        const model = input.model ?? channel.defaultModel
        const deadline = AbortSignal.any([signal, AbortSignal.timeout((input.timeout_seconds ?? (kind === 'video' ? 420 : 180)) * 1000)])
        let receiptId: string | undefined
        let cost: number | undefined
        const request = requestChannel(channel, key, deadline, (headers) => {
          receiptId = headers.get('x-client-request-id') ?? undefined
          const price = headers.get('x-actual-cost') ?? headers.get('x-usage-cost') ?? headers.get('x-sub2api-cost')
          if (price?.trim() && Number.isFinite(Number(price)) && Number(price) >= 0) cost = Number(price)
        })
        let asset: Asset | undefined
        let jobId: string | undefined
        try {
          if (kind === 'image') {
            asset = await image(channel, model, input, refs, request)
          } else {
            const videoResult = await video(channel, model, input, refs, request, signal, deadline, pollMs)
            asset = videoResult.asset
            jobId = videoResult.jobId
          }
          const bytes = await saveAsset(asset, output, deadline)
          onCompletion?.({ channel, model, id: kind === 'image' ? receiptId : jobId, cost,
            elapsed: Math.round(performance.now() - started) })
          return {
            path: output, bytes, channel: channel.name, model,
            elapsed_ms: Math.round(performance.now() - started),
            ...(jobId ? { job_id: jobId } : {}),
          }
        } catch (error) {
          if (asset instanceof Response) await asset.body?.cancel().catch(() => {})
          if (error instanceof VideoJobError) throw error
          if ((error as NodeJS.ErrnoException).path) throw new Error('无法写入输出路径')
          if (jobId) {
            throw new VideoJobError(
              jobId, channel.name,
              signal.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : 'download',
              error instanceof UpstreamError ? error.status : undefined,
            )
          }
          if (error instanceof UpstreamError) status = error.status
        }
      }
      throw new Error(status ? `媒体生成失败（HTTP ${status}）` : '媒体生成或保存失败，请检查协议、参考图和输出路径')
    },
    async fetchVideo(input: FetchVideo, signal: AbortSignal) {
      const started = performance.now()
      const rawTaskId = typeof input.job_id === 'string' ? input.job_id.trim() : ''
      if (!rawTaskId || /[\u0000-\u001f\u007f]/.test(rawTaskId)) throw new Error('视频任务 ID 无效')
      const output = localPath(input.output_path)
      const { channels, routes } = store.data()
      const available = channels.filter((item) => item.kind === 'video')
      const selected = input.channel
        ? available.find(({ id }) => id === input.channel) ?? available.find(({ name }) => name === input.channel)
        : available.find(({ id }) => id === routes.video[0])
      if (input.channel && !selected) throw new Error('指定媒体渠道不存在')
      const key = selected && store.key(selected.id)
      if (!selected || !key) throw new Error('请在渠道切换面板配置媒体主备链')
      if (signal.aborted) throw new Error('媒体请求已取消')

      await prepareOutput(output)
      const deadline = AbortSignal.any([signal, AbortSignal.timeout((input.timeout_seconds ?? 420) * 1000)])
      const request = requestChannel(selected, key, deadline)
      const statusUrl = upstreamUrl(selected.baseUrl, `/v1/videos/${encodeURIComponent(rawTaskId)}`)
      let asset: Asset | undefined
      try {
        const videoResult = await pollVideoJob({
          channel: selected, rawTaskId, statusUrl, request,
          userSignal: signal, deadline, pollMs, waitBeforeFirstPoll: false,
        })
        asset = videoResult.asset
        const bytes = await saveAsset(asset, output, deadline)
        onCompletion?.({ channel: selected, model: selected.defaultModel, id: rawTaskId,
          elapsed: Math.round(performance.now() - started) })
        return {
          path: output, bytes, channel: selected.name, job_id: rawTaskId,
          elapsed_ms: Math.round(performance.now() - started),
        }
      } catch (error) {
        if (asset instanceof Response) await asset.body?.cancel().catch(() => {})
        if (error instanceof VideoJobError) throw error
        if ((error as NodeJS.ErrnoException).path) throw new Error('无法写入输出路径')
        throw new VideoJobError(
          rawTaskId, selected.name,
          signal.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : 'download',
          error instanceof UpstreamError ? error.status : undefined,
        )
      }
    },
  }
}
