import type { OrcaFrameApi } from 'orca/frame'
import type {
  AccountState, Channel, ChannelBilling, ChannelDraft, CodexContext,
  LedgerEntry, MediaChannel, MediaDraft, MediaKind, Platform, RoutePolicy, SwitcherState,
} from './protocol.ts'
import { assignChannelTags, codexContextLimits, mediaProtocols, normalizeChannelTag, officialDirectId, officialDirectName } from './protocol.ts'
import { panelStyle } from './panel-style.ts'
import { brandIcons } from './nav-icons.ts'
import { createMeterPanel } from './meter-panel.ts'
import type { MeterSnapshot } from './meter-types.ts'

const tabs = [
  { id: 'openai', label: 'Codex (OpenAI)' },
  { id: 'anthropic', label: 'Claude Code' },
  { id: 'grok', label: 'Grok (xAI)' },
  { id: 'antigravity', label: '反重力 (Antigravity)' },
  { id: 'media', label: '生图 / 生视频（内置 MCP）', path: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm-.8 11L8 11l4 4 3-3 5.7 5.7M15 8h.01' },
  { id: 'billing', label: '余额监测与花费记录', path: 'M3 7a2 2 0 0 1 2-2h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V7Zm0 2h17M15 13h3' },
  { id: 'hits', label: '最近命中', path: 'M22 12h-4l-3 9L9 3l-3 9H2' },
  { id: 'meter', label: '速率与缓存', path: 'M12 14l4-4M3.34 19a10 10 0 1 1 17.32 0' },
] as const

const platformLabels: Record<Platform, string> = { openai: 'Codex', anthropic: 'Claude', grok: 'Grok' }

const actionIcons = {
  add: 'M12 5v14M5 12h14',
  settings: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  up: 'm5 14 7-7 7 7',
  down: 'm5 10 7 7 7-7',
  test: 'M4 16a8 8 0 1 1 16 0M12 14l4-5M5 18h14',
  edit: 'm4 16 12-12 4 4L8 20H4Zm10-10 4 4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5',
  refresh: 'M20 11a8 8 0 1 0-2 6m2-13v7h-7',
}

type Tab = typeof tabs[number]['id']
type Context = { workspaceId?: string; displayName: string } | null
const codexFields = [
  { key: 'modelContextWindow', label: '上下文窗口', presets: [['默认', null], ['256K', 262144], ['512K', 524288], ['1M', 1000000]] },
  { key: 'projectDocMaxBytes', label: '指令文档上限', presets: [['默认', null], ['128 KiB', 131072], ['512 KiB', 524288], ['1 MiB', 1048576]] },
] as const

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: (Node | string)[]) {
  const node = document.createElement(tag)
  node.className = className
  node.append(...children)
  return node
}

function svg(path: string, size: number) {
  const ns = 'http://www.w3.org/2000/svg'
  const icon = document.createElementNS(ns, 'svg')
  for (const [key, value] of Object.entries({
    viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none',
    stroke: 'currentColor', 'stroke-width': size > 16 ? '1.55' : '1.75',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) icon.setAttribute(key, value)
  const shape = document.createElementNS(ns, 'path')
  shape.setAttribute('d', path)
  icon.append(shape)
  return icon
}

type RowActions = {
  select: () => Promise<SwitcherState>
  quick?: () => Promise<SwitcherState>
  move: (step: number) => Promise<SwitcherState>
  test?: () => Promise<unknown>
  remove?: () => Promise<SwitcherState>
}

function parseModelList(raw: string): string[] {
  const seen = new Set<string>()
  const models: string[] = []
  for (const part of raw.split(/[\s,，;；]+/)) {
    const item = part.trim()
    if (!item) continue
    const key = item.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    models.push(item)
  }
  return models
}

function activeChainIds(policy: RoutePolicy): string[] {
  if (policy.mode === 'direct') return policy.channelIds.length ? [...policy.channelIds] : [officialDirectId]
  return [...policy.channelIds]
}

function currencySymbol(unit?: string): string {
  return unit?.toUpperCase() === 'CNY' || unit?.toUpperCase() === 'RMB' ? '¥' : '$'
}

function fmtMoney(amount: number | null | undefined, unit?: string, digits = 2): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  const sym = currencySymbol(unit)
  const abs = Math.abs(amount)
  const d = digits > 2 || (abs > 0 && abs < 0.01) ? 4 : digits
  return `${sym}${amount.toFixed(d)}`
}

function fmtTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return String(count)
}

function fmtTime(at: number): string {
  const dt = new Date(at)
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}:${String(dt.getSeconds()).padStart(2, '0')}`
}

function fmtAgo(at: number | null): string {
  if (!at) return '尚未刷新'
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000))
  return seconds < 10 ? '刚刚' : seconds < 60 ? `${seconds} 秒前`
    : seconds < 3600 ? `${Math.floor(seconds / 60)} 分钟前` : `${Math.floor(seconds / 3600)} 小时前`
}

function localDateKey(timestamp: number): string {
  const dt = new Date(timestamp)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

export function mountPanel(api: OrcaFrameApi) {
  let tab: Tab = 'openai'
  let mediaKind: MediaKind = 'image'
  let billingView: 'balance' | 'ledger' = 'balance'
  let ledgerRange: 'today' | '7d' | 'all' = 'today'
  let hitsFilter: 'all' | Platform = 'all'
  let workspaceScope = false
  let context: Context = null
  let state: SwitcherState | undefined
  let accounts: AccountState | undefined
  let pending = false
  let loadingAccounts = false
  let refreshingBilling = false
  let notice = ''
  let importSummary = ''
  let refreshOpenDialog: (() => void) | null = null

  const style = el('style', '', panelStyle)
  const nav = el('nav')
  nav.setAttribute('aria-label', '渠道平台')
  const status = el('header', 'status')
  const message = el('div', 'notice error')
  message.setAttribute('role', 'status')
  const updateBanner = el('div', 'update-banner')
  updateBanner.hidden = true
  const main = el('main')
  const dialog = el('dialog', 'dialog')
  const scroll = new Map<Tab, number>()
  document.head.append(style)
  document.body.replaceChildren(el('div', 'shell', nav, el('div', 'stage', status, updateBanner, message, main)), dialog)

  function report(error: unknown) {
    notice = error instanceof Error ? error.message : '操作失败'
    renderNotice()
  }

  function renderNotice() {
    message.textContent = notice || state?.proxyError || importSummary
    message.classList.toggle('error', !!(notice || state?.proxyError))
    message.hidden = !message.textContent
  }

  async function copyUpdateCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command)
      notice = '已复制更新命令'
    } catch {
      notice = `请运行：${command}`
    }
    renderNotice()
  }

  function renderUpdateBanner() {
    const u = state?.update
    if (!u?.hasUpdate || !u.latestVersion) {
      updateBanner.hidden = true
      updateBanner.replaceChildren()
      return
    }
    updateBanner.hidden = false
    updateBanner.replaceChildren(
      el('div', 'cluster spread',
        el('strong', 'small', `新版本 v${u.latestVersion}`),
        el('div', 'cluster',
          button('复制更新命令', () => { void copyUpdateCommand(u.updateCommand) }),
          ...(u.releaseUrl ? [button('查看', () => {
            void api.shell?.openExternal(u.releaseUrl!).catch(() => {
              notice = `请打开 ${u.releaseUrl}`
              renderNotice()
            })
          })] : []),
        ),
      ),
    )
  }

  async function runUpdateCheck(force: boolean) {
    if (!state) return
    state = { ...state, update: { ...state.update, checking: true, ...(force ? { error: null } : {}) } }
    renderUpdateBanner()
    if (dialog.open) refreshOpenDialog?.()
    try {
      const next = await api.plugin.request('update.check', { force })
      if (state) state = { ...state, update: next }
    } catch {
      if (state) state = { ...state, update: { ...state.update, checking: false, error: '检查更新失败，请稍后重试' } }
    }
    renderUpdateBanner()
    if (dialog.open) refreshOpenDialog?.()
  }

  function accept(next: SwitcherState) {
    if (!state || state.revision <= next.revision) {
      state = next
      render()
      if (dialog.open) refreshOpenDialog?.()
    }
  }

  function refresh() {
    return api.plugin.request('channels.state').then(accept, report)
  }

  async function perform(action: () => Promise<unknown>) {
    if (pending) return false
    pending = true
    notice = ''
    importSummary = ''
    renderNotice()
    try {
      await action()
      return true
    } catch (error) {
      report(error)
      return false
    } finally {
      pending = false
      render()
    }
  }

  function button(label: string, press: () => unknown, className = '', icon?: keyof typeof actionIcons, disabled = false) {
    const control = el('button', className, ...(icon ? [svg(actionIcons[icon], 14)] : [label]))
    control.type = 'button'
    control.disabled = disabled
    if (icon) {
      control.title = label
      control.setAttribute('aria-label', label)
    }
    control.onclick = () => { void press() }
    return control
  }

  function changed(action: () => Promise<SwitcherState>) {
    return perform(async () => accept(await action()))
  }

  function loadAccounts() {
    if (loadingAccounts) return
    loadingAccounts = true
    render()
    void api.plugin.request('antigravity.list').then((next) => { accounts = next }, report).finally(() => {
      loadingAccounts = false
      render()
    })
  }

  function refreshBilling(channelId?: string) {
    if (refreshingBilling) return
    refreshingBilling = true
    notice = ''
    render()
    void api.plugin.request('billing.refresh', channelId ? { channelId } : undefined)
      .then(accept, report)
      .finally(() => {
        refreshingBilling = false
        render()
      })
  }

  const meterView = createMeterPanel(api, () => { if (tab === 'meter') render() })

  for (const item of tabs) {
    if (item.id === 'media') nav.append(el('hr'))
    const control = button(item.label, () => {
      if (tab === item.id) return
      scroll.set(tab, main.scrollTop)
      tab = item.id
      notice = ''
      importSummary = ''
      render()
      main.scrollTop = scroll.get(tab) ?? 0
      if (tab === 'antigravity' && !accounts) loadAccounts()
      if (tab === 'meter') void meterView.ensureLoaded(false)
      if (tab === 'billing' && state && (!state.billing?.lastRefreshedAt || Date.now() - state.billing.lastRefreshedAt > 5 * 60_000)) {
        refreshBilling()
      }
    })
    const icon = 'path' in item ? svg(item.path, 20) : document.importNode(
      new DOMParser().parseFromString(brandIcons[item.id], 'image/svg+xml').documentElement, true,
    )
    icon.setAttribute('aria-hidden', 'true')
    control.replaceChildren(icon)
    control.title = item.label
    control.setAttribute('aria-label', item.label)
    control.dataset.tab = item.id
    nav.append(control)
  }

  function segmented(options: { label: string; current: boolean; press: () => void; disabled?: boolean; dot?: string }[]) {
    return el('div', 'segment', ...options.map(({ label, current, press, disabled, dot }) => {
      const control = button(label, press, '', undefined, disabled)
      if (dot) control.append(el('span', `dot ${dot}`))
      control.setAttribute('aria-pressed', String(current))
      return control
    }))
  }

  function confirmRemove(name: string, action: NonNullable<RowActions['remove']>) {
    dialog.replaceChildren(el('div', 'stack',
      el('strong', '', `删除「${name}」？`),
      el('div', 'cluster',
        button('取消', () => dialog.close()),
        button('删除', async () => { if (await changed(action)) dialog.close() }, 'danger'),
      ),
    ))
    dialog.showModal()
  }

  type OfficialCardItem = {
    id: typeof officialDirectId
    name: string
    official: true
    detail: string
    allowedModels?: string[]
  }

  type CardLayout = {
    rankLabel?: string
    primaryLabel?: string
    setPrimaryLabel?: string
    disableUp?: boolean
    disableDown?: boolean
    disabled?: boolean
    lockedAction?: { label: string; press: () => void; primary?: boolean }
    extraRow?: HTMLElement
  }

  function channelCard(channel: Channel | MediaChannel | OfficialCardItem, index: number, length: number,
    actions: RowActions, edit: () => void, modelSuffix?: string, billingInfo?: ChannelBilling, lowThreshold = 10,
    layout?: CardLayout) {
    const disabled = !!layout?.disabled
    const order = disabled ? 0 : index + 1
    const check = el('input')
    check.type = 'checkbox'
    check.checked = order > 0
    check.disabled = disabled
    check.setAttribute('aria-label', `${channel.name} 加入聚合链`)
    check.onchange = () => void changed(actions.select)
    const title = el('div', 'cluster', check, el('strong', '', channel.name))
    if (order) {
      title.append(el('span', 'rank', layout?.rankLabel ?? (order === 1 ? '#1 主' : `#${order} 备${order - 1}`)))
    }
    const detail = 'official' in channel
      ? channel.detail
      : 'protocol' in channel ? `${channel.defaultModel} · ${channel.protocol}` : channel.baseUrl
    const leftControls = el('div', 'cluster')
    const { quick, test, remove } = actions
    if (disabled && layout?.lockedAction) {
      leftControls.append(button(
        layout.lockedAction.label,
        layout.lockedAction.press,
        layout.lockedAction.primary ? 'primary' : '',
      ))
    } else if (quick) {
      leftControls.append(button(
        index === 0 && !disabled ? (layout?.primaryLabel ?? '当前默认') : (layout?.setPrimaryLabel ?? '设为默认'),
        () => changed(quick), '', undefined, disabled || index === 0))
    }
    if (order && length > 1) {
      leftControls.append(button('上移', () => changed(() => actions.move(-1)), 'icon', 'up', layout?.disableUp ?? index === 0))
      leftControls.append(button('下移', () => changed(() => actions.move(1)), 'icon', 'down', layout?.disableDown ?? order === length))
    }
    if (test) leftControls.append(button('测速', () => perform(test), 'icon', 'test', disabled))
    leftControls.append(button('编辑', edit, 'icon', 'edit', disabled))
    const controls = remove
      ? el('div', 'card-actions', leftControls, button('删除', () => confirmRemove(channel.name, remove), 'icon danger card-delete', 'trash'))
      : el('div', 'card-actions', leftControls)
    const card = el('article', disabled ? 'card disabled' : order ? 'card selected' : 'card', title, el('div', 'muted small', detail), controls)
    if (layout?.extraRow) card.insertBefore(layout.extraRow, controls)
    if (billingInfo?.ok) {
      const rem = billingInfo.remaining ?? billingInfo.balance
      const isLow = rem !== null && lowThreshold > 0 && rem < lowThreshold
      const balText = rem !== null ? `余 ${fmtMoney(rem, billingInfo.unit)}` : (billingInfo.planName ?? '不限额')
      const todayText = billingInfo.today ? ` · 今日 ${fmtMoney(billingInfo.today.actualCost, billingInfo.unit)}` : ''
      card.insertBefore(el('div', `small ${isLow ? 'bal-low' : 'bal-ok'}`, `${balText}${todayText}`), controls)
    }
    const allowedList = 'allowedModels' in channel && channel.allowedModels?.length ? channel.allowedModels.join(', ') : ''
    if (modelSuffix || allowedList) {
      const parts = [modelSuffix ? `模型后缀 -${modelSuffix}` : '', allowedList ? `仅保留：${allowedList}` : ''].filter(Boolean)
      const badge = el('div', 'model-filter small', parts.join(' · '))
      badge.title = allowedList || parts.join(' · ')
      card.insertBefore(badge, controls)
    }
    if ('note' in channel && channel.note) card.insertBefore(el('div', 'muted small', channel.note), controls)
    if ('lastCheck' in channel && channel.lastCheck) {
      const result = channel.lastCheck
      title.append(el('span', result.ok ? 'muted small' : 'error small',
        result.ok ? `${result.latencyMs} ms` : result.message))
    }
    return card
  }

  function reorder(chain: string[], index: number, step: number) {
    const next = [...chain]
    const swap = index + step
    if (index >= 0 && swap >= 0 && swap < next.length) [next[index], next[swap]] = [next[swap], next[index]]
    return next
  }

  function platformTags(platform: Platform, snapshot: SwitcherState): Map<string, { tag: string; displayTag: string }> {
    const officialSuffix = snapshot.officialModelSuffix?.[platform]
    const tagged = assignChannelTags([
      ...snapshot.channels.filter((channel) => channel.platform === platform).map((c) => ({
        id: c.id, name: c.name, ...(c.modelSuffix ? { modelSuffix: c.modelSuffix } : {}),
      })),
      { id: officialDirectId, name: officialDirectName, official: true, ...(officialSuffix ? { modelSuffix: officialSuffix } : {}) },
    ])
    return new Map(tagged.map((item) => [item.id, { tag: item.tag, displayTag: item.displayTag }]))
  }

  function routeSummary(platform: Platform, snapshot: SwitcherState, policy: RoutePolicy): string {
    const ids = activeChainIds(policy)
    if (!ids.length) return '未选择渠道'
    if (ids.length === 1 && ids[0] === officialDirectId) return '官方直连（原生）'
    const labelOf = (id: string) => {
      if (id === officialDirectId) return '官方直连'
      const item = snapshot.channels.find((channel) => channel.id === id)
      return item?.name ?? ''
    }
    if (ids[0] === officialDirectId) {
      const stacked = ids.slice(1).map(labelOf).filter(Boolean)
      return stacked.length ? `默认 官方直连 + 叠加 ${stacked.join(' / ')}` : '官方直连'
    }
    const chain = ids.map((id, index) => {
      const name = labelOf(id)
      return name ? `#${index + 1} ${name}` : ''
    }).filter(Boolean)
    return chain.join(' → ') || '未选择渠道'
  }

  function openGlobalSettings(platform: Platform) {
    const snapshot = state
    if (!snapshot) return
    const dialogError = el('div', 'small error')
    dialogError.setAttribute('role', 'status')
    const dynamicBox = el('div', 'stack')
    let inlinePending = false

    async function runInline(action: () => Promise<SwitcherState>) {
      if (inlinePending) return
      inlinePending = true
      dialogError.textContent = ''
      try {
        accept(await action())
      } catch (error) {
        dialogError.textContent = error instanceof Error ? error.message : '操作失败'
      } finally {
        inlinePending = false
      }
    }

    function renderDynamic(current: SwitcherState) {
      const policy = current.globalRoutes[platform]
      const ids = activeChainIds(policy)
      const tags = platformTags(platform, current)
      const nodes: Node[] = [
        el('div', 'small', `生效：${routeSummary(platform, current, policy)}`),
      ]
      if (platform !== 'grok') {
        const config = current.localConfig[platform]
        const sync = el('input')
        sync.type = 'checkbox'
        sync.checked = current.syncLocalConfig[platform]
        const toggle = (enabled: boolean) => runInline(() => api.plugin.request('localConfig.sync', { platform, enabled }))
        sync.onchange = () => void toggle(sync.checked)
        const labels = {
          plugin: `本机配置已接入 ${current.port}`,
          official: '本机配置：官方直连',
          other: config.target ? `本机配置指向 ${config.target.replace(/^https?:\/\//, '')}` : '本机配置使用其他渠道',
          missing: '本机配置文件缺失',
          unreadable: '无法读取本机配置',
        }
        const offerConnect = config.status !== 'plugin' && (policy.mode === 'proxy'
          ? policy.channelIds.length > 0 : config.status !== 'official' && config.status !== 'missing')
        nodes.push(el('div', 'dialog-section',
          el('div', 'small ' + (config.status === 'plugin' ? 'connected' : config.status === 'other' ? 'config-other' : 'muted'),
            labels[config.status]),
          el('div', 'cluster',
            ...(offerConnect ? [button('一键接入', () => toggle(true))] : []),
            ...(config.hasBackup ? [button('还原', () => runInline(() => api.plugin.request('localConfig.restore', { platform })))] : []),
            el('label', 'cluster', sync, '同步全局配置')),
        ))
      }
      if (platform === 'openai') {
        const suffixEnabled = current.modelSuffixEnabled?.openai !== false
        const stackedSuffixes = policy.mode === 'proxy'
          ? ids.slice(1).map((id) => tags.get(id)?.tag).filter((t): t is string => !!t).map((t) => `-${t}`)
          : []
        const previewText = policy.mode === 'direct'
          ? '原生直连'
          : suffixEnabled && stackedSuffixes.length
            ? `${ids[0] === officialDirectId ? '默认原生' : '默认裸名'} · ${stackedSuffixes.join(' / ')}`
            : (ids[0] === officialDirectId ? '默认原生' : '裸模型')
        const suffixToggle = el('input')
        suffixToggle.type = 'checkbox'
        suffixToggle.name = 'modelSuffixEnabled'
        suffixToggle.checked = suffixEnabled
        suffixToggle.onchange = () => void runInline(() => api.plugin.request('channels.modelSuffixEnabled', {
          platform: 'openai', enabled: suffixToggle.checked,
        }))
        nodes.push(el('div', 'dialog-section',
          el('div', 'cluster spread',
            el('label', 'cluster', suffixToggle, '叠加渠道后缀'),
            el('span', 'muted small mono', previewText),
          ),
        ))
      }
      const u = current.update
      if (u) {
        const stateText = u.checking
          ? '检查中…'
          : u.error
            ? u.error
            : u.hasUpdate && u.latestVersion
              ? `新版本 v${u.latestVersion}`
              : u.checkedAt
                ? '已是最新'
                : ''
        const stateClass = u.error ? 'error' : u.hasUpdate ? 'connected' : 'muted'
        const checkBtn = button(u.checking ? '检查中' : '检查更新', () => { void runUpdateCheck(true) })
        checkBtn.disabled = u.checking
        nodes.push(el('div', 'dialog-section',
          el('div', 'cluster spread',
            el('div', 'cluster',
              el('span', 'small mono', `v${u.currentVersion}`),
              ...(stateText ? [el('span', `small ${stateClass}`, stateText)] : []),
            ),
            el('div', 'cluster',
              checkBtn,
              ...(u.hasUpdate ? [button('复制命令', () => { void copyUpdateCommand(u.updateCommand) })] : []),
              ...(u.hasUpdate && u.releaseUrl ? [button('查看', () => {
                void api.shell?.openExternal(u.releaseUrl!).catch(() => {
                  dialogError.textContent = `请打开 ${u.releaseUrl}`
                })
              })] : []),
            ),
          ),
        ))
      }
      dynamicBox.replaceChildren(...nodes)
    }

    renderDynamic(snapshot)
    refreshOpenDialog = () => { if (state) renderDynamic(state) }

    if (platform !== 'openai') {
      dialog.replaceChildren(el('div', 'stack',
        el('strong', '', `全局默认设置 · ${platformLabels[platform]}`),
        dynamicBox,
        dialogError,
        el('div', 'cluster', button('关闭', () => dialog.close())),
      ))
      dialog.showModal()
      return
    }

    const form = el('form', 'stack context-settings',
      el('strong', '', `全局默认设置 · ${platformLabels[platform]}`),
      dynamicBox,
    )
    const contextSection = el('div', 'dialog-section')
    const fields = codexFields.map(({ key, label, presets }) => {
      const name = 'codex-' + key
      const field = el('input')
      field.type = 'number'
      field.id = name
      field.name = key
      field.min = String(codexContextLimits[key].min)
      field.max = String(codexContextLimits[key].max)
      field.step = '1'
      field.placeholder = '默认'
      field.inputMode = 'numeric'
      field.value = String(snapshot.codexContext[key] ?? '')
      const choices = presets.map(([text, value]) => {
        const control = button(text, () => {
          field.value = value === null ? '' : String(value)
          refreshPresets()
        })
        return { control, value }
      })
      function refreshPresets() {
        for (const { control, value } of choices) {
          const selected = value === null ? field.value === '' && !field.validity.badInput : field.valueAsNumber === value
          control.setAttribute('aria-pressed', String(selected))
        }
      }
      field.oninput = refreshPresets
      refreshPresets()
      const caption = el('label', '', label)
      caption.htmlFor = name
      contextSection.append(el('div', 'context-field', caption, field,
        el('div', 'cluster context-presets', ...choices.map(({ control }) => control))))
      return { key, field }
    })
    form.append(contextSection)
    const submit = el('button', 'primary', '保存上下文')
    submit.type = 'submit'
    form.append(dialogError, el('div', 'cluster', submit, button('关闭', () => dialog.close())))
    form.onsubmit = async (event) => {
      event.preventDefault()
      if (submit.disabled) return
      submit.disabled = true
      dialogError.textContent = ''
      try {
        const [windowSize, documentSize] = fields.map(({ field }) => field.value === '' ? null : field.valueAsNumber)
        const input: CodexContext = { modelContextWindow: windowSize, projectDocMaxBytes: documentSize }
        accept(await api.plugin.request('localConfig.updateCodexContext', input))
        dialog.close()
      } catch (error) {
        dialogError.textContent = error instanceof Error ? error.message : '保存失败'
      } finally {
        submit.disabled = false
      }
    }
    dialog.replaceChildren(form)
    dialog.showModal()
  }

  function openWorkspaceSettings(platform: Platform) {
    const workspaceId = context?.workspaceId
    if (!state || !workspaceId) return
    const dialogError = el('div', 'small error')
    dialogError.setAttribute('role', 'status')
    const dynamicBox = el('div', 'stack')
    let resetting = false

    async function resetOverride() {
      if (resetting) return
      resetting = true
      dialogError.textContent = ''
      try {
        accept(await api.plugin.request('channels.route', { platform, policy: null, workspaceId }))
      } catch (error) {
        dialogError.textContent = error instanceof Error ? error.message : '操作失败'
      } finally {
        resetting = false
      }
    }

    function renderDynamic(current: SwitcherState) {
      const override = Object.hasOwn(current.workspaceOverrides, workspaceId)
        ? current.workspaceOverrides[workspaceId][platform] : undefined
      const policy = override ?? current.globalRoutes[platform]
      dynamicBox.replaceChildren(
        el('div', 'cluster spread small',
          el('span', 'muted', '工作区'),
          el('strong', '', context?.displayName || '当前工作区'),
        ),
        el('div', 'cluster spread small',
          el('span', 'muted', '路由'),
          el('span', override ? 'connected' : 'muted', override ? '当前工作区独立' : '跟随全局'),
        ),
        el('div', 'small muted', `生效：${routeSummary(platform, current, policy)}`),
        el('div', 'cluster',
          ...(override ? [button('恢复跟随全局', () => resetOverride())] : []),
          button('关闭', () => dialog.close()),
        ),
      )
    }

    renderDynamic(state)
    refreshOpenDialog = () => { if (state) renderDynamic(state) }
    dialog.replaceChildren(el('div', 'stack',
      el('strong', '', `当前工作区设置 · ${platformLabels[platform]}`),
      dynamicBox,
      dialogError,
    ))
    dialog.showModal()
  }

  function renderPlatform(platform: Platform, snapshot: SwitcherState) {
    const id = context?.workspaceId
    const hasWorkspaceOverride = !!(id && Object.hasOwn(snapshot.workspaceOverrides, id) && snapshot.workspaceOverrides[id][platform])
    const workspaceId = workspaceScope ? id : undefined
    const override = workspaceId && Object.hasOwn(snapshot.workspaceOverrides, workspaceId)
      ? snapshot.workspaceOverrides[workspaceId][platform] : undefined
    const policy = override ?? snapshot.globalRoutes[platform]
    const update = (next: RoutePolicy | null) => api.plugin.request('channels.route', { platform, policy: next, ...(workspaceId ? { workspaceId } : {}) })
    const officialAuth = snapshot.officialAuth?.[platform]
    const officialLoggedIn = officialAuth?.loggedIn ?? false
    const officialAccount = officialAuth?.account
    const codexLogin = platform === 'openai' ? snapshot.codexLogin : undefined
    const chain = officialLoggedIn
      ? activeChainIds(policy)
      : activeChainIds(policy).filter((item) => item !== officialDirectId)
    const officialModels = snapshot.officialAllowedModels?.[platform] ?? []
    const suffixEnabled = snapshot.modelSuffixEnabled?.[platform] !== false
    const officialDefault = officialLoggedIn && chain[0] === officialDirectId
    const officialAggregated = officialDefault && chain.length > 1
    const updateChain = (channelIds: string[]) => update(
      officialLoggedIn && channelIds.length === 1 && channelIds[0] === officialDirectId
        ? { mode: 'direct', channelIds: [] }
        : { mode: 'proxy', channelIds: officialLoggedIn ? channelIds : channelIds.filter((item) => item !== officialDirectId) },
    )
    const officialItem: OfficialCardItem = {
      id: officialDirectId,
      name: officialDirectName,
      official: true,
      detail: !officialLoggedIn
        ? '未登录 · 已关闭'
        : officialAccount
          ? (officialAggregated ? `${officialAccount} · 裸模型透传` : officialAccount)
          : (officialAggregated ? '原生账号 · 裸模型透传' : '原生账号直连'),
      allowedModels: officialLoggedIn ? officialModels : [],
    }
    const items: (Channel | OfficialCardItem)[] = [
      ...snapshot.channels.filter((channel) => channel.platform === platform),
      officialItem,
    ]
    const gear = button(
      workspaceScope ? '当前工作区设置' : '全局默认设置',
      () => workspaceScope ? openWorkspaceSettings(platform) : openGlobalSettings(platform),
      'icon scope-gear',
      'settings',
    )
    if (workspaceScope) {
      if (override) gear.append(el('span', 'badge-dot accent'))
    } else if (platform !== 'grok') {
      const cfg = snapshot.localConfig[platform].status
      if (cfg === 'plugin') gear.append(el('span', 'badge-dot ok'))
      else if (cfg === 'other' || cfg === 'unreadable') gear.append(el('span', 'badge-dot warn'))
    }
    const scopeBar = el('div', 'scope-bar',
      segmented([
        { label: '全局默认', current: !workspaceScope, press: () => { workspaceScope = false; render() } },
        {
          label: '当前工作区独立', current: workspaceScope,
          press: () => { workspaceScope = true; render() }, disabled: !id,
          ...(hasWorkspaceOverride ? { dot: 'accent' } : {}),
        },
      ]),
      gear,
    )
    const body = el('div', 'stack',
      scopeBar,
      el('div', 'cluster spread', el('strong', '', '渠道'),
        button('添加渠道', () => editChannel(platform), 'icon', 'add')),
    )
    const tags = platformTags(platform, snapshot)
    const billingMap = snapshot.billing?.channels ?? {}
    const lowThreshold = snapshot.billing?.lowBalanceThreshold ?? 10
    for (const channel of sortByChain(items, chain)) {
      const index = chain.indexOf(channel.id)
      const isOfficial = 'official' in channel
      const hasCustomSuffix = !isOfficial && !!channel.modelSuffix
      const isStacked = index > 0
      // cc-switch aggregation: #1 default always exposes bare native slugs; stacked relays (#2+) carry ASCII suffixes.
      const modelSuffix = !isOfficial && suffixEnabled && ((platform === 'openai' && policy.mode === 'proxy' && isStacked) || hasCustomSuffix)
        ? tags.get(channel.id)?.tag
        : undefined
      let codexLoginRow: HTMLElement | undefined
      if (isOfficial && !officialLoggedIn && platform === 'openai' && codexLogin) {
        if (codexLogin.status === 'starting') {
          codexLoginRow = el('div', 'cluster', el('span', 'muted small', '正在启动 Orca 登录…'))
        } else if (codexLogin.status === 'pending') {
          codexLoginRow = el('div', 'cluster')
          if (codexLogin.code) {
            codexLoginRow.append(
              el('code', '', codexLogin.code),
              button('复制', async () => {
                try {
                  await navigator.clipboard?.writeText(codexLogin.code)
                  notice = '已复制登录码'
                } catch {
                  notice = `请手动复制登录码：${codexLogin.code}`
                }
                renderNotice()
              }),
            )
          }
          codexLoginRow.append(button('打开登录页', async () => {
            try {
              const opened = await api.shell?.openExternal(codexLogin.url)
              if (!opened?.opened) {
                notice = `请打开 ${codexLogin.url}`
                renderNotice()
              }
            } catch {
              notice = `请打开 ${codexLogin.url}`
              renderNotice()
            }
          }, 'primary'))
        } else if (codexLogin.status === 'error') {
          codexLoginRow = el('div', 'error small', codexLogin.message)
        }
      }
      const layout: CardLayout = {
        rankLabel: index === 0
          ? (isOfficial ? (chain.length === 1 ? '原生直连' : '默认') : '#1 默认')
          : (officialAggregated
            ? (chain.length > 2 ? `叠加${index}` : '叠加')
            : `#${index + 1} 备${index}`),
        ...(isOfficial && !officialLoggedIn ? {
          disabled: true,
          setPrimaryLabel: '未登录',
          ...(platform === 'openai' ? {
            lockedAction: codexLogin && (codexLogin.status === 'starting' || codexLogin.status === 'pending')
              ? { label: '取消登录', press: () => void changed(() => api.plugin.request('codex.loginCancel')) }
              : { label: '登录解锁', press: () => void changed(() => api.plugin.request('codex.login')), primary: true },
          } : {}),
          ...(codexLoginRow ? { extraRow: codexLoginRow } : {}),
        } : {}),
        ...(officialAggregated ? {
          disableUp: index <= 1,
          disableDown: index === 0 || index === chain.length - 1,
        } : {}),
      }
      body.append(channelCard(channel, index, chain.length, {
        select: () => {
          if (isOfficial) {
            // Official is only allowed as #1 default: checking it promotes it to #1 while keeping checked relays stacked.
            return updateChain(index < 0
              ? [officialDirectId, ...chain.filter((item) => item !== officialDirectId)]
              : chain.filter((item) => item !== officialDirectId))
          }
          return updateChain(index < 0 ? [...chain, channel.id] : chain.filter((item) => item !== channel.id))
        },
        quick: () => {
          if (isOfficial) return updateChain([officialDirectId, ...chain.filter((item) => item !== officialDirectId)])
          // Making a relay #1 default removes Official (since Official is only enabled as default).
          return updateChain([channel.id, ...chain.filter((item) => item !== channel.id && item !== officialDirectId)])
        },
        move: (step) => updateChain(reorder(chain, index, step)),
        ...(isOfficial ? {} : {
          test: () => api.plugin.request('channels.test', { id: channel.id }),
          remove: () => api.plugin.request('channels.delete', { id: channel.id }),
        }),
      }, isOfficial ? () => editOfficial(platform, officialModels) : () => editChannel(platform, channel),
        modelSuffix, isOfficial ? undefined : billingMap[channel.id], lowThreshold, layout))
    }
    return body
  }

  function renderHits(snapshot: SwitcherState) {
    const selectedPlatforms: Platform[] = hitsFilter === 'all' ? ['openai', 'anthropic', 'grok'] : [hitsFilter]
    const items = selectedPlatforms
      .flatMap((platform) => snapshot.recentHits[platform])
      .sort((a, b) => b.at - a.at)
      .slice(0, 100)
    const body = el('div', 'stack',
      el('div', 'cluster spread',
        el('strong', '', '最近命中'),
        el('span', 'muted small', `${items.length} 条`),
      ),
      segmented([
        { label: '全部', current: hitsFilter === 'all', press: () => { hitsFilter = 'all'; render() } },
        { label: 'Codex', current: hitsFilter === 'openai', press: () => { hitsFilter = 'openai'; render() } },
        { label: 'Claude', current: hitsFilter === 'anthropic', press: () => { hitsFilter = 'anthropic'; render() } },
        { label: 'Grok', current: hitsFilter === 'grok', press: () => { hitsFilter = 'grok'; render() } },
      ]),
    )
    const listCard = el('section', 'card hits-list')
    if (!items.length) {
      listCard.append(el('div', 'muted small', '暂无请求记录'))
    } else {
      for (const hit of items) {
        const isMisalignment = hit.errorFlag === 'misalignment'
        const statusOk = !isMisalignment && hit.status !== null && hit.status < 400
        const statusText = isMisalignment
          ? `${hit.status !== null ? `${hit.status} · ` : ''}安全拦截`
          : (hit.status !== null ? String(hit.status) : '连接失败')
        const channelLabel = hit.channelId === officialDirectId ? '官方直连' : hit.channelName
        const hitModel = hit.requestedModel ?? hit.model
        const left = el('div', 'hit-title')
        if (hitsFilter === 'all') left.append(el('span', 'rank', platformLabels[hit.platform]))
        if (hit.failoverFrom) {
          left.append(el('span', 'small config-other',
            `${hit.failoverFrom}(${hit.failoverStatus ?? '连接失败'}) → ${channelLabel}`))
        } else {
          left.append(el('strong', 'small', channelLabel))
        }
        if (hitModel) left.append(el('span', 'small muted', hitModel))
        if (isMisalignment) left.append(el('span', 'small error', '请新开对话'))
        const metaParts = [
          fmtTime(hit.at),
          hit.workspaceId ? (hit.workspaceId === context?.workspaceId ? '当前工作区' : '工作区') : '',
          hit.usage?.totalTokens ? `${fmtTokens(hit.usage.totalTokens)} tok` : '',
        ].filter(Boolean)
        const costPart = hit.costSource === 'subscription'
          ? '订阅'
          : typeof hit.estimatedCostUsd === 'number' && hit.estimatedCostUsd > 0
            ? `${hit.costSource === 'upstream' ? '' : '≈'}${fmtMoney(hit.estimatedCostUsd, 'USD', 4)}`
            : ''
        const metaLine = el('span', '', metaParts.join(' · '))
        metaLine.title = fmtAgo(hit.at)
        listCard.append(el('div', 'ledger-row',
          el('div', 'hit-head',
            left,
            el('span', `hit-status small mono ${statusOk ? 'connected' : 'error'}`, `${statusText} · ${hit.latencyMs}ms`),
          ),
          el('div', 'cluster spread muted small mono',
            metaLine,
            el('span', '', costPart || hit.path),
          ),
        ))
      }
    }
    body.append(listCard)
    return body
  }

  function sortByChain<T extends { id: string }>(channels: T[], chain: string[]) {
    const rank = (id: string) => chain.includes(id) ? chain.indexOf(id) : chain.length
    return [...channels].sort((a, b) => rank(a.id) - rank(b.id))
  }

  function renderAccounts() {
    const body = el('div', 'stack',
      el('div', 'cluster spread', el('strong', '', 'Antigravity'), button('刷新账号', loadAccounts, 'icon', 'refresh', loadingAccounts)),
      el('div', 'muted small', '反重力走官方 Google 账号登录（不支持中转代理），切换后对新开的 Antigravity 对话生效'),
    )
    if (loadingAccounts) body.append(el('span', 'muted', '正在读取账号…'))
    else if (accounts && !accounts.accounts.length) body.append(el('span', 'muted', '没有托管账号'))
    for (const account of accounts?.accounts ?? []) {
      const selected = account.id === accounts?.selectedAccountId
      const label = el('div', 'cluster', ...(account.active ? [el('span', 'dot ok')] : []), el('strong', '', account.label))
      body.append(el('article', account.active ? 'card selected' : 'card',
        el('div', 'cluster spread', label, account.active && selected ? el('span', 'muted small', '使用中')
          : selected ? el('span', 'muted small', '用于新对话')
          : button('切换', () => perform(async () => {
            accounts = await api.plugin.request('antigravity.select', { id: account.id })
          }), '', undefined, loadingAccounts)),
      ))
    }
    return body
  }

  function renderMedia(snapshot: SwitcherState) {
    const kind = mediaKind
    const chain = snapshot.media.routes[kind]
    const update = (channelIds: string[]) => api.plugin.request('media.route', { kind, channelIds })
    const portNote = snapshot.port !== 15729 ? ' · 请恢复默认端口 15729' : ''
    const body = el('div', 'stack',
      el('div', 'muted small', '内置 MCP ', el('code', '', 'channel-switcher-media'),
        el('br'), el('code', '', 'http://127.0.0.1:15729/mcp'), ` · Agent 免写 Skill${portNote}`),
      segmented([
        { label: '生图', current: kind === 'image', press: () => { mediaKind = 'image'; render() } },
        { label: '生视频', current: kind === 'video', press: () => { mediaKind = 'video'; render() } },
      ]),
      el('div', 'cluster spread', button('从 .env 导入', openImport), button('添加媒体渠道', () => editMedia(kind), 'icon', 'add')),
    )
    const billingMap = snapshot.billing?.channels ?? {}
    const lowThreshold = snapshot.billing?.lowBalanceThreshold ?? 10
    for (const channel of sortByChain(snapshot.media.channels.filter((item) => item.kind === kind), chain)) {
      const index = chain.indexOf(channel.id)
      body.append(channelCard(channel, index, chain.length, {
        select: () => update(index < 0 ? [...chain, channel.id] : chain.filter((id) => id !== channel.id)),
        move: (step) => update(reorder(chain, index, step)),
        test: () => api.plugin.request('media.test', { id: channel.id }),
        remove: () => api.plugin.request('media.delete', { id: channel.id }),
      }, () => editMedia(kind, channel), undefined, billingMap[channel.id], lowThreshold))
    }
    return body
  }

  function openThresholdEditor(current: number) {
    const form = el('form', 'stack', el('strong', '', '低余额预警阈值'))
    const field = input(form, '低于此余额标红提醒（0 = 关闭）', 'threshold', String(current), 'number', true)
    field.min = '0'
    field.max = '1000000'
    field.step = '0.5'
    openEditor(form, (read) => api.plugin.request('billing.threshold', { threshold: Number(read('threshold')) }), '保存')
  }

  function confirmClearLedger() {
    dialog.replaceChildren(el('div', 'stack',
      el('strong', '', '清空本地花费记录？'),
      el('div', 'muted small', '仅清空本机 15729 统计的请求与估算花费，不影响上游站余额与账单'),
      el('div', 'cluster',
        button('取消', () => dialog.close()),
        button('清空', async () => {
          if (await changed(() => api.plugin.request('ledger.clear'))) dialog.close()
        }, 'danger'),
      ),
    ))
    dialog.showModal()
  }

  function renderBilling(snapshot: SwitcherState) {
    const billing = snapshot.billing ?? { lowBalanceThreshold: 10, channels: {}, lastRefreshedAt: null }
    const ledger = snapshot.ledger ?? { entries: [], daily: [] }
    const threshold = billing.lowBalanceThreshold
    const header = el('div', 'cluster spread',
      el('strong', '', '余额与花费'),
      el('div', 'cluster',
        button('预警阈值', () => openThresholdEditor(threshold), 'icon', 'settings'),
        button('刷新余额', () => refreshBilling(), 'icon', 'refresh', refreshingBilling),
      ),
    )
    const body = el('div', 'stack',
      header,
      segmented([
        { label: '余额监测', current: billingView === 'balance', press: () => { billingView = 'balance'; render() } },
        { label: '花费记录', current: billingView === 'ledger', press: () => { billingView = 'ledger'; render() } },
      ]),
    )

    if (billingView === 'balance') {
      const allChannels: { id: string; name: string; baseUrl: string; tag: string }[] = [
        ...snapshot.channels.map((c) => ({ id: c.id, name: c.name, baseUrl: c.baseUrl, tag: c.platform.toUpperCase() })),
        ...snapshot.media.channels.map((c) => ({ id: c.id, name: c.name, baseUrl: c.baseUrl, tag: c.kind === 'image' ? '生图' : '生视频' })),
      ]
      // Deduplicate wallet balance by upstream origin (same site shares balance; per-key spend still adds up).
      const siteBalances = new Map<string, { host: string; balance: number; unit: string; low: boolean }>()
      let todayActualSum = 0
      let hasTodayActual = false
      const lowList: string[] = []
      for (const ch of allChannels) {
        const info = billing.channels[ch.id]
        if (!info?.ok) continue
        const rem = info.remaining ?? info.balance
        const host = URL.parse(ch.baseUrl)?.host ?? ch.baseUrl
        if (rem !== null) {
          const isLow = threshold > 0 && rem < threshold
          if (!siteBalances.has(host)) siteBalances.set(host, { host, balance: rem, unit: info.unit, low: isLow })
          if (isLow && !lowList.includes(host)) lowList.push(`${host} (${fmtMoney(rem, info.unit)})`)
        }
        if (info.today) {
          todayActualSum += info.today.actualCost
          hasTodayActual = true
        }
      }
      const totalUniqueBalance = Array.from(siteBalances.values()).reduce((sum, item) => sum + item.balance, 0)
      const summaryCard = el('section', 'card',
        el('div', 'cluster spread',
          el('span', 'muted small', `预警阈值 < ${fmtMoney(threshold, 'USD')}`),
          el('span', 'muted small', refreshingBilling ? '刷新中…' : `更新：${fmtAgo(billing.lastRefreshedAt)}`),
        ),
        el('div', 'metric-grid',
          el('div', 'metric',
            el('div', 'muted small', '站点总余额（同站不累加）'),
            el('div', `metric-val ${lowList.length ? 'bal-low' : 'bal-ok'}`,
              siteBalances.size ? fmtMoney(totalUniqueBalance, 'USD') : '—'),
          ),
          el('div', 'metric',
            el('div', 'muted small', '今日上游实扣'),
            el('div', 'metric-val', hasTodayActual ? fmtMoney(todayActualSum, 'USD', 4) : '—'),
          ),
        ),
      )
      if (lowList.length) {
        summaryCard.append(el('div', 'small bal-low', `低余额预警：${lowList.join(' · ')}`))
      }
      body.append(summaryCard)

      if (!allChannels.length) {
        body.append(el('div', 'muted small', '暂无 API 或媒体渠道，添加渠道后可自动监测余额'))
        return body
      }
      for (const ch of allChannels) {
        const info = billing.channels[ch.id]
        const rem = info?.ok ? (info.remaining ?? info.balance) : null
        const isLow = rem !== null && threshold > 0 && rem < threshold
        const balNode = !info
          ? el('span', 'muted small', '待刷新')
          : info.ok
            ? el('span', isLow ? 'bal-low' : 'bal-ok', rem !== null ? fmtMoney(rem, info.unit) : (info.planName ?? '不限额'))
            : el('span', info.supported ? 'error small' : 'muted small', info.message ?? '查询失败')
        const card = el('article', 'card',
          el('div', 'cluster spread',
            el('div', 'cluster', el('strong', '', ch.name), el('span', 'rank', ch.tag)),
            el('div', 'cluster', balNode, button('刷新此渠道余额', () => refreshBilling(ch.id), 'icon', 'refresh', refreshingBilling)),
          ),
          el('div', 'muted small', `${URL.parse(ch.baseUrl)?.host ?? ch.baseUrl}${info?.ok && info.planName ? ` · ${info.planName}` : ''}`),
        )
        if (info?.ok) {
          if (info.today || info.total) {
            const parts = [
              info.today ? `今日实扣 ${fmtMoney(info.today.actualCost, info.unit, 4)}（${info.today.requests}次）` : '',
              info.total ? `累计 ${fmtMoney(info.total.actualCost, info.unit)}` : '',
            ].filter(Boolean)
            if (parts.length) card.append(el('div', 'small mono', parts.join(' · ')))
          }
          if (info.quotaLimit !== null && info.quotaUsed !== null) {
            card.append(el('div', 'muted small mono',
              `Key 额度：已用 ${fmtMoney(info.quotaUsed, info.unit)} / ${fmtMoney(info.quotaLimit, info.unit)}`))
          }
          if (info.models?.length) {
            const top = info.models.slice(0, 3).map((m) => `${m.model} ${fmtMoney(m.actualCost, info.unit, 4)}`).join(' · ')
            card.append(el('div', 'muted small', `模型实扣：${top}`))
          }
          if (info.daily?.length) {
            const rows = info.daily.slice(0, 5).map((d) =>
              `${d.date.slice(5)}: ${fmtMoney(d.actualCost, info.unit, 4)} (${d.requests}次)`).join('  ')
            card.append(el('div', 'muted small mono', `近期：${rows}`))
          }
        }
        body.append(card)
      }
      return body
    }

    // Sub-view 2: Local Spend & Request Ledger (recorded by 127.0.0.1:15729)
    const todayKey = localDateKey(Date.now())
    const cutoff7d = localDateKey(Date.now() - 6 * 86_400_000)
    const inRange = (date: string) => ledgerRange === 'all' ? true
      : ledgerRange === 'today' ? date === todayKey : date >= cutoff7d
    const filteredDaily = ledger.daily.filter((b) => inRange(b.date))
    const filteredEntries: LedgerEntry[] = ledger.entries.filter((e) => inRange(localDateKey(e.at)))

    let totalReqs = 0
    let totalIn = 0
    let totalCached = 0
    let totalOut = 0
    let totalTok = 0
    let totalCost = 0
    const byChannel = new Map<string, { name: string; requests: number; tokens: number; cost: number; official: boolean }>()
    for (const bucket of filteredDaily) {
      totalReqs += bucket.requests
      totalIn += bucket.inputTokens
      totalCached += bucket.cachedTokens
      totalOut += bucket.outputTokens
      totalTok += bucket.totalTokens
      totalCost += bucket.estimatedCostUsd
      for (const [cid, item] of Object.entries(bucket.byChannel)) {
        const cur = byChannel.get(cid) ?? { name: item.channelName, requests: 0, tokens: 0, cost: 0, official: !!item.official }
        cur.name = item.channelName
        cur.requests += item.requests
        cur.tokens += item.totalTokens
        cur.cost += item.estimatedCostUsd
        byChannel.set(cid, cur)
      }
    }
    const cacheRate = totalIn > 0 ? Math.round((totalCached / totalIn) * 100) : 0

    body.append(
      el('div', 'cluster spread',
        segmented([
          { label: '今日', current: ledgerRange === 'today', press: () => { ledgerRange = 'today'; render() } },
          { label: '近 7 天', current: ledgerRange === '7d', press: () => { ledgerRange = '7d'; render() } },
          { label: '全部', current: ledgerRange === 'all', press: () => { ledgerRange = 'all'; render() } },
        ]),
        button('清空记录', confirmClearLedger, 'icon danger', 'trash', !ledger.entries.length && !ledger.daily.length),
      ),
      el('section', 'card',
        el('div', 'metric-grid',
          el('div', 'metric',
            el('div', 'muted small', '本机请求 / Tokens'),
            el('div', 'metric-val', `${totalReqs} 次 · ${fmtTokens(totalTok)}`),
          ),
          el('div', 'metric',
            el('div', 'muted small', 'API 估算花费'),
            el('div', 'metric-val', `≈${fmtMoney(totalCost, 'USD', 4)}`),
          ),
        ),
        el('div', 'muted small mono',
          `输入 ${fmtTokens(totalIn)}（缓存 ${cacheRate}%） · 输出 ${fmtTokens(totalOut)}`),
        ...Array.from(byChannel.values()).sort((a, b) => b.cost - a.cost || b.requests - a.requests).map((ch) =>
          el('div', 'small mono', `${ch.name}：${ch.requests} 次 · ${fmtTokens(ch.tokens)} tok · ${ch.official ? '订阅额度' : `≈${fmtMoney(ch.cost, 'USD', 4)}`}`)),
      ),
    )

    const logCard = el('section', 'card', el('strong', '', `最近明细（${filteredEntries.length} 条）`))
    if (!filteredEntries.length) {
      logCard.append(el('div', 'muted small', '该时间段内暂无请求记录'))
    } else {
      for (const entry of filteredEntries.slice(0, 100)) {
        const modelLabel = entry.requestedModel ?? entry.model
        const costLabel = entry.costSource === 'subscription'
          ? '订阅'
          : entry.estimatedCostUsd !== null
            ? `${entry.costSource === 'upstream' ? '' : '≈'}${fmtMoney(entry.estimatedCostUsd, 'USD', 4)}`
            : entry.costSource === 'pending' ? '待入账' : '—'
        const usageLabel = entry.mediaCount
          ? `${entry.mediaCount} ${entry.platform === 'image' ? '张' : '段'}`
          : `入${fmtTokens(entry.inputTokens)}${entry.cachedTokens ? `(缓${fmtTokens(entry.cachedTokens)})` : ''} / 出${fmtTokens(entry.outputTokens)}`
        const statusOk = entry.status !== null && entry.status < 400
        logCard.append(el('div', 'ledger-row',
          el('div', 'cluster spread',
            el('span', 'small', `${entry.channelName} · ${modelLabel}`),
            el('span', `small mono ${statusOk ? 'muted' : 'error'}`, `${entry.status ?? 'ERR'} · ${entry.latencyMs}ms`),
          ),
          el('div', 'cluster spread muted small mono',
            el('span', '', `${fmtTime(entry.at)} · ${usageLabel}`),
            el('span', '', costLabel),
          ),
        ))
      }
    }
    body.append(logCard)
    return body
  }

  function input(form: HTMLFormElement, label: string, name: string, value = '', type = 'text', required = false) {
    const field = el('input')
    field.name = name
    field.type = type
    field.value = value
    field.required = required
    form.append(el('label', '', label, field))
    return field
  }

  function select(form: HTMLFormElement, label: string, name: string, options: string[], value = '',
    empty = '—') {
    const field = el('select')
    field.name = name
    for (const item of options) {
      const option = el('option', '', item || empty)
      option.value = item
      field.append(option)
    }
    field.value = value
    const row = el('label', '', label, field)
    form.append(row)
    return { field, row }
  }

  function editor(channel?: Channel | MediaChannel) {
    const form = el('form', 'stack', el('strong', '', channel ? '编辑渠道' : '添加渠道'))
    input(form, '名称', 'name', channel?.name, 'text', true).maxLength = 80
    input(form, 'Base URL', 'baseUrl', channel?.baseUrl, 'url', true)
    const key = input(form, 'API Key', 'apiKey', '', 'password', !channel)
    key.autocomplete = 'new-password'
    if (channel) key.placeholder = '留空保留现有密钥'
    return form
  }

  function openEditor(form: HTMLFormElement, save: (read: (name: string) => string) => Promise<SwitcherState>, label = '保存') {
    const formError = el('div', 'small error')
    formError.setAttribute('role', 'status')
    const submit = el('button', 'primary', label)
    submit.type = 'submit'
    form.append(formError, el('div', 'cluster', submit, button('取消', () => dialog.close())))
    form.onsubmit = async (event) => {
      event.preventDefault()
      if (submit.disabled) return
      const values = new FormData(form)
      submit.disabled = true
      formError.textContent = ''
      try {
        accept(await save((name) => String(values.get(name) ?? '')))
        dialog.close()
      } catch (error) {
        formError.textContent = error instanceof Error ? error.message : '保存失败'
      } finally {
        submit.disabled = false
      }
    }
    refreshOpenDialog = null
    dialog.replaceChildren(form)
    dialog.showModal()
  }

  async function openImport() {
    try {
      const path = await api.plugin.request('media.importPath')
      if (tab !== 'media' || dialog.open) return
      const form = el('form', 'stack')
      input(form, '.env 文件路径', 'path', path, 'text', true)
      openEditor(form, async (read) => {
        importSummary = await api.plugin.request('media.importPvapi', { path: read('path') })
        notice = ''
        return api.plugin.request('channels.state')
      }, '导入')
    } catch (error) {
      report(error)
    }
  }

  function editChannel(platform: Platform, channel?: Channel) {
    const form = editor(channel)
    const autoSuffix = channel ? normalizeChannelTag(channel.name, false, channel.id) : ''
    const suffix = input(form, '模型后缀', 'modelSuffix', channel?.modelSuffix ?? '')
    suffix.maxLength = 33
    suffix.placeholder = autoSuffix ? `留空自动（-${autoSuffix}），仅 ASCII` : '留空自动，仅 ASCII'
    const models = input(form, '仅保留模型', 'allowedModels', channel?.allowedModels?.join(', ') ?? '')
    models.placeholder = platform === 'openai' ? '留空为全部，如 gpt-6.2-sol, gpt-6.3-astra' : '留空为全部，逗号分隔，支持 *'
    input(form, '备注', 'note', channel?.note).maxLength = 500
    openEditor(form, (read) => {
      const input: ChannelDraft = {
        ...(channel ? { id: channel.id } : {}), platform, name: read('name'),
        baseUrl: read('baseUrl'), apiKey: read('apiKey'), note: read('note'),
        allowedModels: parseModelList(read('allowedModels')),
        modelSuffix: read('modelSuffix'),
      }
      return api.plugin.request('channels.save', input)
    })
  }

  function editOfficial(platform: Platform, currentModels: string[]) {
    const form = el('form', 'stack', el('strong', '', '编辑官方直连'))
    const models = input(form, '仅保留模型', 'allowedModels', currentModels.join(', '))
    models.placeholder = platform === 'openai' ? '留空为全部，如 gpt-6.3-astra' : '留空为全部，逗号分隔，支持 *'
    openEditor(form, (read) => api.plugin.request('channels.saveOfficial', {
      platform,
      allowedModels: parseModelList(read('allowedModels')),
    }))
  }

  function editMedia(kind: MediaKind, channel?: MediaChannel) {
    const form = editor(channel)
    const protocols = [...mediaProtocols[kind]]
    const protocol = select(form, '协议', 'protocol', protocols, channel?.protocol ?? protocols[0]).field
    input(form, '默认模型', 'defaultModel', channel?.defaultModel, 'text', true)
    input(form, '默认尺寸', 'defaultSize', channel?.defaultSize)
    if (kind === 'image') {
      select(form, '默认画质', 'defaultQuality', ['', 'low', 'medium', 'high'], channel?.defaultQuality)
      select(form, '默认背景', 'defaultBackground', ['', 'transparent', 'opaque', 'auto'], channel?.defaultBackground)
      const auth = select(form, '认证方式', 'auth', ['', 'x-goog-api-key', 'bearer'], channel?.auth, '自动')
      const sync = () => { auth.row.hidden = protocol.value !== 'gemini-native' }
      protocol.onchange = sync
      sync()
    } else {
      const seconds = input(form, '默认秒数', 'defaultSeconds', String(channel?.defaultSeconds ?? ''), 'number')
      seconds.min = '1'
      seconds.max = '600'
    }
    openEditor(form, (read) => {
      const input: MediaDraft = {
        ...(channel ? { id: channel.id } : {}), kind, name: read('name'), baseUrl: read('baseUrl'),
        apiKey: read('apiKey'), protocol: read('protocol') as MediaDraft['protocol'], defaultModel: read('defaultModel'),
      }
      if (read('defaultSize')) input.defaultSize = read('defaultSize')
      if (read('defaultQuality')) input.defaultQuality = read('defaultQuality') as MediaDraft['defaultQuality']
      if (read('defaultBackground')) input.defaultBackground = read('defaultBackground') as MediaDraft['defaultBackground']
      if (read('defaultSeconds')) input.defaultSeconds = Number(read('defaultSeconds'))
      if (read('auth') && input.protocol === 'gemini-native') input.auth = read('auth') as MediaDraft['auth']
      return api.plugin.request('media.save', input)
    })
  }

  function render() {
    for (const control of Array.from(nav.querySelectorAll('button'))) {
      control.setAttribute('aria-pressed', String(control.dataset.tab === tab))
    }
    renderNotice()
    renderUpdateBanner()
    if (!state) {
      status.replaceChildren(button('刷新', refresh, 'icon', 'refresh'))
      return
    }
    const endpoint = el('div', 'endpoint', el('span', state.proxyRunning ? 'dot ok' : 'dot'), el('code', '', `127.0.0.1:${state.port}`))
    endpoint.title = state.proxyRunning ? '反代运行中' : '反代未运行'
    const toggle = el('input')
    toggle.type = 'checkbox'
    toggle.checked = state.interceptEnabled
    toggle.onchange = () => void changed(() => api.plugin.request('proxy.intercept', { enabled: toggle.checked }))
    status.replaceChildren(endpoint, el('div', 'cluster', el('label', 'cluster', toggle, '接管'),
      ...(!state.proxyRunning ? [button('重试反代', () => changed(() => api.plugin.request('proxy.restart')), 'icon', 'refresh')] : []),
    ))
    const top = main.scrollTop
    main.replaceChildren(
      tab === 'antigravity' ? renderAccounts()
        : tab === 'media' ? renderMedia(state)
          : tab === 'billing' ? renderBilling(state)
            : tab === 'hits' ? renderHits(state)
              : tab === 'meter' ? meterView.render()
                : renderPlatform(tab, state),
    )
    main.scrollTop = top
  }

  function setContext(next: Context) {
    if (context?.workspaceId === next?.workspaceId && context?.displayName === next?.displayName) return
    context = next
    if (!context?.workspaceId) workspaceScope = false
    if (tab !== 'media' && tab !== 'antigravity') render()
    if (dialog.open) {
      if (workspaceScope && !context?.workspaceId) dialog.close()
      else refreshOpenDialog?.()
    }
  }

  dialog.onclose = () => {
    refreshOpenDialog = null
    dialog.replaceChildren()
  }
  api.on('theme', ({ colorScheme }) => { document.documentElement.dataset.scheme = colorScheme })
  let receivedWorkspaceEvent = false
  api.on('workspace.changed', (event) => {
    receivedWorkspaceEvent = true
    setContext(event.context)
  })
  void api.host.call('workspace.readContext').then((next) => {
    if (!receivedWorkspaceEvent) setContext(next)
  }, report)
  api.plugin.on('channels.changed', ({ revision }) => { if (!state || state.revision < revision) void refresh() })
  api.plugin.on('update.changed', (next) => {
    if (!state) return
    state = { ...state, update: next }
    renderUpdateBanner()
    if (dialog.open) refreshOpenDialog?.()
  })
  api.plugin.on('meter.changed', (payload) => { meterView.applySnapshot(payload as MeterSnapshot) })
  render()
  void refresh()
}

if (typeof document !== 'undefined' && typeof orca !== 'undefined') mountPanel(orca)
