import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { MediaStore } from './media.ts'
import type { MediaDraft } from './protocol.ts'

export const pvapiPath = (home = homedir()) => join(home, '.config', 'media-channels.env')

const gptImage = {
  kind: 'image', protocol: 'openai-images', defaultModel: 'gpt-image-2.6-flare',
  defaultQuality: 'medium', defaultBackground: 'transparent', defaultSize: '1024x1024',
} as const
const templates = {
  V1: { name: '生视频 (V1)', kind: 'video', protocol: 'openai-videos', defaultModel: 'muse-video' },
  P1: { ...gptImage, name: 'GPT生图 (P1)' },
  P2: { ...gptImage, name: 'GPT生图-备1 (P2)' },
  P3: { ...gptImage, name: 'GPT生图-备2 (P3)' },
  P4: { name: 'Gemini生图 (P4)', kind: 'image', protocol: 'gemini-native', defaultModel: 'gemini-3.1-flash-image-preview' },
  P5: { name: 'Grok生图 (P5)', kind: 'image', protocol: 'chat-completions', defaultModel: 'grok-imagine-image' },
} as const satisfies Record<string, Omit<MediaDraft, 'baseUrl' | 'apiKey'>>
type Entry = keyof typeof templates

function assignment(line: string) {
  const match = /^\s*(?:export\s+)?([\w]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^#\s]*))\s*(?:#.*)?$/.exec(line)
  return match ? { key: match[1], value: match[2] ?? match[3] ?? match[4] } : undefined
}

export async function importPvapi(media: MediaStore, path: string) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\u0000-\u001f\u007f]/.test(path)) {
    throw new Error('请输入媒体 .env 文件的绝对路径')
  }
  let source: string
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('文件无效')
      source = await file.readFile('utf8')
    } finally {
      await file.close()
    }
  } catch {
    throw new Error('无法读取媒体 .env 文件')
  }
  const lines = source.split(/\r?\n/)
  const pairs = new Map<Entry, { baseUrl: string; apiKey: string }>()
  for (let index = 0; index < lines.length; index++) {
    const host = assignment(lines[index])
    if (!host || !Object.hasOwn(templates, host.key)) continue
    const entry = host.key as Entry
    const key = assignment(lines[index + 1] ?? '')
    if (!host.value || !key?.value || pairs.has(entry)
      || !(entry === 'V1' ? key.key === 'V1API' : /^\w+API$/.test(key.key))) {
      throw new Error(entry + ' 需要紧邻的 API Key，且只能出现一次')
    }
    const baseUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(host.value) ? host.value : 'https://' + host.value
    pairs.set(entry, { baseUrl, apiKey: key.value })
    index++
  }
  const drafts = (Object.keys(templates) as Entry[]).map((entry) => {
    const pair = pairs.get(entry)
    if (!pair) throw new Error('媒体 .env 缺少 ' + entry)
    return { ...templates[entry], ...pair }
  })
  await media.importChannels(drafts, [templates.V1.name, templates.P1.name, templates.P2.name, templates.P3.name])
  return '已导入 5 个生图渠道、1 个生视频渠道'
}
