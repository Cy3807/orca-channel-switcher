export type AgentKind = 'codex' | 'claude' | 'antigravity' | 'proxy'
export type RangeKey = 'session' | 'today' | '7d' | '30d' | 'all'
export type PrecisionKind = 'ms' | 's'

export type MetricSample = {
  id: string
  agent: AgentKind
  sessionId: string
  workspace?: string
  model: string
  at: number
  durationMs: number | null
  /** Total prompt tokens, always including cachedTokens and cacheCreationTokens */
  inputTokens: number
  cachedTokens: number
  cacheCreationTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheHitRate: number | null
  tokPerSec: number | null
  decodeTokPerSec: number | null
  precision: PrecisionKind
}

export type DailyRollup = {
  day: string
  agent: AgentKind
  model: string
  samples: number
  timedSamples: number
  inputTokens: number
  cachedTokens: number
  cacheCreationTokens: number
  outputTokens: number
  timedOutputTokens: number
  durationMs: number
}

export type SourceStatus = {
  agent: AgentKind
  files: number
  available: boolean
}

export type SessionSummary = {
  key: string
  agent: AgentKind
  sessionId: string
  model: string
  workspace?: string
  firstAt: number
  lastAt: number
  steps: number
  timedSteps: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  timedOutputTokens: number
  durationMs: number
  cacheHitRate: number | null
  avgTokPerSec: number | null
  lastTokPerSec: number | null
  lastCacheHitRate: number | null
  lastOutputTokens: number
  lastDurationMs: number | null
  lastPrecision: PrecisionKind
}

export type MeterSnapshot = {
  samples: MetricSample[]
  daily: DailyRollup[]
  sessions: SessionSummary[]
  activeSessionKey: string | null
  sources: SourceStatus[]
  lastScanAt: number | null
  scanning: boolean
  error: string | null
}

export type AggregatedStats = {
  samples: number
  timedSamples: number
  inputTokens: number
  cachedTokens: number
  cacheCreationTokens: number
  outputTokens: number
  cacheHitRate: number | null
  avgTokPerSec: number | null
  p50TokPerSec: number | null
  peakTokPerSec: number | null
}

export type ModelBreakdown = AggregatedStats & {
  key: string
  agent: AgentKind
  model: string
  lastAt: number
}

export const agentLabels: Record<AgentKind, string> = {
  codex: 'Codex',
  claude: 'Claude',
  antigravity: 'Agy',
  proxy: 'Proxy',
}

export function localDayKey(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function startOfRange(range: RangeKey, now = Date.now()): number {
  if (range === 'all' || range === 'session') return 0
  if (range === 'today') {
    const d = new Date(now)
    d.setHours(0, 0, 0, 0)
    return d.getTime()
  }
  const days = range === '7d' ? 7 : 30
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime() - (days - 1) * 86_400_000
}

export function computePercentile(sortedValues: number[], p: number): number | null {
  if (!sortedValues.length) return null
  if (sortedValues.length === 1) return sortedValues[0]
  const idx = (sortedValues.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  if (lo === hi) return sortedValues[lo]
  return sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (idx - lo)
}

export function aggregateSamples(samples: readonly MetricSample[]): AggregatedStats {
  let inputTokens = 0
  let cachedTokens = 0
  let cacheCreationTokens = 0
  let outputTokens = 0
  let timedOutputTokens = 0
  let durationMs = 0
  let timedSamples = 0
  const rates: number[] = []

  for (const s of samples) {
    inputTokens += s.inputTokens
    cachedTokens += s.cachedTokens
    cacheCreationTokens += s.cacheCreationTokens
    outputTokens += s.outputTokens
    if (s.tokPerSec !== null && s.durationMs !== null && s.durationMs > 0) {
      timedSamples += 1
      timedOutputTokens += s.outputTokens
      durationMs += s.durationMs
      rates.push(s.tokPerSec)
    }
  }

  rates.sort((a, b) => a - b)
  return {
    samples: samples.length,
    timedSamples,
    inputTokens,
    cachedTokens,
    cacheCreationTokens,
    outputTokens,
    cacheHitRate: inputTokens > 0 ? Math.min(1, Math.max(0, cachedTokens / inputTokens)) : null,
    avgTokPerSec: durationMs > 0 ? timedOutputTokens / (durationMs / 1000) : null,
    p50TokPerSec: computePercentile(rates, 0.5),
    peakTokPerSec: rates.length ? rates[rates.length - 1] : null,
  }
}

export function buildModelBreakdown(samples: readonly MetricSample[]): ModelBreakdown[] {
  const groups = new Map<string, MetricSample[]>()
  for (const s of samples) {
    const key = `${s.agent}::${s.model}`
    const arr = groups.get(key)
    if (arr) arr.push(s)
    else groups.set(key, [s])
  }
  const rows: ModelBreakdown[] = []
  for (const [key, list] of groups) {
    const stats = aggregateSamples(list)
    let lastAt = 0
    for (const s of list) if (s.at > lastAt) lastAt = s.at
    rows.push({ key, agent: list[0].agent, model: list[0].model, lastAt, ...stats })
  }
  return rows.sort((a, b) => b.outputTokens - a.outputTokens || b.lastAt - a.lastAt)
}

export function buildDailyRollups(samples: readonly MetricSample[], maxDays = 180): DailyRollup[] {
  const map = new Map<string, DailyRollup>()
  for (const s of samples) {
    const day = localDayKey(s.at)
    const key = `${day}::${s.agent}::${s.model}`
    let row = map.get(key)
    if (!row) {
      row = {
        day, agent: s.agent, model: s.model,
        samples: 0, timedSamples: 0,
        inputTokens: 0, cachedTokens: 0, cacheCreationTokens: 0,
        outputTokens: 0, timedOutputTokens: 0, durationMs: 0,
      }
      map.set(key, row)
    }
    row.samples += 1
    row.inputTokens += s.inputTokens
    row.cachedTokens += s.cachedTokens
    row.cacheCreationTokens += s.cacheCreationTokens
    row.outputTokens += s.outputTokens
    if (s.tokPerSec !== null && s.durationMs !== null && s.durationMs > 0) {
      row.timedSamples += 1
      row.timedOutputTokens += s.outputTokens
      row.durationMs += s.durationMs
    }
  }
  const cutoff = localDayKey(Date.now() - (maxDays - 1) * 86_400_000)
  return [...map.values()]
    .filter((r) => r.day >= cutoff)
    .sort((a, b) => b.day.localeCompare(a.day) || b.outputTokens - a.outputTokens)
}

export function buildSessionSummaries(samples: readonly MetricSample[], maxSessions = 20): SessionSummary[] {
  const map = new Map<string, SessionSummary & { lastTimedAt: number }>()
  for (const s of samples) {
    if (s.agent === 'proxy') continue
    const key = `${s.agent}:${s.sessionId}`
    let cur = map.get(key)
    if (!cur) {
      cur = {
        key, agent: s.agent, sessionId: s.sessionId, model: s.model, workspace: s.workspace,
        firstAt: s.at, lastAt: s.at, steps: 0, timedSteps: 0,
        inputTokens: 0, cachedTokens: 0, outputTokens: 0, timedOutputTokens: 0, durationMs: 0,
        cacheHitRate: null, avgTokPerSec: null,
        lastTokPerSec: null, lastCacheHitRate: null, lastOutputTokens: 0, lastDurationMs: null,
        lastPrecision: s.precision, lastTimedAt: -1,
      }
      map.set(key, cur)
    }
    cur.steps += 1
    cur.inputTokens += s.inputTokens
    cur.cachedTokens += s.cachedTokens
    cur.outputTokens += s.outputTokens
    if (s.at < cur.firstAt) cur.firstAt = s.at
    if (s.at >= cur.lastAt) {
      cur.lastAt = s.at
      cur.model = s.model
      if (s.workspace) cur.workspace = s.workspace
      cur.lastCacheHitRate = s.cacheHitRate
      cur.lastOutputTokens = s.outputTokens
      cur.lastPrecision = s.precision
    }
    if (s.tokPerSec !== null && s.durationMs !== null && s.durationMs > 0) {
      cur.timedSteps += 1
      cur.timedOutputTokens += s.outputTokens
      cur.durationMs += s.durationMs
      if (s.at >= cur.lastTimedAt) {
        cur.lastTimedAt = s.at
        cur.lastTokPerSec = s.tokPerSec
        cur.lastDurationMs = s.durationMs
        cur.lastPrecision = s.precision
      }
    }
  }
  return [...map.values()]
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, maxSessions)
    .map(({ lastTimedAt: _drop, ...rest }) => ({
      ...rest,
      cacheHitRate: rest.inputTokens > 0 ? Math.min(1, rest.cachedTokens / rest.inputTokens) : null,
      avgTokPerSec: rest.durationMs > 0 ? Number((rest.timedOutputTokens / (rest.durationMs / 1000)).toFixed(2)) : null,
    }))
}

export function formatTokPerSec(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return value >= 100 ? `${Math.round(value)}` : value.toFixed(1)
}

export function formatRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(1)}%`
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(Math.round(value))
}

export function formatMeterStatus(
  session: SessionSummary | null,
  fallbackSample: MetricSample | null = null,
): { text: string; tooltip: string } {
  if (session) {
    const speedVal = session.lastTokPerSec ?? session.avgTokPerSec
    const speed = speedVal !== null
      ? `${session.lastPrecision === 's' ? '≈' : ''}${formatTokPerSec(speedVal)}`
      : null
    const cacheRate = session.lastCacheHitRate ?? session.cacheHitRate
    const cache = cacheRate !== null ? `${Math.round(cacheRate * 100)}%` : null
    const text = speed && cache ? `${speed} tok/s · ${cache}` : speed ? `${speed} tok/s` : cache ?? ''
    const tooltip = [
      `当前对话 · ${agentLabels[session.agent]} · ${session.model}`,
      `最新：${speed ?? '—'} tok/s${session.lastDurationMs ? ` (${(session.lastDurationMs / 1000).toFixed(1)}s)` : ''} · 缓存 ${formatRate(session.lastCacheHitRate)}`,
      `累计：均速 ${formatTokPerSec(session.avgTokPerSec)} tok/s · 缓存 ${formatRate(session.cacheHitRate)} (${session.steps} 步)`,
    ].join('\n')
    return { text, tooltip }
  }
  if (!fallbackSample) return { text: '', tooltip: '' }
  const speed = fallbackSample.tokPerSec !== null
    ? `${fallbackSample.precision === 's' ? '≈' : ''}${formatTokPerSec(fallbackSample.tokPerSec)}`
    : null
  const cache = fallbackSample.cacheHitRate !== null ? `${Math.round(fallbackSample.cacheHitRate * 100)}%` : null
  return {
    text: speed && cache ? `${speed} tok/s · ${cache}` : speed ? `${speed} tok/s` : cache ?? '',
    tooltip: `${agentLabels[fallbackSample.agent]} · ${fallbackSample.model} · 缓存 ${formatRate(fallbackSample.cacheHitRate)}`,
  }
}

export function toCsv(samples: readonly MetricSample[]): string {
  const header = [
    'timestamp', 'agent', 'model', 'workspace', 'session_id', 'precision', 'duration_ms',
    'input_tokens', 'cached_tokens', 'cache_creation_tokens', 'output_tokens', 'reasoning_tokens',
    'cache_hit_rate', 'tok_per_sec', 'decode_tok_per_sec',
  ]
  const esc = (v: string | number | null | undefined) => {
    if (v === null || v === undefined) return ''
    const s = String(v)
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = [header.join(',')]
  for (const s of samples) {
    lines.push([
      new Date(s.at).toISOString(), s.agent, s.model, s.workspace ?? '', s.sessionId, s.precision,
      s.durationMs ?? '', s.inputTokens, s.cachedTokens, s.cacheCreationTokens, s.outputTokens,
      s.reasoningTokens, s.cacheHitRate !== null ? s.cacheHitRate.toFixed(4) : '',
      s.tokPerSec !== null ? s.tokPerSec.toFixed(2) : '',
      s.decodeTokPerSec !== null ? s.decodeTokPerSec.toFixed(2) : '',
    ].map(esc).join(','))
  }
  return lines.join('\n')
}
