import type { MetricSample, PrecisionKind } from './meter-types.ts'
import type { LedgerEntry } from './protocol.ts'

const MAX_REASONABLE_DURATION_MS = 300_000
const MAX_REASONABLE_TOK_PER_SEC = 1_200
const AGY_FAST_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'update_steps'])

function parseTimestamp(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw !== 'string' || !raw) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

function int(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function basename(pathStr: unknown): string | undefined {
  if (typeof pathStr !== 'string' || !pathStr.trim()) return undefined
  const parts = pathStr.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || undefined
}

function computeCacheRate(cached: number, inputTotal: number): number | null {
  if (inputTotal <= 0) return null
  return Math.min(1, Math.max(0, cached / inputTotal))
}

function computeSpeed(
  outputTokens: number,
  durationMs: number | null,
  precision: PrecisionKind,
): { durationMs: number | null; tokPerSec: number | null } {
  if (durationMs === null || !Number.isFinite(durationMs)) return { durationMs: null, tokPerSec: null }
  const minMs = precision === 's' ? 1_000 : 200
  if (durationMs < minMs || durationMs > MAX_REASONABLE_DURATION_MS) return { durationMs: null, tokPerSec: null }
  if (outputTokens <= 0) return { durationMs, tokPerSec: null }
  const rate = outputTokens / (durationMs / 1000)
  if (!Number.isFinite(rate) || rate <= 0 || rate > MAX_REASONABLE_TOK_PER_SEC) return { durationMs: null, tokPerSec: null }
  return { durationMs: Math.round(durationMs), tokPerSec: Number(rate.toFixed(2)) }
}

function safeJson(line: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed[0] !== '{') return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Codex rollout JSONL (`input_tokens` already includes `cached_input_tokens`). */
export function parseCodexJsonl(content: string, fallbackSessionId: string): MetricSample[] {
  const lines = content.split(/\r?\n/)
  let sessionId = fallbackSessionId
  let workspace: string | undefined
  let currentModel = 'unknown'
  let reqStartTs: number | null = null
  let firstItemTs: number | null = null
  let sawUsageRecord = false
  const out: MetricSample[] = []
  const fallbackEvents: MetricSample[] = []
  const seenIds = new Set<string>()

  for (let i = 0; i < lines.length; i++) {
    const obj = safeJson(lines[i])
    if (!obj) continue
    const type = obj.type
    const ts = parseTimestamp(obj.timestamp)
    const payload = (obj.payload && typeof obj.payload === 'object' ? obj.payload : {}) as Record<string, unknown>
    const payloadType = payload.type

    if (type === 'session_meta') {
      if (typeof payload.id === 'string' && payload.id) sessionId = payload.id
      if (payload.cwd) workspace = basename(payload.cwd) ?? workspace
      continue
    }
    if (type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model) currentModel = payload.model
      if (payload.cwd) workspace = basename(payload.cwd) ?? workspace
      continue
    }
    if (
      payloadType === 'task_started' || payloadType === 'user_message' ||
      payloadType === 'custom_tool_call_output' || payloadType === 'function_call_output'
    ) {
      if (ts !== null) { reqStartTs = ts; firstItemTs = null }
      continue
    }
    if (type === 'response_item' && payloadType === 'message' && payload.role === 'user') {
      if (ts !== null && reqStartTs === null) { reqStartTs = ts; firstItemTs = null }
      continue
    }
    if (
      type === 'response_item' &&
      (payloadType === 'reasoning' || (payloadType === 'message' && payload.role === 'assistant'))
    ) {
      if (ts !== null && reqStartTs !== null && firstItemTs === null) firstItemTs = ts
      continue
    }
    if (type === 'token_usage_record') {
      sawUsageRecord = true
      const usage = (payload.usage && typeof payload.usage === 'object' ? payload.usage : null) as Record<string, unknown> | null
      if (!usage || ts === null) { reqStartTs = null; firstItemTs = null; continue }
      const inputTokens = int(usage.input_tokens)
      const cachedTokens = int(usage.cached_input_tokens)
      const cacheCreationTokens = int(usage.cache_write_input_tokens)
      const outputTokens = int(usage.output_tokens)
      const reasoningTokens = int(usage.reasoning_output_tokens)
      if (inputTokens + outputTokens <= 0) { reqStartTs = null; firstItemTs = null; continue }
      const model = typeof payload.model === 'string' && payload.model ? payload.model : currentModel
      const stepKey = typeof payload.response_id === 'string' && payload.response_id ? payload.response_id : `r${i}`
      const id = `codex:${sessionId}:${stepKey}`
      if (!seenIds.has(id)) {
        seenIds.add(id)
        const speed = computeSpeed(outputTokens, reqStartTs !== null && ts > reqStartTs ? ts - reqStartTs : null, 'ms')
        let decodeTokPerSec: number | null = null
        if (firstItemTs !== null && outputTokens >= 30) {
          const decMs = ts - firstItemTs
          if (decMs >= 250 && decMs <= MAX_REASONABLE_DURATION_MS) {
            const dr = outputTokens / (decMs / 1000)
            if (Number.isFinite(dr) && dr > 0 && dr <= MAX_REASONABLE_TOK_PER_SEC) decodeTokPerSec = Number(dr.toFixed(2))
          }
        }
        out.push({
          id, agent: 'codex', sessionId, workspace, model, at: ts,
          durationMs: speed.durationMs, inputTokens, cachedTokens, cacheCreationTokens,
          outputTokens, reasoningTokens, cacheHitRate: computeCacheRate(cachedTokens, inputTokens),
          tokPerSec: speed.tokPerSec, decodeTokPerSec, precision: 'ms',
        })
      }
      reqStartTs = null; firstItemTs = null
      continue
    }
    if (payloadType === 'token_count' && !sawUsageRecord && ts !== null) {
      const info = (payload.info && typeof payload.info === 'object' ? payload.info : null) as Record<string, unknown> | null
      const last = (info?.last_token_usage && typeof info.last_token_usage === 'object'
        ? info.last_token_usage : null) as Record<string, unknown> | null
      if (!last) continue
      const inputTokens = int(last.input_tokens)
      const cachedTokens = int(last.cached_input_tokens)
      const cacheCreationTokens = int(last.cache_write_input_tokens)
      const outputTokens = int(last.output_tokens)
      const reasoningTokens = int(last.reasoning_output_tokens)
      if (inputTokens + outputTokens <= 0) continue
      const stepKey = typeof obj.ordinal === 'number' ? `o${obj.ordinal}` : `t${ts}-${inputTokens}-${outputTokens}`
      const id = `codex:${sessionId}:${stepKey}`
      if (seenIds.has(id)) continue
      seenIds.add(id)
      const speed = computeSpeed(outputTokens, reqStartTs !== null && ts > reqStartTs ? ts - reqStartTs : null, 'ms')
      fallbackEvents.push({
        id, agent: 'codex', sessionId, workspace, model: currentModel, at: ts,
        durationMs: speed.durationMs, inputTokens, cachedTokens, cacheCreationTokens,
        outputTokens, reasoningTokens, cacheHitRate: computeCacheRate(cachedTokens, inputTokens),
        tokPerSec: speed.tokPerSec, decodeTokPerSec: null, precision: 'ms',
      })
      reqStartTs = null; firstItemTs = null
    }
  }
  return sawUsageRecord ? out : fallbackEvents
}

/** Claude Code JSONL (`input_tokens` excludes cache_read & cache_creation; deduplicate by `message.id`). */
export function parseClaudeJsonl(content: string, sessionId: string, fallbackWorkspace?: string): MetricSample[] {
  const lines = content.split(/\r?\n/)
  type Group = {
    startTs: number | null; lastTs: number; model: string; workspace?: string
    input: number; cached: number; cacheCreation: number; output: number; reasoning: number
  }
  const groups = new Map<string, Group>()
  const order: string[] = []
  let lastUserTs: number | null = null
  let workspace = fallbackWorkspace

  for (let i = 0; i < lines.length; i++) {
    const obj = safeJson(lines[i])
    if (!obj) continue
    const type = obj.type
    const ts = parseTimestamp(obj.timestamp)
    if (obj.cwd) workspace = basename(obj.cwd) ?? workspace
    if (type === 'user' && ts !== null) { lastUserTs = ts; continue }
    if (type === 'assistant' && ts !== null) {
      const msg = (obj.message && typeof obj.message === 'object' ? obj.message : null) as Record<string, unknown> | null
      const usage = (msg?.usage && typeof msg.usage === 'object' ? msg.usage : null) as Record<string, unknown> | null
      if (!msg || !usage) continue
      const model = typeof msg.model === 'string' && msg.model ? msg.model : 'unknown'
      if (model === '<synthetic>') continue
      const mid = typeof msg.id === 'string' && msg.id ? msg.id : `m${i}`
      const rawIn = int(usage.input_tokens)
      const cached = int(usage.cache_read_input_tokens)
      const cacheCreation = int(usage.cache_creation_input_tokens)
      const output = int(usage.output_tokens)
      const outDetails = (usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
        ? usage.output_tokens_details : null) as Record<string, unknown> | null
      const reasoning = int(outDetails?.thinking_tokens)
      if (rawIn + cached + cacheCreation + output <= 0) continue

      let g = groups.get(mid)
      if (!g) {
        g = { startTs: lastUserTs, lastTs: ts, model, workspace, input: rawIn, cached, cacheCreation, output, reasoning }
        groups.set(mid, g)
        order.push(mid)
      } else {
        if (ts > g.lastTs) g.lastTs = ts
        if (output >= g.output) {
          g.output = output; g.input = rawIn; g.cached = cached; g.cacheCreation = cacheCreation
          g.reasoning = Math.max(g.reasoning, reasoning); g.model = model
        }
      }
    }
  }
  return order.map((mid) => {
    const g = groups.get(mid)!
    const inputTokens = g.input + g.cached + g.cacheCreation
    const speed = computeSpeed(g.output, g.startTs !== null && g.lastTs > g.startTs ? g.lastTs - g.startTs : null, 'ms')
    return {
      id: `claude:${sessionId}:${mid}`, agent: 'claude' as const, sessionId, workspace: g.workspace,
      model: g.model, at: g.lastTs, durationMs: speed.durationMs,
      inputTokens, cachedTokens: g.cached, cacheCreationTokens: g.cacheCreation,
      outputTokens: g.output, reasoningTokens: g.reasoning,
      cacheHitRate: computeCacheRate(g.cached, inputTokens),
      tokPerSec: speed.tokPerSec, decodeTokPerSec: null, precision: 'ms' as const,
    }
  })
}

/** Antigravity transcript.jsonl (measures to last contiguous GENERIC; excludes slow external tools from tok/s). */
export function parseAntigravityTranscript(content: string, sessionId: string, workspace?: string): MetricSample[] {
  const rows: Record<string, unknown>[] = []
  for (const line of content.split(/\r?\n/)) {
    const obj = safeJson(line)
    if (obj) rows.push(obj)
  }
  const out: MetricSample[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (row.type !== 'PLANNER_RESPONSE') continue
    const ts = parseTimestamp(row.created_at)
    if (ts === null) continue
    const rawIn = int(row.input_tokens)
    const cached = int(row.cache_read_tokens)
    const output = int(row.output_tokens)
    const inputTokens = rawIn + cached
    if (inputTokens + output <= 0) continue

    const stepIndex = typeof row.step_index === 'number' ? row.step_index : i
    const model = typeof row.model === 'string' && row.model ? row.model : 'antigravity'
    const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : []
    const onlyFastTools = toolCalls.length > 0 && toolCalls.every((tc) => {
      if (!tc || typeof tc !== 'object') return false
      const name = (tc as Record<string, unknown>).name
      return typeof name === 'string' && AGY_FAST_TOOLS.has(name)
    })

    let rawDur: number | null = null
    if (onlyFastTools) {
      let j = i + 1
      let lastGenericTs: number | null = null
      while (j < rows.length && rows[j].type === 'GENERIC') {
        const gt = parseTimestamp(rows[j].created_at)
        if (gt !== null) lastGenericTs = gt
        j += 1
      }
      if (lastGenericTs !== null && lastGenericTs > ts) rawDur = lastGenericTs - ts
    }
    const speed = computeSpeed(output, rawDur, 's')
    out.push({
      id: `antigravity:${sessionId}:${stepIndex}`, agent: 'antigravity', sessionId, workspace, model, at: ts,
      durationMs: speed.durationMs, inputTokens, cachedTokens: cached, cacheCreationTokens: 0,
      outputTokens: output, reasoningTokens: 0, cacheHitRate: computeCacheRate(cached, inputTokens),
      tokPerSec: speed.tokPerSec, decodeTokPerSec: null, precision: 's',
    })
  }
  return out
}

/** Converts channel-switcher's own HTTP usage ledger entries into normalized MetricSamples. */
export function ledgerEntriesToSamples(entries: readonly LedgerEntry[]): MetricSample[] {
  const out: MetricSample[] = []
  for (const e of entries) {
    if (e.status !== 200) continue
    const inputTokens = int(e.inputTokens)
    const cachedTokens = int(e.cachedTokens)
    const cacheCreationTokens = int(e.cacheCreationTokens)
    const outputTokens = int(e.outputTokens)
    if ((e.totalTokens ?? 0) <= 0 && inputTokens + outputTokens <= 0) continue
    const speed = computeSpeed(outputTokens, e.latencyMs > 0 ? e.latencyMs : null, 'ms')
    out.push({
      id: `proxy:ledger:${e.id}`, agent: 'proxy',
      sessionId: e.channelId || 'proxy',
      workspace: e.channelName || undefined,
      model: e.model || e.platform,
      at: e.at, durationMs: speed.durationMs,
      inputTokens, cachedTokens, cacheCreationTokens,
      outputTokens, reasoningTokens: 0,
      cacheHitRate: computeCacheRate(cachedTokens, inputTokens),
      tokPerSec: speed.tokPerSec, decodeTokPerSec: null, precision: 'ms',
    })
  }
  return out
}
