import { readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  ledgerEntriesToSamples,
  parseAntigravityTranscript,
  parseClaudeJsonl,
  parseCodexJsonl,
} from './meter-parsers.ts'
import {
  buildDailyRollups,
  buildSessionSummaries,
  formatMeterStatus,
  localDayKey,
  toCsv,
  type AgentKind,
  type DailyRollup,
  type MeterSnapshot,
  type MetricSample,
  type SessionSummary,
  type SourceStatus,
} from './meter-types.ts'
import type { LedgerEntry } from './protocol.ts'

const STORAGE_META_KEY = 'meter.samples.meta'
const STORAGE_CHUNK_PREFIX = 'meter.samples.chunk.'
const STORAGE_DAILY_KEY = 'meter.daily'
const STORAGE_CHUNK_SIZE = 400
const MAX_STORED_SAMPLES = 2000
const PANEL_MAX_SAMPLES = 360
const MAX_FILES_PER_SOURCE = 120
const MAX_FILE_BYTES = 32 * 1024 * 1024
const MAX_DAILY_DAYS = 180
const LOOKBACK_DAYS = 30
const POLL_INTERVAL_MS = 5_000

type FileEntry = { path: string; mtimeMs: number; size: number }
type Fingerprint = { mtimeMs: number; size: number }

export type MeterPaths = {
  codexSessionsDir: string
  claudeProjectsDir: string
  agySessionsDir: string
}

export function meterPaths(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): MeterPaths {
  const appData =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'orca')
      : process.platform === 'win32'
        ? path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca')
        : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Orca')
  return {
    codexSessionsDir: path.join(home, '.codex', 'sessions'),
    claudeProjectsDir: path.join(home, '.claude', 'projects'),
    agySessionsDir: path.join(appData, 'agy-sessions'),
  }
}

async function existsDir(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory()
  } catch {
    return false
  }
}

async function collectJsonlFiles(root: string, cutoffMs: number, out: FileEntry[], depth = 0): Promise<void> {
  if (depth > 5) return
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return }
  await Promise.all(entries.map(async (ent) => {
    const full = path.join(root, ent.name)
    if (ent.isDirectory()) {
      await collectJsonlFiles(full, cutoffMs, out, depth + 1)
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      try {
        const info = await stat(full)
        if (info.mtimeMs >= cutoffMs && info.size > 0 && info.size <= MAX_FILE_BYTES) {
          out.push({ path: full, mtimeMs: info.mtimeMs, size: info.size })
        }
      } catch { /* ignore */ }
    }
  }))
}

async function collectAgyTranscripts(root: string, cutoffMs: number, out: FileEntry[]): Promise<void> {
  let workspaces
  try { workspaces = await readdir(root, { withFileTypes: true }) } catch { return }
  await Promise.all(workspaces.map(async (ws) => {
    if (!ws.isDirectory()) return
    const brainDir = path.join(root, ws.name, 'brain')
    let convs
    try { convs = await readdir(brainDir, { withFileTypes: true }) } catch { return }
    await Promise.all(convs.map(async (conv) => {
      if (!conv.isDirectory()) return
      const tp = path.join(brainDir, conv.name, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        const info = await stat(tp)
        if (info.mtimeMs >= cutoffMs && info.size > 0 && info.size <= MAX_FILE_BYTES) {
          out.push({ path: tp, mtimeMs: info.mtimeMs, size: info.size })
        }
      } catch { /* ignore */ }
    }))
  }))
}

function sessionIdFromCodexPath(filePath: string): string {
  const base = path.basename(filePath, '.jsonl')
  return base.match(/([0-9a-f]{8}-[0-9a-f-]{27,})$/i)?.[1] ?? base
}

function workspaceFromClaudePath(filePath: string): string | undefined {
  const parts = path.basename(path.dirname(filePath)).split('-').filter(Boolean)
  return parts[parts.length - 1] || undefined
}

function sessionIdFromAgyPath(filePath: string): string {
  return path.basename(path.dirname(path.dirname(path.dirname(filePath)))) || path.basename(filePath)
}

function mergeDaily(a: readonly DailyRollup[], b: readonly DailyRollup[]): DailyRollup[] {
  const map = new Map<string, DailyRollup>()
  const add = (row: DailyRollup) => {
    const key = `${row.day}::${row.agent}::${row.model}`
    const prev = map.get(key)
    if (!prev) { map.set(key, { ...row }); return }
    prev.samples += row.samples
    prev.timedSamples += row.timedSamples
    prev.inputTokens += row.inputTokens
    prev.cachedTokens += row.cachedTokens
    prev.cacheCreationTokens += row.cacheCreationTokens
    prev.outputTokens += row.outputTokens
    prev.timedOutputTokens += row.timedOutputTokens
    prev.durationMs += row.durationMs
  }
  for (const r of a) add(r)
  for (const r of b) add(r)
  const cutoff = localDayKey(Date.now() - (MAX_DAILY_DAYS - 1) * 86_400_000)
  return [...map.values()]
    .filter((r) => r.day >= cutoff)
    .sort((x, y) => y.day.localeCompare(x.day) || y.outputTokens - x.outputTokens)
}

function isValidSample(item: unknown): item is MetricSample {
  if (!item || typeof item !== 'object') return false
  const s = item as Partial<MetricSample>
  return typeof s.id === 'string' && typeof s.at === 'number' && typeof s.agent === 'string' && typeof s.model === 'string'
}

export type MeterControllerOptions = {
  paths?: MeterPaths
  getLedgerEntries: () => readonly LedgerEntry[]
  onStatusChange: () => void
  autoStart?: boolean
}

export async function createMeter(orca: OrcaWorkerApi, options: MeterControllerOptions) {
  const paths = options.paths ?? meterPaths()
  const fingerprints = new Map<string, Fingerprint>()
  const samplesByFile = new Map<string, MetricSample[]>()
  const liveById = new Map<string, MetricSample>()
  let historicalDaily: DailyRollup[] = []
  let orderedSamples: MetricSample[] = []
  let mergedDaily: DailyRollup[] = []
  let sessions: SessionSummary[] = []
  let activeSessionKey: string | null = null
  let workingAgentSessionIds = new Set<string>()
  let sources: SourceStatus[] = []
  let lastScanAt: number | null = null
  let scanning = false
  let lastError: string | null = null
  let dirty = false
  let closed = false
  let persistTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let scanDebounce: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<MeterSnapshot> | null = null
  let lastStatusSig = ''

  async function refreshWorkingAgents() {
    try {
      const res = await orca.host.call('agents.list')
      const working = new Set<string>()
      for (const a of res?.agents ?? []) {
        if (a.sessionId && a.state === 'working') working.add(a.sessionId)
      }
      workingAgentSessionIds = working
    } catch { /* unavailable */ }
  }

  function resolveActiveSessionKey(): string | null {
    if (!sessions.length) return null
    const working = sessions.find((s) => workingAgentSessionIds.has(s.sessionId))
    return working ? working.key : sessions[0].key
  }

  function rebuildViews() {
    const allSorted = [...liveById.values()].sort((a, b) => b.at - a.at)
    orderedSamples = allSorted.slice(0, MAX_STORED_SAMPLES)
    sessions = buildSessionSummaries(allSorted, 20)
    activeSessionKey = resolveActiveSessionKey()
    const liveDaily = buildDailyRollups(allSorted, MAX_DAILY_DAYS)
    const liveDays = new Set(liveDaily.map((r) => r.day))
    mergedDaily = mergeDaily(historicalDaily.filter((r) => !liveDays.has(r.day)), liveDaily)
  }

  function statusInfo() {
    const active = activeSessionKey ? sessions.find((s) => s.key === activeSessionKey) ?? null : null
    const fallback = orderedSamples.find((s) => s.tokPerSec !== null) ?? orderedSamples[0] ?? null
    return formatMeterStatus(active, fallback)
  }

  function snapshot(): MeterSnapshot {
    let panelSamples: MetricSample[]
    if (activeSessionKey) {
      const [aAgent, ...rest] = activeSessionKey.split(':')
      const aSession = rest.join(':')
      const cur: MetricSample[] = []
      const others: MetricSample[] = []
      for (const s of orderedSamples) {
        if (s.agent === aAgent && s.sessionId === aSession) cur.push(s)
        else if (others.length < PANEL_MAX_SAMPLES) others.push(s)
      }
      panelSamples = [...cur.slice(0, PANEL_MAX_SAMPLES), ...others]
        .slice(0, PANEL_MAX_SAMPLES)
        .sort((a, b) => b.at - a.at)
    } else {
      panelSamples = orderedSamples.slice(0, PANEL_MAX_SAMPLES)
    }
    return { samples: panelSamples, daily: mergedDaily, sessions, activeSessionKey, sources, lastScanAt, scanning, error: lastError }
  }

  function broadcast() {
    if (closed) return
    try { orca.panels.post('meter.changed', snapshot()) } catch { /* no open panels */ }
  }

  async function persistNow() {
    if (!dirty) return
    dirty = false
    try {
      const chunks: MetricSample[][] = []
      for (let i = 0; i < orderedSamples.length; i += STORAGE_CHUNK_SIZE) {
        chunks.push(orderedSamples.slice(i, i + STORAGE_CHUNK_SIZE))
      }
      const prevMeta = (await orca.storage.get(STORAGE_META_KEY)) as { chunks?: number } | null
      const prevCount = typeof prevMeta?.chunks === 'number' ? prevMeta.chunks : 0
      for (let i = 0; i < chunks.length; i++) {
        await orca.storage.set(`${STORAGE_CHUNK_PREFIX}${i}`, chunks[i] as unknown as Parameters<typeof orca.storage.set>[1])
      }
      await orca.storage.set(STORAGE_META_KEY, { chunks: chunks.length, count: orderedSamples.length })
      for (let i = chunks.length; i < prevCount; i++) {
        await orca.storage.delete(`${STORAGE_CHUNK_PREFIX}${i}`)
      }
      await orca.storage.set(STORAGE_DAILY_KEY, mergedDaily as unknown as Parameters<typeof orca.storage.set>[1])
    } catch (err) {
      orca.log(`meter persist failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function schedulePersist() {
    dirty = true
    if (persistTimer) return
    persistTimer = setTimeout(() => { persistTimer = undefined; void persistNow() }, 2500)
    persistTimer.unref?.()
  }

  async function scanFiles(): Promise<{ samples: MetricSample[]; sources: SourceStatus[] }> {
    const cutoffMs = Date.now() - LOOKBACK_DAYS * 86_400_000
    const nextSources: SourceStatus[] = []
    const activeFiles = new Set<string>()
    const collected: MetricSample[] = []

    const scanGroup = async (
      agent: AgentKind,
      dir: string,
      finder: (out: FileEntry[]) => Promise<void>,
      parser: (text: string, filePath: string) => MetricSample[],
    ) => {
      if (!(await existsDir(dir))) { nextSources.push({ agent, files: 0, available: false }); return }
      const files: FileEntry[] = []
      await finder(files)
      files.sort((a, b) => b.mtimeMs - a.mtimeMs)
      const limited = files.slice(0, MAX_FILES_PER_SOURCE)
      nextSources.push({ agent, files: limited.length, available: true })
      for (const f of limited) {
        activeFiles.add(f.path)
        const prev = fingerprints.get(f.path)
        if (prev && prev.mtimeMs === f.mtimeMs && prev.size === f.size) {
          const cached = samplesByFile.get(f.path)
          if (cached) collected.push(...cached)
          continue
        }
        try {
          const parsed = parser(await readFile(f.path, 'utf8'), f.path)
          fingerprints.set(f.path, { mtimeMs: f.mtimeMs, size: f.size })
          samplesByFile.set(f.path, parsed)
          collected.push(...parsed)
        } catch { /* ignore transient rotating file error */ }
      }
    }

    await Promise.all([
      scanGroup('codex', paths.codexSessionsDir, (out) => collectJsonlFiles(paths.codexSessionsDir, cutoffMs, out),
        (text, fp) => parseCodexJsonl(text, sessionIdFromCodexPath(fp))),
      scanGroup('claude', paths.claudeProjectsDir, (out) => collectJsonlFiles(paths.claudeProjectsDir, cutoffMs, out),
        (text, fp) => parseClaudeJsonl(text, path.basename(fp, '.jsonl'), workspaceFromClaudePath(fp))),
      scanGroup('antigravity', paths.agySessionsDir, (out) => collectAgyTranscripts(paths.agySessionsDir, cutoffMs, out),
        (text, fp) => { const sid = sessionIdFromAgyPath(fp); return parseAntigravityTranscript(text, sid, sid.slice(0, 8)) }),
    ])

    const proxySamples = ledgerEntriesToSamples(options.getLedgerEntries())
    nextSources.push({ agent: 'proxy', files: proxySamples.length ? 1 : 0, available: proxySamples.length > 0 })
    collected.push(...proxySamples)

    for (const key of fingerprints.keys()) {
      if (!activeFiles.has(key)) { fingerprints.delete(key); samplesByFile.delete(key) }
    }
    return { samples: collected, sources: nextSources }
  }

  async function scan(force = false): Promise<MeterSnapshot> {
    if (closed) return snapshot()
    if (inFlight) return inFlight
    inFlight = (async () => {
      scanning = true
      lastError = null
      if (force) { fingerprints.clear(); samplesByFile.clear() }
      try {
        await refreshWorkingAgents()
        const result = await scanFiles()
        sources = result.sources
        lastScanAt = Date.now()
        let changed = false
        for (const s of result.samples) {
          const prev = liveById.get(s.id)
          if (
            !prev || prev.outputTokens !== s.outputTokens || prev.cachedTokens !== s.cachedTokens ||
            prev.tokPerSec !== s.tokPerSec || prev.durationMs !== s.durationMs
          ) {
            liveById.set(s.id, s)
            changed = true
          }
        }
        const prevActive = activeSessionKey
        if (changed) {
          rebuildViews()
          schedulePersist()
        } else {
          activeSessionKey = resolveActiveSessionKey()
        }
        const info = statusInfo()
        const sig = `${info.text}|${info.tooltip}`
        if (sig !== lastStatusSig || activeSessionKey !== prevActive) {
          lastStatusSig = sig
          options.onStatusChange()
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
      } finally {
        scanning = false
        inFlight = null
        broadcast()
      }
      return snapshot()
    })()
    return inFlight
  }

  function scheduleScan() {
    if (scanDebounce || closed) return
    scanDebounce = setTimeout(() => { scanDebounce = undefined; void scan(false) }, 1200)
    scanDebounce.unref?.()
  }

  async function clear(): Promise<MeterSnapshot> {
    liveById.clear()
    historicalDaily = []
    fingerprints.clear()
    samplesByFile.clear()
    rebuildViews()
    dirty = true
    await persistNow()
    lastStatusSig = ''
    options.onStatusChange()
    const snap = snapshot()
    broadcast()
    return snap
  }

  // Load persisted data
  try {
    const meta = (await orca.storage.get(STORAGE_META_KEY)) as { chunks?: number } | null
    if (meta && typeof meta.chunks === 'number' && meta.chunks > 0) {
      for (let i = 0; i < meta.chunks; i++) {
        const chunk = await orca.storage.get(`${STORAGE_CHUNK_PREFIX}${i}`)
        if (Array.isArray(chunk)) for (const item of chunk) if (isValidSample(item)) liveById.set(item.id, item)
      }
    }
    const savedDaily = await orca.storage.get(STORAGE_DAILY_KEY)
    if (Array.isArray(savedDaily)) {
      historicalDaily = savedDaily.filter((d): d is DailyRollup => !!d && typeof d === 'object' && typeof (d as DailyRollup).day === 'string')
    }
    rebuildViews()
  } catch { /* start clean */ }

  if (options.autoStart !== false) {
    pollTimer = setInterval(() => { void scan(false) }, POLL_INTERVAL_MS)
    pollTimer.unref?.()
    void scan(false)
  }

  return {
    snapshot,
    scan,
    scheduleScan,
    clear,
    exportCsv: () => toCsv(orderedSamples),
    statusText: () => statusInfo().text,
    statusTooltip: () => statusInfo().tooltip,
    async dispose() {
      closed = true
      if (pollTimer) clearInterval(pollTimer)
      if (scanDebounce) clearTimeout(scanDebounce)
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = undefined }
      await persistNow()
    },
  }
}
