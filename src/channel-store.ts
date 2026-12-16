import { randomUUID } from 'node:crypto'
import { validateHeaderValue } from 'node:http'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Channel, CheckResult, Draft } from './protocol.ts'
import { parseBaseUrl } from './proxy.ts'

type RecordFields = Omit<Channel, 'platform' | 'note' | 'allowedModels' | 'modelSuffix'>

/** Call mutations through the worker's queue. Publish data only after both writes succeed. */
export async function channelStore<T extends RecordFields, Data extends { channels: T[] }>(
  orca: OrcaWorkerApi, storageKey: string, keyPrefix: string, initial: Data,
) {
  let data = initial
  const secretKey = (id: string) => `${keyPrefix}.key.${id}`
  const secrets = new Map(await Promise.all(
    data.channels.map(async ({ id }) => [id, await orca.secrets.get(secretKey(id))] as const),
  ))

  async function persist(next: Data) {
    await orca.storage.set(storageKey, next as Parameters<OrcaWorkerApi['storage']['set']>[1])
    data = next
  }

  function find(id: string) {
    const channel = data.channels.find((item) => item.id === id)
    if (!channel) throw new Error('渠道不存在')
    return channel
  }

  async function updateKeys(keys: Map<string, string | null>, next: Data) {
    const write = (id: string, key: string | null) => key
      ? orca.secrets.set(secretKey(id), key)
      : orca.secrets.delete(secretKey(id))
    const written: string[] = []
    try {
      for (const [id, apiKey] of keys) {
        if (apiKey === (secrets.get(id) ?? null)) continue
        await write(id, apiKey)
        written.push(id)
      }
      await persist(next)
    } catch (error) {
      await Promise.all(written.map((id) => write(id, secrets.get(id) ?? null)))
      throw error
    }
    for (const [id, apiKey] of keys) {
      if (apiKey) secrets.set(id, apiKey)
      else secrets.delete(id)
    }
  }

  type Save = { input: Draft<T>; fields: Omit<T, keyof RecordFields>; canKeepCheck: (previous: T) => boolean }
  async function saveMany(saves: Save[], finalize: (state: Data, saved: T[]) => Data = (state) => state) {
    const keys = new Map<string, string>()
    const channels = new Map(data.channels.map((channel) => [channel.id, channel]))
    const saved = saves.map(({ input, fields, canKeepCheck }) => {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!name || name.length > 80) throw new Error('请输入 1–80 字符的渠道名称')
      if (typeof input.baseUrl !== 'string' || input.baseUrl.length > 1024) throw new Error('Base URL 无效')
      let baseUrl: string
      try {
        baseUrl = parseBaseUrl(input.baseUrl.trim()).toString()
      } catch {
        throw new Error('请输入无凭据、查询参数和片段的 HTTP(S) Base URL')
      }
      if (typeof input.apiKey !== 'string' || input.apiKey.length > 4096) throw new Error('API Key 无效')
      const previous = input.id === undefined ? undefined : find(input.id)
      const id = previous?.id ?? randomUUID()
      const oldKey = secrets.get(id)
      const apiKey = input.apiKey.trim() || oldKey
      if (!apiKey) throw new Error('请输入 API Key')
      try {
        validateHeaderValue('authorization', apiKey)
      } catch {
        throw new Error('API Key 包含无效字符')
      }
      const channel = {
        ...fields, id, name, baseUrl, maskedKey: '••••••••', updatedAt: Date.now(),
        lastCheck: previous && oldKey === apiKey && previous.baseUrl === baseUrl && canKeepCheck(previous)
          ? previous.lastCheck : null,
      } as T
      channels.set(id, channel)
      keys.set(id, apiKey)
      return channel
    })
    await updateKeys(keys, finalize({ ...data, channels: [...channels.values()] }, saved))
  }

  return {
    data: () => data,
    persist,
    find,
    key: (id: string) => secrets.get(id),
    saveMany,
    save(input: Draft<T>, fields: Save['fields'], canKeepCheck: Save['canKeepCheck']) {
      return saveMany([{ input, fields, canKeepCheck }])
    },
    async remove(id: string, next: Data) {
      await updateKeys(new Map([[id, null]]), { ...next, channels: next.channels.filter((item) => item.id !== id) })
    },
    async recordCheck(channel: T, result: CheckResult) {
      if (!data.channels.includes(channel)) return false
      await persist({
        ...data,
        channels: data.channels.map((item) => item === channel ? { ...item, lastCheck: result } : item),
      })
      return true
    },
  }
}

export function validateChain(channelIds: string[], available: (id: string) => boolean) {
  if (!Array.isArray(channelIds) || new Set(channelIds).size !== channelIds.length
    || channelIds.some((id) => typeof id !== 'string' || !available(id))) {
    throw new Error('主备链包含重复、不可用或不属于此平台的渠道')
  }
}
