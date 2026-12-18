import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'node:test'

async function smoke(width: number, capture = false) {
  function check(condition: unknown, reason: string) {
    if (!condition) throw new Error(width + 'px: ' + reason)
  }
  async function waitFor(condition: () => unknown, reason: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (condition()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    check(false, reason)
  }
  const overflow = () => check(
    window.innerWidth === width && document.documentElement.scrollWidth <= width
      && Array.from(document.querySelectorAll('main, dialog[open], .live, .card, .status'))
        .every((item) => item.scrollWidth <= item.clientWidth),
    'horizontal overflow or incorrect viewport',
  )
  const buttons = () => Array.from(document.querySelectorAll('button'))
  const button = (label: string) => buttons().find((node) => node.textContent === label)!
  const direct = () => document.querySelector('input[aria-label="官方直连（账号登录） 加入聚合链"]') as HTMLInputElement
  const apiCheckbox = (name: string) => document.querySelector(`input[aria-label="${name} 加入聚合链"]`) as HTMLInputElement
  const windowField = () => document.querySelector<HTMLInputElement>('[name=modelContextWindow]')!
  const bytesField = () => document.querySelector<HTMLInputElement>('[name=projectDocMaxBytes]')!
  const channel = (id: string, name: string, allowedModels: string[] = [], modelSuffix?: string) => ({
    id, name, platform: 'openai', baseUrl: 'https://example.com/', note: '', maskedKey: '••••••••',
    allowedModels, ...(modelSuffix ? { modelSuffix } : {}), lastCheck: null, updatedAt: 1,
  })
  const empty = { mode: 'proxy', channelIds: [] as string[] }
  const snapshot = {
    revision: 1, port: 15729, proxyRunning: true, proxyError: null, interceptEnabled: true,
    channels: [channel('primary', '日常', ['gpt-6.2-sol']), channel('backup', '高速', ['gpt-6.3-astra'])],
    globalRoutes: { openai: { mode: 'proxy', channelIds: ['primary', 'backup'] }, anthropic: empty, grok: empty },
    workspaceOverrides: {} as Record<string, Partial<Record<'openai' | 'anthropic' | 'grok', typeof empty>>>,
    officialAllowedModels: { openai: [] as string[], anthropic: [] as string[], grok: [] as string[] },
    officialModelSuffix: {} as Partial<Record<'openai' | 'anthropic' | 'grok', string>>,
    modelSuffixEnabled: { openai: true } as Partial<Record<'openai' | 'anthropic' | 'grok', boolean>>,
    recentHits: { openai: [] as unknown[], anthropic: [] as unknown[], grok: [] as unknown[] },
    localConfig: {
      openai: { status: 'other', hasBackup: true, target: 'http://127.0.0.1:15721' },
      anthropic: { status: 'official', hasBackup: false, target: null },
    },
    officialAuth: {
      openai: { loggedIn: true, source: 'oauth' as const },
      anthropic: { loggedIn: false, source: 'none' as const },
      grok: { loggedIn: false, source: 'none' as const },
    },
    syncLocalConfig: { openai: false, anthropic: false },
    codexContext: { modelContextWindow: 1000000 as number | null, projectDocMaxBytes: 131072 as number | null },
    media: { channels: [], routes: { image: [], video: [] } },
    billing: {
      lowBalanceThreshold: 10,
      lastRefreshedAt: Date.now(),
      channels: {
        primary: {
          channelId: 'primary', channelName: '日常', kind: 'channel' as const, platform: 'openai' as const,
          baseUrl: 'https://example.com/', ok: true, supported: true, source: 'sub2api' as const,
          planName: '钱包余额', balance: 6.5, remaining: 6.5, quotaLimit: null, quotaUsed: null, unit: 'USD',
          today: { requests: 5, inputTokens: 20000, outputTokens: 800, cacheReadTokens: 14000, cacheCreationTokens: 0, totalTokens: 20800, cost: 0.12, actualCost: 0.08 },
          total: { requests: 80, inputTokens: 320000, outputTokens: 12000, cacheReadTokens: 240000, cacheCreationTokens: 0, totalTokens: 332000, cost: 2.1, actualCost: 1.45 },
          daily: [{ date: '2026-12-14', requests: 5, totalTokens: 20800, cost: 0.12, actualCost: 0.08 }],
          models: [{ model: 'gpt-6.2-sol', requests: 80, totalTokens: 332000, cost: 2.1, actualCost: 1.45 }],
          checkedAt: Date.now(),
        },
        backup: {
          channelId: 'backup', channelName: '高速', kind: 'channel' as const, platform: 'openai' as const,
          baseUrl: 'https://example.com/', ok: true, supported: true, source: 'sub2api' as const,
          planName: '钱包余额', balance: 6.5, remaining: 6.5, quotaLimit: null, quotaUsed: null, unit: 'USD',
          today: { requests: 2, inputTokens: 10000, outputTokens: 400, cacheReadTokens: 6000, cacheCreationTokens: 0, totalTokens: 10400, cost: 0.09, actualCost: 0.06 },
          checkedAt: Date.now(),
        },
      },
    },
    ledger: {
      entries: [{
        id: 'e1', at: Date.now(), platform: 'openai' as const, channelId: 'primary', channelName: '日常',
        model: 'gpt-6.2-sol', requestedModel: 'gpt-6.2-sol-日常', path: '/v1/responses', status: 200, latencyMs: 1230,
        inputTokens: 10000, cachedTokens: 8000, cacheCreationTokens: 0, outputTokens: 500, totalTokens: 10500,
        estimatedCostUsd: 0.0119, costSource: 'estimated' as const,
      }],
      daily: [{
        date: (() => {
          const dt = new Date()
          return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
        })(),
        requests: 1, errors: 0, inputTokens: 10000, cachedTokens: 8000, outputTokens: 500, totalTokens: 10500,
        estimatedCostUsd: 0.0119,
        byChannel: { primary: { channelName: '日常', requests: 1, totalTokens: 10500, estimatedCostUsd: 0.0119 } },
      }],
    },
    codexLogin: { status: 'idle' as const } as { status: 'idle' } | { status: 'starting' } | { status: 'pending'; url: string; code: string } | { status: 'error'; message: string },
  }
  let notify!: (event: { revision: number }) => void
  let importedPath: string | undefined
  const frame = {
    on() {},
    host: { call: async () => ({ workspaceId: 'ws-1', displayName: 'DemoProject' }) },
    plugin: {
      on(event: string, listener: typeof notify) { if (event === 'channels.changed') notify = listener },
      async request(method: string, input: {
        id?: string
        platform?: 'openai' | 'anthropic' | 'grok'
        workspaceId?: string
        allowedModels?: string[]
        modelSuffix?: string
        enabled?: boolean
        policy?: typeof empty | null
        path?: string
        modelContextWindow?: number | null
        projectDocMaxBytes?: number | null
        threshold?: number
      } = {}) {
        if (method === 'channels.route') {
          const p = input.platform ?? 'openai'
          if (input.workspaceId) {
            if (input.policy) {
              snapshot.workspaceOverrides[input.workspaceId] = { ...(snapshot.workspaceOverrides[input.workspaceId] ?? {}), [p]: input.policy }
            } else if (snapshot.workspaceOverrides[input.workspaceId]) {
              delete snapshot.workspaceOverrides[input.workspaceId][p]
              if (!Object.keys(snapshot.workspaceOverrides[input.workspaceId]).length) delete snapshot.workspaceOverrides[input.workspaceId]
            }
          } else if (input.policy) {
            snapshot.globalRoutes[p] = input.policy
          }
        }
        if (method === 'channels.save') {
          const target = snapshot.channels.find((item) => item.id === input.id)
          if (target) {
            target.allowedModels = input.allowedModels ?? []
            const cleaned = (input.modelSuffix ?? '').trim().replace(/^-+/, '')
            if (cleaned) target.modelSuffix = cleaned
            else delete target.modelSuffix
          }
        }
        if (method === 'channels.saveOfficial') {
          const p = input.platform ?? 'openai'
          snapshot.officialAllowedModels[p] = input.allowedModels ?? []
          const cleaned = (input.modelSuffix ?? '').trim().replace(/^-+/, '')
          if (cleaned) snapshot.officialModelSuffix[p] = cleaned
          else delete snapshot.officialModelSuffix[p]
        }
        if (method === 'channels.modelSuffixEnabled') {
          snapshot.modelSuffixEnabled[input.platform ?? 'openai'] = input.enabled !== false
        }
        if (method === 'localConfig.sync') {
          snapshot.localConfig.openai = { status: 'plugin', hasBackup: true, target: 'http://127.0.0.1:15729' }
          snapshot.syncLocalConfig.openai = true
        }
        if (method === 'media.importPath') return '/tmp/mock/media-channels.env'
        if (method === 'media.importPvapi') {
          importedPath = input.path
          return '已导入 5 个生图渠道、1 个生视频渠道'
        }
        if (method === 'localConfig.updateCodexContext') snapshot.codexContext = {
          modelContextWindow: input.modelContextWindow ?? null,
          projectDocMaxBytes: input.projectDocMaxBytes ?? null,
        }
        if (method === 'billing.threshold' && typeof input.threshold === 'number') {
          snapshot.billing.lowBalanceThreshold = input.threshold
        }
        if (method === 'billing.refresh') {
          snapshot.billing.lastRefreshedAt = Date.now()
        }
        if (method === 'ledger.clear') {
          snapshot.ledger = { entries: [], daily: [] }
        }
        if (method === 'meter.state' || method === 'meter.refresh' || method === 'meter.clear') {
          return { samples: [], daily: [], sessions: [], activeSessionKey: null, sources: [], lastScanAt: Date.now(), scanning: false, error: null }
        }
        if (method === 'meter.exportCsv') {
          return 'timestamp,agent\n'
        }
        if (method === 'codex.login') {
          snapshot.codexLogin = { status: 'pending', url: 'https://auth.openai.com/codex/device', code: 'WXYZ-6789' }
        }
        if (method === 'codex.loginCancel') {
          snapshot.codexLogin = { status: 'idle' }
        }
        snapshot.revision++
        return structuredClone(snapshot)
      },
    },
  }
  const browser = window as typeof window & { mountSwitcher(api: typeof frame): void }
  browser.mountSwitcher(frame)

  await waitFor(() => direct(), 'rendering official direct control')
  if (capture) return
  const icons = Array.from(document.querySelectorAll('nav button svg'))
  check(icons.length === 8 && icons.every((icon) => {
    const bounds = icon.getBoundingClientRect()
    const control = icon.parentElement!
    const cell = control.getBoundingClientRect()
    return bounds.width === 20 && bounds.height === 20 && control.title && !control.textContent?.trim()
      && Math.abs(bounds.left + bounds.width / 2 - cell.left - cell.width / 2) < 1
      && Math.abs(bounds.top + bounds.height / 2 - cell.top - cell.height / 2) < 1
  }), 'all eight centered, icon-only controls have title tooltips and 20px artwork')
  check(icons[0].getAttribute('fill-rule') === 'evenodd' && icons[0].getAttribute('fill') === 'currentColor', 'OpenAI brand fill')
  check(icons[1].getAttribute('fill') === '#D97757', 'Claude brand fill')
  check(icons[2].getAttribute('fill-rule') === 'evenodd' && icons[2].getAttribute('fill') === 'currentColor', 'Grok brand fill')
  check(icons[3].getAttribute('viewBox') === '22 24 92 86' && icons[3].querySelectorAll('mask, filter').length === 11, 'Antigravity mask and blur filters')
  const definitions = Array.from(icons[3].querySelectorAll<SVGElement>('[id]'))
  check(definitions.every(({ id }) => document.querySelectorAll('#' + id).length === 1
    && icons[3].querySelector(`[mask="url(#${id})"], [filter="url(#${id})"]`)), 'unique and referenced SVG IDs')
  check(icons[4].getAttribute('stroke') === 'currentColor', 'media icon stroke')
  check(icons[5].getAttribute('stroke') === 'currentColor', 'billing icon stroke')
  check(icons[6].getAttribute('stroke') === 'currentColor', 'recent hits icon stroke')

  // Compact scope bar replaces giant liveStatus card; recent hits moved out of main page
  const scopeBar = document.querySelector<HTMLElement>('.scope-bar')!
  check(!!scopeBar && scopeBar.getBoundingClientRect().height <= 36, 'compact scope bar takes minimal vertical space')
  check(!document.querySelector('.live'), 'giant live status card removed from main page')
  check(!document.querySelector('main')?.textContent?.includes('最近命中'), 'recent hits moved out of main page')
  check(direct().type === 'checkbox' && !direct().checked, 'official direct checkbox inside channel list')
  const channelHeader = Array.from(document.querySelectorAll('main strong')).find((node) => node.textContent === '渠道')!
  check(!!channelHeader && !Array.from(document.querySelectorAll('main strong')).some((node) => node.textContent === 'API 渠道'),
    'section header renamed from API 渠道 to 渠道')
  const officialCard = direct().closest('article')!
  check(!!(channelHeader.compareDocumentPosition(officialCard) & Node.DOCUMENT_POSITION_FOLLOWING),
    'official direct sits inside the channel list below 渠道 header')
  check(!officialCard.querySelector('.card-delete') && !officialCard.querySelector('button[aria-label="测速"]')
    && !!officialCard.querySelector('button[aria-label="编辑"]'), 'official card has edit only, no delete or probe')
  check(!apiCheckbox('日常').closest('article')!.textContent!.includes('模型后缀'),
    '#1 default channel uses bare models without suffix badge')
  check(apiCheckbox('高速').closest('article')!.textContent!.includes('模型后缀 -fast'),
    'stacked channel card displays its ASCII model suffix')
  check(apiCheckbox('日常').closest('article')!.querySelector('.bal-low')?.textContent?.includes('余 $6.50'),
    'low balance highlighted on channel card')
  check(button('当前默认')?.disabled && !button('设为默认')?.disabled, 'default and stacked button states')
  check(!document.querySelector('main [name=modelContextWindow]'), 'context settings moved out of main stack')
  for (const card of Array.from(document.querySelectorAll<HTMLElement>('article.card')).filter((c) => c.querySelector('.card-delete'))) {
    const cardRect = card.getBoundingClientRect()
    const editBtn = card.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!
    const delBtn = card.querySelector<HTMLButtonElement>('button.card-delete')!
    const editRect = editBtn.getBoundingClientRect()
    const delRect = delBtn.getBoundingClientRect()
    check(delRect.left >= editRect.right && Math.abs(cardRect.right - delRect.right) <= 12
      && Math.abs(cardRect.bottom - delRect.bottom) <= 12, 'delete button pinned to card bottom-right corner')
  }
  overflow()

  // Global settings modal opened via gear button next to scope bar
  const settingsBtn = document.querySelector<HTMLButtonElement>('button[aria-label="全局默认设置"]')!
  check(!!settingsBtn && !!settingsBtn.querySelector('.badge-dot.warn'), 'global settings gear shows status badge')
  settingsBtn.click()
  await waitFor(() => document.querySelector('dialog[open] [name=modelContextWindow]'), 'global settings dialog opened')
  overflow()
  check(document.querySelector('dialog')?.textContent?.includes('#1 日常 → #2 高速'),
    'global settings dialog shows route summary')
  check(document.querySelector('dialog')?.textContent?.includes('127.0.0.1:15721'), 'global settings shows local endpoint')
  check(document.querySelector('dialog')?.textContent?.includes('-fast'), 'global settings shows stacked suffix preview')
  check(!!button('一键接入') && !!button('还原'), 'local config actions live in global settings dialog')
  check(windowField().value === '1000000' && bytesField().value === '131072', 'saved context values')
  check(button('1M').getAttribute('aria-pressed') === 'true' && button('128 KiB').getAttribute('aria-pressed') === 'true',
    'active preset state')

  // Toggle stacked model suffixes off and back on inside global settings
  const suffixToggle = document.querySelector<HTMLInputElement>('dialog [name=modelSuffixEnabled]')!
  check(suffixToggle.checked, 'model suffix enabled by default')
  suffixToggle.click()
  await waitFor(() => !snapshot.modelSuffixEnabled.openai && !apiCheckbox('高速').closest('article')!.textContent!.includes('模型后缀'),
    'disabling model suffix hides stacked badge')
  document.querySelector<HTMLInputElement>('dialog [name=modelSuffixEnabled]')!.click()
  await waitFor(() => snapshot.modelSuffixEnabled.openai && apiCheckbox('高速').closest('article')!.textContent!.includes('模型后缀 -fast'),
    're-enabling model suffix restores stacked badge')

  // Connect local config inside global settings dialog
  button('一键接入').click()
  await waitFor(() => document.querySelector('dialog')?.textContent?.includes('本机配置已接入 15729'), 'connected status in modal')

  // Unsaved context values and focus survive background refresh
  button('256K').click()
  bytesField().value = '2097152'
  bytesField().dispatchEvent(new Event('input'))
  if (width === 420) bytesField().focus()
  const revision = snapshot.revision
  notify({ revision: revision + 1 })
  await waitFor(() => snapshot.revision > revision, 'worker refresh while editing')
  await new Promise((resolve) => setTimeout(resolve, 0))
  check(windowField().value === '262144' && bytesField().value === '2097152'
    && (width !== 420 || document.activeElement === bytesField()),
    'live refresh preserves an unsaved preset, custom value and focus in modal')
  button('保存上下文').click()
  await waitFor(() => !document.querySelector('dialog[open]')
    && snapshot.codexContext.modelContextWindow === 262144
    && snapshot.codexContext.projectDocMaxBytes === 2097152, 'preset and custom context saved and dialog closed')

  document.querySelector<HTMLButtonElement>('button[aria-label="全局默认设置"]')!.click()
  await waitFor(() => document.querySelector('dialog[open] [name=modelContextWindow]'), 'global settings reopened')
  for (const field of Array.from(document.querySelectorAll('dialog .context-field'))) {
    Array.from(field.querySelectorAll('button')).find((control) => control.textContent === '默认')!.click()
  }
  button('保存上下文').click()
  await waitFor(() => !document.querySelector('dialog[open]')
    && Object.values(snapshot.codexContext).every((value) => value === null), 'both defaults saved as null')

  document.querySelector<HTMLButtonElement>('button[aria-label="全局默认设置"]')!.click()
  await waitFor(() => document.querySelector('dialog[open] [name=modelContextWindow]'), 'global settings opened for validation')
  windowField().value = '16383'
  check(!windowField().validity.valid, 'custom field enforces lower bound')
  button('关闭').click()
  await waitFor(() => !document.querySelector('dialog[open]'), 'global settings dialog closed')
  overflow()

  // Workspace independent scope settings modal
  await waitFor(() => !button('当前工作区独立').disabled, 'workspace context loaded')
  button('当前工作区独立').click()
  await waitFor(() => document.querySelector('button[aria-label="当前工作区设置"]'), 'switched to workspace scope')
  apiCheckbox('高速').closest('article')!.querySelectorAll('button').forEach((b) => { if (b.textContent === '设为默认') b.click() })
  await waitFor(() => !!snapshot.workspaceOverrides['ws-1']?.openai, 'workspace override created')
  document.querySelector<HTMLButtonElement>('button[aria-label="当前工作区设置"]')!.click()
  await waitFor(() => document.querySelector('dialog[open]')?.textContent?.includes('DemoProject'), 'workspace settings dialog opened')
  check(document.querySelector('dialog')?.textContent?.includes('当前工作区独立'), 'workspace modal shows override status')
  button('恢复跟随全局').click()
  await waitFor(() => !snapshot.workspaceOverrides['ws-1']?.openai
    && document.querySelector('dialog')?.textContent?.includes('跟随全局'), 'workspace reset to follow global')
  button('关闭').click()
  await waitFor(() => !document.querySelector('dialog[open]'), 'workspace settings dialog closed')
  button('全局默认').click()
  await waitFor(() => document.querySelector('button[aria-label="全局默认设置"]'), 'back to global scope')

  // Checking official direct promotes it to #1 default with existing relays stacked below (cc-switch aggregation)
  direct().click()
  await waitFor(() => direct().checked && apiCheckbox('日常').checked && apiCheckbox('高速').checked
    && snapshot.globalRoutes.openai.channelIds[0] === '__official_direct__'
    && apiCheckbox('日常').closest('article')!.textContent!.includes('模型后缀 -daily'),
    'checking official direct anchors it as #1 default and stacks API channels')
  direct().closest('article')!.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!.click()
  await waitFor(() => document.querySelector('dialog[open] [name=allowedModels]'), 'official edit dialog opened')
  check(!document.querySelector('dialog[open] [name=modelSuffix]'), 'official direct never exposes custom modelSuffix')
  document.querySelector<HTMLInputElement>('dialog [name=allowedModels]')!.value = 'gpt-6.3-astra, gpt-6.2-sol'
  button('保存').click()
  await waitFor(() => !document.querySelector('dialog[open]')
    && !direct().closest('article')!.textContent!.includes('模型后缀')
    && direct().closest('article')!.textContent!.includes('仅保留：gpt-6.3-astra, gpt-6.2-sol'),
    'official allowedModels saved and rendered without suffix')

  // Edit custom modelSuffix and allowedModels on custom channel
  apiCheckbox('高速').closest('article')!.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!.click()
  await waitFor(() => document.querySelector('dialog[open] [name=modelSuffix]'), 'channel edit dialog opened')
  document.querySelector<HTMLInputElement>('dialog [name=modelSuffix]')!.value = 'vip'
  document.querySelector<HTMLInputElement>('dialog [name=allowedModels]')!.value = 'gpt-6.3*'
  button('保存').click()
  await waitFor(() => !document.querySelector('dialog[open]')
    && apiCheckbox('高速').closest('article')!.textContent!.includes('模型后缀 -vip')
    && apiCheckbox('高速').closest('article')!.textContent!.includes('仅保留：gpt-6.3*'),
    'custom channel modelSuffix and allowedModels updated')

  // Promoting 高速 to default removes official direct cleanly
  apiCheckbox('高速').closest('article')!.querySelectorAll('button').forEach((b) => { if (b.textContent === '设为默认') b.click() })
  await waitFor(() => button('当前默认')?.closest('article')?.textContent?.includes('高速')
    && !direct().checked, 'promoting relay to default removes official direct')

  // Logged-out Codex official direct is locked and exposes native Orca login unlock flow
  snapshot.officialAuth.openai = { loggedIn: false, source: 'none' }
  notify({ revision: snapshot.revision + 1 })
  await waitFor(() => direct().disabled && !!button('登录解锁'), 'codex official direct locks and offers native login when logged out')
  overflow()
  button('登录解锁').click()
  await waitFor(() => document.body.textContent?.includes('WXYZ-6789') && !!button('打开登录页') && !!button('取消登录'),
    'codex native login renders device code and action buttons')
  overflow()
  button('取消登录').click()
  await waitFor(() => !document.body.textContent?.includes('WXYZ-6789') && !!button('登录解锁'),
    'canceling codex native login resets card state')
  snapshot.officialAuth.openai = { loggedIn: true, source: 'oauth' }
  notify({ revision: snapshot.revision + 1 })
  await waitFor(() => !direct().disabled, 'codex official direct unlocks after login')

  for (const platform of ['anthropic', 'grok']) {
    document.querySelector<HTMLButtonElement>(`nav button[data-tab="${platform}"]`)!.click()
    check(!!document.querySelector('.scope-bar') && !document.querySelector('.live'), platform + ' compact scope bar')
    const offCheck = direct()
    const offCard = offCheck.closest('article')!
    check(offCheck.disabled && !offCheck.checked && offCard.classList.contains('disabled')
      && offCard.textContent!.includes('未登录 · 已关闭')
      && !!offCard.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')?.disabled,
      platform + ' disables official direct card when not logged in')
    overflow()
  }

  // Dedicated Recent Hits top-level navigation view
  snapshot.recentHits.openai.push({
    id: 'hit-1', platform: 'openai', workspaceId: null, channelId: 'backup', channelName: '高速', model: 'gpt-6.3-astra',
    status: 200, latencyMs: 840, path: '/v1/responses', failoverFrom: '日常', failoverStatus: 503, at: Date.now(),
  })
  snapshot.recentHits.anthropic.push({
    id: 'hit-2', platform: 'anthropic', workspaceId: 'ws-1', channelId: 'c1', channelName: 'Claude主力', model: 'claude-sonnet-5-5',
    status: 200, latencyMs: 620, path: '/v1/messages', at: Date.now() - 1000,
  })
  document.querySelector<HTMLButtonElement>('nav button[data-tab="hits"]')!.click()
  notify({ revision: snapshot.revision + 1 })
  await waitFor(() => document.querySelector('.hits-list')?.textContent?.includes('日常(503) → 高速')
    && document.querySelector('.hits-list')?.textContent?.includes('Claude主力'),
    'dedicated recent hits view renders live hits across platforms')
  overflow()
  button('Claude').click()
  check(document.querySelector('.hits-list')?.textContent?.includes('Claude主力')
    && !document.querySelector('.hits-list')?.textContent?.includes('日常(503)'),
    'recent hits platform filter works')
  button('全部').click()
  overflow()

  document.querySelector<HTMLButtonElement>('nav button[data-tab="media"]')!.click()
  button('从 .env 导入').click()
  await waitFor(() => document.querySelector('dialog[open]'), 'import dialog')
  const path = document.querySelector<HTMLInputElement>('dialog input[name=path]')!
  check(path.value === '/tmp/mock/media-channels.env', 'default import path')
  overflow()
  path.value = '/tmp/custom/media-channels.env'
  button('导入').click()
  await waitFor(() => !document.querySelector('dialog[open]'), 'import submitted')
  check(importedPath === '/tmp/custom/media-channels.env', 'edited import path')
  check(document.querySelector('.notice')?.textContent?.includes('已导入 5 个生图渠道、1 个生视频渠道'), 'import summary')
  overflow()

  // Billing & Spend tab
  document.querySelector<HTMLButtonElement>('nav button[data-tab="billing"]')!.click()
  check(document.querySelector('main')?.textContent?.includes('低余额预警：example.com ($6.50)'), 'deduplicated low balance alert')
  check(document.querySelector('main')?.textContent?.includes('$0.1400'), 'combined today upstream spend across keys')
  overflow()
  button('花费记录').click()
  check(document.querySelector('main')?.textContent?.includes('gpt-6.2-sol-日常'), 'ledger entry shows requested model')
  check(document.querySelector('main')?.textContent?.includes('缓存 80%'), 'ledger shows cache hit ratio')
  overflow()
  document.querySelector<HTMLButtonElement>('button[aria-label="清空记录"]')!.click()
  await waitFor(() => document.querySelector('dialog[open]'), 'clear ledger confirm opened')
  button('清空').click()
  await waitFor(() => !document.querySelector('dialog[open]') && !snapshot.ledger.entries.length, 'ledger cleared')
  overflow()

  document.querySelector<HTMLButtonElement>('button[data-tab="meter"]')!.click()
  await waitFor(() => document.querySelector('.meter-root'), 'meter tab rendered')
  overflow()
}

test('Chromium HTML panel smoke at 300, 360 and 420px and 360px theme screenshots', async (t) => {
  const candidates = [
    process.env.CHANNEL_SWITCHER_CHROMIUM,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  ]
  let chrome: string | undefined
  for (const candidate of candidates) {
    if (candidate && await access(candidate, constants.X_OK).then(() => true, () => false)) {
      chrome = candidate
      break
    }
  }
  if (!chrome) {
    t.skip('Set CHANNEL_SWITCHER_CHROMIUM to run the panel smoke test')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'channel-switcher-browser-'))
  try {
    const sources = await Promise.all(['protocol', 'panel-style', 'nav-icons', 'meter-types', 'meter-panel', 'panel'].map((name) =>
      readFile(new URL('../src/' + name + '.ts', import.meta.url), 'utf8')))
    const panel = sources.map((source) => stripTypeScriptTypes(source)
      .replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*;?\n?/gm, '')
      .replace(/^export /gm, '')).join('\n')
    const browserScript = panel + '\nwindow.mountSwitcher = mountPanel;\n'
    const widths = [300, 360, 420]
    const frames = widths.map((width) => `<iframe style="border:0;display:block;width:${width}px;height:660px"></iframe>`).join('')
    const page = join(dir, 'panel.html')
    await writeFile(page, `<!doctype html><meta charset="utf-8">${frames}<pre id="results"></pre><script>
      const script = ${JSON.stringify(browserScript).replace(/</g, '\\u003c')};
      const smoke = ${smoke.toString()};
      const widths = ${JSON.stringify(widths)};
      const results = document.getElementById('results');
      document.querySelectorAll('iframe').forEach((frame, index) => {
        const root = frame.contentDocument;
        const code = root.createElement('script');
        code.textContent = script + '(' + smoke.toString() + ')(' + widths[index] + ')'
          + ".then(() => frameElement.dataset.result = 'passed', (error) => frameElement.dataset.result = error.message);";
        root.body.append(code);
      });
      setInterval(() => {
        if (Array.from(document.querySelectorAll('iframe')).every((frame) => frame.dataset.result)) {
          results.textContent = Array.from(document.querySelectorAll('iframe')).map((frame) => frame.dataset.result).join(',');
        }
      }, 25);
      </script>`)
    const flags = process.getuid?.() === 0 ? ['--no-sandbox'] : []
    const run = promisify(execFile)
    const options = { timeout: 30_000, maxBuffer: 1024 * 1024 }
    const browserFlags = [
      '--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run',
      '--no-default-browser-check', ...flags,
    ]
    const { stdout } = await run(chrome, [
      ...browserFlags, '--virtual-time-budget=2500', '--dump-dom',
      '--user-data-dir=' + join(dir, 'profile'), pathToFileURL(page).href,
    ], options)
    assert.equal(/<pre id="results">(.*?)<\/pre>/.exec(stdout)?.[1], 'passed,passed,passed')
    const themes = {
      dark: ['#17181c', '#e8e9ee', '#1e2026', '#30333b', '#a1a6b2', '#282b34', '#323a4e', '#b2c8ff', '#86a9ff', '#111c34', '#ff928f'],
      light: ['#f8f9fb', '#202432', '#ffffff', '#dce0e8', '#596175', '#f0f2f7', '#e7edfc', '#234487', '#245ccc', '#ffffff', '#aa292b'],
    } as const
    const tokens = ['background', 'foreground', 'card', 'border', 'muted-foreground', 'secondary', 'accent',
      'accent-foreground', 'primary', 'primary-foreground', 'destructive']
    for (const [theme, colors] of Object.entries(themes)) {
      const css = tokens.map((name, i) => `--orca-${name}:${colors[i]}`).join(';')
      const html = join(dir, theme + '.html')
      await writeFile(html, `<!doctype html><html data-scheme="${theme}"><meta charset="utf-8"><style>
        :root{${css};--orca-muted:var(--orca-secondary);--orca-input:var(--orca-border);--orca-ring:var(--orca-primary);
          --orca-card-foreground:var(--orca-foreground);--orca-popover:var(--orca-card);--orca-popover-foreground:var(--orca-foreground);}
        body{width:360px;}
        </style><body><script>${browserScript}\n(${smoke.toString()})(360, true)</script></body></html>`)
      const png = join(dir, theme + '.png')
      await run(chrome, [...browserFlags, '--window-size=360,740', '--force-device-scale-factor=1', '--hide-scrollbars',
        '--virtual-time-budget=1200', '--user-data-dir=' + join(dir, 'profile-' + theme),
        '--screenshot=' + png, pathToFileURL(html).href], options)
      assert.equal((await readFile(png)).readUInt32BE(16), 360)
      await copyFile(png, join(process.platform === 'win32' ? tmpdir() : '/tmp', `orca-channel-switcher-${theme}.png`))
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
