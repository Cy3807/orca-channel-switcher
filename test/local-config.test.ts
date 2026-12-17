import assert from 'node:assert/strict'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { localConfig } from '../src/local-config.ts'
import { workerFixture } from './worker-fixture.ts'

const oldCodex = [
  '# config heading', 'model_provider = "custom" # provider',
  'model_context_window = 1000000', 'project_doc_max_bytes = 65536',
  'model_catalog_json = "/tmp/catalog.json"', 'notify = [', '  "python3",',
  '  "/tmp/notify.py", # preserved', ']', 'instructions = """',
  '[model_providers.custom]', 'base_url = "inside a multiline string"', '"""',
  '[model_providers.custom]', 'name = "cc-switch"',
  'base_url = "http://mock-user:mock-password@127.0.0.1:15721/v1?key=mock-url-key" # endpoint',
  "wire_api = 'responses'", 'experimental_bearer_token = "mock-original-key"',
  '[projects."/tmp/workspace"]', 'trust_level = "trusted"',
  '[shell_environment_policy.set]', 'SKY_AUDIO_MODEL_ALLOWLIST = "audio"', '',
].join('\n')
const oldClaude = {
  permissions: { allow: ['Bash(git status)'] },
  hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] },
  theme: 'dark',
  env: {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'mock-auth-token', ANTHROPIC_API_KEY: 'mock-api-key',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
  },
}

async function fixture(home: string) {
  const codex = join(home, '.codex', 'config.toml')
  const claude = join(home, '.claude', 'settings.json')
  await Promise.all([mkdir(join(home, '.codex')), mkdir(join(home, '.claude'))])
  await Promise.all([writeFile(codex, oldCodex), writeFile(claude, JSON.stringify(oldClaude))])
  return { codex, claude }
}

test('detects sanitized local targets, surgically edits Codex and Claude and restores the exact backup', async () => {
  const home = await mkdtemp(join(tmpdir(), 'channel-switcher-config-'))
  try {
    const config = localConfig(home)
    const port = 15729
    assert.equal((await config.inspect(port)).localConfig.openai.status, 'missing')
    const { codex, claude } = await fixture(home)
    const initial = (await config.inspect(port)).localConfig
    for (const status of Object.values(initial)) {
      assert.deepEqual(status, { status: 'other', hasBackup: false, target: 'http://127.0.0.1:15721' })
    }
    const token = 'mock-proxy-secret'
    const proxy = { mode: 'proxy', channelIds: ['a'] } as const
    const policy = { ...proxy, channelIds: [...proxy.channelIds] }
    await config.sync('openai', policy, port, token)
    await config.sync('anthropic', policy, port, token)
    const changed = await readFile(codex, 'utf8')
    const url = 'http://127.0.0.1:15729/openai/v1'
    assert.equal(changed, oldCodex
      .replace('http://mock-user:mock-password@127.0.0.1:15721/v1?key=mock-url-key', url)
      .replace("'responses'", '"responses"')
      .replace('mock-original-key', token)
      .replace('[model_providers.custom]\nname', 'openai_base_url = "' + url + '"\n[model_providers.custom]\nname'))
    assert.deepEqual(JSON.parse(await readFile(claude, 'utf8')), {
      ...oldClaude, env: { ...oldClaude.env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:15729/anthropic', ANTHROPIC_AUTH_TOKEN: token },
    })
    for (const status of Object.values((await config.inspect(port)).localConfig)) {
      assert.deepEqual(status, { status: 'plugin', hasBackup: true, target: 'http://127.0.0.1:15729' })
    }
    for (const file of [codex, claude]) {
      assert.equal((await stat(file)).mode & 0o777, 0o600)
      assert.equal((await stat(file + '.channel-switcher.bak')).mode & 0o777, 0o600)
    }
    const direct = { mode: 'direct' as const, channelIds: [] }
    await config.sync('openai', direct, port, token)
    await config.sync('anthropic', direct, port, token)
    assert.equal(await readFile(codex, 'utf8'), changed
      .replace('model_provider = "custom"', '')
      .replace('openai_base_url = "' + url + '"\n', ''))
    assert.deepEqual(JSON.parse(await readFile(claude, 'utf8')), {
      ...oldClaude, env: { DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' },
    })
    assert.deepEqual(Object.values((await config.inspect(port)).localConfig).map(({ status }) => status), ['official', 'official'])
    await config.sync('openai', policy, port + 1, token)
    assert.equal((await config.inspect(port + 1)).localConfig.openai.status, 'plugin')
    await config.restore('openai')
    await config.restore('anthropic')
    assert.equal(await readFile(codex, 'utf8'), oldCodex)
    assert.equal(await readFile(claude, 'utf8'), JSON.stringify(oldClaude))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('reads and edits only root Codex context integers with original line endings and backup', async () => {
  const home = await mkdtemp(join(tmpdir(), 'channel-switcher-context-'))
  try {
    const config = localConfig(home)
    const { codex } = await fixture(home)
    const backup = codex + '.channel-switcher.bak'
    const original = (oldCodex
      .replace('model_context_window = 1000000', '"model_context_window" = 1_000_000 # context comment')
      .replace('project_doc_max_bytes = 65536', 'project_doc_max_bytes = 0x1_0000 # documentation comment')
      .replace('trust_level = "trusted"', 'trust_level = "trusted"\nmodel_context_window = 42')
      + '[mcp_servers.my_server]\ncommand = "mcp"\nproject_doc_max_bytes = 7\n').replaceAll('\n', '\r\n')
    await writeFile(codex, original)
    await assert.rejects(stat(backup), { code: 'ENOENT' })
    const readContext = async () => (await config.inspect(15729)).codexContext
    assert.deepEqual(await readContext(), { modelContextWindow: 1000000, projectDocMaxBytes: 65536 })
    const preset = { modelContextWindow: 262144, projectDocMaxBytes: 131072 }
    await config.updateCodexContext(preset)
    assert.deepEqual(await readContext(), preset)
    assert.equal(await readFile(backup, 'utf8'), original)
    for (const file of [codex, backup]) assert.equal((await stat(file)).mode & 0o777, 0o600)
    const custom = { modelContextWindow: 777_777, projectDocMaxBytes: 456_789 }
    await config.updateCodexContext(custom)
    assert.deepEqual(await readContext(), custom)
    assert.equal(await readFile(codex, 'utf8'), original.replace('1_000_000', '777777').replace('0x1_0000', '456789'))
    const clear = { modelContextWindow: null, projectDocMaxBytes: null }
    await config.updateCodexContext(clear)
    assert.deepEqual(await readContext(), clear)
    const cleared = original.replace('"model_context_window" = 1_000_000', '').replace('project_doc_max_bytes = 0x1_0000', '')
    assert.equal(await readFile(codex, 'utf8'), cleared)
    await config.updateCodexContext({ modelContextWindow: null, projectDocMaxBytes: 4096 })
    assert.equal(await readFile(codex, 'utf8'), cleared.replace(
      '[model_providers.custom]\r\nname', 'project_doc_max_bytes = 4096\r\n[model_providers.custom]\r\nname'))
    assert.equal(await readFile(backup, 'utf8'), original)
    await config.restore('openai')
    assert.equal(await readFile(codex, 'utf8'), original)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('rejects invalid context updates and config symlinks before writing or backing up', async () => {
  const home = await mkdtemp(join(tmpdir(), 'channel-switcher-context-invalid-'))
  try {
    const config = localConfig(home)
    const { codex } = await fixture(home)
    for (const value of [16383, 10000001, -1, NaN, Infinity, 65536.5, '262144', undefined]) {
      await assert.rejects(config.updateCodexContext({
        modelContextWindow: value as number, projectDocMaxBytes: null,
      }), /model_context_window 必须留空或填写 16384 至 10000000 的整数/)
    }
    for (const value of [4095, 10485761, -1, NaN, Infinity, 4096.5, '4096', undefined]) {
      await assert.rejects(config.updateCodexContext({
        modelContextWindow: null, projectDocMaxBytes: value as number,
      }), /project_doc_max_bytes 必须留空或填写 4096 至 10485760 的整数/)
    }
    assert.equal(await readFile(codex, 'utf8'), oldCodex)
    const target = join(home, 'symlink-target.toml')
    await writeFile(target, oldCodex)
    await rm(codex)
    await symlink(target, codex)
    const snapshot = await config.inspect(15729)
    assert.equal(snapshot.localConfig.openai.status, 'unreadable')
    assert.deepEqual(snapshot.codexContext, { modelContextWindow: null, projectDocMaxBytes: null })
    await assert.rejects(config.updateCodexContext({ modelContextWindow: 16384, projectDocMaxBytes: 10485760 }), /符号链接/)
    assert.ok((await lstat(codex)).isSymbolicLink())
    assert.equal(await readFile(target, 'utf8'), oldCodex)
    await assert.rejects(stat(codex + '.channel-switcher.bak'), { code: 'ENOENT' })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('adds a usable Codex provider to a missing file and restores the original absence', async () => {
  const home = await mkdtemp(join(tmpdir(), 'channel-switcher-missing-'))
  try {
    const config = localConfig(home)
    const policy = { mode: 'proxy' as const, channelIds: ['a'] }
    await config.sync('openai', policy, 15729, 'token')
    assert.match(await readFile(join(home, '.codex', 'config.toml'), 'utf8'),
      /\[model_providers.custom\]\nbase_url = .*?\nwire_api = "responses"\nexperimental_bearer_token = "token"\nname = "Orca Channel Switcher"/)
    await config.restore('openai')
    assert.equal((await config.inspect(15729)).localConfig.openai.status, 'missing')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('only explicit opt-in writes local config and port changes preserve a stable proxy route', async () => {
  let files!: Awaited<ReturnType<typeof fixture>>
  let settings!: OrcaWorkerApi['settings']
  const sockets = [createServer(), createServer()]
  const [initialPort, nextPort] = await Promise.all(sockets.map(async (socket) => {
    socket.listen(0, '127.0.0.1')
    await once(socket, 'listening')
    return (socket.address() as { port: number }).port
  }))
  await Promise.all(sockets.map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))))
  const host = mockHost({
    settings: { proxyPort: initialPort },
    storage: {
      syncLocalConfig: { openai: true, anthropic: false },
      channels: {
        channels: [{ id: 'saved', name: 'A', baseUrl: 'https://example.com/', platform: 'openai',
          note: '', maskedKey: '••••••••', lastCheck: null, updatedAt: 1 }],
        globalRoutes: {
          openai: { mode: 'proxy', channelIds: ['saved'] },
          anthropic: { mode: 'proxy', channelIds: [] },
          grok: { mode: 'proxy', channelIds: [] },
        },
        workspaceOverrides: {},
      },
    },
    secrets: { 'channel.key.saved': 'mock-key' },
  })
  const worker = await mountWorker(workerFixture(async (home, api) => {
    files = await fixture(home)
    await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'mock-oauth-token', account_id: 'acct-test' },
    }))
    settings = api.settings
  }), { host })
  try {
    const state = await worker.request('channels.state')
    assert.equal(state.proxyRunning, true)
    assert.equal(state.localConfig.openai.status, 'other')
    assert.equal(state.syncLocalConfig.openai, true)
    assert.equal(await readFile(files.codex, 'utf8'), oldCodex)
    await assert.rejects(stat(files.codex + '.channel-switcher.bak'), { code: 'ENOENT' })
    const add = (name: string) => worker.request('channels.save', {
      platform: 'openai', name, baseUrl: 'https://example.com', note: '', apiKey: 'mock-key',
    })
    const { channels: [a, b] } = await add('B')
    await worker.request('channels.activate', { id: a.id, workspaceId: 'local' })
    assert.equal(await readFile(files.codex, 'utf8'), oldCodex)
    await worker.request('channels.activate', { id: a.id })
    const installed = await worker.request('localConfig.sync', { platform: 'openai', enabled: true })
    assert.equal(installed.localConfig.openai.status, 'plugin')
    const unchanged = await stat(files.codex)
    await worker.request('channels.activate', { id: b.id })
    assert.equal((await stat(files.codex)).ino, unchanged.ino)
    assert.equal((await stat(files.codex)).mtimeMs, unchanged.mtimeMs)
    await settings.set('proxyPort', nextPort)
    const moved = await worker.request('channels.state')
    assert.equal(moved.port, nextPort)
    assert.equal(moved.localConfig.openai.status, 'plugin')
    assert.ok((await readFile(files.codex, 'utf8')).includes(`127.0.0.1:${nextPort}/openai/v1`))
    const direct = await worker.request('channels.route', { platform: 'openai', policy: { mode: 'direct', channelIds: [] } })
    assert.equal(direct.localConfig.openai.status, 'official')
    const reconnected = await worker.request('channels.activate', { id: b.id })
    assert.equal(reconnected.localConfig.openai.status, 'plugin')
    const restored = await worker.request('localConfig.restore', { platform: 'openai' })
    assert.equal(restored.syncLocalConfig.openai, false)
    assert.equal(restored.localConfig.openai.status, 'other')
    assert.equal(await readFile(files.codex, 'utf8'), oldCodex)
    assert.equal(await readFile(files.claude, 'utf8'), JSON.stringify(oldClaude))
    // The context RPC is independent of both the route and the config sync permission.
    await worker.request('channels.route', { platform: 'openai', policy: { mode: 'direct', channelIds: [] } })
    const contextSaved = await worker.request('localConfig.updateCodexContext', {
      modelContextWindow: 524288, projectDocMaxBytes: null,
    })
    assert.equal(contextSaved.syncLocalConfig.openai, false)
    assert.equal(contextSaved.globalRoutes.openai.mode, 'direct')
    assert.deepEqual(contextSaved.codexContext, { modelContextWindow: 524288, projectDocMaxBytes: null })
    assert.match(await readFile(files.codex, 'utf8'), /model_context_window = 524288/)

    // Syncing Codex model catalog follows cc-switch aggregation: #1 default is bare native, stacked relays (#2+) carry ASCII suffixes
    const codexDir = dirname(files.codex)
    await writeFile(join(codexDir, 'models_cache.json'), JSON.stringify({
      models: [
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', prefer_websockets: true, comp_hash: '3000' },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', prefer_websockets: true, comp_hash: '3000' },
        { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', visibility: 'list', prefer_websockets: true, comp_hash: '3000' },
        { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide' },
      ],
    }))
    const filteredA = await worker.request('channels.save', {
      id: a.id, platform: 'openai', name: '日常', baseUrl: 'https://example.com', note: '', apiKey: '',
      allowedModels: ['gpt-6.2-sol', 'gpt-6.3-astra'],
    })
    assert.deepEqual(filteredA.channels.find((c) => c.id === a.id)?.allowedModels, ['gpt-6.2-sol', 'gpt-6.3-astra'])
    await worker.request('channels.save', {
      id: b.id, platform: 'openai', name: '高速', baseUrl: 'https://example.com', note: '', apiKey: '',
      allowedModels: ['gpt-6.2-sol', 'gpt-6.3-astra'],
    })
    await worker.request('channels.saveOfficial', { platform: 'openai', allowedModels: ['gpt-6.2-sol'] })
    await worker.request('channels.activate', { id: a.id })
    await worker.request('localConfig.sync', { platform: 'openai', enabled: true })
    const readCatalogPath = async () => {
      const match = /model_catalog_json = "([^"]+)"/.exec(await readFile(files.codex, 'utf8'))
      return match?.[1] ?? null
    }
    const firstCatalogPath = await readCatalogPath()
    assert.ok(firstCatalogPath && /channel-switcher-model-catalog-[0-9a-f]{8}\.json$/.test(firstCatalogPath))
    type CatalogDoc = {
      models: { slug: string; display_name: string; visibility: string; priority: number; prefer_websockets?: boolean; comp_hash?: string }[]
    }
    const singleCatalog = JSON.parse(await readFile(firstCatalogPath, 'utf8')) as CatalogDoc
    assert.ok(singleCatalog.models.every((m) => /^[\x20-\x7e]+$/.test(m.slug)), 'all Codex model slugs must be strict ASCII for HTTP/WS headers')
    assert.deepEqual(
      singleCatalog.models.filter((m) => m.visibility === 'list').map((m) => [m.slug, m.display_name]),
      [['gpt-6.3-astra', 'GPT-6.3-Astra'], ['gpt-6.2-sol', 'GPT-6.2-Sol']],
    )
    assert.ok(singleCatalog.models.every((m) => m.prefer_websockets === undefined), 'relay models omit prefer_websockets to use HTTP/SSE directly')
    assert.ok(singleCatalog.models.every((m) => Reflect.get(m, 'support_verbosity') === false))
    assert.deepEqual(Reflect.get(singleCatalog.models[0], 'truncation_policy'), { mode: 'bytes', limit: 10_000 })
    assert.match(await readFile(files.codex, 'utf8'), /model_provider = "custom"/)

    // Non-default Official is rejected (cc-switch rule: Official only allowed as #1 default)
    await assert.rejects(worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: [a.id, b.id, '__official_direct__'] },
    }), /仅支持作为默认主力/)

    // Official-default aggregation (['__official_direct__', a, b]):
    // - config.toml removes model_provider = "custom" so Codex stays in native ChatGPT OAuth mode
    // - #1 Official emits bare native models WITH prefer_websockets: true
    // - #2/#3 stacked relays emit ASCII-suffixed models WITHOUT prefer_websockets while keeping comp_hash
    await worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: ['__official_direct__', a.id, b.id] },
    })
    const officialAggToml = await readFile(files.codex, 'utf8')
    assert.doesNotMatch(officialAggToml, /model_provider = "custom"/)
    assert.match(officialAggToml, new RegExp(`openai_base_url = "http://127\\.0\\.0\\.1:${nextPort}/openai/v1"`))
    const multiCatalogPath = await readCatalogPath()
    assert.ok(multiCatalogPath && multiCatalogPath !== firstCatalogPath)
    await assert.rejects(stat(firstCatalogPath), { code: 'ENOENT' })
    const multiCatalog = JSON.parse(await readFile(multiCatalogPath, 'utf8')) as CatalogDoc
    assert.ok(multiCatalog.models.every((m) => /^[\x20-\x7e]+$/.test(m.slug)), 'all multi-channel Codex slugs must be strict ASCII')
    assert.deepEqual(
      multiCatalog.models.filter((m) => m.visibility === 'list').map((m) => [m.slug, m.display_name]),
      [
        ['gpt-6.2-sol', 'GPT-6.2-Sol'],
        ['gpt-6.3-astra-daily', 'GPT-6.3-Astra-日常'],
        ['gpt-6.2-sol-daily', 'GPT-6.2-Sol-日常'],
        ['gpt-6.3-astra-fast', 'GPT-6.3-Astra-高速'],
        ['gpt-6.2-sol-fast', 'GPT-6.2-Sol-高速'],
      ],
    )
    assert.equal(multiCatalog.models[0].prefer_websockets, true, 'official native model keeps prefer_websockets')
    assert.equal(multiCatalog.models[1].prefer_websockets, undefined, 'stacked relay strips prefer_websockets')
    assert.equal(multiCatalog.models[1].comp_hash, '3000', 'stacked relay keeps native comp_hash to avoid forced compaction')

    // Clearing allowedModels on A expands only A to all visible base models (excluding hidden internal models)
    await worker.request('channels.save', {
      id: a.id, platform: 'openai', name: '日常', baseUrl: 'https://example.com', note: '', apiKey: '',
      allowedModels: [],
    })
    const expandedCatalogPath = await readCatalogPath()
    assert.ok(expandedCatalogPath && expandedCatalogPath !== multiCatalogPath)
    const expandedCatalog = JSON.parse(await readFile(expandedCatalogPath, 'utf8')) as CatalogDoc
    assert.deepEqual(
      expandedCatalog.models.filter((m) => m.visibility === 'list').map((m) => m.slug),
      ['gpt-6.2-sol', 'gpt-6.3-astra-daily', 'gpt-6.2-sol-daily', 'gpt-6.1-sol-daily', 'gpt-6.3-astra-fast', 'gpt-6.2-sol-fast'],
    )
    // Custom modelSuffix overrides auto-generated tag and displayTag for stacked relays (non-ASCII rejected)
    await assert.rejects(worker.request('channels.save', {
      id: a.id, platform: 'openai', name: '日常', baseUrl: 'https://example.com', note: '', apiKey: '',
      allowedModels: ['gpt-6.2-sol'], modelSuffix: '中文后缀',
    }), /纯 ASCII/)
    await worker.request('channels.save', {
      id: a.id, platform: 'openai', name: '日常', baseUrl: 'https://example.com', note: '', apiKey: '',
      allowedModels: ['gpt-6.2-sol'], modelSuffix: '-Normal',
    })
    const customSuffixCatalogPath = await readCatalogPath()
    assert.ok(customSuffixCatalogPath && customSuffixCatalogPath !== expandedCatalogPath)
    const customSuffixCatalog = JSON.parse(await readFile(customSuffixCatalogPath, 'utf8')) as CatalogDoc
    assert.deepEqual(
      customSuffixCatalog.models.filter((m) => m.visibility === 'list').map((m) => [m.slug, m.display_name]),
      [
        ['gpt-6.2-sol', 'GPT-6.2-Sol'],
        ['gpt-6.2-sol-normal', 'GPT-6.2-Sol-Normal'],
        ['gpt-6.3-astra-fast', 'GPT-6.3-Astra-高速'],
        ['gpt-6.2-sol-fast', 'GPT-6.2-Sol-高速'],
      ],
    )
    // Disabling modelSuffixEnabled emits bare visible models with no channel suffixes
    await worker.request('channels.modelSuffixEnabled', { platform: 'openai', enabled: false })
    const bareCatalogPath = await readCatalogPath()
    assert.ok(bareCatalogPath && bareCatalogPath !== customSuffixCatalogPath)
    const bareCatalog = JSON.parse(await readFile(bareCatalogPath, 'utf8')) as CatalogDoc
    assert.deepEqual(
      bareCatalog.models.filter((m) => m.visibility === 'list').map((m) => m.slug),
      ['gpt-6.2-sol', 'gpt-6.3-astra'],
    )
    // Re-enabling modelSuffixEnabled restores custom & auto suffixed entries
    await worker.request('channels.modelSuffixEnabled', { platform: 'openai', enabled: true })
    assert.equal(await readCatalogPath(), customSuffixCatalogPath)
    // Switching to Official alone ALWAYS exits proxy into pure native direct (even while officialAllowedModels is still set)
    await worker.request('channels.route', { platform: 'openai', policy: { mode: 'proxy', channelIds: ['__official_direct__'] } })
    assert.equal(await readCatalogPath(), null)
    assert.doesNotMatch(await readFile(files.codex, 'utf8'), /openai_base_url/)
    assert.deepEqual((await readdir(codexDir)).filter((name) => name.startsWith('channel-switcher-model-catalog')), [])
  } finally {
    await worker.deactivate()
  }
})

test('authoritatively honors Orca native Codex auth and resolves managed Codex home', async () => {
  const home = await mkdtemp(join(tmpdir(), 'orca-native-codex-'))
  const managedHome = join(home, 'managed-codex')
  try {
    const cfg = localConfig(home, { OPENAI_API_KEY: 'sk-stray-env-key' })
    // Even with a stray OPENAI_API_KEY env var, Orca native auth saying loggedOut keeps official direct locked.
    const locked = await cfg.inspectOfficialAuth({
      openai: { loggedIn: false },
      anthropic: { loggedIn: false },
    })
    assert.deepEqual(locked.openai, { loggedIn: false, source: 'none' })
    // Without managed CLI info, stray process env OPENAI_API_KEY still does not unlock Codex official direct.
    const fallbackLocked = await cfg.inspectOfficialAuth()
    assert.deepEqual(fallbackLocked.openai, { loggedIn: false, source: 'none' })

    // Orca native systemDefault or managed account unlocks official direct with account identity.
    const unlocked = await cfg.inspectOfficialAuth({
      openai: { loggedIn: true, source: 'oauth', account: 'owner@example.test', home: managedHome },
      anthropic: { loggedIn: false },
    })
    assert.deepEqual(unlocked.openai, { loggedIn: true, source: 'oauth', account: 'owner@example.test' })

    // Managed Codex profile auth.json is preferred when resolving official upstream tokens.
    await mkdir(managedHome, { recursive: true })
    await writeFile(join(managedHome, 'auth.json'), JSON.stringify({
      tokens: { access_token: 'managed-oauth-token', account_id: 'managed-acct' },
    }))
    const upstream = await cfg.resolveOfficialUpstream('openai', managedHome)
    assert.equal(upstream?.apiKey, 'managed-oauth-token')
    assert.equal(upstream?.extraHeaders?.['chatgpt-account-id'], 'managed-acct')
    const localTokens = await cfg.resolveLocalAuthTokens('openai', managedHome)
    assert.ok(localTokens.includes('managed-oauth-token'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
