import * as http from 'node:http'
import * as https from 'node:https'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { Socket } from 'node:net'
import { Readable } from 'node:stream'
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib'
import { assignChannelTags, platforms, type CheckResult, type Platform, type RecentHit, type RoutePolicy, type UsageMetrics } from './protocol.ts'

export type Upstream = { baseUrl: string; apiKey: string }
export type OfficialUpstream = Upstream & {
  extraHeaders?: Record<string, string>
  stripVersionPrefix?: boolean
}
export type RouteCandidate = Upstream & {
  id: string
  name: string
  tag?: string
  displayTag?: string
  official?: true
  allowedModels?: string[]
}
type ProxyOptions = {
  token: string
  extraTokens?: (platform: Platform) => Promise<string[]>
  upstream: (platform: Platform, workspaceId?: string) => {
    mode: RoutePolicy['mode']; chain: RouteCandidate[]; allChannels?: RouteCandidate[]
  }
  officialUpstream?: (platform: Platform) => Promise<OfficialUpstream | null>
  health: () => { openaiChannel: string | null; anthropicChannel: string | null; interceptEnabled: boolean }
  mcp?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>
  now?: () => number
  attemptTimeoutMs?: number
  maxJsonBodyBytes?: number
  onHit?: (hit: RecentHit, upstreamCostUsd?: number | null) => void
}

const host = '127.0.0.1'
const maxReplayBytes = 16 * 1024 * 1024
const defaultMaxJsonBodyBytes = 128 * 1024 * 1024
const maxDecompressBytes = 192 * 1024 * 1024
const retryStatuses = new Set([429, 500, 502, 503, 504])
const hopHeaders = [
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect',
]

export function parseBaseUrl(value: string): URL {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Base URL 必须是无凭据、查询参数和片段的 HTTP(S) 地址')
  }
  return url
}

export function upstreamUrl(baseUrl: string, path: string, search = '', stripVersionPrefix = false): URL {
  const upstream = parseBaseUrl(baseUrl)
  const basePath = upstream.pathname.replace(/\/+$/, '')
  const version = /^\/v(?:1beta|1)(?=\/|$)/.exec(path)?.[0]
  const trimmed = version && (stripVersionPrefix || basePath.endsWith(version)) ? path.slice(version.length) : path
  upstream.pathname = basePath + trimmed
  upstream.search = search
  return upstream
}

export function matchesModel(allowedModels: string[] | undefined, model: string | undefined): boolean {
  if (!allowedModels?.length || !model) return true
  const target = model.trim().toLowerCase()
  return allowedModels.some((rule) => {
    const pattern = rule.trim().toLowerCase()
    if (!pattern) return false
    if (!pattern.includes('*')) return pattern === target
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')
    return new RegExp(`^${escaped}$`).test(target)
  })
}

type ModelSpan = { start: number; end: number; model: string }

function skipJsonWs(buf: Buffer, index: number): number {
  let i = index
  while (i < buf.length) {
    const ch = buf[i]
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) i++
    else break
  }
  return i
}

function scanJsonStringEnd(buf: Buffer, start: number): number {
  let pos = start + 1
  while (pos < buf.length) {
    const quote = buf.indexOf(0x22, pos)
    if (quote === -1) return -1
    let backslashes = 0
    for (let k = quote - 1; k > start && buf[k] === 0x5c; k--) backslashes++
    if ((backslashes & 1) === 0) return quote + 1
    pos = quote + 1
  }
  return -1
}

function skipJsonValue(buf: Buffer, index: number): number {
  let i = skipJsonWs(buf, index)
  if (i >= buf.length) return -1
  const ch = buf[i]
  if (ch === 0x22) return scanJsonStringEnd(buf, i)
  if (ch === 0x7b || ch === 0x5b) {
    let depth = 1
    i++
    while (i < buf.length && depth > 0) {
      const c = buf[i]
      if (c === 0x22) {
        i = scanJsonStringEnd(buf, i)
        if (i === -1) return -1
        continue
      }
      if (c === 0x7b || c === 0x5b) depth++
      else if (c === 0x7d || c === 0x5d) depth--
      i++
    }
    return depth === 0 ? i : -1
  }
  while (i < buf.length) {
    const c = buf[i]
    if (c === 0x2c || c === 0x7d || c === 0x5d || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) break
    i++
  }
  return i
}

function findTopLevelJsonModelSpans(buf: Buffer): ModelSpan[] | null {
  let i = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0
  i = skipJsonWs(buf, i)
  if (i >= buf.length || buf[i] !== 0x7b) return null
  i++
  const spans: ModelSpan[] = []
  for (;;) {
    i = skipJsonWs(buf, i)
    if (i >= buf.length) return null
    if (buf[i] === 0x7d) break
    if (buf[i] !== 0x22) return null
    const keyStart = i
    const keyEnd = scanJsonStringEnd(buf, i)
    if (keyEnd === -1) return null
    i = skipJsonWs(buf, keyEnd)
    if (i >= buf.length || buf[i] !== 0x3a) return null
    i = skipJsonWs(buf, i + 1)
    if (i >= buf.length) return null
    let isModelKey = false
    if (keyEnd - keyStart === 7) {
      isModelKey = buf[keyStart + 1] === 0x6d && buf[keyStart + 2] === 0x6f
        && buf[keyStart + 3] === 0x64 && buf[keyStart + 4] === 0x65 && buf[keyStart + 5] === 0x6c
    } else if (buf.subarray(keyStart, keyEnd).includes(0x5c)) {
      try {
        isModelKey = JSON.parse(buf.subarray(keyStart, keyEnd).toString('utf8')) === 'model'
      } catch {
        return null
      }
    }
    if (isModelKey && buf[i] === 0x22) {
      const valStart = i
      const valEnd = scanJsonStringEnd(buf, i)
      if (valEnd === -1) return null
      try {
        const decoded = JSON.parse(buf.subarray(valStart, valEnd).toString('utf8')) as unknown
        if (typeof decoded === 'string' && decoded.trim()) {
          spans.push({ start: valStart, end: valEnd, model: decoded.trim() })
        }
      } catch {
        return null
      }
      i = valEnd
    } else {
      i = skipJsonValue(buf, i)
      if (i === -1) return null
    }
    i = skipJsonWs(buf, i)
    if (i >= buf.length) return null
    if (buf[i] === 0x2c) {
      i++
      continue
    }
    if (buf[i] === 0x7d) break
    return null
  }
  return spans
}

function replaceJsonModelSpans(buf: Buffer, spans: ModelSpan[], upstreamModel: string): Buffer {
  const replacement = Buffer.from(JSON.stringify(upstreamModel), 'utf8')
  const parts: Buffer[] = []
  let cursor = 0
  for (const span of spans) {
    if (span.start > cursor) parts.push(buf.subarray(cursor, span.start))
    parts.push(replacement)
    cursor = span.end
  }
  if (cursor < buf.length) parts.push(buf.subarray(cursor))
  return Buffer.concat(parts)
}

function inspectBodyJsonModel(body: Buffer | Readable, contentType?: string, contentEncoding?: string): {
  raw?: Buffer
  spans?: ModelSpan[]
  model?: string
  scannedOk?: boolean
} {
  if (!Buffer.isBuffer(body) || !body.length) return {}
  if (contentType && !/\bjson\b/i.test(contentType)) return {}
  let raw = body
  const encoding = contentEncoding?.trim().toLowerCase()
  try {
    if (encoding && encoding !== 'identity') {
      if (encoding === 'gzip') raw = gunzipSync(body, { maxOutputLength: maxDecompressBytes })
      else if (encoding === 'deflate') raw = inflateSync(body, { maxOutputLength: maxDecompressBytes })
      else if (encoding === 'br') raw = brotliDecompressSync(body, { maxOutputLength: maxDecompressBytes })
      else if (encoding === 'zstd') raw = zstdDecompressSync(body, { maxOutputLength: maxDecompressBytes })
      else return {}
    }
    const spans = findTopLevelJsonModelSpans(raw)
    if (!spans) return {}
    const model = spans.length ? spans[spans.length - 1].model : undefined
    return { raw, spans, model, scannedOk: true }
  } catch {
    // Non-JSON or undecodable body passes through without model filtering
    return {}
  }
}

function extractHeaderModel(headers: http.IncomingHttpHeaders): string | undefined {
  const hint = headers['x-codex-routing-hint']
  if (typeof hint === 'string') {
    const match = /(?:^|[;,\s])model=([^\s;,]+)/i.exec(hint)
    if (match?.[1]?.trim()) return match[1].trim()
  }
  const turnMeta = headers['x-codex-turn-metadata']
  if (typeof turnMeta === 'string' && turnMeta.includes('"model"')) {
    try {
      const parsed = JSON.parse(turnMeta) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const model = (parsed as Record<string, unknown>).model
        if (typeof model === 'string' && model.trim()) return model.trim()
      }
    } catch {
      // Ignore malformed metadata header
    }
  }
  return undefined
}

function candidateTags(candidate: RouteCandidate, fallbackMap: Map<string, { tag: string; displayTag: string }>): string[] {
  const fb = fallbackMap.get(candidate.id)
  const tags: string[] = []
  for (const raw of [candidate.tag || fb?.tag, candidate.displayTag || fb?.displayTag]) {
    if (raw && !tags.some((existing) => existing.toLowerCase() === raw.toLowerCase())) tags.push(raw)
  }
  return tags
}

function findSuffixedCandidate(
  requestedModel: string,
  candidates: RouteCandidate[],
  fallbackTags: Map<string, { tag: string; displayTag: string }>,
): { candidate: RouteCandidate; baseModel: string } | undefined {
  const lower = requestedModel.toLowerCase()
  let best: { candidate: RouteCandidate; baseModel: string; tagLen: number } | undefined
  for (const candidate of candidates) {
    for (const tag of candidateTags(candidate, fallbackTags)) {
      const suffix = `-${tag.toLowerCase()}`
      if (!lower.endsWith(suffix) || requestedModel.length <= suffix.length) continue
      const baseModel = requestedModel.slice(0, requestedModel.length - suffix.length).trim()
      if (!baseModel) continue
      if (!best || tag.length > best.tagLen) {
        best = { candidate, baseModel, tagLen: tag.length }
      }
    }
  }
  return best ? { candidate: best.candidate, baseModel: best.baseModel } : undefined
}

export function resolveModelRoute(
  requestedModel: string | undefined,
  chain: RouteCandidate[],
  allChannels?: RouteCandidate[],
): { candidates: RouteCandidate[]; upstreamModel?: string; pinned: boolean } | { error: string } {
  if (!requestedModel) {
    if (chain[0]?.official) return { candidates: [chain[0]], upstreamModel: undefined, pinned: true }
    return { candidates: chain, upstreamModel: undefined, pinned: false }
  }
  const knownAll = allChannels?.length ? allChannels : chain
  const fallbackTags = new Map(assignChannelTags(knownAll).map((item) => [item.id, { tag: item.tag, displayTag: item.displayTag }]))
  const exactBareModels = new Set<string>()
  for (const item of knownAll) {
    for (const rule of item.allowedModels ?? []) {
      const normalized = rule.trim().toLowerCase()
      if (normalized && !normalized.includes('*')) exactBareModels.add(normalized)
    }
  }
  if (!exactBareModels.has(requestedModel.toLowerCase())) {
    const suffixed = findSuffixedCandidate(requestedModel, knownAll, fallbackTags)
    if (suffixed) {
      const { candidate, baseModel } = suffixed
      const active = chain.find((item) => item.id === candidate.id)
      if (!active) {
        return { error: `渠道「${candidate.name}」当前未启用（未勾选），已拦截 ${requestedModel} 防止误切渠道；请在渠道切换面板重新勾选` }
      }
      if (!matchesModel(active.allowedModels, baseModel)) {
        return { error: `渠道「${active.name}」未放行模型 ${baseModel}，请在渠道切换面板调整「仅保留模型」` }
      }
      return { candidates: [active], upstreamModel: baseModel, pinned: true }
    }
  }
  const buildHints = () => {
    const hints: string[] = []
    for (const [index, item] of chain.entries()) {
      const tag = item.tag || fallbackTags.get(item.id)?.tag || ''
      for (const rule of item.allowedModels ?? []) {
        if (rule.includes('*') || hints.length >= 6) continue
        hints.push(index === 0 ? rule : (tag ? `${rule}-${tag}` : rule))
      }
    }
    return hints.length ? `（当前可用：${hints.join(', ')}）` : ''
  }
  // In official-default aggregation mode, bare models belong exclusively to official (#1)
  // and must never fail over to stacked paid relays.
  if (chain[0]?.official) {
    if (!matchesModel(chain[0].allowedModels, requestedModel)) {
      return { error: `官方直连未放行模型 ${requestedModel}${buildHints()}，请在渠道切换面板调整「仅保留模型」` }
    }
    return { candidates: [chain[0]], upstreamModel: requestedModel, pinned: true }
  }
  const matched = chain.filter((item) => matchesModel(item.allowedModels, requestedModel))
  if (!matched.length) {
    return { error: `当前已选渠道未放行模型 ${requestedModel}${buildHints()}，请在渠道切换面板调整「仅保留模型」` }
  }
  return { candidates: matched, upstreamModel: requestedModel, pinned: false }
}

function route(path: string): { platform: Platform; path: string; workspaceId?: string } | undefined {
  for (const platform of platforms) {
    const prefix = `/${platform}/`
    if (!path.startsWith(prefix)) continue
    const rest = path.slice(prefix.length - 1)
    if (!rest.startsWith('/ws/')) return { platform, path: rest }
    const scoped = /^\/ws\/([^/]+)(\/.*)$/.exec(rest)
    if (!scoped) return
    return { platform, workspaceId: decodeURIComponent(scoped[1]), path: scoped[2] }
  }
  if (/^\/v1\/messages(?:\/|$)/.test(path)) return { platform: 'anthropic', path }
  if (/^\/v1\/(?:responses|chat\/completions|models)(?:\/|$)/.test(path)) {
    return { platform: 'openai', path }
  }
}

function sanitizeOutgoingHeaders(
  headers: http.IncomingHttpHeaders,
  requestedModel?: string,
  upstreamModel?: string,
) {
  if (requestedModel && upstreamModel && requestedModel !== upstreamModel) {
    const hint = headers['x-codex-routing-hint']
    if (typeof hint === 'string') {
      headers['x-codex-routing-hint'] = hint
        .replace(`model=${requestedModel}`, `model=${upstreamModel}`)
        .replace(/model=[^\s;,]+/i, `model=${upstreamModel}`)
    }
    const turnMeta = headers['x-codex-turn-metadata']
    if (typeof turnMeta === 'string' && turnMeta.includes(requestedModel)) {
      try {
        const parsed = JSON.parse(turnMeta) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>
          if (record.model === requestedModel) {
            record.model = upstreamModel
            headers['x-codex-turn-metadata'] = JSON.stringify(record)
          }
        }
      } catch {
        // Leave non-JSON metadata untouched
      }
    }
  }
  const visibleAscii = /^[\t\x20-\x7e]*$/
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    if (typeof value === 'string') {
      if (!visibleAscii.test(value)) delete headers[name]
    } else if (Array.isArray(value)) {
      const clean = value.filter((item) => visibleAscii.test(item))
      if (clean.length) headers[name] = clean
      else delete headers[name]
    }
  }
}

function endToEndHeaders(incoming: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
  const headers = { ...incoming }
  for (const name of incoming.connection?.split(',') ?? []) {
    delete headers[name.trim().toLowerCase()]
  }
  for (const name of hopHeaders) delete headers[name]
  return headers
}

function credentials(platform: Platform, key: string, incoming: http.IncomingHttpHeaders) {
  const headers: Record<string, string> = {}
  if (platform !== 'anthropic' || incoming.authorization !== undefined) {
    headers.authorization = `Bearer ${key}`
  }
  if (platform === 'anthropic' && (incoming['x-api-key'] !== undefined || incoming.authorization === undefined)) {
    headers['x-api-key'] = key
  }
  return headers
}

function matchesToken(headers: http.IncomingHttpHeaders, expected: Buffer): boolean {
  const bearer = /^Bearer (.+)$/i.exec(headers.authorization ?? '')?.[1]
  return [bearer, headers['x-api-key']].some((value) => {
    if (typeof value !== 'string') return false
    const candidate = Buffer.from(value)
    return candidate.length === expected.length && timingSafeEqual(candidate, expected)
  })
}

async function isAuthorized(
  headers: http.IncomingHttpHeaders,
  primary: Buffer,
  platform: Platform,
  extraTokens?: (platform: Platform) => Promise<string[]>,
): Promise<boolean> {
  if (matchesToken(headers, primary)) return true
  if (!extraTokens) return false
  try {
    const extras = await extraTokens(platform)
    return extras.some((secret) => secret.length > 0 && matchesToken(headers, Buffer.from(secret)))
  } catch {
    return false
  }
}

function json(res: http.ServerResponse, status: number, data: object) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}

async function requestBody(req: http.IncomingMessage, replay: boolean, limit = maxReplayBytes): Promise<Buffer | Readable> {
  if (!replay || Number(req.headers['content-length']) > limit) return req
  const iterator = req.iterator({ destroyOnReturn: false })
  const chunks: Buffer[] = []
  let size = 0
  for (;;) {
    const next = await iterator.next()
    if (next.done) return Buffer.concat(chunks, size)
    const chunk: Buffer = next.value
    if (size + chunk.length > limit) {
      // Yield the bounded prefix and continue the same request under stream backpressure.
      return Readable.from((async function* () {
        try {
          yield* chunks
          chunks.length = 0
          yield chunk
          for await (const tail of iterator) yield tail
        } finally {
          await iterator.return?.()
        }
      })(), { objectMode: false })
    }
    size += chunk.length
    chunks.push(chunk)
  }
}

const maxJsonTapBytes = 512 * 1024
const maxSseLineBytes = 256 * 1024

function intField(obj: Record<string, unknown> | null | undefined, key: string): number {
  const value = obj?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function parseUsageObject(raw: unknown): UsageMetrics | null {
  const usage = asObj(raw)
  if (!usage) return null
  const isAnthropic = 'cache_read_input_tokens' in usage || 'cache_creation_input_tokens' in usage
  if ('input_tokens' in usage || 'output_tokens' in usage) {
    const rawIn = intField(usage, 'input_tokens')
    const out = intField(usage, 'output_tokens')
    const details = asObj(usage.input_tokens_details)
    const cached = isAnthropic ? intField(usage, 'cache_read_input_tokens') : intField(details, 'cached_tokens')
    const cacheCreation = isAnthropic ? intField(usage, 'cache_creation_input_tokens') : 0
    const input = isAnthropic ? rawIn + cached + cacheCreation : rawIn
    const total = intField(usage, 'total_tokens') || (input + out)
    if (input === 0 && out === 0 && total === 0) return null
    return { inputTokens: input, cachedTokens: cached, cacheCreationTokens: cacheCreation, outputTokens: out, totalTokens: total }
  }
  if ('prompt_tokens' in usage || 'completion_tokens' in usage) {
    const input = intField(usage, 'prompt_tokens')
    const out = intField(usage, 'completion_tokens')
    const details = asObj(usage.prompt_tokens_details)
    const cached = intField(details, 'cached_tokens')
    const total = intField(usage, 'total_tokens') || (input + out)
    if (input === 0 && out === 0 && total === 0) return null
    return { inputTokens: input, cachedTokens: cached, cacheCreationTokens: 0, outputTokens: out, totalTokens: total }
  }
  return null
}

function isMisalignmentCode(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const normalized = raw.trim().toLowerCase()
  return normalized === 'misalignment_policy_violation' || normalized === 'misalignmentpolicyviolation'
}

function detectMisalignmentPayload(text: string): boolean {
  if (!/misalignment/i.test(text)) return false
  let parsed: Record<string, unknown> | null = null
  try {
    parsed = asObj(JSON.parse(text))
  } catch {
    return false
  }
  if (!parsed) return false
  for (const errObj of [asObj(asObj(parsed.response)?.error), asObj(parsed.error)]) {
    if (!errObj) continue
    if (isMisalignmentCode(errObj.code) || isMisalignmentCode(errObj.codexErrorInfo) || isMisalignmentCode(errObj.type)) {
      return true
    }
  }
  return false
}

function detectMisalignmentText(text: string): boolean {
  if (!/misalignment/i.test(text)) return false
  if (detectMisalignmentPayload(text)) return true
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload && payload !== '[DONE]' && detectMisalignmentPayload(payload)) return true
  }
  return false
}

function createUsageTap(headers: http.IncomingHttpHeaders, status: number) {
  const contentType = String(headers['content-type'] ?? '').toLowerCase()
  const contentEncoding = String(headers['content-encoding'] ?? '').trim().toLowerCase()
  const isSse = contentType.includes('text/event-stream')
  const isJson = contentType.includes('json')
  const inspectErrorText = status >= 400 && !isSse && !isJson
  const rawCostHeader = headers['x-actual-cost'] ?? headers['x-usage-cost'] ?? headers['x-sub2api-cost']
  const parsedHeaderCost = typeof rawCostHeader === 'string' && rawCostHeader.trim() !== '' ? Number(rawCostHeader) : NaN
  const upstreamCostUsd = Number.isFinite(parsedHeaderCost) && parsedHeaderCost >= 0 ? parsedHeaderCost : null

  let sseRemainder = ''
  let sseTruncatedLine = false
  let jsonChunks: Buffer[] = []
  let jsonSize = 0
  let jsonOverflow = false
  let captured: UsageMetrics | null = null
  let errorFlag: RecentHit['errorFlag']
  let anthropicInput = 0
  let anthropicCached = 0
  let anthropicCacheWrite = 0
  let anthropicOutput = 0

  function consumeJsonEvent(text: string) {
    if (!errorFlag && /misalignment/i.test(text) && detectMisalignmentPayload(text)) {
      errorFlag = 'misalignment'
    }
    if (!text.includes('"usage"')) return
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = asObj(JSON.parse(text))
    } catch {
      return
    }
    if (!parsed) return
    // Anthropic SSE message_start / message_delta merge
    if (parsed.type === 'message_start') {
      const msgUsage = asObj(asObj(parsed.message)?.usage)
      if (msgUsage) {
        anthropicCached = intField(msgUsage, 'cache_read_input_tokens')
        anthropicCacheWrite = intField(msgUsage, 'cache_creation_input_tokens')
        anthropicInput = intField(msgUsage, 'input_tokens') + anthropicCached + anthropicCacheWrite
        anthropicOutput = Math.max(anthropicOutput, intField(msgUsage, 'output_tokens'))
        const total = anthropicInput + anthropicOutput
        if (total > 0) {
          captured = {
            inputTokens: anthropicInput, cachedTokens: anthropicCached,
            cacheCreationTokens: anthropicCacheWrite, outputTokens: anthropicOutput, totalTokens: total,
          }
        }
      }
      return
    }
    if (parsed.type === 'message_delta') {
      const deltaUsage = asObj(parsed.usage)
      if (deltaUsage && 'output_tokens' in deltaUsage) {
        anthropicOutput = intField(deltaUsage, 'output_tokens')
        const total = anthropicInput + anthropicOutput
        if (total > 0) {
          captured = {
            inputTokens: anthropicInput, cachedTokens: anthropicCached,
            cacheCreationTokens: anthropicCacheWrite, outputTokens: anthropicOutput, totalTokens: total,
          }
        }
      }
      return
    }
    const direct = parseUsageObject(parsed.usage) ?? parseUsageObject(asObj(parsed.response)?.usage)
    if (direct) captured = direct
  }

  function feed(chunk: Buffer) {
    if (isSse && (!contentEncoding || contentEncoding === 'identity')) {
      const text = chunk.toString('utf8')
      let start = 0
      for (;;) {
        const nl = text.indexOf('\n', start)
        if (nl === -1) {
          const tail = text.slice(start)
          if (!sseTruncatedLine) {
            if (sseRemainder.length + tail.length <= maxSseLineBytes) sseRemainder += tail
            else { sseRemainder = ''; sseTruncatedLine = true }
          }
          break
        }
        const part = text.slice(start, nl)
        start = nl + 1
        if (sseTruncatedLine) {
          sseTruncatedLine = false
          sseRemainder = ''
          continue
        }
        const line = (sseRemainder + part).trim()
        sseRemainder = ''
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim()
          if (payload && payload !== '[DONE]') consumeJsonEvent(payload)
        }
      }
      return
    }
    if ((isJson || inspectErrorText) && !jsonOverflow) {
      const cap = inspectErrorText ? 64 * 1024 : maxJsonTapBytes
      if (jsonSize + chunk.length > cap) {
        jsonOverflow = true
        jsonChunks = []
        return
      }
      jsonSize += chunk.length
      jsonChunks.push(chunk)
    }
  }

  function finish(): { usage?: UsageMetrics; upstreamCostUsd: number | null; errorFlag?: RecentHit['errorFlag'] } {
    if (isSse && sseRemainder && !sseTruncatedLine) {
      const line = sseRemainder.trim()
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim()
        if (payload && payload !== '[DONE]') consumeJsonEvent(payload)
      }
    } else if ((isJson || inspectErrorText) && !jsonOverflow && jsonChunks.length) {
      let buf = Buffer.concat(jsonChunks, jsonSize)
      try {
        if (contentEncoding === 'gzip') buf = gunzipSync(buf, { maxOutputLength: maxDecompressBytes })
        else if (contentEncoding === 'deflate') buf = inflateSync(buf, { maxOutputLength: maxDecompressBytes })
        else if (contentEncoding === 'br') buf = brotliDecompressSync(buf, { maxOutputLength: maxDecompressBytes })
        else if (contentEncoding === 'zstd') buf = zstdDecompressSync(buf, { maxOutputLength: maxDecompressBytes })
        const text = buf.toString('utf8')
        if (!errorFlag && detectMisalignmentText(text)) errorFlag = 'misalignment'
        if (isJson) {
          const parsed = asObj(JSON.parse(text))
          const usage = parseUsageObject(parsed?.usage) ?? parseUsageObject(asObj(parsed?.response)?.usage)
          if (usage) captured = usage
        }
      } catch {
        // Ignore undecodable non-usage JSON responses
      }
    }
    return { ...(captured ? { usage: captured } : {}), upstreamCostUsd, ...(errorFlag ? { errorFlag } : {}) }
  }

  return { feed, finish }
}

function forward(req: http.IncomingMessage, res: http.ServerResponse, target: URL,
  headers: http.IncomingHttpHeaders, body: Buffer | Readable, timeout: number, retry: boolean,
  failed: (status: number | null) => void, onResponse: (status: number) => void,
  onComplete?: (status: number, usage: UsageMetrics | undefined, upstreamCostUsd: number | null, errorFlag?: RecentHit['errorFlag']) => void,
  extraRetryStatuses?: Set<number>): Promise<boolean> {
  return new Promise((resolve) => {
    if (res.destroyed) return resolve(true)
    const transport = target.protocol === 'https:' ? https : http
    const upstream = transport.request(target, { method: req.method, headers })
    let settled = false
    const abortUpstream = () => upstream.destroy()
    const deadline = setTimeout(() => upstream.destroy(new Error('Upstream timeout')), timeout)
    const close = () => {
      clearTimeout(deadline)
      if (body instanceof Readable) {
        body.removeListener('error', abortUpstream)
        body.unpipe(upstream)
        if (body !== req) body.destroy()
        req.resume()
      }
      res.removeListener('close', abortUpstream)
    }
    const fail = () => {
      if (settled) return
      settled = true
      close()
      if (!res.destroyed) {
        failed(null)
        if (res.headersSent) res.destroy()
      }
      resolve(res.headersSent || res.destroyed)
    }
    upstream.once('error', fail)
    upstream.once('close', fail)
    upstream.setTimeout(timeout, () => upstream.destroy(new Error('Upstream timeout')))
    res.once('close', abortUpstream)
    upstream.once('response', (reply) => {
      clearTimeout(deadline)
      if (res.destroyed) {
        reply.destroy()
        fail()
        return
      }
      const status = reply.statusCode ?? 502
      if (retryStatuses.has(status) || extraRetryStatuses?.has(status)) {
        failed(status)
        if (retry) {
          settled = true
          close()
          reply.destroy()
          upstream.destroy()
          resolve(false)
          return
        }
      }
      onResponse(status)
      const tap = onComplete ? createUsageTap(reply.headers, status) : null
      if (tap) reply.on('data', (chunk: Buffer) => tap.feed(chunk))
      reply.once('error', fail)
      reply.once('end', () => {
        if (tap && onComplete) {
          const result = tap.finish()
          if (result.usage || result.upstreamCostUsd !== null || result.errorFlag) {
            onComplete(status, result.usage, result.upstreamCostUsd, result.errorFlag)
          }
        }
        settled = true
        close()
        resolve(true)
      })
      res.writeHead(status, endToEndHeaders(reply.headers))
      res.flushHeaders()
      reply.pipe(res)
    })
    if (Buffer.isBuffer(body)) upstream.end(body)
    else {
      body.once('error', abortUpstream)
      body.pipe(upstream)
    }
  })
}

export async function startProxy(port: number, options: ProxyOptions) {
  const token = Buffer.from(options.token)
  const now = options.now ?? Date.now
  const cooldown = new Map<string, { until: number; status: number | null }>()
  let listeningPort = port

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const reject = (status: number, error: string) => {
      req.resume()
      if (!res.destroyed) json(res, status, { error })
    }
    const requestTarget = req.url ?? ''
    if (!requestTarget.startsWith('/') || requestTarget.startsWith('//')) return reject(400, '请求路径无效')
    const query = requestTarget.indexOf('?')
    const path = query < 0 ? requestTarget : requestTarget.slice(0, query)
    const search = query < 0 ? '' : requestTarget.slice(query)
    if (path === '/mcp' && options.mcp) return options.mcp(req, res)
    if (req.method === 'GET' && path === '/health') {
      req.resume()
      json(res, 200, { ok: true, port: listeningPort, ...options.health() })
      return
    }
    let destination: ReturnType<typeof route>
    try {
      destination = route(path)
    } catch {
      return reject(400, '工作区路径无效')
    }
    const authPlatform: Platform = destination?.platform ?? 'openai'
    if (!await isAuthorized(req.headers, token, authPlatform, options.extraTokens)) return reject(401, '反代鉴权失败')
    if (!destination) return reject(404, '不支持的代理路径')
    const { platform, workspaceId } = destination
    const { mode, chain, allChannels } = options.upstream(platform, workspaceId)
    if (mode === 'direct') return reject(503, '当前已切为官方直连，请新开会话或切回 API 渠道')
    if (!chain.length) return reject(503, `未配置 ${platform} 激活渠道`)

    const time = now()
    for (const [id, failure] of cooldown) if (failure.until <= time) cooldown.delete(id)
    const started = performance.now()
    const contentType = req.headers['content-type']
    const isExplicitJson = typeof contentType === 'string' && /\bjson\b/i.test(contentType)
    const headerModel = extractHeaderModel(req.headers)
    const shouldInspectModel = req.method === 'POST' && (!contentType || isExplicitJson || !!headerModel)
    const needBuffer = chain.length > 1 || chain.some((item) => item.allowedModels?.length) || shouldInspectModel
    const jsonBodyLimit = options.maxJsonBodyBytes ?? defaultMaxJsonBodyBytes
    const bufferLimit = isExplicitJson || !!headerModel ? jsonBodyLimit : maxReplayBytes
    const rawBody = await requestBody(req, needBuffer, bufferLimit)
    const inspected = inspectBodyJsonModel(rawBody, contentType, req.headers['content-encoding'])
    const requestedModel = inspected.model ?? headerModel
    const resolved = resolveModelRoute(requestedModel, chain, allChannels)
    if ('error' in resolved) {
      if (rawBody instanceof Readable && rawBody !== req) rawBody.destroy()
      return reject(400, resolved.error)
    }
    const { candidates: matched, upstreamModel, pinned } = resolved
    let body: Buffer | Readable = rawBody
    let rewrittenBody = false
    const needsBodyRewrite = req.method === 'POST' && !!(upstreamModel && requestedModel && upstreamModel !== requestedModel)
    if (needsBodyRewrite) {
      if (inspected.raw && inspected.spans?.length) {
        body = replaceJsonModelSpans(inspected.raw, inspected.spans, upstreamModel)
        rewrittenBody = true
      } else if (!inspected.scannedOk && (!Buffer.isBuffer(rawBody) || rawBody.length > 0)) {
        if (rawBody instanceof Readable && rawBody !== req) rawBody.destroy()
        const limitMiB = Math.max(1, Math.round(jsonBodyLimit / (1024 * 1024)))
        return reject(413, `请求体超过反代模型改写上限（${limitMiB} MiB）或无法解析，已拦截 ${requestedModel} 防止透传模型后缀`)
      }
    }
    const healthy = pinned ? matched : matched.filter(({ id }) => !cooldown.has(id))
    const candidates = healthy.length ? healthy : matched
    const attempts = Buffer.isBuffer(body) ? candidates : candidates.slice(0, 1)
    const skipped = !pinned && candidates[0] !== matched[0] ? cooldown.get(matched[0].id) : undefined
    let failover = skipped ? { name: matched[0].name, status: skipped.status } : undefined
    // Endpoint groups are safe to display. URLs may carry credentials or IDs in suffixes and queries.
    const publicPath = /^\/(?:v1(?:beta)?\/)?(?:models|messages\/count_tokens|messages|responses|chat\/completions|embeddings)(?=\/|$)/.exec(destination.path)?.[0]
    const hitPath = publicPath ? publicPath + (publicPath === destination.path ? '' : '/…') : '/…'
    const officialRetryStatuses = new Set([401, 403])
    const incomingBearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const hasNativeClientAuth = typeof incomingBearer === 'string' && incomingBearer.length > 0 && !matchesToken(req.headers, token)
    for (const [index, channel] of attempts.entries()) {
      let resolvedBaseUrl = channel.baseUrl
      let resolvedApiKey = channel.apiKey
      let extraHeaders: Record<string, string> | undefined
      let stripVersionPrefix = false
      let passthroughOfficialAuth = false
      if (channel.official) {
        const official = await options.officialUpstream?.(platform)
        if (!official && !(platform === 'openai' && hasNativeClientAuth)) {
          if (!pinned) cooldown.set(channel.id, { until: now() + 30_000, status: 401 })
          failover ??= { name: channel.name, status: 401 }
          if (index < attempts.length - 1) continue
          return reject(503, platform === 'openai'
            ? '官方直连未检测到可用登录凭证，请单选「官方直连」以由 Codex 自动刷新登录'
            : '该平台官方账号登录仅支持单选「官方直连」，多选混排请使用 API Key 渠道')
        }
        if (official) {
          resolvedBaseUrl = official.baseUrl
          resolvedApiKey = official.apiKey
          extraHeaders = official.extraHeaders
          stripVersionPrefix = !!official.stripVersionPrefix
        } else {
          const isApiKey = incomingBearer!.startsWith('sk-')
          resolvedBaseUrl = isApiKey ? 'https://api.openai.com/v1' : 'https://chatgpt.com/backend-api/codex'
          stripVersionPrefix = !isApiKey
        }
        if (platform === 'openai' && hasNativeClientAuth) {
          passthroughOfficialAuth = true
          resolvedApiKey = incomingBearer!
        }
      }
      const target = upstreamUrl(resolvedBaseUrl, destination.path, search, stripVersionPrefix)
      const headers = endToEndHeaders(req.headers)
      delete headers.host
      if (!passthroughOfficialAuth) {
        delete headers.authorization
        delete headers['x-api-key']
      }
      if (rewrittenBody) delete headers['content-encoding']
      if (Buffer.isBuffer(body)) headers['content-length'] = String(body.length)
      if (passthroughOfficialAuth) {
        if (extraHeaders) {
          for (const [k, v] of Object.entries(extraHeaders)) {
            if (headers[k.toLowerCase()] === undefined) headers[k.toLowerCase()] = v
          }
        }
      } else {
        Object.assign(headers, credentials(platform, resolvedApiKey, req.headers), extraHeaders)
      }
      sanitizeOutgoingHeaders(headers, requestedModel, upstreamModel)
      const hitId = randomUUID()
      const hitAt = now()
      const report = (status: number | null, usage?: UsageMetrics, upstreamCostUsd?: number | null, errorFlag?: RecentHit['errorFlag']) => options.onHit?.({
        id: hitId, platform, workspaceId: workspaceId ?? null,
        channelId: channel.id, channelName: channel.name,
        ...(upstreamModel ?? requestedModel ? { model: upstreamModel ?? requestedModel } : {}),
        ...(pinned && requestedModel && upstreamModel && requestedModel !== upstreamModel ? { requestedModel } : {}),
        path: hitPath, status,
        latencyMs: Math.round(performance.now() - started), at: hitAt,
        ...(errorFlag ? { errorFlag } : {}),
        ...(usage ? { usage } : {}),
        ...(failover ? { failoverFrom: failover.name, failoverStatus: failover.status } : {}),
      }, upstreamCostUsd)
      let failureStatus: number | null = null
      let received = false
      const succeeded = await forward(req, res, target, headers, body, options.attemptTimeoutMs ?? 600_000,
        index < attempts.length - 1, (status) => {
          if (!pinned) cooldown.set(channel.id, { until: now() + 30_000, status })
          failureStatus = status
        }, (status) => { received = true; report(status) },
        (status, usage, upstreamCostUsd, errorFlag) => { report(status, usage, upstreamCostUsd, errorFlag) },
        channel.official && !pinned ? officialRetryStatuses : undefined)
      if (!received && (succeeded || index === attempts.length - 1)) report(null)
      if (succeeded) return
      failover ??= { name: channel.name, status: failureStatus }
    }
    reject(502, '上游连接中断或超时')
  }

  const server = http.createServer((req, res) => {
    req.on('error', () => res.destroy())
    void handle(req, res).catch(() => {
      req.resume()
      if (res.destroyed || res.writableEnded) return
      if (res.headersSent) res.destroy()
      else json(res, 502, { error: '无法连接上游' })
    })
  })

  // Transparently tunnel native WebSockets for bare Official models (zero 426 downgrade);
  // return 426 for stacked relays or suffixed models so they cleanly use HTTP/SSE.
  server.on('upgrade', (req, clientSocket, head) => {
    const rejectUpgrade = (statusLine: string, error: string) => {
      const body = JSON.stringify({ error })
      if (!clientSocket.destroyed) {
        clientSocket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
      }
    }
    void (async () => {
      const requestTarget = req.url ?? ''
      if (!requestTarget.startsWith('/') || requestTarget.startsWith('//')) return rejectUpgrade('400 Bad Request', '请求路径无效')
      const query = requestTarget.indexOf('?')
      const path = query < 0 ? requestTarget : requestTarget.slice(0, query)
      const search = query < 0 ? '' : requestTarget.slice(query)
      let destination: ReturnType<typeof route>
      try {
        destination = route(path)
      } catch {
        return rejectUpgrade('400 Bad Request', '工作区路径无效')
      }
      const platform: Platform = destination?.platform ?? 'openai'
      if (!await isAuthorized(req.headers, token, platform, options.extraTokens)) {
        return rejectUpgrade('401 Unauthorized', '反代鉴权失败')
      }
      if (!destination) return rejectUpgrade('426 Upgrade Required', '请使用 HTTP/SSE')
      const { workspaceId } = destination
      const { mode, chain, allChannels } = options.upstream(platform, workspaceId)
      if (mode !== 'proxy' || !chain.length) return rejectUpgrade('426 Upgrade Required', '请使用 HTTP/SSE')
      const headerModel = extractHeaderModel(req.headers)
      const resolved = resolveModelRoute(headerModel, chain, allChannels)
      if ('error' in resolved) return rejectUpgrade('426 Upgrade Required', '请使用 HTTP/SSE')
      const channel = resolved.candidates[0]
      const bareOfficial = !!channel?.official && (!headerModel || !resolved.upstreamModel || resolved.upstreamModel === headerModel)
      if (!bareOfficial) return rejectUpgrade('426 Upgrade Required', '请使用 HTTP/SSE')

      const incomingBearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1]
      const hasNativeClientAuth = typeof incomingBearer === 'string' && incomingBearer.length > 0 && !matchesToken(req.headers, token)
      const official = await options.officialUpstream?.(platform)
      if (!official && !(platform === 'openai' && hasNativeClientAuth)) {
        return rejectUpgrade('426 Upgrade Required', '请使用 HTTP/SSE')
      }
      let resolvedBaseUrl: string
      let stripVersionPrefix = false
      if (official) {
        resolvedBaseUrl = official.baseUrl
        stripVersionPrefix = !!official.stripVersionPrefix
      } else {
        const isApiKey = incomingBearer!.startsWith('sk-')
        resolvedBaseUrl = isApiKey ? 'https://api.openai.com/v1' : 'https://chatgpt.com/backend-api/codex'
        stripVersionPrefix = !isApiKey
      }
      const target = upstreamUrl(resolvedBaseUrl, destination.path, search, stripVersionPrefix)
      const headers: http.IncomingHttpHeaders = { ...req.headers }
      delete headers['proxy-connection']
      delete headers['proxy-authorization']
      headers.host = target.host
      if (platform === 'openai' && hasNativeClientAuth) {
        if (official?.extraHeaders) {
          for (const [k, v] of Object.entries(official.extraHeaders)) {
            if (headers[k.toLowerCase()] === undefined) headers[k.toLowerCase()] = v
          }
        }
      } else if (official) {
        delete headers.authorization
        delete headers['x-api-key']
        Object.assign(headers, credentials(platform, official.apiKey, req.headers), official.extraHeaders)
      }
      sanitizeOutgoingHeaders(headers)

      const started = performance.now()
      const hitAt = now()
      const hitId = randomUUID()
      const publicPath = /^\/(?:v1(?:beta)?\/)?(?:models|messages\/count_tokens|messages|responses|chat\/completions|embeddings)(?=\/|$)/.exec(destination.path)?.[0]
      const hitPath = publicPath ? publicPath + (publicPath === destination.path ? '' : '/…') : '/…'
      const transport = target.protocol === 'https:' ? https : http
      const upstreamReq = transport.request(target, { method: req.method ?? 'GET', headers })
      let settled = false
      const handshakeTimer = setTimeout(() => upstreamReq.destroy(new Error('WebSocket handshake timeout')), 15_000)
      const cleanupClient = () => {
        clearTimeout(handshakeTimer)
        if (!settled) upstreamReq.destroy()
      }
      clientSocket.once('error', cleanupClient)
      clientSocket.once('close', cleanupClient)

      upstreamReq.once('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
        clearTimeout(handshakeTimer)
        settled = true
        if (clientSocket.destroyed) {
          upstreamSocket.destroy()
          return
        }
        options.onHit?.({
          id: hitId, platform, workspaceId: workspaceId ?? null,
          channelId: channel.id, channelName: channel.name,
          ...(resolved.upstreamModel ?? headerModel ? { model: resolved.upstreamModel ?? headerModel } : {}),
          path: hitPath, status: upstreamRes.statusCode ?? 101,
          latencyMs: Math.round(performance.now() - started), at: hitAt,
        })
        let responseHead = `HTTP/1.1 ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage ?? 'Switching Protocols'}\r\n`
        for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
          responseHead += `${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}\r\n`
        }
        responseHead += '\r\n'
        clientSocket.write(responseHead)
        if (upstreamHead.length) clientSocket.write(upstreamHead)
        if (head.length) upstreamSocket.write(head)
        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
        const teardown = () => {
          if (!upstreamSocket.destroyed) upstreamSocket.destroy()
          if (!clientSocket.destroyed) clientSocket.destroy()
        }
        upstreamSocket.once('end', teardown)
        upstreamSocket.once('error', teardown)
        upstreamSocket.once('close', teardown)
        clientSocket.once('end', teardown)
        clientSocket.once('error', teardown)
        clientSocket.once('close', teardown)
      })
      upstreamReq.once('response', (upstreamRes) => {
        clearTimeout(handshakeTimer)
        settled = true
        const status = upstreamRes.statusCode ?? 502
        options.onHit?.({
          id: hitId, platform, workspaceId: workspaceId ?? null,
          channelId: channel.id, channelName: channel.name,
          ...(resolved.upstreamModel ?? headerModel ? { model: resolved.upstreamModel ?? headerModel } : {}),
          path: hitPath, status,
          latencyMs: Math.round(performance.now() - started), at: hitAt,
        })
        if (clientSocket.destroyed) {
          upstreamRes.resume()
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        upstreamRes.on('data', (chunk: Buffer) => {
          if (total < 64 * 1024) {
            chunks.push(chunk)
            total += chunk.length
          }
        })
        upstreamRes.once('end', () => {
          if (clientSocket.destroyed) return
          const bodyBuf = Buffer.concat(chunks, Math.min(total, 64 * 1024))
          let responseHead = `HTTP/1.1 ${status} ${upstreamRes.statusMessage ?? ''}\r\n`
          for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
            const name = upstreamRes.rawHeaders[i]
            const lower = name.toLowerCase()
            if (lower === 'connection' || lower === 'transfer-encoding' || lower === 'content-length') continue
            responseHead += `${name}: ${upstreamRes.rawHeaders[i + 1]}\r\n`
          }
          responseHead += `Content-Length: ${bodyBuf.length}\r\nConnection: close\r\n\r\n`
          clientSocket.write(responseHead)
          clientSocket.end(bodyBuf)
        })
      })
      upstreamReq.once('error', () => {
        clearTimeout(handshakeTimer)
        if (settled) return
        settled = true
        rejectUpgrade('502 Bad Gateway', '无法连接上游 WebSocket')
      })
      upstreamReq.end()
    })().catch(() => { if (!clientSocket.destroyed) clientSocket.destroy() })
  })

  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      listeningPort = (server.address() as { port: number }).port
      server.removeListener('error', reject)
      resolve()
    })
  })
  return {
    port: listeningPort,
    async close() {
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => {
          for (const socket of sockets) socket.destroy()
        }, 1200)
        server.close((error) => {
          clearTimeout(deadline)
          if (error) reject(error)
          else resolve()
        })
        server.closeIdleConnections()
      })
    },
  }
}

export async function probe(channel: Upstream, platform: Platform, signal: AbortSignal): Promise<CheckResult> {
  const started = performance.now()
  const timeout = AbortSignal.timeout(8000)
  const elapsed = () => Math.round(performance.now() - started)
  try {
    const response = await fetch(upstreamUrl(channel.baseUrl, '/v1/models', ''), {
      headers: {
        ...credentials(platform, channel.apiKey, {}),
        ...(platform === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
      },
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeout]),
    })
    void response.body?.cancel().catch(() => {})
    return {
      ok: response.ok,
      status: response.status,
      latencyMs: elapsed(),
      message: response.ok ? '连通' : `HTTP ${response.status}`,
    }
  } catch {
    return {
      ok: false,
      status: null,
      latencyMs: elapsed(),
      message: timeout.aborted ? '测速超时' : signal.aborted ? '测速已取消' : '连接失败',
    }
  }
}

/** Codex model descriptors published by a relay; empty when it only offers the plain OpenAI list. */
export async function codexModels(channel: Upstream, signal: AbortSignal): Promise<unknown[]> {
  const response = await fetch(upstreamUrl(channel.baseUrl, '/v1/models', '?client_version=0.180.0'), {
    headers: credentials('openai', channel.apiKey, {}),
    redirect: 'manual',
    signal,
  })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    return []
  }
  const { models } = await response.json() as { models?: unknown }
  return Array.isArray(models) ? models : []
}
