import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { codexLacksCodeModeHost, localConfig } from '../src/local-config.ts'
import { codexModels } from '../src/proxy.ts'

type Model = { slug: string; input_modalities: string[]; supported_reasoning_levels: { effort: string }[]; context_window?: number }
const channel = (allowedModels: string[]) => [{ id: 'a', name: '日常', tag: 'daily', allowedModels }]

async function catalog(allowed: string[], loadModels?: () => Promise<unknown[]>, cache?: unknown) {
  const home = await mkdtemp(join(tmpdir(), 'switcher-catalog-'))
  try {
    if (cache) {
      await mkdir(join(home, '.codex'))
      await writeFile(join(home, '.codex', 'models_cache.json'), JSON.stringify(cache))
    }
    await localConfig(home, {}).sync('openai', { mode: 'proxy', channelIds: ['a'] }, 18080, 'mock-token',
      channel(allowed), true, undefined, loadModels)
    const name = (await readdir(join(home, '.codex'))).find((file) => file.startsWith('channel-switcher-model-catalog'))
    assert.ok(name)
    return (JSON.parse(await readFile(join(home, '.codex', name), 'utf8')) as { models: Model[] }).models
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

const relay = [{
  slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', context_window: 500000,
  input_modalities: ['text', 'image'], supported_reasoning_levels: [{ effort: 'max', description: 'x' }],
}]

test('machines without a Codex cache use the relay model descriptors', async () => {
  const [model] = await catalog(['gpt-6.2-sol'], async () => relay)
  assert.deepEqual(model.input_modalities, ['text', 'image'])
  assert.equal(model.context_window, 500000)
  assert.deepEqual(model.supported_reasoning_levels.map((level) => level.effort), ['max'])
})

test('GPT models keep images and reasoning levels when the relay cannot describe them', async () => {
  for (const load of [undefined, async () => [], async () => { throw new Error('offline') }, async () => [null, { slug: 1 }]]) {
    const models = await catalog(['gpt-6.2-sol', 'gpt-6.3-astra'], load)
    assert.equal(models.length, 2)
    for (const model of models) {
      assert.deepEqual(model.input_modalities, ['text', 'image'])
      assert.deepEqual(model.supported_reasoning_levels.map((level) => level.effort), ['low', 'medium', 'high', 'xhigh'])
    }
  }
  const [other] = await catalog(['some-text-model'])
  assert.deepEqual(other.input_modalities, ['text'])
})

test('an existing Codex cache wins without asking the relay', async () => {
  let asked = 0
  const [model] = await catalog(['gpt-6.2-sol'], async () => { asked++; return [] }, { models: relay })
  assert.equal(asked, 0)
  assert.equal(model.context_window, 500000)
})

test('Code Mode is only requested when Codex has its host executable', async () => {
  const home = await mkdtemp(join(tmpdir(), 'switcher-host-'))
  const bin = join(home, '.local', 'bin')
  const load = async () => [{ ...relay[0], tool_mode: 'code_mode_only' }]
  const toolMode = async () => {
    await localConfig(home, {}).sync('openai', { mode: 'proxy', channelIds: ['a'] }, 18080, 'mock-token',
      channel(['gpt-6.2-sol']), true, undefined, load)
    const name = (await readdir(join(home, '.codex'))).find((file) => file.startsWith('channel-switcher-model-catalog'))
    return JSON.parse(await readFile(join(home, '.codex', name!), 'utf8')).models[0].tool_mode
  }
  try {
    assert.equal(await toolMode(), 'code_mode_only', 'no standalone Codex: leave Orca managed installs alone')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'codex'), '')
    assert.equal(await toolMode(), undefined)
    await writeFile(join(bin, 'codex-code-mode-host'), '')
    assert.equal(await toolMode(), 'code_mode_only')

    // A symlink is judged by the folder it points to; npm shims resolve to codex.js and are complete.
    const linked = join(home, 'linked')
    await mkdir(linked)
    await symlink(join(bin, 'codex'), join(linked, 'codex'))
    assert.equal(await codexLacksCodeModeHost(join(home, 'none'), { PATH: linked }, 'linux'), false)
    await rm(join(bin, 'codex-code-mode-host'))
    assert.equal(await codexLacksCodeModeHost(join(home, 'none'), { PATH: linked }, 'linux'), true)
    const npm = join(home, 'npm')
    await mkdir(npm)
    await writeFile(join(npm, 'codex.js'), '')
    await symlink(join(npm, 'codex.js'), join(npm, 'codex'))
    assert.equal(await codexLacksCodeModeHost(join(home, 'none'), { PATH: npm }, 'linux'), false)

    const windows = join(home, 'windows')
    await mkdir(windows, { recursive: true })
    await writeFile(join(windows, 'codex.exe'), '')
    assert.equal(await codexLacksCodeModeHost(join(home, 'none'), { Path: windows }, 'win32'), true)
    await writeFile(join(windows, 'codex-code-mode-host.exe'), '')
    assert.equal(await codexLacksCodeModeHost(join(home, 'none'), { Path: windows }, 'win32'), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('codexModels requests the Codex format and ignores plain or failing lists', async () => {
  const seen: string[] = []
  const server = createServer((request, response) => {
    seen.push(`${request.url} ${request.headers.authorization}`)
    response.statusCode = request.url?.startsWith('/bad') ? 401 : 200
    response.end(JSON.stringify(request.url?.startsWith('/plain') ? { data: [{ id: 'gpt-6.2-sol' }] } : { models: relay }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const load = (path: string) => codexModels({ baseUrl: base + path, apiKey: 'mock-key' }, AbortSignal.timeout(3000))
  try {
    assert.deepEqual(await load(''), relay)
    assert.deepEqual(await load('/plain'), [])
    assert.deepEqual(await load('/bad'), [])
    assert.match(seen[0], /^\/v1\/models\?client_version=[\d.]+ Bearer mock-key$/)
  } finally {
    server.close()
  }
})
