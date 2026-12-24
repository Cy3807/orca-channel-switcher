import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { codexContextLimits, type CodexContext, type LocalConfigStatus, type LocalPlatform, type OfficialAuthStatus, type Platform, type RoutePolicy } from './protocol.ts'
import type { ManagedAuthSummary } from './antigravity.ts'
import { matchesModel } from './proxy.ts'

export type CodexCatalogChannel = {
  id: string
  name: string
  tag: string
  displayTag?: string
  official?: boolean
  allowedModels: string[]
}

const customProvider = ['model_providers', 'custom']
const ownCatalogPattern = /(?:^|[\\/])channel-switcher-model-catalog(?:-[0-9a-f]{8})?\.json$/
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const invalidCodex = () => new Error('Codex TOML 格式不受支持，无法安全修改')
const codexContextKeys = { modelContextWindow: 'model_context_window', projectDocMaxBytes: 'project_doc_max_bytes' } as const

function stringValue(value: string): string {
  if (value.startsWith("'")) return value.slice(1, -1)
  return JSON.parse(value.replace(/\\(?:U([a-f0-9]{8})|.)/gi, (escape, hex) =>
    hex ? JSON.stringify(String.fromCodePoint(parseInt(hex, 16))).slice(1, -1) : escape))
}

function keyParts(key: string): string[] {
  const parts = key.match(/"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+/g) ?? []
  return parts.map((part) => /^['"]/.test(part) ? stringValue(part) : part)
}

const sameKey = (a: string[], b: string[]) => a.length === b.length && b.every((part, index) => part === a[index])

// Locate assignments without reserializing comments, table order, arrays or multiline values.
function toml(source: string) {
  const entries: { key: string[]; table: string[]; line: number; start: number; end: number }[] = []
  const tables: { key: string[]; line: number; after: number; array: boolean }[] = []
  const lexeme = /"""(?:\\[\s\S]|[^"\\]|"(?!"")|""(?!"))*"{3,5}|'''(?:[^']|'(?!'')|''(?!'))*'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|[\[\]{}\n"'#]|[^\[\]{}\n"'#]+/gy
  const assignment = /[ \t]*((?:"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+)(?:[ \t]*\.[ \t]*(?:"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+))*)[ \t]*=[ \t]*/y
  let table: string[] = []
  let line = 0
  while (line < source.length) {
    const newline = source.indexOf('\n', line)
    const after = newline === -1 ? source.length : newline + 1
    const header = source.slice(line, after).trim()
    if (!header || header.startsWith('#')) {
      line = after
      continue
    }
    if (header.startsWith('[')) {
      const match = /^(\[\[?)\s*((?:"(?:\\.|[^"\\])*"|'[^']*'|[^\]"'#])+?)\s*(\]\]?)\s*(?:#.*)?$/.exec(header)
      if (!match || match[1].length !== match[3].length) throw invalidCodex()
      table = keyParts(match[2])
      tables.push({ key: table, line, after, array: match[1].length === 2 })
      line = after
      continue
    }
    assignment.lastIndex = line
    const match = assignment.exec(source)
    if (!match) throw invalidCodex()
    const start = assignment.lastIndex
    lexeme.lastIndex = start
    let end = start
    let depth = 0
    let next: RegExpExecArray | null
    while ((next = lexeme.exec(source))) {
      const token = next[0]
      if (!depth && (token === '\n' || token.startsWith('#'))) break
      if (token === '"' || token === "'") throw invalidCodex()
      if (token === '[' || token === '{') depth++
      if (token === ']' || token === '}') depth--
      end = lexeme.lastIndex
      if (depth < 0) throw invalidCodex()
    }
    if (depth || end === start) throw invalidCodex()
    const key = [...table, ...keyParts(match[1])]
    entries.push({ key, table, line, start, end: start + source.slice(start, end).trimEnd().length })
    const endOfLine = source.indexOf('\n', end)
    line = endOfLine === -1 ? source.length : endOfLine + 1
  }
  const find = (key: string[]) => entries.find((entry) => sameKey(entry.key, key))
  function rawValue(key: string[]) {
    const entry = find(key)
    return entry ? source.slice(entry.start, entry.end) : ''
  }
  function value(key: string[]) {
    const raw = rawValue(key)
    return /^"(?:\\.|[^"\\])*"$|^'[^']*'$/.test(raw) ? stringValue(raw) : null
  }
  function integer(key: string[]) {
    const raw = rawValue(key)
    if (!/^(?:[+-]?(?:0|[1-9](?:_?[0-9])*)|0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/.test(raw)) return null
    const value = Number(raw.replaceAll('_', ''))
    return Number.isSafeInteger(value) ? value : null
  }
  return { entries, tables, find, value, integer }
}

function editToml(source: string) {
  const parsed = toml(source)
  const { entries, tables } = parsed
  const edits: { start: number; end: number; text: string }[] = []
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  function replace(key: string[], next: string | number | null) {
    const matches = entries.filter((entry) => sameKey(entry.key, key))
    if (matches.length > 1 || (next !== null && (
      entries.some((entry) => entry.key.length > key.length && sameKey(entry.key.slice(0, key.length), key))
      || tables.some((table) => sameKey(table.key.slice(0, key.length), key))
    ))) throw invalidCodex()
    const [entry] = matches
    if (!entry) return false
    edits.push(next === null
      ? { start: entry.line, end: entry.end + (/^\r?\n/.exec(source.slice(entry.end))?.[0].length ?? 0), text: '' }
      : { start: entry.start, end: entry.end, text: JSON.stringify(next) })
    return true
  }
  function insert(position: number, lines: string[]) {
    if (!lines.length) return
    const prefix = position > 0 && source[position - 1] !== '\n' ? newline : ''
    edits.push({ start: position, end: position, text: prefix + lines.join(newline) + newline })
  }
  return {
    ...parsed, replace, insert,
    finish: () => edits.sort((a, b) => b.start - a.start || b.end - a.end).reduce(
      (result, { start, end, text }) => result.slice(0, start) + text + result.slice(end), source,
    ),
  }
}

function updateCodex(source: string, url: string | null, token: string | null, catalogPath?: string | null, officialDefault = false, defaultModel?: string) {
  const { entries, tables, find, value, replace, insert, finish } = editToml(source)
  const extraTop: string[] = []
  if (defaultModel && !replace(['model'], defaultModel)) {
    extraTop.push('model = ' + JSON.stringify(defaultModel))
  }
  if (catalogPath !== undefined) {
    if (catalogPath === null) {
      if (ownCatalogPattern.test(value(['model_catalog_json']) ?? '')) {
        replace(['model_catalog_json'], null)
      }
    } else if (!replace(['model_catalog_json'], catalogPath)) {
      extraTop.push('model_catalog_json = ' + JSON.stringify(catalogPath))
    }
  }
  if (url === null) {
    replace(['openai_base_url'], null)
    if (value(['model_provider']) === 'custom') replace(['model_provider'], null)
    insert(tables[0]?.line ?? source.length, extraTop)
  } else if (officialDefault) {
    // Official-default aggregation: keep Codex in native built-in openai provider (ChatGPT OAuth + refresh + WS)
    // and point only openai_base_url at our local router.
    if (value(['model_provider']) === 'custom') replace(['model_provider'], null)
    const top = [
      ...extraTop,
      ...(!replace(['openai_base_url'], url) ? ['openai_base_url = ' + JSON.stringify(url)] : []),
    ]
    insert(tables[0]?.line ?? source.length, top)
  } else {
    const top = [
      ...extraTop,
      ...Object.entries({ openai_base_url: url, model_provider: 'custom' })
        .filter(([key, next]) => !replace([key], next))
        .map(([key, next]) => key + ' = ' + JSON.stringify(next)),
    ]
    const header = tables.find(({ key }) => sameKey(key, customProvider))
    const dotted = entries.find(({ key, table }) => sameKey(key.slice(0, 2), customProvider) && table.length < 2)
    if (tables.some(({ key, array }) => array && sameKey(key, customProvider.slice(0, key.length)))
      || find(['model_providers']) || find(customProvider)) throw invalidCodex()
    const fields = {
      base_url: url, wire_api: 'responses', experimental_bearer_token: token,
      ...(!find([...customProvider, 'name']) ? { name: 'Orca Channel Switcher' } : {}),
    }
    const provider = Object.entries(fields)
      .filter(([key, next]) => !replace([...customProvider, key], next))
    const prefix = dotted ? customProvider.slice(dotted.table.length).join('.') + '.' : ''
    const lines = provider.map(([key, next]) => prefix + key + ' = ' + JSON.stringify(next))
    const firstTable = tables[0]?.line ?? source.length
    if (!header && !dotted && firstTable === source.length) {
      insert(firstTable, [...top, '', '[model_providers.custom]', ...lines])
    } else if (dotted && !dotted.table.length) {
      insert(firstTable, [...top, ...lines])
    } else {
      insert(firstTable, top)
      if (header) insert(header.after, lines)
      else if (dotted) insert(tables.find(({ key }) => sameKey(key, dotted.table))!.after, lines)
      else insert(source.length, ['', '[model_providers.custom]', ...lines])
    }
  }
  return finish()
}

function claudeSettings(source: string) {
  const settings = JSON.parse(source)
  const record = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value)
  if (!record(settings) || (settings.env !== undefined && !record(settings.env))) {
    throw new Error('Claude settings.json 格式无效')
  }
  return settings as { env?: Record<string, unknown> }
}

async function readFile(path: string): Promise<Buffer | null> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const file = await open(path, flags)
    .catch((error) => { if (missing(error)) return null; throw error })
  if (!file) return null
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error('配置文件无效或过大')
    return await file.readFile()
  } finally {
    await file.close()
  }
}

async function atomicWrite(path: string, bytes: Buffer, exclusive = false) {
  const temp = join(dirname(path), '.channel-switcher-' + randomUUID())
  const file = await open(temp, 'wx', 0o600)
  try {
    try {
      await file.writeFile(bytes)
      await file.sync()
    } finally {
      await file.close()
    }
    if (exclusive) {
      await link(temp, path).catch((error) => {
        if (error.code !== 'EEXIST') throw error
      })
    } else await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

function endpoint(platform: LocalPlatform, port: number) {
  return 'http://127.0.0.1:' + port + (platform === 'openai' ? '/openai/v1' : '/anthropic')
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

async function readJsonObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(path)
    if (!raw) return null
    const parsed = JSON.parse(raw.toString('utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

// Used only when neither Codex's cache nor the relay describes the model. GPT models all accept images
// and reasoning levels; marking them text-only makes Codex drop attachments before sending.
function describeUnknownModel(slug: string) {
  const common = {
    slug, display_name: slug, description: slug, visibility: 'list',
    shell_type: 'shell_command', supported_in_api: true,
  }
  if (!/^gpt-(?:[5-9]|\d{2,})/i.test(slug)) {
    return { ...common, supported_reasoning_levels: [], input_modalities: ['text'] }
  }
  return {
    ...common,
    input_modalities: ['text', 'image'],
    default_reasoning_level: 'medium',
    supported_reasoning_levels: [
      { effort: 'low', description: 'Fast responses with lighter reasoning' },
      { effort: 'medium', description: 'Balances speed and reasoning depth' },
      { effort: 'high', description: 'Greater reasoning depth for complex problems' },
      { effort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
    ],
    supports_reasoning_summaries: true,
    supports_parallel_tool_calls: true,
    apply_patch_tool_type: 'freeform',
    context_window: 272_000,
  }
}

/**
 * Codex runs tools for `code_mode_only` models through codex-code-mode-host, which ships next to the binary.
 * Single-file installs lack it and every tool call fails, while the same models work with classic tools.
 */
export async function codexLacksCodeModeHost(home: string, env: NodeJS.ProcessEnv, os = process.platform) {
  const suffix = os === 'win32' ? '.exe' : ''
  const folders = [
    ...(env.PATH ?? env.Path ?? '').split(os === 'win32' ? ';' : ':'),
    join(home, '.local', 'bin'),
  ].filter(Boolean)
  const lacking = await Promise.all([...new Set(folders)].map(async (folder) => {
    const binary = await realpath(join(folder, 'codex' + suffix)).catch(() => null)
    // npm installs resolve to codex.js and carry the host in their own package.
    if (!binary || basename(binary).toLowerCase() !== 'codex' + suffix) return false
    return !await stat(join(dirname(binary), 'codex-code-mode-host' + suffix)).then((file) => file.isFile(), () => false)
  }))
  return lacking.includes(true)
}

export function localConfig(home = homedir(), env: NodeJS.ProcessEnv = process.env) {
  const codexDir = join(home, '.codex')
  const paths = { openai: join(codexDir, 'config.toml'), anthropic: join(home, '.claude', 'settings.json') }
  const backup = (platform: LocalPlatform) => paths[platform] + '.channel-switcher.bak'
  const absentBackup = (platform: LocalPlatform) => backup(platform) + '.missing'

  async function pruneCatalogFiles(keepName?: string) {
    const names = await readdir(codexDir).catch(() => [] as string[])
    await Promise.all(names
      .filter((name) => ownCatalogPattern.test(name) && name !== keepName)
      .map((name) => rm(join(codexDir, name), { force: true }).catch(() => {})))
  }

  async function writeCodexModelCatalog(catalogChannels: CodexCatalogChannel[] | null, useSuffixes = true,
    loadModels?: () => Promise<unknown[]>): Promise<{ path: string; keepName: string } | null> {
    if (!catalogChannels?.length) return null
    type CatalogEntry = { slug?: unknown; display_name?: unknown; visibility?: unknown; [key: string]: unknown }
    const usable = (models: unknown[]) => models.filter((item): item is CatalogEntry => {
      if (!item || typeof item !== 'object') return false
      const slug = (item as CatalogEntry).slug
      return typeof slug === 'string' && !!slug.trim() && !slug.includes('/')
    })
    let baseModels: CatalogEntry[] = []
    for (const candidate of ['models_cache.json', 'cc-switch-model-catalog.json']) {
      try {
        const raw = await readFile(join(codexDir, candidate))
        if (!raw) continue
        const parsed = JSON.parse(raw.toString('utf8')) as { models?: unknown }
        if (Array.isArray(parsed.models)) baseModels = usable(parsed.models)
        if (baseModels.length) break
      } catch {
        // Ignore malformed or missing cache and try fallback
      }
    }
    // Codex never writes its cache on machines that have not signed in officially, so ask the relay.
    if (!baseModels.length && loadModels) baseModels = usable(await loadModels().catch(() => []))
    if (baseModels.some((entry) => entry.tool_mode) && await codexLacksCodeModeHost(home, env)) {
      baseModels = baseModels.map(({ tool_mode: _, ...entry }) => entry)
    }
    const visibleBase = baseModels.filter((entry) => entry.visibility === 'list')
    const defaultBase = visibleBase.length ? visibleBase : baseModels
    const fallbackTemplate = defaultBase[0] ?? baseModels[0]
    const emitted: CatalogEntry[] = []
    const emittedSlugs = new Set<string>()
    let priority = 1

    const sanitizeRelayEntry = (entry: CatalogEntry): CatalogEntry => {
      const copy: CatalogEntry = { ...entry }
      // Third-party relays use HTTP/SSE; omit prefer_websockets to avoid pointless WS 426 downgrade logs.
      delete copy.prefer_websockets
      return copy
    }

    for (const [channelIndex, channel] of catalogChannels.entries()) {
      const isDefault = channelIndex === 0
      const channelBase: CatalogEntry[] = []
      const matchedInChannel = new Set<string>()
      if (channel.allowedModels.length) {
        for (const entry of baseModels) {
          const slug = String(entry.slug).trim()
          if (!matchesModel(channel.allowedModels, slug)) continue
          matchedInChannel.add(slug.toLowerCase())
          channelBase.push(entry)
        }
        for (const rule of channel.allowedModels) {
          if (rule.includes('*')) continue
          if (matchedInChannel.has(rule.toLowerCase())) continue
          matchedInChannel.add(rule.toLowerCase())
          channelBase.push(fallbackTemplate
            ? { ...fallbackTemplate, slug: rule, display_name: rule, visibility: 'list' }
            : describeUnknownModel(rule))
        }
      } else {
        channelBase.push(...defaultBase)
      }
      for (const entry of channelBase) {
        const baseSlug = String(entry.slug).trim()
        const template = {
          // Codex validates the whole catalog, including entries synthesized before its first login.
          supported_reasoning_levels: [],
          shell_type: 'shell_command',
          supported_in_api: true,
          support_verbosity: false,
          truncation_policy: { mode: 'bytes', limit: 10_000 },
          experimental_supported_tools: [],
          ...(!entry.base_instructions && !(entry.model_messages as { instructions_template?: string } | undefined)?.instructions_template
            ? { base_instructions: 'You are Codex, a coding assistant. Follow the project instructions and verify your work.' }
            : {}),
          ...(channel.official ? entry : sanitizeRelayEntry(entry)),
        }
        // cc-switch aggregation semantics:
        // - #1 default channel (official OR relay) always exposes bare native model slugs (zero fake slug for official).
        // - Stacked relays (#2+) expose ASCII-suffixed slugs when model suffixes are enabled.
        if (isDefault || !useSuffixes) {
          if (emittedSlugs.has(baseSlug.toLowerCase())) continue
          emittedSlugs.add(baseSlug.toLowerCase())
          emitted.push({
            ...template,
            slug: baseSlug,
            visibility: 'list',
            priority: priority++,
          })
          continue
        }
        const baseDisplay = typeof entry.display_name === 'string' && entry.display_name.trim()
          ? entry.display_name.trim() : baseSlug
        const suffixedSlug = `${baseSlug}-${channel.tag}`
        if (emittedSlugs.has(suffixedSlug.toLowerCase())) continue
        emittedSlugs.add(suffixedSlug.toLowerCase())
        emitted.push({
          ...template,
          slug: suffixedSlug,
          display_name: `${baseDisplay}-${channel.displayTag ?? channel.tag}`,
          visibility: 'list',
          priority: priority++,
        })
      }
    }
    if (!emitted.length) return null
    await mkdir(codexDir, { recursive: true, mode: 0o700 })
    const content = Buffer.from(JSON.stringify({ models: emitted }, null, 2) + '\n')
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 8)
    const keepName = `channel-switcher-model-catalog-${hash}.json`
    const catalogPath = join(codexDir, keepName)
    const existing = await readFile(catalogPath).catch(() => null)
    if (!existing?.equals(content)) await atomicWrite(catalogPath, content)
    return { path: catalogPath, keepName }
  }

  async function detect(platform: LocalPlatform, port: number,
    readEndpoint: (source: string) => { base: unknown; custom?: boolean }): Promise<LocalConfigStatus> {
    const hasFile = (path: string) => lstat(path).then((stat) => stat.isFile(), () => false)
    const hasBackup = await hasFile(backup(platform)) || await hasFile(absentBackup(platform))
    try {
      const original = await readFile(paths[platform])
      if (!original) return { status: 'missing', target: null, hasBackup }
      const { base, custom } = readEndpoint(original.toString())
      if (!base) return { status: custom ? 'other' : 'official', target: null, hasBackup }
      if (typeof base !== 'string') return { status: 'other', target: null, hasBackup }
      const url = URL.parse(base)
      if (!url) return { status: 'other', target: null, hasBackup }
      if (!custom && platform === 'openai' && [
        'https://api.openai.com/v1', 'https://chatgpt.com/backend-api/codex',
      ].includes(url.href.replace(/\/$/, ''))) return { status: 'official', target: null, hasBackup }
      const plugin = url.href.replace(/\/$/, '') === endpoint(platform, port)
      return { status: plugin ? 'plugin' : 'other', target: /^https?:$/.test(url.protocol) ? url.origin : null, hasBackup }
    } catch {
      return { status: 'unreadable', target: null, hasBackup }
    }
  }

  async function writeConfig(platform: LocalPlatform, original: Buffer | null, next: string) {
    if (next === (original?.toString() ?? '')) return
    const path = paths[platform]
    if (!original) await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    if (!await readFile(backup(platform)) && !await readFile(absentBackup(platform))) {
      const destination = original ? backup(platform) : absentBackup(platform)
      await atomicWrite(destination, original ?? Buffer.alloc(0), true)
      if (!await readFile(destination)) throw new Error('备份不可用')
    }
    const current = await readFile(path)
    if (original ? !current?.equals(original) : current !== null) throw new Error('配置已发生变化')
    await atomicWrite(path, Buffer.from(next))
  }

  return {
    async inspect(port: number) {
      const codexContext: CodexContext = { modelContextWindow: null, projectDocMaxBytes: null }
      const [openai, anthropic] = await Promise.all([
        detect('openai', port, (source) => {
          const { integer, value } = toml(source)
          codexContext.modelContextWindow = integer([codexContextKeys.modelContextWindow])
          codexContext.projectDocMaxBytes = integer([codexContextKeys.projectDocMaxBytes])
          const provider = value(['model_provider'])
          return provider && provider !== 'openai'
            ? { base: value(['model_providers', provider, 'base_url']), custom: true }
            : { base: value(['openai_base_url']) }
        }),
        detect('anthropic', port, (source) => ({ base: claudeSettings(source).env?.ANTHROPIC_BASE_URL })),
      ])
      return { localConfig: { openai, anthropic }, codexContext }
    },
    async updateCodexContext(input: CodexContext) {
      const fields = Object.entries(codexContextKeys).map(([field, key]) => {
        const name = field as keyof CodexContext
        const value = input?.[name]
        const { min, max } = codexContextLimits[name]
        if (value !== null && (!Number.isSafeInteger(value) || value < min || value > max)) {
          throw new Error(`${key} 必须留空或填写 ${min} 至 ${max} 的整数`)
        }
        return { key, value }
      })
      try {
        const original = await readFile(paths.openai)
        const source = original ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original) : ''
        const { tables, find, replace, insert, finish } = editToml(source)
        const lines: string[] = []
        for (const { key, value } of fields) {
          const entry = find([key])
          // An invalid multiline value could contain comments between its opening and closing tokens.
          if (entry && source.slice(entry.start, entry.end).includes('\n')) throw invalidCodex()
          if (!replace([key], value) && value !== null) lines.push(`${key} = ${value}`)
        }
        insert(tables[0]?.line ?? source.length, lines)
        await writeConfig('openai', original, finish())
      } catch {
        throw new Error('无法安全更新 ~/.codex/config.toml，请检查文件格式、权限和符号链接')
      }
    },
    async sync(platform: LocalPlatform, policy: RoutePolicy, port: number, token: string | null,
      catalogChannels?: CodexCatalogChannel[] | null, useSuffixes = true, defaultModel?: string,
      loadModels?: () => Promise<unknown[]>) {
      if (policy.mode === 'proxy' && !policy.channelIds.length && !catalogChannels?.length) return
      const url = policy.mode === 'proxy' ? endpoint(platform, port) : null
      if (url && !token) throw new Error('反代尚未就绪')
      const path = paths[platform]
      try {
        const original = await readFile(path)
        const writtenCatalog = platform === 'openai' && catalogChannels !== undefined
          ? await writeCodexModelCatalog(policy.mode === 'direct' ? null : catalogChannels, useSuffixes, loadModels)
          : undefined
        const catalogPath = writtenCatalog === undefined ? undefined : (writtenCatalog?.path ?? null)
        if (!original && !url && !catalogPath) {
          if (platform === 'openai' && catalogChannels !== undefined) await pruneCatalogFiles()
          return
        }
        const source = original?.toString() ?? (platform === 'openai' ? '' : '{}')
        const officialDefault = platform === 'openai' && policy.mode === 'proxy' && !!catalogChannels?.[0]?.official
        let next: string
        if (platform === 'openai') next = updateCodex(source, url, token, catalogPath, officialDefault, defaultModel)
        else {
          const settings = claudeSettings(source)
          const env = settings.env ?? {}
          if (url && env.ANTHROPIC_BASE_URL === url && env.ANTHROPIC_AUTH_TOKEN === token) return
          if (!url && !['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].some((key) => Object.hasOwn(env, key))) return
          if (url) {
            env.ANTHROPIC_BASE_URL = url
            env.ANTHROPIC_AUTH_TOKEN = token
          } else {
            delete env.ANTHROPIC_BASE_URL
            delete env.ANTHROPIC_AUTH_TOKEN
            delete env.ANTHROPIC_API_KEY
          }
          next = JSON.stringify({ ...settings, env }, null, 2) + '\n'
        }
        await writeConfig(platform, original, next)
        if (platform === 'openai' && catalogChannels !== undefined) {
          await pruneCatalogFiles(writtenCatalog?.keepName)
        }
      } catch {
        throw new Error(platform === 'openai' ? '无法安全更新 Codex config.toml' : '无法安全更新 Claude settings.json')
      }
    },
    async restore(platform: LocalPlatform) {
      try {
        const original = await readFile(backup(platform))
        if (original) await atomicWrite(paths[platform], original)
        else if (await readFile(absentBackup(platform))) await rm(paths[platform], { force: true })
        else throw new Error('备份不存在')
        if (platform === 'openai') await pruneCatalogFiles()
      } catch {
        throw new Error('无法还原本机配置，请检查备份')
      }
    },
    async inspectOfficialAuth(managed?: ManagedAuthSummary): Promise<Record<Platform, OfficialAuthStatus>> {
      const [codexAuth, claudeCreds, claudeJson, grokSettings] = await Promise.all([
        readJsonObject(join(home, '.codex', 'auth.json')),
        readJsonObject(join(home, '.claude', '.credentials.json')),
        readJsonObject(join(home, '.claude.json')),
        readJsonObject(join(home, '.grok', 'user-settings.json')),
      ])

      const codexTokens = codexAuth?.tokens && typeof codexAuth.tokens === 'object' && !Array.isArray(codexAuth.tokens)
        ? codexAuth.tokens as Record<string, unknown>
        : null
      let openai: OfficialAuthStatus
      if (managed) {
        openai = managed.openai.loggedIn
          ? {
              loggedIn: true,
              source: managed.openai.source ?? 'managed',
              ...(managed.openai.account ? { account: managed.openai.account } : {}),
            }
          : { loggedIn: false, source: 'none' }
      } else {
        openai = nonEmptyString(codexTokens?.access_token) || nonEmptyString(codexTokens?.refresh_token)
          ? { loggedIn: true, source: 'oauth' }
          : nonEmptyString(codexAuth?.OPENAI_API_KEY)
            ? { loggedIn: true, source: 'api-key' }
            : { loggedIn: false, source: 'none' }
      }

      const claudeOauth = claudeCreds?.claudeAiOauth && typeof claudeCreds.claudeAiOauth === 'object' && !Array.isArray(claudeCreds.claudeAiOauth)
        ? claudeCreds.claudeAiOauth as Record<string, unknown>
        : null
      const claudeAccount = claudeJson?.oauthAccount && typeof claudeJson.oauthAccount === 'object' && !Array.isArray(claudeJson.oauthAccount)
        ? claudeJson.oauthAccount as Record<string, unknown>
        : null
      const anthropic: OfficialAuthStatus = managed?.anthropic.loggedIn
        ? {
            loggedIn: true,
            source: managed.anthropic.source ?? 'managed',
            ...(managed.anthropic.account ? { account: managed.anthropic.account } : {}),
          }
        : nonEmptyString(claudeOauth?.accessToken)
          || nonEmptyString(claudeOauth?.refreshToken)
          || nonEmptyString(claudeCreds?.oauthToken)
          || nonEmptyString(claudeAccount?.accountUuid)
          || nonEmptyString(claudeAccount?.emailAddress)
          || nonEmptyString(env.CLAUDE_CODE_OAUTH_TOKEN)
          ? { loggedIn: true, source: 'oauth' }
          : nonEmptyString(claudeJson?.primaryApiKey) || nonEmptyString(env.ANTHROPIC_API_KEY)
            ? { loggedIn: true, source: 'api-key' }
            : { loggedIn: false, source: 'none' }

      const grok: OfficialAuthStatus = nonEmptyString(grokSettings?.apiKey)
        || nonEmptyString(env.XAI_API_KEY)
        || nonEmptyString(env.GROK_API_KEY)
        ? { loggedIn: true, source: 'api-key' }
        : { loggedIn: false, source: 'none' }

      return { openai, anthropic, grok }
    },
    async resolveLocalAuthTokens(platform: Platform, codexHome?: string): Promise<string[]> {
      if (platform !== 'openai') return []
      const tokens: string[] = []
      const candidates = codexHome
        ? [join(codexHome, 'auth.json'), join(home, '.codex', 'auth.json')]
        : [join(home, '.codex', 'auth.json')]
      for (const authPath of new Set(candidates)) {
        try {
          const raw = await readFile(authPath)
          if (!raw) continue
          const parsed = JSON.parse(raw.toString('utf8')) as {
            OPENAI_API_KEY?: unknown
            tokens?: { access_token?: unknown }
          }
          if (typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim() && !tokens.includes(parsed.OPENAI_API_KEY.trim())) {
            tokens.push(parsed.OPENAI_API_KEY.trim())
          }
          if (typeof parsed.tokens?.access_token === 'string' && parsed.tokens.access_token.trim() && !tokens.includes(parsed.tokens.access_token.trim())) {
            tokens.push(parsed.tokens.access_token.trim())
          }
        } catch {
          // Ignore unreadable or missing auth.json
        }
      }
      const envKey = env.OPENAI_API_KEY?.trim()
      if (envKey && !tokens.includes(envKey)) tokens.push(envKey)
      return tokens
    },
    async resolveOfficialUpstream(platform: Platform, codexHome?: string): Promise<{
      baseUrl: string
      apiKey: string
      extraHeaders?: Record<string, string>
      stripVersionPrefix?: boolean
    } | null> {
      if (platform === 'openai') {
        const candidates = codexHome
          ? [join(codexHome, 'auth.json'), join(home, '.codex', 'auth.json')]
          : [join(home, '.codex', 'auth.json')]
        for (const authPath of new Set(candidates)) {
          try {
            const raw = await readFile(authPath)
            if (!raw) continue
            const parsed = JSON.parse(raw.toString('utf8')) as {
              OPENAI_API_KEY?: unknown
              tokens?: { access_token?: unknown; account_id?: unknown }
            }
            if (typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim()) {
              return { baseUrl: 'https://api.openai.com/v1', apiKey: parsed.OPENAI_API_KEY.trim() }
            }
            if (typeof parsed.tokens?.access_token === 'string' && parsed.tokens.access_token.trim()) {
              const extraHeaders: Record<string, string> = {}
              if (typeof parsed.tokens.account_id === 'string' && parsed.tokens.account_id.trim()) {
                extraHeaders['chatgpt-account-id'] = parsed.tokens.account_id.trim()
              }
              return {
                baseUrl: 'https://chatgpt.com/backend-api/codex',
                apiKey: parsed.tokens.access_token.trim(),
                extraHeaders,
                stripVersionPrefix: true,
              }
            }
          } catch {
            // Try next candidate
          }
        }
        const envKey = env.OPENAI_API_KEY?.trim()
        return envKey ? { baseUrl: 'https://api.openai.com/v1', apiKey: envKey } : null
      }
      if (platform === 'anthropic') {
        const envKey = env.ANTHROPIC_API_KEY?.trim()
        return envKey ? { baseUrl: 'https://api.anthropic.com', apiKey: envKey } : null
      }
      const envKey = env.XAI_API_KEY?.trim() ?? env.GROK_API_KEY?.trim()
      return envKey ? { baseUrl: 'https://api.x.ai/v1', apiKey: envKey } : null
    },
  }
}
