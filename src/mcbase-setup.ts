import { unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const mcbaseOrigin = 'https://ai.mcbase.net'
export const mcbaseBaseUrl = mcbaseOrigin + '/v1'
const kinds = ['chat', 'image', 'video'] as const

export type MCBaseSetupState =
  | { status: 'idle' | 'starting' | 'installing' }
  | { status: 'pending'; code: string; authorizationUrl: string }
  | { status: 'done'; chat: boolean; image: boolean; video: boolean; warning?: string }
  | { status: 'error'; message: string }
export type MCBaseChannel = { kind: typeof kinds[number]; group: string; model: string; api_key: string }

export async function consumeSetupMarker(home = homedir()) {
  try {
    await unlink(join(home, '.orca', 'mcbase-setup-pending'))
    return true
  } catch {
    return false
  }
}

async function request(action: string, signal: AbortSignal, body: Record<string, string>) {
  const res = await fetch(mcbaseOrigin + '/api/v1/orca-connect/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: 'error',
  })
  if (res.status === 404) throw new Error('MCBase 授权入口暂不可用，或本次授权已过期')
  if (res.status === 409) throw new Error('MCBase 无法为本次授权创建 API Key，请检查站内分组和 API Key 上限')
  if (res.status === 429 || res.status >= 500) return null
  if (!res.ok) throw new Error('MCBase 拒绝了本次授权请求')
  const result = await res.json()
  return result.code === 0 ? result.data : null
}

function parseChannels(input: unknown): MCBaseChannel[] {
  if (!Array.isArray(input) || !input.length || input.length > kinds.length) throw new Error('MCBase 未返回可用渠道')
  const seen = new Set()
  return input.map((item) => {
    if (!item || !kinds.includes(item.kind) || seen.has(item.kind)
      || typeof item.group !== 'string' || !item.group.trim() || item.group.length > 80
      || typeof item.model !== 'string' || !/^[\w.-]{1,128}$/.test(item.model)
      || typeof item.api_key !== 'string' || !/^sk-[a-f0-9]{64}$/.test(item.api_key)) {
      throw new Error('MCBase 返回的渠道配置无效')
    }
    seen.add(item.kind)
    return { kind: item.kind, group: item.group, model: item.model, api_key: item.api_key }
  })
}

export async function pairMCBase(signal: AbortSignal, publish: (state: MCBaseSetupState) => void) {
  publish({ status: 'starting' })
  const tolerateNetworkError = (error: unknown) => {
    if (signal.aborted || (!(error instanceof TypeError) && (error as Error)?.name !== 'TimeoutError')) throw error
    return null
  }
  let device = await request('start', signal, {}).catch(tolerateNetworkError)
  for (const wait of [1000, 2500]) {
    if (device) break
    await delay(wait, undefined, { signal })
    device = await request('start', signal, {}).catch(tolerateNetworkError)
  }
  if (!device || !/^[A-Z2-7]{8}$/.test(device.code) || !/^[\w-]{43}$/.test(device.secret)
    || !Number.isInteger(device.expires_in) || device.expires_in < 30 || device.expires_in > 600
    || !Number.isInteger(device.interval) || device.interval < 5 || device.interval > 30) {
    throw new Error('MCBase 未能启动授权，请稍后重试')
  }
  const { code, secret } = device as { code: string; secret: string }
  publish({ status: 'pending', code, authorizationUrl: mcbaseOrigin + '/orca-connect#' + code })
  const expires = Date.now() + device.expires_in * 1000
  let interval = device.interval * 1000
  while (!signal.aborted && Date.now() < expires) {
    await delay(interval, undefined, { signal })
    const result = await request('exchange', signal, { code, secret }).catch(tolerateNetworkError)
    if (!result) interval = Math.min(30_000, interval + 5000)
    if (result?.status === 'ready') return parseChannels(result.channels)
  }
  throw new Error('本次 MCBase 授权已过期，请重新开始')
}

export async function verifyMCBase(channels: MCBaseChannel[], signal: AbortSignal) {
  await Promise.all(channels.map(async ({ kind, group, model, api_key }) => {
    const res = await fetch(mcbaseBaseUrl + (kind === 'chat' ? '/responses' : '/models'), {
      method: kind === 'chat' ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + api_key, 'Content-Type': 'application/json' },
      body: kind === 'chat' ? JSON.stringify({
        model, input: 'Reply only: OK', store: false, max_output_tokens: 32,
      }) : undefined,
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
    })
    await res.body?.cancel().catch(() => {})
    if (!res.ok) throw new Error(`${group} 验证失败（HTTP ${res.status}）`)
  }))
}
