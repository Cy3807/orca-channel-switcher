import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BillingDailyPoint, BillingModelPoint, BillingPeriodSummary, BillingState,
  ChannelBilling, MediaKind, Platform,
} from './protocol.ts'
import { upstreamUrl } from './proxy.ts'

const storageKey = 'billing'
const defaultThreshold = 10

export type BillingTarget = {
  channelId: string
  channelName: string
  kind: 'channel' | 'media'
  platform: Platform | MediaKind
  baseUrl: string
  apiKey: string
  auth?: 'bearer' | 'x-goog-api-key'
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function parsePeriod(raw: unknown): BillingPeriodSummary | undefined {
  const data = record(raw)
  if (!data) return undefined
  return {
    requests: num(data.requests) ?? 0,
    inputTokens: num(data.input_tokens) ?? 0,
    outputTokens: num(data.output_tokens) ?? 0,
    cacheReadTokens: num(data.cache_read_tokens) ?? 0,
    cacheCreationTokens: num(data.cache_creation_tokens) ?? 0,
    totalTokens: num(data.total_tokens) ?? 0,
    cost: num(data.cost) ?? 0,
    actualCost: num(data.actual_cost) ?? num(data.cost) ?? 0,
  }
}

function parseDaily(raw: unknown): BillingDailyPoint[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const points = raw.flatMap((entry) => {
    const item = record(entry)
    const date = str(item?.date)
    if (!item || !date) return []
    return [{
      date,
      requests: num(item.requests) ?? 0,
      totalTokens: num(item.total_tokens) ?? 0,
      cost: num(item.cost) ?? 0,
      actualCost: num(item.actual_cost) ?? num(item.cost) ?? 0,
    }]
  })
  if (!points.length) return undefined
  return points.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 14)
}

function parseModels(raw: unknown): BillingModelPoint[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const points = raw.flatMap((entry) => {
    const item = record(entry)
    const model = str(item?.model)
    if (!item || !model) return []
    return [{
      model,
      requests: num(item.requests) ?? 0,
      totalTokens: num(item.total_tokens) ?? 0,
      cost: num(item.cost) ?? 0,
      actualCost: num(item.actual_cost) ?? num(item.cost) ?? 0,
    }]
  })
  if (!points.length) return undefined
  return points.sort((a, b) => b.actualCost - a.actualCost || b.requests - a.requests).slice(0, 10)
}

function authHeaders(target: BillingTarget): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (target.auth === 'x-goog-api-key') {
    headers['x-goog-api-key'] = target.apiKey
    return headers
  }
  headers.authorization = `Bearer ${target.apiKey}`
  if (target.platform === 'anthropic') {
    headers['x-api-key'] = target.apiKey
    headers['anthropic-version'] = '2023-06-01'
  }
  return headers
}

async function fetchJson(url: URL, headers: Record<string, string>, signal: AbortSignal) {
  const response = await fetch(url, { headers, redirect: 'manual', signal })
  const status = response.status
  let body: Record<string, unknown> | null = null
  try {
    const text = await response.text()
    if (text && text.length <= 2 * 1024 * 1024) body = record(JSON.parse(text))
  } catch {
    body = null
  }
  return { ok: response.ok, status, body }
}

function dateIso(offsetDays: number, nowMs: number): string {
  const dt = new Date(nowMs + offsetDays * 86_400_000)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

export async function probeChannelBilling(target: BillingTarget, signal: AbortSignal, now = Date.now): Promise<ChannelBilling> {
  const checkedAt = now()
  const base: Omit<ChannelBilling, 'ok' | 'supported' | 'source' | 'balance' | 'remaining' | 'quotaLimit' | 'quotaUsed' | 'unit'> = {
    channelId: target.channelId,
    channelName: target.channelName,
    kind: target.kind,
    platform: target.platform,
    baseUrl: target.baseUrl,
    checkedAt,
  }
  const timeout = AbortSignal.timeout(8000)
  const combined = AbortSignal.any([signal, timeout])
  const headers = authHeaders(target)

  try {
    // 1. Sub2API standard endpoint: GET /v1/usage?days=7
    const subUrl = upstreamUrl(target.baseUrl, '/v1/usage', '?days=7')
    const sub = await fetchJson(subUrl, headers, combined)
    if (sub.ok && sub.body && (
      sub.body.balance !== undefined || sub.body.remaining !== undefined
      || sub.body.quota !== undefined || sub.body.usage !== undefined || sub.body.isValid !== undefined
    )) {
      const quota = record(sub.body.quota)
      const usage = record(sub.body.usage)
      const remaining = num(sub.body.remaining) ?? num(quota?.remaining) ?? num(sub.body.balance)
      const balance = num(sub.body.balance) ?? remaining
      const mode = str(sub.body.mode)
      const planName = str(sub.body.planName)
      const today = parsePeriod(usage?.today)
      const total = parsePeriod(usage?.total)
      const daily = parseDaily(sub.body.daily_usage)
      const models = parseModels(sub.body.model_stats)
      return {
        ...base,
        ok: true,
        supported: true,
        source: 'sub2api',
        ...(mode === undefined ? {} : { mode }),
        ...(planName === undefined ? {} : { planName }),
        balance,
        remaining,
        quotaLimit: num(quota?.limit),
        quotaUsed: num(quota?.used),
        unit: str(sub.body.unit) ?? str(quota?.unit) ?? 'USD',
        ...(today === undefined ? {} : { today }),
        ...(total === undefined ? {} : { total }),
        ...(daily === undefined ? {} : { daily }),
        ...(models === undefined ? {} : { models }),
      }
    }
    if (sub.status === 401 || sub.status === 403) {
      return {
        ...base, ok: false, supported: true, source: 'error',
        balance: null, remaining: null, quotaLimit: null, quotaUsed: null, unit: 'USD',
        message: `Key 鉴权失败 (HTTP ${sub.status})`,
      }
    }

    // 2. Fallback: New API / One API / OpenAI dashboard billing endpoints
    const subscrUrl = upstreamUrl(target.baseUrl, '/v1/dashboard/billing/subscription', '')
    const subscr = await fetchJson(subscrUrl, headers, combined)
    const hardLimit = num(subscr.body?.hard_limit_usd) ?? num(subscr.body?.system_hard_limit_usd)
    if (subscr.ok && hardLimit !== null) {
      const unlimited = hardLimit >= 1e8
      let usedUsd: number | null = null
      const usageUrl = upstreamUrl(
        target.baseUrl,
        '/v1/dashboard/billing/usage',
        `?start_date=${dateIso(-30, checkedAt)}&end_date=${dateIso(1, checkedAt)}`,
      )
      const usageRes = await fetchJson(usageUrl, headers, combined).catch(() => null)
      const rawUsage = num(usageRes?.body?.total_usage)
      if (usageRes?.ok && rawUsage !== null) usedUsd = rawUsage / 100
      const remaining = unlimited ? null : (usedUsd !== null ? Math.max(0, hardLimit - usedUsd) : hardLimit)
      return {
        ...base,
        ok: true,
        supported: true,
        source: 'openai-billing',
        planName: unlimited ? '不限额' : str(subscr.body?.plan && record(subscr.body.plan)?.title) ?? '额度计费',
        balance: remaining,
        remaining,
        quotaLimit: unlimited ? null : hardLimit,
        quotaUsed: usedUsd,
        unit: 'USD',
        ...(usedUsd !== null ? {
          total: {
            requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
            cacheCreationTokens: 0, totalTokens: 0, cost: usedUsd, actualCost: usedUsd,
          },
        } : {}),
      }
    }
    if (subscr.status === 401 || subscr.status === 403) {
      return {
        ...base, ok: false, supported: true, source: 'error',
        balance: null, remaining: null, quotaLimit: null, quotaUsed: null, unit: 'USD',
        message: `Key 鉴权失败 (HTTP ${subscr.status})`,
      }
    }
    return {
      ...base, ok: false, supported: false, source: 'unsupported',
      balance: null, remaining: null, quotaLimit: null, quotaUsed: null, unit: 'USD',
      message: '上游不支持余额查询接口',
    }
  } catch {
    return {
      ...base, ok: false, supported: true, source: 'error',
      balance: null, remaining: null, quotaLimit: null, quotaUsed: null, unit: 'USD',
      message: timeout.aborted ? '余额查询超时' : signal.aborted ? '已取消' : '无法连接上游',
    }
  }
}

export async function loadBilling(orca: OrcaWorkerApi) {
  const saved = await orca.storage.get(storageKey) as Partial<BillingState> | null
  let state: BillingState = {
    lowBalanceThreshold: typeof saved?.lowBalanceThreshold === 'number'
      && Number.isFinite(saved.lowBalanceThreshold) && saved.lowBalanceThreshold >= 0
      ? saved.lowBalanceThreshold : defaultThreshold,
    channels: saved?.channels && typeof saved.channels === 'object' ? { ...saved.channels } : {},
    lastRefreshedAt: typeof saved?.lastRefreshedAt === 'number' ? saved.lastRefreshedAt : null,
  }

  async function persist() {
    await orca.storage.set(storageKey, state)
  }

  return {
    data: (): BillingState => ({
      lowBalanceThreshold: state.lowBalanceThreshold,
      channels: { ...state.channels },
      lastRefreshedAt: state.lastRefreshedAt,
    }),
    async setThreshold(threshold: number) {
      if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1_000_000) {
        throw new Error('低余额预警阈值必须是 0 至 1000000 之间的数字')
      }
      state = { ...state, lowBalanceThreshold: Math.round(threshold * 100) / 100 }
      await persist()
    },
    async saveResults(results: ChannelBilling[], validIds?: Set<string>) {
      const next: Record<string, ChannelBilling> = {}
      for (const [id, item] of Object.entries(state.channels)) {
        if (!validIds || validIds.has(id)) next[id] = item
      }
      for (const item of results) next[item.channelId] = item
      state = { ...state, channels: next, lastRefreshedAt: Date.now() }
      await persist()
    },
    async prune(validIds: Set<string>) {
      let changed = false
      const next: Record<string, ChannelBilling> = {}
      for (const [id, item] of Object.entries(state.channels)) {
        if (validIds.has(id)) next[id] = item
        else changed = true
      }
      if (!changed) return
      state = { ...state, channels: next }
      await persist()
    },
    lowBalanceChannels(activeIds: Set<string>): ChannelBilling[] {
      if (state.lowBalanceThreshold <= 0) return []
      return Object.values(state.channels).filter((item) => {
        if (!item.ok) return false
        const val = item.remaining ?? item.balance
        return val !== null && val < state.lowBalanceThreshold && (activeIds.size === 0 || activeIds.has(item.channelId))
      })
    },
  }
}
