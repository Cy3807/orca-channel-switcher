import { randomBytes } from 'node:crypto'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { loadChannels } from './channels.ts'
import { antigravity, inspectManagedAuth, startCodexLogin, type ManagedAuthSummary } from './antigravity.ts'
import { loadBilling, probeChannelBilling, type BillingTarget } from './billing.ts'
import { loadLedger } from './ledger.ts'
import { createMeter, meterPaths } from './meter.ts'
import { loadMedia, mediaTools, probeMedia, type MediaCompletion } from './media.ts'
import { importPvapi, pvapiPath } from './media-import.ts'
import { localConfig } from './local-config.ts'
import { mcpHandler } from './mcp.ts'
import { directLaunch, interceptLaunch, isLocalWorkspace, launchPlatform } from './launch-hook.ts'
import { codexModels, probe, startProxy } from './proxy.ts'
import { createUpdateChecker, defaultUpdateFeed, readPluginVersion } from './update.ts'
import { officialDirectId, type CodexLoginState, type LocalPlatform, type MediaLedgerHit, type OfficialAuthStatus, type Platform, type RecentHit, type RoutePolicy, type SwitcherState } from './protocol.ts'

const defaultPort = 15729
const maxRecentHits = 100
const managedAuthTtlMs = 10_000
const tokenKey = 'proxyToken'
const localPlatforms = ['openai', 'anthropic'] as const
const needsProxy = (policy: RoutePolicy) => policy.mode === 'proxy' && policy.channelIds.length > 0
let stop: (() => Promise<void>) | undefined

export default function activate(orca: OrcaWorkerApi) {
  return activateWorker(orca)
}

export async function activateWorker(orca: OrcaWorkerApi, home?: string, env?: NodeJS.ProcessEnv) {
  const config = localConfig(home, env)
  const useManagedCli = home === undefined
  let managedAuthCache: { value: ManagedAuthSummary | undefined; at: number } | null = null
  async function readManagedAuth(force = false) {
    if (!useManagedCli) return undefined
    const now = Date.now()
    if (!force && managedAuthCache && now - managedAuthCache.at < managedAuthTtlMs) return managedAuthCache.value
    const value = await inspectManagedAuth()
    managedAuthCache = { value, at: Date.now() }
    return value
  }
  let managedCodexHome: string | undefined
  const initialManaged = await readManagedAuth(true)
  managedCodexHome = initialManaged?.openai.home
  let officialAuth: Record<Platform, OfficialAuthStatus> = await config.inspectOfficialAuth(initialManaged)
  const [channels, media, billing, ledger, savedSync] = await Promise.all([
    loadChannels(orca, (platform) => officialAuth[platform].loggedIn), loadMedia(orca), loadBilling(orca), loadLedger(orca),
    orca.storage.get('syncLocalConfig') as Promise<Partial<Record<LocalPlatform, boolean>> | null>,
  ])
  let syncLocalConfig = { openai: savedSync?.openai === true, anthropic: savedSync?.anthropic === true }
  const pendingPortSync = new Set<LocalPlatform>()
  const recentHits: SwitcherState['recentHits'] = { openai: [], anthropic: [], grok: [] }
  let hitTimer: ReturnType<typeof setTimeout> | undefined
  let billingStartTimer: ReturnType<typeof setTimeout> | undefined
  let billingInterval: ReturnType<typeof setInterval> | undefined
  let updateCheckTimer: ReturnType<typeof setTimeout> | undefined
  let updateCheckInterval: ReturnType<typeof setInterval> | undefined
  const updater = createUpdateChecker({ feed: defaultUpdateFeed, currentVersion: await readPluginVersion() })
  const accounts = antigravity()
  const mcp = mcpHandler(mediaTools(media, undefined, recordMedia))
  const subscriptions: Disposable[] = []
  const lifetime = new AbortController()
  let codexLogin: CodexLoginState = { status: 'idle' }
  let codexLoginAbort: AbortController | undefined
  let codexLoginTask: Promise<void> | undefined
  let server: Awaited<ReturnType<typeof startProxy>> | undefined
  let revision = Date.now()
  let port = defaultPort
  let interceptEnabled = true
  let codexCommandOverride = true
  let showMeterInStatusBar = true
  let proxyError: string | null = null
  let token: string | null = null
  let localWorkspaces = new Set<string>()
  let knownWorkspaces = new Set<string>()
  let workspaceGeneration = 0

  let renderStatusBar = async () => {}
  const meter = await createMeter(orca, {
    paths: meterPaths(home, env),
    getLedgerEntries: () => ledger.data().entries,
    onStatusChange: () => { void renderStatusBar() },
    autoStart: home === undefined,
  })

  // Serialize state changes across commands, settings and concurrent panel requests.
  let pending: Promise<unknown> = Promise.resolve()
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation)
    pending = result.catch(() => {})
    return result
  }

  async function refreshOfficialAuth(forceManaged = false) {
    const managed = await readManagedAuth(forceManaged)
    managedCodexHome = managed?.openai.home
    officialAuth = await config.inspectOfficialAuth(managed)
    const changedPlatforms = await channels.enforceOfficialAuth()
    if (changedPlatforms.length && server) {
      for (const platform of localPlatforms) {
        if (changedPlatforms.includes(platform) && syncLocalConfig[platform]) {
          await syncConfig(platform).catch(() => orca.log('无法同步本机配置'))
        }
      }
    }
    return changedPlatforms.length > 0
  }

  async function snapshot(): Promise<SwitcherState> {
    await refreshOfficialAuth()
    const local = await config.inspect(port)
    return { ...channels.data(), media: media.data(), revision, port, interceptEnabled, proxyError,
      proxyRunning: server !== undefined, ...local, officialAuth, syncLocalConfig,
      recentHits: { openai: [...recentHits.openai], anthropic: [...recentHits.anthropic], grok: [...recentHits.grok] },
      billing: billing.data(), ledger: ledger.data(), codexLogin, update: updater.status() }
  }

  function broadcast() {
    revision = Math.max(Date.now(), revision + 1)
    orca.panels.post('channels.changed', { revision })
  }

  function recordHit(hit: RecentHit, upstreamCostUsd?: number | null) {
    if (lifetime.signal.aborted) return
    const entry = ledger.record(hit, upstreamCostUsd)
    const hasCostInfo = !!hit.usage || typeof upstreamCostUsd === 'number' || hit.channelId === officialDirectId
    const enriched: RecentHit = hasCostInfo
      ? { ...hit, estimatedCostUsd: entry.estimatedCostUsd, costSource: entry.costSource }
      : hit
    const history = recentHits[hit.platform]
    const existing = history.findIndex((item) => item.id === hit.id)
    if (existing >= 0) history[existing] = enriched
    else {
      history.unshift(enriched)
      history.length = Math.min(history.length, maxRecentHits)
    }
    hitTimer ??= setTimeout(() => {
      hitTimer = undefined
      broadcast()
    }, 300)
  }

  function recordMedia({ channel, model, id, elapsed, cost }: MediaCompletion) {
    if (lifetime.signal.aborted) return
    const kind = channel.kind
    const hit: MediaLedgerHit = {
      id: `media:${channel.id}:${id ?? randomBytes(16).toString('hex')}`,
      at: Date.now(), channelId: channel.id, channelName: channel.name, platform: kind, model,
      path: kind === 'image' ? '/v1/images/generations' : '/v1/videos',
      status: 200, latencyMs: elapsed, mediaCount: 1,
    }
    ledger.record(hit, cost)
    broadcast()
  }

  function shortChannelLabel(active?: { id: string; name: string }) {
    if (!active) return undefined
    return active.id === officialDirectId ? '官方' : active.name
  }

  renderStatusBar = async () => {
    const openai = shortChannelLabel(channels.active('openai'))
    const anthropic = shortChannelLabel(channels.active('anthropic'))
    const activeIds = new Set([
      ...channels.resolve('openai').channelIds,
      ...channels.resolve('anthropic').channelIds,
      ...channels.resolve('grok').channelIds,
    ])
    const low = billing.lowBalanceChannels(activeIds)
    const lowNote = low.length
      ? `余额偏低：${low.map((c) => `${c.channelName} $${(c.remaining ?? c.balance ?? 0).toFixed(2)}`).join('、')} · `
      : ''
    const channelText = [openai, anthropic && `${anthropic} · Claude`].filter(Boolean).join(' / ') || '渠道切换'
    const meterText = showMeterInStatusBar ? meter.statusText() : ''
    const meterTip = showMeterInStatusBar ? meter.statusTooltip() : ''
    const tooltip = proxyError ?? [
      `${lowNote}点击在已勾选渠道中轮换主力`,
      meterTip,
    ].filter(Boolean).join('\n')
    await orca.host.call('statusBar.update', {
      id: 'active-channel',
      text: [channelText, meterText].filter(Boolean).join(' · '),
      tone: proxyError ? 'danger' : low.length ? 'warning' : openai && anthropic ? 'accent' : 'warning',
      tooltip,
    }).catch(() => {})
  }

  async function publish() {
    broadcast()
    await renderStatusBar()
    return snapshot()
  }

  function collectBillingTargets(channelId?: string): { targets: BillingTarget[]; validIds: Set<string> } {
    const validIds = new Set<string>()
    const targets: BillingTarget[] = []
    for (const ch of channels.data().channels) {
      validIds.add(ch.id)
      const apiKey = channels.key(ch.id)
      if (!apiKey) continue
      if (channelId && ch.id !== channelId) continue
      targets.push({
        channelId: ch.id, channelName: ch.name, kind: 'channel',
        platform: ch.platform, baseUrl: ch.baseUrl, apiKey,
      })
    }
    for (const ch of media.data().channels) {
      validIds.add(ch.id)
      const apiKey = media.key(ch.id)
      if (!apiKey) continue
      if (channelId && ch.id !== channelId) continue
      targets.push({
        channelId: ch.id, channelName: ch.name, kind: 'media',
        platform: ch.kind, baseUrl: ch.baseUrl, apiKey, auth: ch.auth,
      })
    }
    return { targets, validIds }
  }

  async function refreshBilling(channelId?: string, signal?: AbortSignal) {
    const { targets, validIds } = await enqueue(async () => collectBillingTargets(channelId))
    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
    const results = await Promise.all(targets.map((target) => probeChannelBilling(target, combined)))
    if (combined.aborted) return snapshot()
    return enqueue(async () => {
      await billing.saveResults(results, validIds)
      return publish()
    })
  }

  function startBillingInterval() {
    if (billingInterval || lifetime.signal.aborted) return
    billingInterval = setInterval(() => { void refreshBilling().catch(() => {}) }, 10 * 60_000)
    billingInterval.unref?.()
  }

  async function closeProxy() {
    const current = server
    server = undefined
    await current?.close()
  }

  async function openProxy() {
    proxyError = null
    try {
      token = await orca.secrets.get(tokenKey)
      if (!token) {
        const generated = randomBytes(32).toString('hex')
        await orca.secrets.set(tokenKey, generated)
        token = generated
      }
    } catch {
      proxyError = '无法访问 Orca 加密密钥库'
      return
    }
    try {
      server = await startProxy(port, {
        token,
        extraTokens: (platform) => config.resolveLocalAuthTokens(platform, managedCodexHome),
        mcp,
        upstream: channels.upstream,
        officialUpstream: (platform) => config.resolveOfficialUpstream(platform, managedCodexHome),
        onHit: recordHit,
        health: () => ({
          openaiChannel: channels.active('openai')?.name ?? null,
          anthropicChannel: channels.active('anthropic')?.name ?? null,
          interceptEnabled,
        }),
      })
    } catch (error) {
      proxyError = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? `端口 ${port} 已被占用`
        : `无法监听端口 ${port}`
    }
  }

  async function applySettings(forceRestart = false, startup = false) {
    const settings = await orca.settings.get()
    const value = settings.proxyPort
    const nextPort = typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535
      ? value : defaultPort
    const nextIntercept = settings.interceptEnabled !== false
    const nextOverride = settings.codexCommandOverride !== false
    const nextShowMeter = settings.showMeterInStatusBar !== false
    const portChanged = nextPort !== port
    const changed = portChanged || nextIntercept !== interceptEnabled || nextOverride !== codexCommandOverride || nextShowMeter !== showMeterInStatusBar
    port = nextPort
    interceptEnabled = nextIntercept
    codexCommandOverride = nextOverride
    showMeterInStatusBar = nextShowMeter
    if (portChanged || forceRestart) {
      await closeProxy()
      await openProxy()
    }
    if (portChanged && !startup) {
      for (const platform of localPlatforms) {
        if (syncLocalConfig[platform] && needsProxy(channels.resolve(platform))) pendingPortSync.add(platform)
      }
    }
    if (!startup && server) {
      for (const platform of pendingPortSync) {
        try {
          await syncConfig(platform)
          pendingPortSync.delete(platform)
        } catch {
          orca.log('无法同步本机配置端口')
        }
      }
    }
    if (startup && server && syncLocalConfig.openai) {
      try {
        const inspected = await config.inspect(port)
        if (inspected.localConfig.openai.status === 'plugin') await syncConfig('openai')
      } catch {
        orca.log('无法刷新 Codex 模型目录')
      }
    }
    return changed || forceRestart ? publish() : snapshot()
  }

  async function refreshWorkspaces() {
    const generation = ++workspaceGeneration
    // An in-flight refresh cannot cause a launch to be intercepted against stale workspace data.
    localWorkspaces = new Set()
    knownWorkspaces = new Set()
    try {
      const { workspaces } = await orca.host.call('workspace.list')
      if (generation === workspaceGeneration) {
        localWorkspaces = new Set(workspaces.filter(isLocalWorkspace).map(({ id }) => id))
        knownWorkspaces = new Set(workspaces.map(({ id }) => id))
      }
    } catch {
      // Without positive evidence that a workspace is local, pass the launch through.
    }
  }

  async function setIntercept(enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new Error('接管状态无效')
    await orca.settings.set('interceptEnabled', enabled)
    return applySettings()
  }

  function mutate(action: () => Promise<void>) {
    return enqueue(async () => {
      await action()
      return publish()
    })
  }

  async function loadCodexModels() {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
    for (const channel of channels.upstream('openai').chain) {
      if (channel.official) continue
      const models = await codexModels(channel, signal).catch(() => [])
      if (models.length) return models
    }
    return []
  }

  async function syncConfig(platform: LocalPlatform, defaultModel?: string) {
    const catalogChannels = platform === 'openai' ? channels.codexCatalogChannels() : undefined
    const useSuffixes = platform === 'openai' ? channels.isModelSuffixEnabled('openai') : true
    await config.sync(platform, channels.resolve(platform), port, server ? token : null, catalogChannels, useSuffixes, defaultModel,
      loadCodexModels)
  }

  async function setSync(platform: LocalPlatform, enabled: boolean, restore = false, defaultModel?: string) {
    if (!localPlatforms.includes(platform) || typeof enabled !== 'boolean') throw new Error('本机配置设置无效')
    const previous = syncLocalConfig
    const next = { ...previous, [platform]: enabled }
    await orca.storage.set('syncLocalConfig', next)
    try {
      if (restore) await config.restore(platform)
      else if (enabled) await syncConfig(platform, defaultModel)
    } catch (error) {
      await orca.storage.set('syncLocalConfig', previous)
      throw error
    }
    syncLocalConfig = next
    pendingPortSync.delete(platform)
  }

  function beginCodexLogin() {
    if (codexLoginTask) return
    const controller = new AbortController()
    codexLoginAbort = controller
    const combined = AbortSignal.any([lifetime.signal, controller.signal])
    const update = (next: CodexLoginState) => { codexLogin = next; broadcast() }
    codexLoginTask = (async () => {
      await startCodexLogin(combined, update)
      if (lifetime.signal.aborted) return
      await enqueue(async () => {
        codexLogin = { status: 'idle' }
        await refreshOfficialAuth(true)
        await publish()
      })
    })().catch((error) => {
      if (lifetime.signal.aborted) return
      if (controller.signal.aborted) update({ status: 'idle' })
      else update({ status: 'error', message: error instanceof Error ? error.message : 'Codex 登录失败' })
    }).finally(() => {
      if (codexLoginAbort === controller) codexLoginAbort = undefined
      codexLoginTask = undefined
    })
  }

  function cancelCodexLogin() {
    codexLoginAbort?.abort()
    codexLogin = { status: 'idle' }
    broadcast()
  }

  async function changeRoutes<T>(action: () => Promise<T>) {
    const previous = channels.data()
    const catalogSignature = () => JSON.stringify({
      channels: channels.codexCatalogChannels(),
      useSuffixes: channels.isModelSuffixEnabled('openai'),
    })
    const beforeCatalog = catalogSignature()
    const result = await action()
    const afterCatalog = catalogSignature()
    for (const platform of localPlatforms) {
      if (!syncLocalConfig[platform]) continue
      const before = previous.globalRoutes[platform]
      const after = channels.resolve(platform)
      const catalogChanged = platform === 'openai' && beforeCatalog !== afterCatalog
      if (!catalogChanged && before.mode === after.mode && needsProxy(before) === needsProxy(after)) continue
      try {
        await syncConfig(platform)
        pendingPortSync.delete(platform)
      } catch (error) {
        await channels.persist(previous)
        throw error
      }
    }
    return result
  }

  function cycle(platform: Platform) {
    return enqueue(async () => {
      const name = await changeRoutes(() => channels.cycle(platform))
      await publish()
      return name
    })
  }

  stop = async () => {
    codexLoginAbort?.abort()
    lifetime.abort()
    clearTimeout(hitTimer)
    clearTimeout(billingStartTimer)
    clearTimeout(updateCheckTimer)
    clearInterval(updateCheckInterval)
    clearInterval(billingInterval)
    for (const subscription of subscriptions) subscription.dispose()
    await enqueue(async () => {
      await meter.dispose()
      await ledger.flush()
      await closeProxy()
    })
  }

  subscriptions.push(
    orca.settings.onDidChange(() => {
      void enqueue(() => applySettings()).catch(() => orca.log('无法读取渠道切换设置'))
    }),
    orca.events.on('workspace.created', refreshWorkspaces),
    orca.events.on('workspace.removed', refreshWorkspaces),
    orca.events.on('workspace.changed', ({ context }) => {
      meter.scheduleScan()
      // Terminal changes in an already known workspace do not invalidate its local/remote identity.
      if (context?.workspaceId && !knownWorkspaces.has(context.workspaceId)) return refreshWorkspaces()
    }),
    orca.events.on('agent.status.changed', () => {
      meter.scheduleScan()
    }),
    orca.hooks.on('agent.launch.before', (event, next) => {
      const platform = launchPlatform(event.agent)

      if (!platform || !interceptEnabled || !event.workspaceId || !localWorkspaces.has(event.workspaceId)) return
      const route = channels.upstream(platform, event.workspaceId)
      if (route.mode === 'direct') {
        const direct = directLaunch(event, codexCommandOverride)
        if (direct !== event) return next(direct)
        return
      }
      if (!server || !token || !route.chain.length) return
      return next(interceptLaunch(event, platform, {
        port: server.port,
        token,
        codexCommandOverride,
        officialDefault: platform === 'openai' && !!route.chain[0]?.official,
      }))
    }),
    orca.panels.handle('channels.state', () => enqueue(async () => snapshot())),
    orca.panels.handle('codex.login', () => {
      beginCodexLogin()
      return enqueue(snapshot)
    }),
    orca.panels.handle('codex.loginCancel', () => {
      cancelCodexLogin()
      return enqueue(snapshot)
    }),
    orca.panels.handle('channels.save', (input) => mutate(() => changeRoutes(() => channels.save(input)))),
    orca.panels.handle('channels.saveOfficial', ({ platform, allowedModels, modelSuffix }) => mutate(() => changeRoutes(() => channels.saveOfficial(platform, allowedModels, modelSuffix)))),
    orca.panels.handle('channels.modelSuffixEnabled', ({ platform, enabled }) => mutate(() => changeRoutes(() => channels.setModelSuffixEnabled(platform, enabled)))),
    orca.panels.handle('channels.delete', ({ id }) => mutate(async () => {
      await changeRoutes(() => channels.remove(id))
      await billing.prune(collectBillingTargets().validIds)
    })),
    orca.panels.handle('channels.activate', ({ id, workspaceId }) => mutate(() => changeRoutes(() => channels.activate(id, workspaceId)))),
    orca.panels.handle('channels.route', ({ platform, policy, workspaceId }) => mutate(async () => {
      await refreshOfficialAuth(true)
      await changeRoutes(() => channels.setRoute(platform, policy, workspaceId))
    })),
    orca.panels.handle('localConfig.sync', ({ platform, enabled }) => mutate(async () => {
      await refreshOfficialAuth()
      await setSync(platform, enabled)
    })),
    orca.panels.handle('localConfig.restore', ({ platform }) => mutate(() => setSync(platform, false, true))),
    orca.panels.handle('localConfig.updateCodexContext', (input) => mutate(() => config.updateCodexContext(input))),
    orca.panels.handle('media.save', (input) => mutate(() => media.save(input))),
    orca.panels.handle('media.delete', ({ id }) => mutate(async () => {
      await media.remove(id)
      await billing.prune(collectBillingTargets().validIds)
    })),
    orca.panels.handle('media.route', ({ kind, channelIds }) => mutate(() => media.setRoute(kind, channelIds))),
    orca.panels.handle('media.importPath', () => pvapiPath(home)),
    orca.panels.handle('media.importPvapi', ({ path }) => enqueue(async () => {
      const summary = await importPvapi(media, path ?? pvapiPath(home))
      await publish()
      return summary
    })),
    orca.panels.handle('media.test', async ({ id }, { signal }) => {
      const { channel, apiKey } = await enqueue(async () => ({ channel: media.find(id), apiKey: media.key(id) }))
      if (!apiKey) throw new Error('请先填写 API Key')
      const result = await probeMedia(channel, apiKey, AbortSignal.any([signal, lifetime.signal]))
      if (!signal.aborted && !lifetime.signal.aborted) {
        await enqueue(async () => {
          if (await media.recordCheck(channel, result)) await publish()
        })
      }
      return result
    }),
    orca.panels.handle('antigravity.list', () => accounts.list()),
    orca.panels.handle('antigravity.select', ({ id }) => enqueue(() => accounts.select(id))),
    orca.panels.handle('channels.test', async ({ id }, { signal }) => {
      const { channel, apiKey } = await enqueue(async () => ({
        channel: channels.find(id),
        apiKey: channels.key(id),
      }))
      if (!apiKey) throw new Error('请先填写 API Key')
      const result = await probe({ baseUrl: channel.baseUrl, apiKey }, channel.platform,
        AbortSignal.any([signal, lifetime.signal]))
      if (!signal.aborted && !lifetime.signal.aborted) {
        await enqueue(async () => {
          if (await channels.recordCheck(channel, result)) await publish()
        })
      }
      return result
    }),
    orca.panels.handle('proxy.intercept', ({ enabled }) => enqueue(() => setIntercept(enabled))),
    orca.panels.handle('proxy.restart', () => enqueue(() => applySettings(true))),
    orca.panels.handle('billing.refresh', (input, { signal }) => refreshBilling(input?.channelId, signal)),
    orca.panels.handle('billing.threshold', ({ threshold }) => mutate(() => billing.setThreshold(threshold))),
    orca.panels.handle('ledger.clear', () => mutate(() => ledger.clear())),
    orca.panels.handle('update.check', async (input, { signal }) => {
      const next = await updater.check(input?.force === true, AbortSignal.any([signal, lifetime.signal]))
      if (!lifetime.signal.aborted) orca.panels.post('update.changed', next)
      return next
    }),
    orca.panels.handle('meter.state', () => meter.snapshot()),
    orca.panels.handle('meter.refresh', (input) => meter.scan(Boolean(input && typeof input === 'object' && (input as { force?: boolean }).force))),
    orca.panels.handle('meter.clear', () => meter.clear()),
    orca.panels.handle('meter.exportCsv', () => meter.exportCsv()),
    orca.commands.register('channel-switcher.cycle-openai', () => cycle('openai')),
    orca.commands.register('channel-switcher.import-pvapi', () => enqueue(async () => {
      const summary = await importPvapi(media, pvapiPath(home))
      await publish()
      return summary
    })),
    orca.commands.register('channel-switcher.cycle-anthropic', () => cycle('anthropic')),
    orca.commands.register('channel-switcher.toggle-intercept', () => enqueue(async () => {
      await setIntercept(!interceptEnabled)
      return interceptEnabled ? '已接管新启动 Agent' : '已关闭启动接管'
    })),
    orca.commands.register('channel-switcher.restart-proxy', () => enqueue(async () => {
      const state = await applySettings(true)
      return state.proxyError ?? `反代运行于 127.0.0.1:${state.port}`
    })),
  )

  await Promise.all([enqueue(async () => {
    await channels.enforceOfficialAuth()
    return applySettings(true, true)
  }), refreshWorkspaces()])
  if ((channels.data().channels.length || media.data().channels.length) && !lifetime.signal.aborted) {
    billingStartTimer = setTimeout(() => { void refreshBilling().catch(() => {}) }, 1500)
    billingStartTimer.unref?.()
    startBillingInterval()
  }
  if (home === undefined && !lifetime.signal.aborted) {
    const autoCheck = () => {
      void updater.check(false, lifetime.signal).then((next) => {
        if (!lifetime.signal.aborted) orca.panels.post('update.changed', next)
      })
    }
    updateCheckTimer = setTimeout(autoCheck, 4000)
    updateCheckTimer.unref?.()
    updateCheckInterval = setInterval(autoCheck, 6 * 60 * 60_000)
    updateCheckInterval.unref?.()
  }
}

export async function deactivate() {
  const close = stop
  stop = undefined
  await close?.()
}
