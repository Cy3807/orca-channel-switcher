import type { OrcaFrameApi } from 'orca/frame'
import {
  agentLabels,
  aggregateSamples,
  buildModelBreakdown,
  formatRate,
  formatTokPerSec,
  formatTokens,
  localDayKey,
  startOfRange,
  type AgentKind,
  type DailyRollup,
  type MeterSnapshot,
  type MetricSample,
  type RangeKey,
  type SessionSummary,
} from './meter-types.ts'

type ViewTab = 'models' | 'recent' | 'daily'
type AgentFilter = 'all' | AgentKind
type ChartPoint = { label: string; value: number; meta: string }

const ICONS = {
  refresh: 'M20 11a8 8 0 1 0-2 6m2-13v7h-7',
  download: 'M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5',
}

const RANGES: { id: RangeKey; label: string }[] = [
  { id: 'session', label: '当前' },
  { id: 'today', label: '今' },
  { id: '7d', label: '7天' },
  { id: '30d', label: '30天' },
  { id: 'all', label: '全部' },
]

const VIEWS: { id: ViewTab; label: string }[] = [
  { id: 'models', label: '模型' },
  { id: 'recent', label: '明细' },
  { id: 'daily', label: '按日' },
]

function mEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  for (const child of children) {
    if (child === null || child === undefined) continue
    node.append(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function svgIcon(pathD: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.9')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const p = document.createElementNS(ns, 'path')
  p.setAttribute('d', pathD)
  svg.append(p)
  return svg
}

function cacheTone(rate: number | null): 'ok' | 'warn' | 'bad' | '' {
  if (rate === null) return ''
  return rate >= 0.8 ? 'ok' : rate >= 0.5 ? 'warn' : 'bad'
}

function shortModel(model: string): string {
  return model.replace(/^models\//, '')
}

function mFmtTime(at: number): string {
  const d = new Date(at)
  const now = new Date()
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function mFmtAgo(at: number | null): string {
  if (!at) return '—'
  const sec = Math.max(0, Math.floor((Date.now() - at) / 1000))
  if (sec < 5) return '刚刚'
  if (sec < 60) return `${sec}s 前`
  const min = Math.floor(sec / 60)
  return min < 60 ? `${min}m 前` : `${Math.floor(min / 60)}h 前`
}

function aggregateFromDaily(rows: readonly DailyRollup[]) {
  let samples = 0, timedSamples = 0, inputTokens = 0, cachedTokens = 0, outputTokens = 0, timedOutputTokens = 0, durationMs = 0
  for (const r of rows) {
    samples += r.samples; timedSamples += r.timedSamples
    inputTokens += r.inputTokens; cachedTokens += r.cachedTokens
    outputTokens += r.outputTokens; timedOutputTokens += r.timedOutputTokens; durationMs += r.durationMs
  }
  return {
    samples, timedSamples, inputTokens, cachedTokens, outputTokens,
    cacheHitRate: inputTokens > 0 ? Math.min(1, cachedTokens / inputTokens) : null,
    avgTokPerSec: durationMs > 0 ? timedOutputTokens / (durationMs / 1000) : null,
  }
}

function modelBreakdownFromDaily(rows: readonly DailyRollup[]) {
  const map = new Map<string, { agent: AgentKind; model: string; samples: number; inputTokens: number; cachedTokens: number; outputTokens: number; timedOutputTokens: number; durationMs: number }>()
  for (const r of rows) {
    const key = `${r.agent}::${r.model}`
    let cur = map.get(key)
    if (!cur) {
      cur = { agent: r.agent, model: r.model, samples: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, timedOutputTokens: 0, durationMs: 0 }
      map.set(key, cur)
    }
    cur.samples += r.samples; cur.inputTokens += r.inputTokens; cur.cachedTokens += r.cachedTokens
    cur.outputTokens += r.outputTokens; cur.timedOutputTokens += r.timedOutputTokens; cur.durationMs += r.durationMs
  }
  return [...map.entries()].map(([key, c]) => ({
    key, agent: c.agent, model: c.model, samples: c.samples, outputTokens: c.outputTokens,
    cacheHitRate: c.inputTokens > 0 ? Math.min(1, c.cachedTokens / c.inputTokens) : null,
    avgTokPerSec: c.durationMs > 0 ? c.timedOutputTokens / (c.durationMs / 1000) : null,
  })).sort((a, b) => b.outputTokens - a.outputTokens)
}

function dailyByDay(rows: readonly DailyRollup[]) {
  const map = new Map<string, { day: string; samples: number; inputTokens: number; cachedTokens: number; outputTokens: number; timedOutputTokens: number; durationMs: number }>()
  for (const r of rows) {
    let cur = map.get(r.day)
    if (!cur) {
      cur = { day: r.day, samples: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, timedOutputTokens: 0, durationMs: 0 }
      map.set(r.day, cur)
    }
    cur.samples += r.samples; cur.inputTokens += r.inputTokens; cur.cachedTokens += r.cachedTokens
    cur.outputTokens += r.outputTokens; cur.timedOutputTokens += r.timedOutputTokens; cur.durationMs += r.durationMs
  }
  return [...map.values()].sort((a, b) => b.day.localeCompare(a.day)).map((d) => ({
    day: d.day, samples: d.samples, outputTokens: d.outputTokens,
    cacheHitRate: d.inputTokens > 0 ? Math.min(1, d.cachedTokens / d.inputTokens) : null,
    avgTokPerSec: d.durationMs > 0 ? d.timedOutputTokens / (d.durationMs / 1000) : null,
  }))
}

function chartCard(title: string, headline: string, points: ChartPoint[], color: string, fixedMax?: number, guide?: number) {
  const card = mEl('div', 'm-chart')
  const tip = mEl('div', 'm-tip')
  const head = mEl('div', 'm-chart-head', mEl('span', '', title), mEl('strong', '', headline))
  card.append(head, tip)
  if (points.length < 2) {
    card.append(mEl('div', 'm-empty', points.length === 1 ? points[0].meta : '暂无趋势数据'))
    return card
  }
  const ns = 'http://www.w3.org/2000/svg'
  const w = 320, h = 62, padY = 6
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`)
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('class', 'm-svg')

  const maxVal = fixedMax ?? Math.max(...points.map((p) => p.value), 1) * 1.12
  const xAt = (i: number) => (i / (points.length - 1)) * w
  const yAt = (v: number) => h - padY - Math.max(0, Math.min(1, v / (maxVal || 1))) * (h - padY * 2)

  if (guide !== undefined) {
    const gy = yAt(guide)
    const gl = document.createElementNS(ns, 'line')
    gl.setAttribute('x1', '0'); gl.setAttribute('x2', String(w))
    gl.setAttribute('y1', gy.toFixed(1)); gl.setAttribute('y2', gy.toFixed(1))
    gl.setAttribute('stroke', 'currentColor'); gl.setAttribute('stroke-opacity', '0.18'); gl.setAttribute('stroke-dasharray', '3 3')
    svg.append(gl)
  }

  const lineD = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(p.value).toFixed(1)}`).join(' ')
  const gid = `mg-${Math.random().toString(36).slice(2, 9)}`
  const defs = document.createElementNS(ns, 'defs')
  const grad = document.createElementNS(ns, 'linearGradient')
  grad.setAttribute('id', gid); grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0'); grad.setAttribute('x2', '0'); grad.setAttribute('y2', '1')
  const s1 = document.createElementNS(ns, 'stop'); s1.setAttribute('offset', '0%'); s1.setAttribute('stop-color', color); s1.setAttribute('stop-opacity', '0.26')
  const s2 = document.createElementNS(ns, 'stop'); s2.setAttribute('offset', '100%'); s2.setAttribute('stop-color', color); s2.setAttribute('stop-opacity', '0.02')
  grad.append(s1, s2); defs.append(grad); svg.append(defs)

  const area = document.createElementNS(ns, 'path')
  area.setAttribute('d', `${lineD} L${w},${h} L0,${h} Z`); area.setAttribute('fill', `url(#${gid})`)
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', lineD); path.setAttribute('fill', 'none'); path.setAttribute('stroke', color)
  path.setAttribute('stroke-width', '1.8'); path.setAttribute('vector-effect', 'non-scaling-stroke')
  path.setAttribute('stroke-linejoin', 'round'); path.setAttribute('stroke-linecap', 'round')
  svg.append(area, path)

  const vline = document.createElementNS(ns, 'line')
  vline.setAttribute('y1', '0'); vline.setAttribute('y2', String(h)); vline.setAttribute('stroke', color)
  vline.setAttribute('stroke-opacity', '0.5'); vline.setAttribute('vector-effect', 'non-scaling-stroke'); vline.style.display = 'none'
  const dot = document.createElementNS(ns, 'circle')
  dot.setAttribute('r', '3'); dot.setAttribute('fill', color); dot.style.display = 'none'
  svg.append(vline, dot)

  svg.addEventListener('pointermove', (ev) => {
    const rect = svg.getBoundingClientRect()
    if (rect.width <= 0) return
    const idx = Math.round(Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) * (points.length - 1))
    const pt = points[idx]
    const cx = xAt(idx)
    vline.setAttribute('x1', cx.toFixed(1)); vline.setAttribute('x2', cx.toFixed(1)); vline.style.display = ''
    dot.setAttribute('cx', cx.toFixed(1)); dot.setAttribute('cy', yAt(pt.value).toFixed(1)); dot.style.display = ''
    tip.textContent = `${pt.label} · ${pt.meta}`
    tip.classList.add('show')
  })
  svg.addEventListener('pointerleave', () => {
    vline.style.display = 'none'; dot.style.display = 'none'; tip.classList.remove('show')
  })

  card.append(svg)
  return card
}

export function createMeterPanel(api: OrcaFrameApi, onUpdate: () => void) {
  let snapshot: MeterSnapshot | null = null
  let range: RangeKey = 'session'
  let selectedSessionKey: string | null = null
  let agentFilter: AgentFilter = 'all'
  let viewTab: ViewTab = 'recent'
  let confirmClear = false
  let clearTimer: ReturnType<typeof setTimeout> | undefined
  let loading = false

  function currentSession(): SessionSummary | null {
    const list = snapshot?.sessions ?? []
    if (!list.length) return null
    if (selectedSessionKey) {
      const f = list.find((s) => s.key === selectedSessionKey)
      if (f) return f
    }
    if (snapshot?.activeSessionKey) {
      const f = list.find((s) => s.key === snapshot!.activeSessionKey)
      if (f) return f
    }
    return list[0]
  }

  async function ensureLoaded(force = false) {
    if (loading) return
    if (snapshot && !force) return
    loading = true
    try {
      snapshot = (await api.plugin.request(force ? 'meter.refresh' : 'meter.state', force ? { force: true } : undefined)) as MeterSnapshot
    } catch (err) {
      snapshot = {
        samples: [], daily: [], sessions: [], activeSessionKey: null, sources: [], lastScanAt: null,
        scanning: false, error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      loading = false
      onUpdate()
    }
  }

  async function exportCsv() {
    try {
      const csv = (await api.plugin.request('meter.exportCsv')) as string
      await api.host.call('files.saveAs', {
        suggestedName: `orca-tok-cache-${localDayKey(Date.now())}.csv`,
        mimeType: 'text/csv;charset=utf-8',
        data: csv,
      })
    } catch { /* cancelled */ }
  }

  async function clearAll() {
    if (!confirmClear) {
      confirmClear = true
      if (clearTimer) clearTimeout(clearTimer)
      clearTimer = setTimeout(() => { confirmClear = false; onUpdate() }, 3000)
      onUpdate()
      return
    }
    confirmClear = false
    if (clearTimer) clearTimeout(clearTimer)
    try { snapshot = (await api.plugin.request('meter.clear')) as MeterSnapshot } catch { /* ignore */ }
    onUpdate()
  }

  function applySnapshot(next: MeterSnapshot) {
    snapshot = next
    onUpdate()
  }

  function render(): HTMLElement {
    if (!snapshot && !loading) void ensureLoaded(false)
    const isSession = range === 'session'
    const curSession = isSession ? currentSession() : null
    const cutoff = startOfRange(range)
    const cutoffDay = range === 'all' ? '0000-00-00' : localDayKey(cutoff)

    const samples: MetricSample[] = !snapshot ? [] : isSession
      ? (curSession ? snapshot.samples.filter((s) => s.agent === curSession.agent && s.sessionId === curSession.sessionId) : [])
      : snapshot.samples.filter((s) => s.at >= cutoff && (agentFilter === 'all' || s.agent === agentFilter))

    const dailyRows = !snapshot || isSession ? [] : snapshot.daily.filter((r) => r.day >= cutoffDay && (agentFilter === 'all' || r.agent === agentFilter))
    const sampleStats = aggregateSamples(samples)
    const dailyStats = aggregateFromDaily(dailyRows)
    const stats = !isSession && dailyStats.samples > 0 ? { ...sampleStats, ...dailyStats } : sampleStats
    const daySeries = dailyByDay(dailyRows)

    const wrap = mEl('div', 'meter-root')

    // Topbar
    const rangeSeg = mEl('div', 'm-seg')
    for (const r of RANGES) {
      const b = mEl('button', '', r.label)
      b.type = 'button'
      b.setAttribute('aria-pressed', String(range === r.id))
      b.onclick = () => {
        range = r.id
        if (r.id === 'session') viewTab = 'recent'
        else if (viewTab === 'recent' && r.id !== 'today') viewTab = 'models'
        onUpdate()
      }
      rangeSeg.append(b)
    }

    const refBtn = mEl('button', `icon m-act${snapshot?.scanning ? ' m-spin' : ''}`, svgIcon(ICONS.refresh))
    refBtn.type = 'button'; refBtn.title = '立即扫描'; refBtn.disabled = Boolean(snapshot?.scanning)
    refBtn.onclick = () => void ensureLoaded(true)

    const expBtn = mEl('button', 'icon m-act', svgIcon(ICONS.download))
    expBtn.type = 'button'; expBtn.title = '导出 CSV'; expBtn.disabled = !snapshot?.samples.length
    expBtn.onclick = () => void exportCsv()

    const clrBtn = confirmClear
      ? mEl('button', 'danger m-confirm', '确认')
      : mEl('button', 'icon danger m-act', svgIcon(ICONS.trash))
    clrBtn.type = 'button'; clrBtn.title = confirmClear ? '再次点击清空' : '清空记录'
    clrBtn.disabled = !snapshot?.samples.length && !snapshot?.daily.length
    clrBtn.onclick = () => void clearAll()

    wrap.append(mEl('div', 'm-bar', rangeSeg, mEl('div', 'm-acts', refBtn, expBtn, clrBtn)))
    if (snapshot?.error) wrap.append(mEl('div', 'm-err', snapshot.error))

    // Session selector or Agent filters
    if (isSession) {
      const sesList = snapshot?.sessions ?? []
      if (sesList.length > 0) {
        const sel = mEl('select', 'm-sel')
        for (const s of sesList) {
          const opt = document.createElement('option')
          opt.value = s.key
          opt.textContent = `${s.key === snapshot?.activeSessionKey ? '● ' : ''}${agentLabels[s.agent]} · ${shortModel(s.model)} · ${s.steps}步 · ${mFmtTime(s.lastAt)}`
          opt.selected = curSession?.key === s.key
          sel.append(opt)
        }
        sel.onchange = () => { selectedSessionKey = sel.value === snapshot?.activeSessionKey ? null : sel.value; onUpdate() }
        wrap.append(mEl('div', 'm-ses', mEl('span', `m-dot ${curSession?.agent ?? 'codex'}`), sel))
      }
    } else {
      const filters = mEl('div', 'm-filters')
      const allBtn = mEl('button', 'm-pill', '全部')
      allBtn.type = 'button'; allBtn.setAttribute('aria-pressed', String(agentFilter === 'all'))
      allBtn.onclick = () => { agentFilter = 'all'; onUpdate() }
      filters.append(allBtn)
      const agents: AgentKind[] = ['codex', 'claude', 'antigravity']
      if (snapshot?.samples.some((s) => s.agent === 'proxy') || snapshot?.daily.some((d) => d.agent === 'proxy')) agents.push('proxy')
      for (const a of agents) {
        const p = mEl('button', 'm-pill', mEl('span', `m-dot ${a}`), agentLabels[a])
        p.type = 'button'; p.setAttribute('aria-pressed', String(agentFilter === a))
        p.onclick = () => { agentFilter = agentFilter === a ? 'all' : a; onUpdate() }
        filters.append(p)
      }
      wrap.append(filters)
    }

    // KPI grid
    const effSpeed = isSession && curSession ? (curSession.lastTokPerSec ?? curSession.avgTokPerSec) : stats.avgTokPerSec
    const effCache = isSession && curSession ? curSession.cacheHitRate : stats.cacheHitRate
    const effOut = isSession && curSession ? curSession.outputTokens : stats.outputTokens
    const effIn = isSession && curSession ? curSession.inputTokens : stats.inputTokens
    const effCached = isSession && curSession ? curSession.cachedTokens : stats.cachedTokens
    const effSteps = isSession && curSession ? curSession.steps : stats.samples
    const effTimed = isSession && curSession ? curSession.timedSteps : stats.timedSamples
    const cTone = cacheTone(effCache)
    const prefix = isSession && curSession?.lastTokPerSec !== null && curSession?.lastPrecision === 's' ? '≈' : ''

    const track = mEl('div', 'm-track')
    const fill = mEl('div', `m-fill ${cTone || 'ok'}`)
    fill.style.width = effCache !== null ? `${Math.round(effCache * 100)}%` : '0%'
    track.append(fill)

    wrap.append(mEl('div', 'm-kpis',
      mEl('div', 'm-kpi',
        mEl('div', 'm-klbl', isSession ? '最新速率' : '实测均速', mEl('span', '', effTimed ? `${effTimed} 步` : '')),
        mEl('div', 'm-kval', `${prefix}${formatTokPerSec(effSpeed)}`, mEl('span', 'm-kunit', 'tok/s')),
        mEl('div', 'm-ksub', isSession && curSession
          ? `均速 ${formatTokPerSec(curSession.avgTokPerSec)}${curSession.lastDurationMs ? ` · ${(curSession.lastDurationMs / 1000).toFixed(1)}s` : ''}`
          : `P50 ${formatTokPerSec(stats.p50TokPerSec)} · 峰 ${formatTokPerSec(stats.peakTokPerSec)}`),
      ),
      mEl('div', 'm-kpi',
        mEl('div', 'm-klbl', isSession ? '本对话缓存率' : '缓存率',
          mEl('span', '', isSession && curSession?.lastCacheHitRate !== null && curSession ? `最新 ${Math.round(curSession.lastCacheHitRate * 100)}%` : '')),
        mEl('div', `m-kval${cTone ? ` m-${cTone}` : ''}`, formatRate(effCache)),
        track,
      ),
      mEl('div', 'm-kpi',
        mEl('div', 'm-klbl', '输出 Token'),
        mEl('div', 'm-kval', formatTokens(effOut)),
        mEl('div', 'm-ksub', `入 ${formatTokens(effIn)}`),
      ),
      mEl('div', 'm-kpi',
        mEl('div', 'm-klbl', '记录步数'),
        mEl('div', 'm-kval', String(effSteps)),
        mEl('div', 'm-ksub', `命中 ${formatTokens(effCached)}`),
      ),
    ))

    // Charts
    const useDaily = (range === '30d' || range === 'all') && daySeries.length >= 3
    const speedPts: ChartPoint[] = []
    const cachePts: ChartPoint[] = []
    if (useDaily) {
      for (const d of [...daySeries].reverse()) {
        if (d.avgTokPerSec !== null) speedPts.push({ label: d.day.slice(5), value: d.avgTokPerSec, meta: `${formatTokPerSec(d.avgTokPerSec)} tok/s` })
        if (d.cacheHitRate !== null) cachePts.push({ label: d.day.slice(5), value: d.cacheHitRate * 100, meta: formatRate(d.cacheHitRate) })
      }
    } else {
      for (const s of samples.filter((x) => x.tokPerSec !== null).slice(0, 60).reverse()) {
        speedPts.push({ label: mFmtTime(s.at), value: s.tokPerSec!, meta: `${s.precision === 's' ? '≈' : ''}${formatTokPerSec(s.tokPerSec)} tok/s · ${shortModel(s.model)}` })
      }
      for (const s of samples.filter((x) => x.cacheHitRate !== null).slice(0, 60).reverse()) {
        cachePts.push({ label: mFmtTime(s.at), value: s.cacheHitRate! * 100, meta: `${formatRate(s.cacheHitRate)} · ${shortModel(s.model)}` })
      }
    }
    const colorAgent = isSession ? curSession?.agent : agentFilter
    const speedColor = colorAgent === 'claude' ? 'var(--mc-claude)' : colorAgent === 'antigravity' ? 'var(--mc-agy)' : colorAgent === 'proxy' ? 'var(--mc-proxy)' : 'var(--mc-codex)'
    wrap.append(
      chartCard(
        useDaily ? '日均速率' : isSession ? '本对话每步速率' : '速率趋势',
        `${formatTokPerSec(isSession && curSession ? curSession.avgTokPerSec : stats.avgTokPerSec)} tok/s`,
        speedPts, speedColor,
      ),
      chartCard(
        useDaily ? '日缓存率' : isSession ? '本对话每步缓存率' : '缓存率趋势',
        formatRate(effCache), cachePts, 'var(--mc-ok)', 100, 80,
      ),
    )

    // Sub-tabs
    const viewSeg = mEl('div', 'm-seg')
    for (const v of VIEWS) {
      if (isSession && v.id === 'daily') continue
      const b = mEl('button', '', v.label)
      b.type = 'button'; b.setAttribute('aria-pressed', String(viewTab === v.id))
      b.onclick = () => { viewTab = v.id; onUpdate() }
      viewSeg.append(b)
    }
    wrap.append(viewSeg)

    // Table
    const tw = mEl('div', 'm-tw')
    if (viewTab === 'models') {
      const rows = !isSession && dailyRows.length ? modelBreakdownFromDaily(dailyRows) : buildModelBreakdown(samples)
      if (!rows.length) tw.append(mEl('div', 'm-empty', snapshot ? '当前范围无记录' : '正在读取本地会话…'))
      else {
        const t = mEl('table', 'm-t m-models')
        t.append(mEl('thead', '', mEl('tr', '', mEl('th', '', '模型'), mEl('th', 'num', 'tok/s'), mEl('th', 'num', '缓存'), mEl('th', 'num', '输出'), mEl('th', 'num', '步'))))
        const tb = mEl('tbody')
        for (const r of rows) {
          const tn = cacheTone(r.cacheHitRate)
          const mt = mEl('div', 'm-mtrack')
          const mf = mEl('div', `m-fill ${tn || 'ok'}`); mf.style.width = r.cacheHitRate !== null ? `${Math.round(r.cacheHitRate * 100)}%` : '0%'
          mt.append(mf)
          tb.append(mEl('tr', '',
            mEl('td', '', mEl('div', 'm-mcell', mEl('span', `m-dot ${r.agent}`), mEl('span', 'm-mname', shortModel(r.model)))),
            mEl('td', 'num', formatTokPerSec(r.avgTokPerSec)),
            mEl('td', 'num', mEl('div', 'm-mbar', mEl('span', tn ? `m-${tn}` : '', formatRate(r.cacheHitRate)), mt)),
            mEl('td', 'num', formatTokens(r.outputTokens)),
            mEl('td', 'num', String(r.samples)),
          ))
        }
        t.append(tb); tw.append(t)
      }
    } else if (viewTab === 'recent') {
      const list = samples.slice(0, 80)
      if (!list.length) tw.append(mEl('div', 'm-empty', snapshot ? '当前范围无明细' : '正在读取本地会话…'))
      else {
        const t = mEl('table', 'm-t m-recent')
        t.append(mEl('thead', '', mEl('tr', '', mEl('th', '', '时间'), mEl('th', '', '模型'), mEl('th', 'num', 'tok/s'), mEl('th', 'num', '缓存'), mEl('th', 'num', '出'))))
        const tb = mEl('tbody')
        for (const s of list) {
          const tn = cacheTone(s.cacheHitRate)
          const sp = mEl('td', 'num')
          if (s.tokPerSec !== null && s.precision === 's') sp.append(mEl('span', 'm-approx', '≈'))
          sp.append(formatTokPerSec(s.tokPerSec))
          if (s.durationMs !== null) sp.title = `${(s.durationMs / 1000).toFixed(2)}s`
          const ct = mEl('td', `num${tn ? ` m-${tn}` : ''}`, formatRate(s.cacheHitRate))
          ct.title = `${formatTokens(s.cachedTokens)} / ${formatTokens(s.inputTokens)}`
          tb.append(mEl('tr', '',
            mEl('td', 'mono', mFmtTime(s.at)),
            mEl('td', '', mEl('div', 'm-mcell', mEl('span', `m-dot ${s.agent}`), mEl('span', 'm-mname', shortModel(s.model)))),
            sp, ct, mEl('td', 'num', formatTokens(s.outputTokens)),
          ))
        }
        t.append(tb); tw.append(t)
      }
    } else {
      if (!daySeries.length) tw.append(mEl('div', 'm-empty', '当前范围无日汇总'))
      else {
        const t = mEl('table', 'm-t m-daily')
        t.append(mEl('thead', '', mEl('tr', '', mEl('th', '', '日期'), mEl('th', 'num', '均速'), mEl('th', 'num', '缓存'), mEl('th', 'num', '输出'), mEl('th', 'num', '步'))))
        const tb = mEl('tbody')
        for (const d of daySeries) {
          const tn = cacheTone(d.cacheHitRate)
          tb.append(mEl('tr', '',
            mEl('td', 'mono', d.day.slice(5)),
            mEl('td', 'num', formatTokPerSec(d.avgTokPerSec)),
            mEl('td', `num${tn ? ` m-${tn}` : ''}`, formatRate(d.cacheHitRate)),
            mEl('td', 'num', formatTokens(d.outputTokens)),
            mEl('td', 'num', String(d.samples)),
          ))
        }
        t.append(tb); tw.append(t)
      }
    }
    wrap.append(tw)

    // Footer
    const srcs = mEl('div', 'm-srcs')
    for (const s of snapshot?.sources ?? []) {
      if (s.agent === 'proxy' && !s.available) continue
      srcs.append(mEl('span', `m-src${s.available ? '' : ' off'}`, mEl('span', `m-dot ${s.agent}`), `${agentLabels[s.agent]} ${s.files}`))
    }
    wrap.append(mEl('div', 'm-foot', srcs, mEl('span', '', snapshot?.scanning ? '扫描中…' : mFmtAgo(snapshot?.lastScanAt ?? null))))
    return wrap
  }

  return { render, applySnapshot, ensureLoaded }
}
