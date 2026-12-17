import type { OrcaWorkerApi } from 'orca/worker'
import { officialDirectId, type LedgerDailyBucket, type LedgerEntry, type MediaLedgerHit, type RecentHit, type UsageLedger, type UsageMetrics } from './protocol.ts'

const storageKey = 'usageLedger'
const maxEntries = 200
const maxDays = 30

// Reference USD per 1M tokens for local cost estimation when upstream doesn't return per-request cost.
type ModelPrice = { match: RegExp; input: number; cached: number; cacheWrite?: number; output: number }
const referencePrices: ModelPrice[] = [
  { match: /^gpt-6\.3-astra/i, input: 2.5, cached: 0.25, output: 15.0 },
  { match: /^gpt-6\.[0-9]+/i, input: 1.75, cached: 0.175, output: 14.0 },
  { match: /^gpt-6-/i, input: 1.75, cached: 0.175, output: 14.0 },
  { match: /^gpt-5\.4-mini/i, input: 0.4, cached: 0.04, output: 1.6 },
  { match: /^gpt-5/i, input: 1.75, cached: 0.175, output: 14.0 },
  { match: /^gpt-4o-mini/i, input: 0.15, cached: 0.075, output: 0.6 },
  { match: /^gpt-4o/i, input: 2.5, cached: 1.25, output: 10.0 },
  { match: /^o[34]-mini/i, input: 1.1, cached: 0.55, output: 4.4 },
  { match: /^o3/i, input: 2.0, cached: 0.5, output: 8.0 },
  { match: /^claude-(?:opus|fable)/i, input: 15.0, cached: 1.5, cacheWrite: 18.75, output: 75.0 },
  { match: /^claude-sonnet/i, input: 3.0, cached: 0.3, cacheWrite: 3.75, output: 15.0 },
  { match: /^claude-haiku/i, input: 0.8, cached: 0.08, cacheWrite: 1.0, output: 4.0 },
  { match: /^grok-4/i, input: 3.0, cached: 0.75, output: 15.0 },
  { match: /^grok-/i, input: 2.0, cached: 0.5, output: 10.0 },
]

export function estimateCost(
  model: string | undefined,
  usage: UsageMetrics | undefined,
  channelId: string,
  upstreamCostUsd?: number | null,
): { cost: number | null; source: 'estimated' | 'subscription' | 'upstream' } {
  if (channelId === officialDirectId) return { cost: null, source: 'subscription' }
  if (typeof upstreamCostUsd === 'number' && Number.isFinite(upstreamCostUsd) && upstreamCostUsd >= 0) {
    return { cost: upstreamCostUsd, source: 'upstream' }
  }
  if (!usage || !usage.totalTokens) return { cost: 0, source: 'estimated' }
  if (!model) return { cost: null, source: 'estimated' }
  const rate = referencePrices.find((item) => item.match.test(model.trim()))
  if (!rate) return { cost: null, source: 'estimated' }
  const cached = Math.min(usage.cachedTokens, usage.inputTokens)
  const cacheWrite = Math.min(usage.cacheCreationTokens, Math.max(0, usage.inputTokens - cached))
  const uncached = Math.max(0, usage.inputTokens - cached - cacheWrite)
  const usd = (
    uncached * rate.input
    + cached * rate.cached
    + cacheWrite * (rate.cacheWrite ?? rate.input * 1.25)
    + usage.outputTokens * rate.output
  ) / 1_000_000
  return { cost: Math.round(usd * 1_000_000) / 1_000_000, source: 'estimated' }
}

export function localDateKey(timestamp: number): string {
  const dt = new Date(timestamp)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

export async function loadLedger(orca: OrcaWorkerApi) {
  const saved = await orca.storage.get(storageKey) as Partial<UsageLedger> | null
  let ledger: UsageLedger = {
    entries: Array.isArray(saved?.entries) ? saved.entries.slice(0, maxEntries) : [],
    daily: Array.isArray(saved?.daily) ? saved.daily.slice(0, maxDays) : [],
    mediaReceipts: saved?.mediaReceipts ?? {},
  }
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | undefined

  async function flush() {
    clearTimeout(timer)
    timer = undefined
    if (!dirty) return
    dirty = false
    await orca.storage.set(storageKey, ledger).catch(() => {})
  }

  function scheduleFlush() {
    dirty = true
    timer ??= setTimeout(() => { void flush() }, 1200)
  }

  return {
    data: (): UsageLedger => ({
      entries: [...ledger.entries],
      daily: ledger.daily.map((bucket) => ({
        ...bucket,
        byChannel: { ...bucket.byChannel },
      })),
    }),
    record(hit: RecentHit | MediaLedgerHit, upstreamCostUsd?: number | null): LedgerEntry {
      const usage: UsageMetrics = hit.usage ?? {
        inputTokens: 0, cachedTokens: 0, cacheCreationTokens: 0, outputTokens: 0, totalTokens: 0,
      }
      const media = 'mediaCount' in hit
      const recent = ledger.entries.findIndex((item) => item.id === hit.id)
      const receipts = ledger.mediaReceipts ??= {}
      const prev = media ? receipts[hit.id] : ledger.entries[recent]
      if (media && prev?.costSource === 'upstream' && upstreamCostUsd == null) return prev
      const { cost, source } = media && upstreamCostUsd == null
        ? { cost: null, source: 'pending' as const }
        : estimateCost(hit.model, hit.usage, hit.channelId, upstreamCostUsd)
      const entry: LedgerEntry = {
        id: hit.id,
        at: prev?.at ?? hit.at,
        platform: hit.platform,
        channelId: hit.channelId,
        channelName: hit.channelName,
        model: hit.model ?? '-',
        ...(hit.requestedModel ? { requestedModel: hit.requestedModel } : {}),
        path: hit.path,
        status: hit.status,
        latencyMs: hit.latencyMs,
        inputTokens: usage.inputTokens,
        cachedTokens: usage.cachedTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        estimatedCostUsd: cost,
        costSource: source,
        ...(media ? { mediaCount: hit.mediaCount } : {}),
        ...(hit.failoverFrom ? { failoverFrom: hit.failoverFrom } : {}),
      }
      if (media) {
        receipts[hit.id] = entry
        const cutoff = Date.now() - maxDays * 86_400_000
        for (const [id, row] of Object.entries(receipts)) {
          if (row.at < cutoff) delete receipts[id]
        }
      }
      if (recent >= 0) ledger.entries[recent] = entry
      else if (!prev) {
        ledger.entries.unshift(entry)
        if (ledger.entries.length > maxEntries) ledger.entries.length = maxEntries
      }

      const date = localDateKey(entry.at)
      let bucket = ledger.daily.find((item) => item.date === date)
      if (!bucket) {
        bucket = {
          date, requests: 0, errors: 0, inputTokens: 0, cachedTokens: 0,
          outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, byChannel: {},
        }
        ledger.daily.unshift(bucket)
        ledger.daily.sort((a, b) => b.date.localeCompare(a.date))
        if (ledger.daily.length > maxDays) ledger.daily.length = maxDays
      }
      const deltaCost = (entry.estimatedCostUsd ?? 0) - (prev?.estimatedCostUsd ?? 0)
      const deltaIn = entry.inputTokens - (prev?.inputTokens ?? 0)
      const deltaCached = entry.cachedTokens - (prev?.cachedTokens ?? 0)
      const deltaOut = entry.outputTokens - (prev?.outputTokens ?? 0)
      const deltaTotal = entry.totalTokens - (prev?.totalTokens ?? 0)
      const isError = entry.status === null || entry.status >= 400
      const wasError = prev ? (prev.status === null || prev.status >= 400) : false
      if (!prev) bucket.requests += 1
      bucket.errors += (isError ? 1 : 0) - (wasError ? 1 : 0)
      bucket.inputTokens += deltaIn
      bucket.cachedTokens += deltaCached
      bucket.outputTokens += deltaOut
      bucket.totalTokens += deltaTotal
      bucket.estimatedCostUsd = Math.round((bucket.estimatedCostUsd + deltaCost) * 1_000_000) / 1_000_000

      const ch = bucket.byChannel[entry.channelId] ?? {
        channelName: entry.channelName,
        requests: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        ...(entry.channelId === officialDirectId ? { official: true } : {}),
      }
      ch.channelName = entry.channelName
      if (!prev) ch.requests += 1
      ch.totalTokens += deltaTotal
      ch.estimatedCostUsd = Math.round((ch.estimatedCostUsd + deltaCost) * 1_000_000) / 1_000_000
      bucket.byChannel[entry.channelId] = ch

      scheduleFlush()
      return entry
    },
    async clear() {
      clearTimeout(timer)
      timer = undefined
      dirty = false
      ledger = { entries: [], daily: [], mediaReceipts: {} }
      await orca.storage.set(storageKey, ledger)
    },
    flush,
  }
}
