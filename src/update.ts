import { readFile } from 'node:fs/promises'
import type { UpdateStatus } from './protocol.ts'

export type UpdateFeed =
  | { edition: 'github'; repo: string; updateCommand?: string }
  | { edition: 'manifest'; versionUrl: string; guideUrl: string; updateCommand?: string }

export const defaultUpdateFeed: UpdateFeed = {
  edition: 'github',
  repo: 'Cy3807/orca-channel-switcher',
}

const defaultCacheTtlMs = 6 * 60 * 60_000
const requestTimeoutMs = 10_000

export function parseSemver(raw: unknown): [number, number, number] | null {
  if (typeof raw !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(raw.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function normalizeVersion(raw: unknown): string | null {
  const parsed = parseSemver(raw)
  return parsed ? parsed.join('.') : null
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseSemver(candidate)
  const b = parseSemver(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return false
}

export function defaultUpdateCommand(feed: UpdateFeed): string {
  if (feed.updateCommand) return feed.updateCommand
  if (feed.edition === 'github') {
    const owner = feed.repo.split('/')[0]?.toLowerCase() ?? ''
    const pkg = owner ? `${owner}.channel-switcher` : 'channel-switcher'
    return `orca plugin update ${pkg}`
  }
  return 'orca plugin update --all'
}

export async function readPluginVersion(): Promise<string> {
  const raw = await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8')
  const parsed = JSON.parse(raw) as { version?: unknown }
  return normalizeVersion(parsed.version) ?? '0.0.0'
}

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ status: number; data: unknown }> {
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'orca-channel-switcher-updater' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]) : AbortSignal.timeout(requestTimeoutMs),
  })
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {})
    return { status: res.status, data: null }
  }
  return { status: 200, data: await res.json() }
}

function highestSemverTag(tags: unknown): { version: string; tag: string } | null {
  if (!Array.isArray(tags)) return null
  let best: { version: string; tag: string } | null = null
  for (const item of tags) {
    const rawName = item && typeof item === 'object' ? (item as { name?: unknown }).name : undefined
    const version = normalizeVersion(rawName)
    if (!version || typeof rawName !== 'string') continue
    if (!best || isNewerVersion(version, best.version)) best = { version, tag: rawName.trim() }
  }
  return best
}

export function createUpdateChecker(options: {
  feed?: UpdateFeed
  currentVersion: string
  fetchImpl?: typeof fetch
  now?: () => number
  ttlMs?: number
}) {
  const feed = options.feed ?? defaultUpdateFeed
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? defaultCacheTtlMs
  const updateCommand = defaultUpdateCommand(feed)
  const currentVersion = normalizeVersion(options.currentVersion) ?? options.currentVersion.trim()

  let state: UpdateStatus = {
    currentVersion,
    latestVersion: null,
    hasUpdate: false,
    checking: false,
    checkedAt: null,
    releaseUrl: null,
    updateCommand,
    edition: feed.edition,
    error: null,
  }
  let inflight: Promise<UpdateStatus> | null = null

  async function resolveLatest(signal?: AbortSignal): Promise<{ latestVersion: string; releaseUrl: string }> {
    if (feed.edition === 'manifest') {
      const { status, data } = await fetchJson(feed.versionUrl, fetchImpl, signal)
      if (status !== 200 || !data || typeof data !== 'object') {
        throw new Error(`HTTP ${status}`)
      }
      const record = data as { version?: unknown; url?: unknown }
      const version = normalizeVersion(record.version)
      if (!version) throw new Error('无效的版本清单')
      const url = typeof record.url === 'string' && /^https:\/\//.test(record.url) ? record.url : feed.guideUrl
      return { latestVersion: version, releaseUrl: url }
    }

    const base = `https://api.github.com/repos/${feed.repo}`
    const releaseRes = await fetchJson(`${base}/releases/latest`, fetchImpl, signal)
    if (releaseRes.status === 200 && releaseRes.data && typeof releaseRes.data === 'object') {
      const release = releaseRes.data as { tag_name?: unknown; html_url?: unknown }
      const version = normalizeVersion(release.tag_name)
      if (version) {
        const url = typeof release.html_url === 'string' && /^https:\/\//.test(release.html_url)
          ? release.html_url
          : `https://github.com/${feed.repo}/releases/latest`
        return { latestVersion: version, releaseUrl: url }
      }
    }
    const tagsRes = await fetchJson(`${base}/tags?per_page=20`, fetchImpl, signal)
    if (tagsRes.status !== 200) throw new Error(`HTTP ${tagsRes.status}`)
    const latest = highestSemverTag(tagsRes.data)
    if (!latest) throw new Error('未找到发布版本')
    return {
      latestVersion: latest.version,
      releaseUrl: `https://github.com/${feed.repo}/releases/tag/${encodeURIComponent(latest.tag)}`,
    }
  }

  return {
    status: (): UpdateStatus => ({ ...state }),
    check(force = false, signal?: AbortSignal): Promise<UpdateStatus> {
      if (!force && state.checkedAt !== null && !state.error && now() - state.checkedAt < ttlMs) {
        return Promise.resolve({ ...state })
      }
      if (inflight) return inflight
      state = { ...state, checking: true, ...(force ? { error: null } : {}) }
      inflight = (async () => {
        try {
          const { latestVersion, releaseUrl } = await resolveLatest(signal)
          state = {
            ...state,
            latestVersion,
            hasUpdate: isNewerVersion(latestVersion, currentVersion),
            checking: false,
            checkedAt: now(),
            releaseUrl,
            error: null,
          }
        } catch {
          state = {
            ...state,
            checking: false,
            ...(force ? { error: '检查更新失败，请稍后重试' } : {}),
          }
        } finally {
          inflight = null
        }
        return { ...state }
      })()
      return inflight
    },
  }
}
