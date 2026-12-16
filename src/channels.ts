import type { OrcaWorkerApi } from 'orca/worker'
import { channelStore, validateChain } from './channel-store.ts'
import {
  assignChannelTags, normalizeCustomModelSuffix, officialDirectId, officialDirectName, platforms,
  type Channel, type ChannelDraft, type Channels, type Platform, type RoutePolicy,
} from './protocol.ts'

const storageKey = 'channels'
type LegacyChannels = { channels: Channel[]; active: Partial<Record<Platform, string | null>> }
const proxyRoute = (channelIds: string[] = []): RoutePolicy => ({ mode: 'proxy', channelIds })

export function normalizeAllowedModels(input: unknown): string[] {
  if (input === undefined || input === null) return []
  const raw = typeof input === 'string' ? input.split(/[\s,，;；]+/) : Array.isArray(input) ? input : null
  if (!raw) throw new Error('仅保留模型格式无效')
  const seen = new Set<string>()
  const models: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('模型名称必须是字符串')
    const model = item.trim()
    if (!model) continue
    if (model.length > 128 || /[\r\n]/.test(model)) throw new Error('模型名称无效或过长')
    const key = model.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    models.push(model)
    if (models.length > 64) throw new Error('单个渠道最多配置 64 个保留模型')
  }
  return models
}

export function effectiveChain(policy: RoutePolicy): string[] {
  if (policy.mode === 'direct') return policy.channelIds.length ? [...policy.channelIds] : [officialDirectId]
  return [...policy.channelIds]
}

export function isPureOfficialPolicy(policy: RoutePolicy): boolean {
  const ids = effectiveChain(policy)
  return ids.length === 1 && ids[0] === officialDirectId
}

function sanitizeStoredPolicy(policy: RoutePolicy): RoutePolicy {
  const ids = effectiveChain(policy)
  if (ids.length === 1 && ids[0] === officialDirectId) {
    return { mode: 'direct', channelIds: [] }
  }
  const officialIndex = ids.indexOf(officialDirectId)
  if (officialIndex > 0) {
    return { mode: 'proxy', channelIds: ids.filter((id) => id !== officialDirectId) }
  }
  return policy
}

export async function loadChannels(orca: OrcaWorkerApi, isOfficialAllowed: (platform: Platform) => boolean = () => true) {
  const saved = await orca.storage.get(storageKey) as Channels | LegacyChannels | null
  const legacy = saved && 'active' in saved ? saved : null
  const rawInitial: Channels = saved && 'globalRoutes' in saved ? {
    ...saved,
    officialAllowedModels: saved.officialAllowedModels ?? {},
    officialModelSuffix: saved.officialModelSuffix ?? {},
    modelSuffixEnabled: saved.modelSuffixEnabled ?? {},
  } : {
    channels: legacy?.channels ?? [],
    globalRoutes: {
      openai: proxyRoute(legacy?.active.openai ? [legacy.active.openai] : []),
      anthropic: proxyRoute(legacy?.active.anthropic ? [legacy.active.anthropic] : []),
      grok: proxyRoute(),
    },
    workspaceOverrides: {},
    officialAllowedModels: {},
    officialModelSuffix: {},
    modelSuffixEnabled: {},
  }
  const sanitizedGlobal = {
    openai: sanitizeStoredPolicy(rawInitial.globalRoutes.openai),
    anthropic: sanitizeStoredPolicy(rawInitial.globalRoutes.anthropic),
    grok: sanitizeStoredPolicy(rawInitial.globalRoutes.grok),
  }
  const sanitizedOverrides = Object.fromEntries(
    Object.entries(rawInitial.workspaceOverrides).map(([ws, scoped]) => [
      ws,
      Object.fromEntries(
        Object.entries(scoped).map(([plat, pol]) => [plat, pol ? sanitizeStoredPolicy(pol) : pol]),
      ),
    ]),
  ) as Channels['workspaceOverrides']
  const initial: Channels = {
    ...rawInitial,
    globalRoutes: sanitizedGlobal,
    workspaceOverrides: sanitizedOverrides,
  }
  const changedOnLoad = !!legacy
    || JSON.stringify(rawInitial.globalRoutes) !== JSON.stringify(sanitizedGlobal)
    || JSON.stringify(rawInitial.workspaceOverrides) !== JSON.stringify(sanitizedOverrides)
  const store = await channelStore<Channel, Channels>(orca, storageKey, 'channel', initial)
  if (changedOnLoad) await store.persist(initial)

  function officialModels(platform: Platform): string[] {
    return store.data().officialAllowedModels?.[platform] ?? []
  }

  function officialSuffix(platform: Platform): string | undefined {
    return store.data().officialModelSuffix?.[platform]
  }

  function isModelSuffixEnabled(platform: Platform): boolean {
    return store.data().modelSuffixEnabled?.[platform] !== false
  }

  function fallbackRelayPolicy(platform: Platform, policy: RoutePolicy): RoutePolicy {
    if (isOfficialAllowed(platform)) return policy
    const ids = effectiveChain(policy)
    const hasOfficial = policy.mode === 'direct' || ids.includes(officialDirectId)
    if (!hasOfficial) return policy
    const relays = ids.filter((id) => id !== officialDirectId && !!store.key(id))
    if (relays.length) return { mode: 'proxy', channelIds: relays }
    const firstRelay = store.data().channels.find((item) => item.platform === platform && !!store.key(item.id))
    return { mode: 'proxy', channelIds: firstRelay ? [firstRelay.id] : [] }
  }

  function resolve(platform: Platform, workspaceId?: string): RoutePolicy {
    const { workspaceOverrides, globalRoutes } = store.data()
    const scoped = workspaceId && Object.hasOwn(workspaceOverrides, workspaceId)
      ? workspaceOverrides[workspaceId][platform] : undefined
    return fallbackRelayPolicy(platform, scoped ?? globalRoutes[platform])
  }

  function normalizePolicy(platform: Platform, policy: RoutePolicy): RoutePolicy {
    if (policy.mode !== 'direct' && policy.mode !== 'proxy') throw new Error('路由模式无效')
    const ids = policy.mode === 'direct' && !policy.channelIds.length ? [officialDirectId] : [...policy.channelIds]
    if (!isOfficialAllowed(platform) && (policy.mode === 'direct' || ids.includes(officialDirectId))) {
      throw new Error('未检测到官方账号登录，已关闭官方直连；请使用其他渠道作为默认')
    }
    validateChain(ids, (id) => id === officialDirectId || (store.find(id).platform === platform && !!store.key(id)))
    if (ids.length === 1 && ids[0] === officialDirectId) {
      return { mode: 'direct', channelIds: [] }
    }
    if (ids.indexOf(officialDirectId) > 0) {
      throw new Error('官方直连仅支持作为默认主力（#1）时参与聚合')
    }
    return { mode: 'proxy', channelIds: ids }
  }

  async function enforceOfficialAuth(): Promise<Platform[]> {
    const data = store.data()
    const changedPlatforms = new Set<Platform>()
    const nextGlobal = { ...data.globalRoutes }
    for (const platform of platforms) {
      const next = fallbackRelayPolicy(platform, data.globalRoutes[platform])
      if (JSON.stringify(next) !== JSON.stringify(data.globalRoutes[platform])) {
        nextGlobal[platform] = next
        changedPlatforms.add(platform)
      }
    }
    let overridesChanged = false
    const nextOverrides: Channels['workspaceOverrides'] = {}
    for (const [ws, scoped] of Object.entries(data.workspaceOverrides)) {
      const nextScoped: Partial<Record<Platform, RoutePolicy>> = {}
      for (const [plat, pol] of Object.entries(scoped) as [Platform, RoutePolicy | undefined][]) {
        if (!pol) continue
        const next = fallbackRelayPolicy(plat, pol)
        if (JSON.stringify(next) !== JSON.stringify(pol)) {
          overridesChanged = true
          changedPlatforms.add(plat)
        }
        nextScoped[plat] = next
      }
      nextOverrides[ws] = nextScoped
    }
    if (changedPlatforms.size || overridesChanged) {
      await store.persist({ ...data, globalRoutes: nextGlobal, workspaceOverrides: nextOverrides })
    }
    return [...changedPlatforms]
  }

  async function setRoute(platform: Platform, policy: RoutePolicy | null, workspaceId?: string) {
    if (!platforms.includes(platform)) throw new Error('渠道平台无效')
    if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 4096)) {
      throw new Error('工作区无效')
    }
    const next = policy ? normalizePolicy(platform, policy) : undefined
    const data = store.data()
    if (!workspaceId) {
      if (!next) throw new Error('全局默认路由不能为空')
      await store.persist({ ...data, globalRoutes: { ...data.globalRoutes, [platform]: next } })
      return
    }
    const overrides = { ...data.workspaceOverrides }
    const scoped = Object.hasOwn(overrides, workspaceId) ? { ...overrides[workspaceId] } : {}
    if (next) scoped[platform] = next
    else delete scoped[platform]
    if (Object.keys(scoped).length) {
      await store.persist({ ...data, workspaceOverrides: { ...overrides, [workspaceId]: scoped } })
    } else {
      delete overrides[workspaceId]
      await store.persist({ ...data, workspaceOverrides: overrides })
    }
  }

  function allCandidates(platform: Platform) {
    const modelsForOfficial = officialModels(platform)
    const suffixForOfficial = officialSuffix(platform)
    const raw = [
      ...store.data().channels
        .filter((item) => item.platform === platform)
        .map((channel) => ({
          id: channel.id,
          name: channel.name,
          baseUrl: channel.baseUrl,
          apiKey: store.key(channel.id) ?? '',
          ...(channel.allowedModels?.length ? { allowedModels: channel.allowedModels } : {}),
          ...(channel.modelSuffix ? { modelSuffix: channel.modelSuffix } : {}),
        })),
      ...(isOfficialAllowed(platform) ? [{
        id: officialDirectId,
        name: officialDirectName,
        official: true as const,
        baseUrl: '',
        apiKey: '',
        ...(modelsForOfficial.length ? { allowedModels: modelsForOfficial } : {}),
        ...(suffixForOfficial ? { modelSuffix: suffixForOfficial } : {}),
      }] : []),
    ]
    return assignChannelTags(raw)
  }

  function upstream(platform: Platform, workspaceId?: string) {
    const policy = resolve(platform, workspaceId)
    const allChannels = allCandidates(platform)
    if (isPureOfficialPolicy(policy)) {
      return { mode: 'direct' as const, chain: [], allChannels }
    }
    const byId = new Map(allChannels.map((item) => [item.id, item]))
    const ids = effectiveChain(policy)
    const chain = ids.flatMap((id) => {
      const candidate = byId.get(id)
      if (!candidate) return []
      if (!candidate.official && !candidate.apiKey) return []
      return [candidate]
    })
    return { mode: 'proxy' as const, chain, allChannels }
  }

  function codexCatalogChannels(workspaceId?: string) {
    const route = upstream('openai', workspaceId)
    if (route.mode === 'direct' || !route.chain.length) return null
    return route.chain.map((item) => ({
      id: item.id,
      name: item.name,
      tag: item.tag,
      displayTag: item.displayTag,
      official: !!item.official,
      allowedModels: item.allowedModels ?? [],
    }))
  }

  function effectiveAllowedModels(platform: Platform, workspaceId?: string): string[] | null {
    const ids = effectiveChain(resolve(platform, workspaceId))
    if (!ids.length) return null
    const union: string[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      const models = id === officialDirectId
        ? officialModels(platform)
        : store.data().channels.find((item) => item.id === id && item.platform === platform)?.allowedModels ?? []
      if (!models.length) return null
      for (const model of models) {
        const key = model.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        union.push(model)
      }
    }
    return union.length ? union : null
  }

  return {
    ...store,
    resolve,
    enforceOfficialAuth,
    officialModels,
    officialSuffix,
    isModelSuffixEnabled,
    effectiveAllowedModels,
    codexCatalogChannels,
    setRoute,
    upstream,
    active(platform: Platform) {
      const route = upstream(platform)
      if (route.mode === 'direct') return { id: officialDirectId, name: officialDirectName }
      const first = route.chain[0]
      if (!first) return undefined
      if (first.id === officialDirectId) return { id: officialDirectId, name: officialDirectName }
      return store.data().channels.find((channel) => channel.id === first.id)
    },
    async save(input: ChannelDraft) {
      if (!input || !platforms.includes(input.platform)) throw new Error('渠道平台无效')
      if (typeof input.note !== 'string' || input.note.length > 500) throw new Error('备注最多 500 字符')
      if (input.id === officialDirectId) throw new Error('请使用官方直连配置入口')
      if (input.id !== undefined && store.find(input.id).platform !== input.platform) throw new Error('无法修改渠道平台')
      const hadPlatformChannels = store.data().channels.some((item) => item.platform === input.platform)
      const allowedModels = normalizeAllowedModels(input.allowedModels)
      const modelSuffix = normalizeCustomModelSuffix(input.modelSuffix)
      await store.saveMany(
        [{
          input,
          fields: {
            platform: input.platform,
            note: input.note.trim(),
            allowedModels,
            ...(modelSuffix ? { modelSuffix } : {}),
          },
          canKeepCheck: () => true,
        }],
        (state, saved) => {
          // When official login is unavailable and no route is set yet, make the first added relay the default.
          if (input.id === undefined && !hadPlatformChannels && !isOfficialAllowed(input.platform) && saved[0]) {
            const current = state.globalRoutes[input.platform]
            if (current.mode === 'direct' || !current.channelIds.length) {
              return {
                ...state,
                globalRoutes: {
                  ...state.globalRoutes,
                  [input.platform]: proxyRoute([saved[0].id]),
                },
              }
            }
          }
          return state
        },
      )
    },
    async saveOfficial(platform: Platform, inputModels?: string[], inputSuffix?: string) {
      if (!platforms.includes(platform)) throw new Error('渠道平台无效')
      const allowedModels = normalizeAllowedModels(inputModels)
      const modelSuffix = normalizeCustomModelSuffix(inputSuffix)
      const data = store.data()
      const officialAllowedModels = { ...(data.officialAllowedModels ?? {}), [platform]: allowedModels }
      const officialModelSuffix = { ...(data.officialModelSuffix ?? {}) }
      if (modelSuffix) officialModelSuffix[platform] = modelSuffix
      else delete officialModelSuffix[platform]
      const adjust = (policy: RoutePolicy): RoutePolicy => {
        const ids = effectiveChain(policy)
        if (ids.length === 1 && ids[0] === officialDirectId) {
          return { mode: 'direct', channelIds: [] }
        }
        return policy
      }
      const workspaceOverrides = Object.fromEntries(Object.entries(data.workspaceOverrides).map(([workspaceId, scoped]) => [
        workspaceId, scoped[platform] ? { ...scoped, [platform]: adjust(scoped[platform]) } : scoped,
      ]))
      await store.persist({
        ...data,
        officialAllowedModels,
        officialModelSuffix,
        globalRoutes: { ...data.globalRoutes, [platform]: adjust(data.globalRoutes[platform]) },
        workspaceOverrides,
      })
    },
    async setModelSuffixEnabled(platform: Platform, enabled: boolean) {
      if (!platforms.includes(platform) || typeof enabled !== 'boolean') throw new Error('模型后缀设置无效')
      const data = store.data()
      await store.persist({
        ...data,
        modelSuffixEnabled: { ...(data.modelSuffixEnabled ?? {}), [platform]: enabled },
      })
    },
    activate(id: string, workspaceId?: string) {
      if (id === officialDirectId) throw new Error('请通过渠道路由切换官方直连')
      return setRoute(store.find(id).platform, proxyRoute([id]), workspaceId)
    },
    async cycle(platform: Platform) {
      const ids = effectiveChain(resolve(platform))
      if (!ids.length) return platform === 'openai' ? '未勾选 Codex 渠道' : '未勾选 Claude 渠道'
      const label = (id: string) => id === officialDirectId
        ? officialDirectName
        : store.data().channels.find((item) => item.id === id)?.name ?? ''
      if (ids.length === 1) return label(ids[0]) || '仅勾选 1 个渠道'
      // Keep official direct anchored as #1 default in aggregation mode; rotate stacked relays only.
      if (ids[0] === officialDirectId) {
        if (ids.length === 2) return `官方直连（叠加 ${label(ids[1])}）`
        const relays = ids.slice(1)
        const rotated = [officialDirectId, ...relays.slice(1), relays[0]]
        await setRoute(platform, { mode: 'proxy', channelIds: rotated })
        return `官方直连（叠加首选 ${label(rotated[1])}）`
      }
      const rotated = [...ids.slice(1), ids[0]]
      await setRoute(platform, { mode: 'proxy', channelIds: rotated })
      return label(rotated[0])
    },
    async remove(id: string) {
      const { platform } = store.find(id)
      const data = store.data()
      const prune = (policy: RoutePolicy): RoutePolicy => {
        const ids = effectiveChain(policy).filter((item) => item !== id)
        if (ids.length === 1 && ids[0] === officialDirectId) {
          return { mode: 'direct', channelIds: [] }
        }
        return { mode: 'proxy', channelIds: ids }
      }
      const workspaceOverrides = Object.fromEntries(Object.entries(data.workspaceOverrides).map(([workspaceId, scoped]) => [
        workspaceId, scoped[platform] ? { ...scoped, [platform]: prune(scoped[platform]) } : scoped,
      ]))
      await store.remove(id, {
        ...data,
        globalRoutes: { ...data.globalRoutes, [platform]: prune(data.globalRoutes[platform]) },
        workspaceOverrides,
      })
    },
  }
}
