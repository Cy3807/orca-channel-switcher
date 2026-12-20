export const platforms = ['openai', 'anthropic', 'grok'] as const
export type Platform = typeof platforms[number]
export const officialDirectId = '__official_direct__'
export const officialDirectName = '官方直连（账号登录）'
export const officialDirectTag = 'official'
export const officialDirectDisplayTag = '官方'

const chineseTagAliases: [string, string][] = [
  ['官方直连', 'official'],
  ['官方', 'official'],
  ['日常', 'daily'],
  ['高速', 'fast'],
  ['低价', 'budget'],
  ['特惠', 'promo'],
  ['企业', 'enterprise'],
  ['主力', 'primary'],
  ['备用', 'backup'],
  ['兜底', 'fallback'],
]

export function normalizeChannelDisplayTag(name: string, official = false): string {
  if (official) return officialDirectDisplayTag
  const cleaned = name.trim().replace(/[\s/\\:]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return cleaned || '渠道'
}

// Codex places the model slug into HTTP/WebSocket headers (x-codex-routing-hint),
// which Rust http::HeaderValue::to_str() requires to be strictly visible ASCII.
export function normalizeChannelTag(name: string, official = false, id = ''): string {
  if (official) return officialDirectTag
  let mapped = name.trim()
  for (const [zh, en] of chineseTagAliases) {
    if (mapped.includes(zh)) mapped = mapped.replaceAll(zh, `-${en}-`)
  }
  const ascii = mapped
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (ascii) return ascii.slice(0, 32)
  const shortId = id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6)
  return shortId ? `ch-${shortId}` : 'channel'
}

export function normalizeCustomModelSuffix(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('模型后缀必须是字符串')
  const trimmed = raw.trim().replace(/^-+/, '')
  if (!trimmed) return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(trimmed)) {
    throw new Error('模型后缀仅支持字母、数字、.、_、-（最多 32 位，纯 ASCII）')
  }
  return trimmed
}

export function assignChannelTags<T extends { id: string; name: string; official?: boolean; modelSuffix?: string }>(items: T[]): (T & { tag: string; displayTag: string })[] {
  const used = new Set<string>()
  const usedDisplay = new Set<string>()
  return items.map((item) => {
    const isOfficial = item.official === true || item.id === officialDirectId
    const rawCustom = typeof item.modelSuffix === 'string' ? item.modelSuffix.trim().replace(/^-+/, '') : ''
    const custom = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(rawCustom) ? rawCustom : ''
    const base = custom ? custom.toLowerCase() : normalizeChannelTag(item.name, isOfficial, item.id)
    let tag = base
    let suffix = 2
    while (used.has(tag)) {
      tag = isOfficial && !custom && suffix === 2 ? 'official-direct' : `${base}-${suffix}`
      suffix++
    }
    used.add(tag)

    const baseDisplay = custom || normalizeChannelDisplayTag(item.name, isOfficial)
    let displayTag = baseDisplay
    let dSuffix = 2
    while (usedDisplay.has(displayTag.toLowerCase())) {
      displayTag = isOfficial && !custom && dSuffix === 2 ? '官方直连' : `${baseDisplay}-${dSuffix}`
      dSuffix++
    }
    usedDisplay.add(displayTag.toLowerCase())
    return { ...item, tag, displayTag }
  })
}
export const mediaKinds = ['image', 'video'] as const
export type MediaKind = typeof mediaKinds[number]
export const mediaProtocols = {
  image: ['openai-images', 'gemini-native', 'chat-completions'],
  video: ['openai-videos', 'chat-completions'],
} as const

export type CheckResult = {
  ok: boolean
  status: number | null
  latencyMs: number
  message: string
}

type ChannelRecord = {
  id: string
  name: string
  baseUrl: string
  maskedKey: string
  lastCheck: CheckResult | null
  updatedAt: number
}

export type Channel = ChannelRecord & { platform: Platform; note: string; allowedModels?: string[]; modelSuffix?: string }
export type Draft<T extends ChannelRecord> = Omit<T, keyof ChannelRecord> & {
  id?: string
  name: string
  baseUrl: string
  apiKey: string
}
export type ChannelDraft = Draft<Channel>

export type ImageQuality = 'low' | 'medium' | 'high'
export type ImageBackground = 'transparent' | 'opaque' | 'auto'
export type ImageFormat = 'png' | 'webp' | 'jpeg'
export type MediaChannel = ChannelRecord & {
  kind: MediaKind
  protocol: typeof mediaProtocols[MediaKind][number]
  defaultModel: string
  defaultSize?: string
  defaultQuality?: ImageQuality
  defaultBackground?: ImageBackground
  defaultSeconds?: number
  auth?: 'bearer' | 'x-goog-api-key'
}
export type MediaDraft = Draft<MediaChannel>

export type RoutePolicy = { mode: 'direct' | 'proxy'; channelIds: string[] }
export type Channels = {
  channels: Channel[]
  globalRoutes: Record<Platform, RoutePolicy>
  workspaceOverrides: Record<string, Partial<Record<Platform, RoutePolicy>>>
  officialAllowedModels?: Partial<Record<Platform, string[]>>
  officialModelSuffix?: Partial<Record<Platform, string>>
  modelSuffixEnabled?: Partial<Record<Platform, boolean>>
}
export type MediaState = { channels: MediaChannel[]; routes: Record<MediaKind, string[]> }
export type AccountState = {
  accounts: { id: string; label: string; active: boolean }[]
  selectedAccountId: string | null
}
export type Scope = { workspaceId?: string }
export type LocalPlatform = 'openai' | 'anthropic'
export type CodexContext = {
  modelContextWindow: number | null
  projectDocMaxBytes: number | null
}
export const codexContextLimits = {
  modelContextWindow: { min: 16384, max: 10000000 },
  projectDocMaxBytes: { min: 4096, max: 10485760 },
} as const
export type LocalConfigStatus = {
  status: 'plugin' | 'official' | 'other' | 'missing' | 'unreadable'
  target: string | null
  hasBackup: boolean
}
export type OfficialAuthStatus = {
  loggedIn: boolean
  source?: 'oauth' | 'api-key' | 'managed' | 'none'
  account?: string
}
export type CodexLoginState =
  | { status: 'idle' }
  | { status: 'starting' }
  | { status: 'pending'; url: string; code: string }
  | { status: 'error'; message: string }
export type UsageMetrics = {
  inputTokens: number
  cachedTokens: number
  cacheCreationTokens: number
  outputTokens: number
  totalTokens: number
}

export type RecentHit = {
  id: string
  platform: Platform
  workspaceId: string | null
  channelId: string
  channelName: string
  model?: string
  requestedModel?: string
  path: string
  status: number | null
  latencyMs: number
  errorFlag?: 'misalignment'
  failoverFrom?: string
  failoverStatus?: number | null
  usage?: UsageMetrics
  estimatedCostUsd?: number | null
  costSource?: 'estimated' | 'subscription' | 'upstream'
  at: number
}

export type BillingPeriodSummary = {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalTokens: number
  cost: number
  actualCost: number
}

export type BillingDailyPoint = {
  date: string
  requests: number
  totalTokens: number
  cost: number
  actualCost: number
}

export type BillingModelPoint = {
  model: string
  requests: number
  totalTokens: number
  cost: number
  actualCost: number
}

export type ChannelBilling = {
  channelId: string
  channelName: string
  kind: 'channel' | 'media'
  platform: Platform | MediaKind
  baseUrl: string
  ok: boolean
  supported: boolean
  source: 'sub2api' | 'openai-billing' | 'unsupported' | 'error'
  mode?: string
  planName?: string
  balance: number | null
  remaining: number | null
  quotaLimit: number | null
  quotaUsed: number | null
  unit: string
  today?: BillingPeriodSummary
  total?: BillingPeriodSummary
  daily?: BillingDailyPoint[]
  models?: BillingModelPoint[]
  message?: string
  checkedAt: number
}

export type LedgerEntry = {
  id: string
  at: number
  platform: Platform | MediaKind
  channelId: string
  channelName: string
  model: string
  requestedModel?: string
  path: string
  status: number | null
  latencyMs: number
  inputTokens: number
  cachedTokens: number
  cacheCreationTokens: number
  outputTokens: number
  totalTokens: number
  estimatedCostUsd: number | null
  costSource: 'estimated' | 'subscription' | 'upstream' | 'pending'
  mediaCount?: number
  failoverFrom?: string
}

export type LedgerDailyBucket = {
  date: string
  requests: number
  errors: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  totalTokens: number
  estimatedCostUsd: number
  byChannel: Record<string, {
    channelName: string
    requests: number
    totalTokens: number
    estimatedCostUsd: number
    official?: boolean
  }>
}

export type UsageLedger = {
  entries: LedgerEntry[]
  daily: LedgerDailyBucket[]
  mediaReceipts?: Record<string, LedgerEntry>
}

export type MediaLedgerHit = Pick<RecentHit, 'id' | 'at' | 'channelId' | 'channelName' | 'model' | 'path' | 'status' | 'latencyMs'
  | 'requestedModel' | 'failoverFrom'> & { platform: MediaKind; mediaCount: number; usage?: undefined }

export type BillingState = {
  lowBalanceThreshold: number
  channels: Record<string, ChannelBilling>
  lastRefreshedAt: number | null
}

export type UpdateStatus = {
  currentVersion: string
  latestVersion: string | null
  hasUpdate: boolean
  checking: boolean
  checkedAt: number | null
  releaseUrl: string | null
  updateCommand: string
  edition: 'github' | 'manifest'
  error: string | null
}

export type SwitcherState = Channels & {
  media: MediaState
  revision: number
  port: number
  proxyRunning: boolean
  proxyError: string | null
  interceptEnabled: boolean
  localConfig: Record<LocalPlatform, LocalConfigStatus>
  officialAuth: Record<Platform, OfficialAuthStatus>
  codexContext: CodexContext
  syncLocalConfig: Record<LocalPlatform, boolean>
  recentHits: Record<Platform, RecentHit[]>
  billing: BillingState
  ledger: UsageLedger
  codexLogin: CodexLoginState
  update: UpdateStatus
}

declare module 'orca' {
  interface PluginRequests {
    'codex.login': { input: undefined; output: SwitcherState }
    'codex.loginCancel': { input: undefined; output: SwitcherState }
    'channels.state': { input: undefined; output: SwitcherState }
    'channels.save': { input: ChannelDraft; output: SwitcherState }
    'channels.saveOfficial': { input: { platform: Platform; allowedModels?: string[]; modelSuffix?: string }; output: SwitcherState }
    'channels.modelSuffixEnabled': { input: { platform: Platform; enabled: boolean }; output: SwitcherState }
    'channels.delete': { input: { id: string }; output: SwitcherState }
    'channels.activate': { input: Scope & { id: string }; output: SwitcherState }
    'channels.route': { input: Scope & { platform: Platform; policy: RoutePolicy | null }; output: SwitcherState }
    'channels.test': { input: { id: string }; output: CheckResult }
    'localConfig.sync': { input: { platform: LocalPlatform; enabled: boolean }; output: SwitcherState }
    'localConfig.restore': { input: { platform: LocalPlatform }; output: SwitcherState }
    'localConfig.updateCodexContext': { input: CodexContext; output: SwitcherState }
    'media.save': { input: MediaDraft; output: SwitcherState }
    'media.delete': { input: { id: string }; output: SwitcherState }
    'media.route': { input: { kind: MediaKind; channelIds: string[] }; output: SwitcherState }
    'media.test': { input: { id: string }; output: CheckResult }
    'media.importPath': { input: undefined; output: string }
    'media.importPvapi': { input: { path?: string }; output: string }
    'antigravity.list': { input: undefined; output: AccountState }
    'antigravity.select': { input: { id: string }; output: AccountState }
    'proxy.intercept': { input: { enabled: boolean }; output: SwitcherState }
    'proxy.restart': { input: undefined; output: SwitcherState }
    'billing.refresh': { input: { channelId?: string } | undefined; output: SwitcherState }
    'billing.threshold': { input: { threshold: number }; output: SwitcherState }
    'ledger.clear': { input: undefined; output: SwitcherState }
    'update.check': { input: { force?: boolean } | undefined; output: UpdateStatus }
  }

  interface PluginPanelEvents {
    'channels.changed': { revision: number }
    'update.changed': UpdateStatus
  }
}
