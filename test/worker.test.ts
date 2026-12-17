import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import type { RequestListener } from 'node:http'
import { once } from 'node:events'
import { connect } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi, PluginHooks } from 'orca/worker'
import type { ChannelDraft, Platform, SwitcherState } from '../src/protocol.ts'
import { workerFixture } from './worker-fixture.ts'

async function seedOfficialAuth(home: string) {
  await Promise.all([
    mkdir(join(home, '.codex'), { recursive: true }),
    mkdir(join(home, '.grok'), { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'mock-codex-oauth-token', account_id: 'acct-mock' },
    })),
    writeFile(join(home, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'acct-claude-mock', emailAddress: 'user@example.test' },
    })),
    writeFile(join(home, '.grok', 'user-settings.json'), JSON.stringify({
      apiKey: 'xai-mock-key',
    })),
  ])
}

const workerModule = workerFixture()
const authedWorkerModule = workerFixture(seedOfficialAuth)

async function listen(handler?: RequestListener) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}

async function freePort() {
  const server = await listen()
  await server.close()
  return server.port
}

function key(platform: Platform, suffix: string) {
  return `test-${platform}-${suffix}-private-key`
}

const draft = (name: string, baseUrl: string, platform: Platform = 'openai'): ChannelDraft => ({
  name, baseUrl, platform, note: '', apiKey: key(platform, name),
})

async function mockUpstream(name: string) {
  let finishStream: (() => void) | undefined
  let body = Buffer.alloc(0)
  const server = await listen((req, res) => {
    req.on('data', (chunk: Buffer) => { body = Buffer.concat([body, chunk]) })
    req.on('end', () => {
      if (req.url === '/v1/responses?stream=true') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${name}: ${req.headers.authorization}\n\n`)
        finishStream = () => res.end('data: [DONE]\n\n')
        return
      }
      res.setHeader('connection', 'close, x-upstream-hop')
      res.setHeader('x-upstream-hop', 'omit me')
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ name, path: req.url, headers: req.headers, body: body.toString() }))
      body = Buffer.alloc(0)
    })
  })
  return { ...server, end: () => finishStream?.() }
}

async function upgrade(port: number, token: string) {
  const socket = connect(port, '127.0.0.1')
  socket.setEncoding('utf8')
  let response = ''
  socket.on('data', (chunk) => { response += chunk })
  await once(socket, 'connect')
  socket.write('GET /openai/v1/responses HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n'
    + `Upgrade: websocket\r\nAuthorization: Bearer ${token}\r\n\r\n`)
  await once(socket, 'end')
  return response
}

test('live proxy hot-switches HTTP and SSE at the same address, with independent platform auth', async () => {
  const [a, b, port] = await Promise.all([mockUpstream('A'), mockUpstream('B'), freePort()])
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(workerModule, { host })
  try {
    assert.equal((await worker.request('channels.state')).proxyRunning, true)
    const base = `http://127.0.0.1:${port}`
    const token = host.data().secrets.proxyToken as string
    assert.match(token, /^[a-f0-9]{64}$/)
    assert.equal((await fetch(`${base}/v1/models`)).status, 401)
    const headers = { Authorization: `Bearer ${token}` }
    assert.equal((await fetch(`${base}/v1/models`, { headers })).status, 503)
    const alpha = (await worker.request('channels.save', draft('A', a.url))).channels[0]
    const beta = (await worker.request('channels.save', draft('B', `${b.url}/v1`))).channels[1]
    const claude = (await worker.request('channels.save', draft('C', `${b.url}/v1/`, 'anthropic'))).channels[2]

    await worker.request('channels.route', { platform: 'openai', policy: { mode: 'proxy', channelIds: [alpha.id, beta.id] } })
    await worker.request('channels.activate', { id: claude.id })
    const first = await fetch(`${base}/openai/v1/models?x=a%2Bb`, { headers })
    assert.equal(first.headers.has('x-upstream-hop'), false)
    const responseA = await first.json() as { name: string; path: string; headers: Record<string, string> }
    assert.equal(responseA.headers.authorization, `Bearer ${key('openai', 'A')}`)
    assert.equal(responseA.headers.host, `127.0.0.1:${a.port}`)
    assert.equal(responseA.path, '/v1/models?x=a%2Bb')

    const openStream = () => fetch(`${base}/v1/responses?stream=true`, {
      headers, method: 'POST', body: '{}', signal: AbortSignal.timeout(3000),
    })
    const streamA = (await openStream()).body!.getReader()
    const decoder = new TextDecoder()
    assert.match(decoder.decode((await streamA.read()).value), /^data: A:/)

    assert.equal(await worker.command('channel-switcher.cycle-openai'), 'B')
    assert.deepEqual((await worker.request('channels.state')).globalRoutes.openai.channelIds, [beta.id, alpha.id])
    assert.equal(await worker.command('channel-switcher.cycle-anthropic'), 'C')
    const responseB = await new Promise<typeof responseA & { body: string }>((resolve, reject) => {
      const req = request(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...headers, 'x-api-key': token, 'content-type': 'application/json', connection: 'x-hop', 'x-hop': 'omit me' },
      }, async (res) => {
        try {
          const chunks = []
          for await (const chunk of res) chunks.push(chunk)
          resolve(JSON.parse(Buffer.concat(chunks).toString()))
        } catch (error) {
          reject(error)
        }
      })
      req.on('error', reject)
      req.end('{"hello":"world"}')
    })
    assert.equal(responseB.name, 'B')
    assert.equal(responseB.path, '/v1/chat/completions')
    assert.equal(responseB.body, '{"hello":"world"}')
    assert.equal(responseB.headers.authorization, `Bearer ${key('openai', 'B')}`)
    assert.equal(responseB.headers['x-api-key'], undefined)
    assert.equal(responseB.headers['x-hop'], undefined)

    const response = await openStream()
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    const streamB = response.body!.getReader()
    assert.equal(decoder.decode((await streamB.read()).value), `data: B: Bearer ${key('openai', 'B')}\n\n`)
    b.end()
    assert.equal(decoder.decode((await streamB.read()).value), 'data: [DONE]\n\n')
    assert.equal((await streamB.read()).done, true)
    a.end()
    assert.equal(decoder.decode((await streamA.read()).value), 'data: [DONE]\n\n')
    assert.equal((await streamA.read()).done, true)

    const anthropic = await (await fetch(`${base}/v1/messages?beta=true`, {
      method: 'POST', body: '{}',
      headers: { 'x-api-key': token, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'test-beta' },
    })).json() as typeof responseA
    assert.equal(anthropic.path, '/v1/messages?beta=true')
    assert.equal(anthropic.headers['anthropic-version'], '2023-06-01')
    assert.equal(anthropic.headers['anthropic-beta'], 'test-beta')
    assert.equal(anthropic.headers['x-api-key'], key('anthropic', 'C'))
    assert.equal(anthropic.headers.authorization, undefined)
    const bearer = await (await fetch(`${base}/anthropic/v1/messages`, { headers })).json() as typeof responseA
    assert.equal(bearer.headers.authorization, `Bearer ${key('anthropic', 'C')}`)
    assert.equal(bearer.headers['x-api-key'], undefined)

    const health = await (await fetch(`${base}/health`)).json()
    assert.deepEqual(health, {
      ok: true, port, openaiChannel: 'B', anthropicChannel: 'C', interceptEnabled: true,
    })
    assert.match(await upgrade(port, 'bad'), /^HTTP\/1.1 401 /)
    assert.match(await upgrade(port, token), /^HTTP\/1.1 426 /)
    await worker.request('channels.activate', { id: beta.id })
    await b.close()
    assert.equal((await fetch(`${base}/v1/models`, { headers })).status, 502)
  } finally {
    await worker.deactivate()
    await Promise.all([a.close(), b.close()])
  }
})

test('recent hits show normal requests and failover, omit secrets and retain 100 hits per platform', async () => {
  let status = 200
  const [a, b, port] = await Promise.all([
    listen((req, res) => { req.resume(); res.writeHead(status).end('mock-response-secret') }),
    mockUpstream('高速'), freePort(),
  ])
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const [alpha] = (await worker.request('channels.save', { ...draft('A', a.url), name: '日常' })).channels
    const [, beta] = (await worker.request('channels.save', { ...draft('B', b.url), name: '高速' })).channels
    await worker.request('channels.route', { platform: 'openai', workspaceId: 'local',
      policy: { mode: 'proxy', channelIds: [alpha.id, beta.id] } })
    const token = String(host.data().secrets.proxyToken)
    const fetchHit = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/openai/ws/local/v1/responses/mock-path-key?key=mock-query-secret`, {
        headers: { authorization: `Bearer ${token}` }, method: 'POST', body: 'mock-request-secret',
      })
      assert.equal(response.status, 200)
      await response.text()
    }
    const alreadyPosted = worker.posts.length
    await fetchHit()
    const [first] = (await worker.request('channels.state')).recentHits.openai
    assert.deepEqual(first, {
      id: first.id, platform: 'openai', workspaceId: 'local', channelId: alpha.id, channelName: '日常',
      path: '/v1/responses/…', status: 200, latencyMs: first.latencyMs, at: first.at,
    })
    status = 503
    await fetchHit()
    const [second] = (await worker.request('channels.state')).recentHits.openai
    assert.deepEqual(second, {
      id: second.id, platform: 'openai', workspaceId: 'local', channelId: beta.id, channelName: '高速',
      path: first.path, status: 200, latencyMs: second.latencyMs, at: second.at, failoverFrom: '日常', failoverStatus: 503,
    })
    assert.notEqual(second.id, first.id)
    assert.ok(second.latencyMs >= 0 && second.at >= first.at)
    for (const secret of [token, key('openai', 'A'), key('openai', 'B'), 'mock-path-key', 'mock-query-secret',
      'mock-request-secret', 'mock-response-secret']) {
      assert.equal(JSON.stringify([first, second]).includes(secret), false)
    }
    for (let index = 0; index < 105; index++) await fetchHit()
    const { recentHits } = await worker.request('channels.state')
    assert.equal(recentHits.openai.length, 100)
    assert.ok(recentHits.openai.every(({ channelId }) => channelId === beta.id))
    assert.ok(!recentHits.openai.some(({ id }) => id === first.id))
    assert.deepEqual(recentHits.anthropic, [])
    assert.deepEqual(recentHits.grok, [])
    await delay(400)
    const updates = worker.posts.slice(alreadyPosted)
    // Sequential requests can span several 300 ms notification windows.
    assert.ok(updates.length > 0 && updates.length < 105)
    assert.ok(updates.every(({ event }) => event === 'channels.changed'))
  } finally {
    await worker.deactivate()
    await Promise.all([a.close(), b.close()])
  }
})

const workspace = (id: string, hostId: string | null, path = '/tmp/local') => ({
  id, hostId, path, name: id, kind: 'folder', branch: null,
})

test('launch hook uses cached local workspaces, rewrites direct Codex invocations and passes remote launches', async () => {
  const port = await freePort()
  const workspaces = [
    workspace('local', 'local'), workspace('group', null), workspace('ssh', 'ssh:test'),
    workspace('runtime', 'runtime:test'), workspace('wsl-1', 'local', '\\\\wsl$\\Ubuntu\\work'),
    workspace('wsl-2', null, '//WSL.LOCALHOST/Ubuntu/work'),
  ]
  const host = mockHost({
    settings: { proxyPort: port },
    results: { 'workspace.list': { workspaces, truncated: false } },
  })
  const worker = await mountWorker(authedWorkerModule, { host, hooks: ['agent.launch.before'] })
  const launch: PluginHooks['agent.launch.before']['event'] = {
    agent: 'codex', workspaceId: 'local', workspaceKind: 'folder',
    command: `env DEBUG="a b" EXTRA=$KEEP '/some path/codex' exec resume 'session id' 'prompt with spaces'`,
    env: { KEEP: 'value' },
  }

  async function fire(event = launch) {
    const result = await worker.hooks.fire('agent.launch.before', event)
    if (result.kind !== 'continue') throw new Error('Unexpected hook denial')
    return result.event
  }

  try {
    assert.deepEqual(await fire(), launch)
    const openai = (await worker.request('channels.save', draft('Codex', 'https://example.com'))).channels[0]
    const claude = (await worker.request('channels.save',
      draft('Claude', 'https://example.com', 'anthropic'))).channels[1]
    await worker.request('channels.activate', { id: openai.id })
    await worker.request('channels.activate', { id: claude.id })
    const token = host.data().secrets.proxyToken as string
    const base = `http://127.0.0.1:${port}`
    const codex = await fire()


    assert.deepEqual(codex.env, {
      KEEP: 'value', OPENAI_BASE_URL: `${base}/openai/ws/local/v1`, OPENAI_API_KEY: token, CODEX_API_KEY: token,
    })
    assert.equal(codex.command.includes(token), false)
    // Parse the actual shell words without calling a model or touching the user's Codex config.
    const argv = execFileSync('/bin/sh', ['-c', codex.command.replace("'/some path/codex'", '/usr/bin/printf "%s\\n"')], {
      env: codex.env, encoding: 'utf8',
    }).trim().split('\n')
    assert.deepEqual(argv, [
      '-c', `openai_base_url="${base}/openai/ws/local/v1"`,
      '-c', 'model_provider="custom"',
      '-c', 'model_providers.custom.name="Orca Channel Switcher"',
      '-c', `model_providers.custom.base_url="${base}/openai/ws/local/v1"`,
      '-c', 'model_providers.custom.env_key="OPENAI_API_KEY"',
      '-c', `model_providers.custom.experimental_bearer_token="${token}"`,
      'exec', 'resume', 'session id', 'prompt with spaces',
    ])
    // Official-default aggregation keeps native model_provider="openai" and omits fake OPENAI_API_KEY so Codex uses OAuth
    await worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: ['__official_direct__', openai.id] },
    })
    const officialAgg = await fire()
    assert.deepEqual(officialAgg.env, {
      KEEP: 'value', OPENAI_BASE_URL: `${base}/openai/ws/local/v1`,
    })
    const officialArgv = execFileSync('/bin/sh', ['-c', officialAgg.command.replace("'/some path/codex'", '/usr/bin/printf "%s\\n"')], {
      env: officialAgg.env, encoding: 'utf8',
    }).trim().split('\n')
    assert.deepEqual(officialArgv, [
      '-c', 'model_provider="openai"',
      '-c', `openai_base_url="${base}/openai/ws/local/v1"`,
      'exec', 'resume', 'session id', 'prompt with spaces',
    ])
    await worker.request('channels.activate', { id: openai.id })
    const wrapper = "'/Applications/Orca.app/Contents/MacOS/orca-provider-exec' --cli-input-fd7 -- '/some path/codex'"
    const wrapped = await fire({ ...launch, command: wrapper + " exec resume 'session id'" })
    assert.equal(wrapped.command, wrapper + codex.command.slice(codex.command.indexOf(' -c ')).replace(
      " exec resume 'session id' 'prompt with spaces'", " exec resume 'session id'"))
    for (const command of ['orca-provider-exec --flag codex', 'orca-provider-exec ; codex', 'orca-provider-exec -- claude']) {
      assert.equal((await fire({ ...launch, command })).command, command)
    }
    assert.equal((await fire({ ...launch, workspaceId: 'group' })).env.OPENAI_API_KEY, token)
    const claudeLaunch = { ...launch, agent: 'claude', command: 'claude --continue' }
    const claudeResult = await fire(claudeLaunch)
    assert.equal(claudeResult.command, claudeLaunch.command)
    assert.deepEqual(claudeResult.env, {
      KEEP: 'value', ANTHROPIC_BASE_URL: `${base}/anthropic/ws/local`, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_API_KEY: token,
    })
    const before = host.callsOf('workspace.list').length
    for (const workspaceId of ['ssh', 'runtime', 'wsl-1', 'wsl-2', 'unknown', null]) {
      const event = { ...launch, workspaceId }
      assert.deepEqual(await fire(event), event)
    }
    assert.equal(host.callsOf('workspace.list').length, before)
    host.respond('workspace.list', { workspaces: [...workspaces, workspace('discovered', 'local')], truncated: false })
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'discovered', displayName: 'discovered', branch: '', terminals: [] },
    })
    assert.equal((await fire({ ...launch, workspaceId: 'discovered' })).env.OPENAI_API_KEY, token)
    await worker.command('channel-switcher.toggle-intercept')
    assert.deepEqual(await fire(), launch)
    host.respond('settings.get', { settings: { proxyPort: port, interceptEnabled: true, codexCommandOverride: false } })
    await worker.command('channel-switcher.restart-proxy')
    assert.equal((await fire()).command, launch.command)
    assert.equal((await fire()).env.OPENAI_API_KEY, token)
  } finally {
    await worker.deactivate()
  }
})

test('channel CRUD isolates keys, persists checks, updates status and rolls back failed storage writes', async () => {
  const [upstream, port] = await Promise.all([mockUpstream('A'), freePort()])
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const input = draft('A', upstream.url)
    const initial = await worker.request('channels.save', input)
    const [channel] = initial.channels
    const keyName = `channel.key.${channel.id}`
    assert.equal(host.data().secrets[keyName], input.apiKey)
    assert.ok(!JSON.stringify(initial).includes(input.apiKey))
    assert.ok(!JSON.stringify(host.data().storage).includes(input.apiKey))
    assert.ok(!JSON.stringify(host.data().storage).includes(String(host.data().secrets.proxyToken)))

    await worker.request('channels.save', { ...input, id: channel.id, name: '日常', apiKey: '' })
    assert.equal(host.data().secrets[keyName], input.apiKey)
    await worker.request('channels.activate', { id: channel.id })
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /日常/)
    const result = await worker.request('channels.test', { id: channel.id })
    assert.equal(result.ok, true)
    assert.equal(result.status, 200)
    assert.deepEqual((await worker.request('channels.state')).channels[0].lastCheck, result)

    host.respond('storage.set', () => { throw new Error('storage unavailable') })
    await assert.rejects(worker.request('channels.save', { ...input, id: channel.id, apiKey: 'new-secret' }))
    assert.equal(host.data().secrets[keyName], input.apiKey)
    await assert.rejects(worker.request('channels.delete', { id: channel.id }))
    assert.equal(host.data().secrets[keyName], input.apiKey)
    host.respond('storage.set', { ok: true })
    const removed = await worker.request('channels.delete', { id: channel.id })
    assert.deepEqual(removed.globalRoutes.openai.channelIds, [])
    assert.equal(removed.channels.length, 0)
    assert.equal(host.data().secrets[keyName], undefined)
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /warning/)
  } finally {
    await worker.deactivate()
    await upstream.close()
  }
})

test('restarts on a changed port, reports a collision, and recovers without rotating the token', async () => {
  const [port, occupied] = await Promise.all([freePort(), listen()])
  const host = mockHost({ settings: { proxyPort: port } })
  let settings: OrcaWorkerApi['settings'] | undefined
  const worker = await mountWorker({
    ...workerModule,
    default: (api: OrcaWorkerApi) => {
      settings = api.settings
      return workerModule.default(api)
    },
  }, { host })
  try {
    const token = host.data().secrets.proxyToken
    assert.equal((await worker.request('channels.state')).proxyRunning, true)
    assert.ok(settings)
    await settings.set('proxyPort', occupied.port)
    const failed = await worker.request('channels.state')
    assert.equal(failed.proxyRunning, false)
    assert.match(failed.proxyError ?? '', /已被占用/)
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /danger/)
    await assert.rejects(fetch(`http://127.0.0.1:${port}/health`))
    await occupied.close()
    const recovered = await worker.request('proxy.restart')
    assert.equal(recovered.port, occupied.port)
    assert.equal(recovered.proxyRunning, true)
    assert.equal((await fetch(`${occupied.url}/health`)).status, 200)
    assert.equal(host.data().secrets.proxyToken, token)
  } finally {
    await worker.deactivate()
    await occupied.close()
  }
})

test('migrates v0.1.0 active channels and preserves the original secret keys', async () => {
  const [upstream, port] = await Promise.all([mockUpstream('persisted'), freePort()])
  const host = mockHost({
    settings: { proxyPort: port },
    storage: { channels: {
      channels: [{ id: 'saved', name: '上次使用', baseUrl: upstream.url, platform: 'openai',
        note: '', maskedKey: '••••••••', lastCheck: null, updatedAt: 1 }],
      active: { openai: 'saved', anthropic: null },
    } satisfies JsonValue },
    secrets: { proxyToken: 'd'.repeat(64), 'channel.key.saved': 'persisted-api-key' },
  })
  const worker = await mountWorker(workerModule, { host })
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { 'x-api-key': 'd'.repeat(64) } })
    assert.equal(response.status, 200)
    const result = await response.json() as { headers: Record<string, string> }
    assert.equal(result.headers.authorization, 'Bearer persisted-api-key')
    const migrated = host.data().storage.channels as SwitcherState
    assert.deepEqual(migrated.globalRoutes, {
      openai: { mode: 'proxy', channelIds: ['saved'] },
      anthropic: { mode: 'proxy', channelIds: [] },
      grok: { mode: 'proxy', channelIds: [] },
    })
    assert.deepEqual(migrated.workspaceOverrides, {})
    assert.equal(migrated.channels[0].id, 'saved')
    assert.equal(host.data().secrets['channel.key.saved'], 'persisted-api-key')
    assert.equal(host.callsOf('secrets.set').length, 0)
    assert.ok(!JSON.stringify(migrated).includes('persisted-api-key'))
  } finally {
    await worker.deactivate()
    await upstream.close()
  }
})

test('workspace overrides hot-switch one running workspace and keep other workspace and global routes independent', async () => {
  const [a, b, port] = await Promise.all([mockUpstream('A'), mockUpstream('B'), freePort()])
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(workerModule, { host })
  const firstId = 'repo:A/分支?hello'
  const secondId = 'repo:B'
  try {
    const [alpha] = (await worker.request('channels.save', draft('A', a.url))).channels
    const [, beta] = (await worker.request('channels.save', draft('B', b.url))).channels
    await worker.request('channels.activate', { id: beta.id })
    await worker.request('channels.activate', { id: alpha.id, workspaceId: firstId })
    await worker.request('channels.activate', { id: beta.id, workspaceId: secondId })
    const options = { headers: { Authorization: `Bearer ${host.data().secrets.proxyToken}` } }
    const base = `http://127.0.0.1:${port}/openai`
    const url = (workspaceId: string) => `${base}/ws/${encodeURIComponent(workspaceId)}/v1/models`
    const from = async (endpoint: string) => (await (await fetch(endpoint, options)).json() as { name: string }).name
    assert.deepEqual(await Promise.all([from(url(firstId)), from(url(secondId)), from(`${base}/v1/models`)]), ['A', 'B', 'B'])
    await worker.request('channels.activate', { id: beta.id, workspaceId: firstId })
    assert.deepEqual(await Promise.all([from(url(firstId)), from(url(secondId))]), ['B', 'B'])
    await worker.request('channels.route', { platform: 'openai', workspaceId: firstId,
      policy: { mode: 'proxy', channelIds: [alpha.id, beta.id] } })
    const afterDelete = await worker.request('channels.delete', { id: alpha.id })
    assert.deepEqual(afterDelete.workspaceOverrides[firstId].openai?.channelIds, [beta.id])
    await worker.request('channels.route', { platform: 'openai', workspaceId: firstId, policy: null })
    await worker.request('channels.delete', { id: beta.id })
    assert.equal((await fetch(url(firstId), options)).status, 503)
    assert.equal((await fetch(url(secondId), options)).status, 503)
  } finally {
    await worker.deactivate()
    await Promise.all([a.close(), b.close()])
  }
})

test('direct mode switches the Codex provider and Grok connects through its scoped OpenAI-compatible route', async () => {
  const [upstream, port] = await Promise.all([mockUpstream('Grok'), freePort()])
  const id = "repo/path:'中文'"
  const host = mockHost({
    settings: { proxyPort: port },
    results: { 'workspace.list': { workspaces: [workspace(id, 'local')], truncated: false } },
  })
  const worker = await mountWorker(authedWorkerModule, { host })
  const event = (agent: string): PluginHooks['agent.launch.before']['event'] => ({
    agent, workspaceId: id, workspaceKind: 'folder', command: `${agent} --resume`, env: { KEEP: 'value' },
  })
  const fire = async (agent: string) => {
    const result = await worker.hooks.fire('agent.launch.before', event(agent))
    if (result.kind !== 'continue') throw new Error('Unexpected hook denial')
    return result.event
  }
  try {
    const { channels: [grok] } = await worker.request('channels.save', draft('Grok', upstream.url, 'grok'))
    await worker.request('channels.activate', { id: grok.id, workspaceId: id })
    const launch = await fire('grok')
    const token = host.data().secrets.proxyToken
    const base = `http://127.0.0.1:${port}/grok/ws/${encodeURIComponent(id).replaceAll("'", '%27')}/v1`
    assert.deepEqual(launch.env, {
      KEEP: 'value', XAI_BASE_URL: base, GROK_BASE_URL: base, OPENAI_BASE_URL: base,
      XAI_API_KEY: token, GROK_API_KEY: token, OPENAI_API_KEY: token,
    })
    const request = () => fetch(`${base}/chat/completions`, { headers: { Authorization: `Bearer ${token}` } })
    const forwarded = await (await request()).json() as { name: string; path: string; headers: Record<string, string> }
    assert.equal(forwarded.path, '/v1/chat/completions')
    assert.equal(forwarded.headers.authorization, `Bearer ${key('grok', 'Grok')}`)
    for (const platform of ['grok', 'anthropic', 'openai'] as const) {
      await worker.request('channels.route', { platform, workspaceId: id, policy: { mode: 'direct', channelIds: [] } })
    }
    assert.deepEqual(await fire('grok'), event('grok'))
    assert.deepEqual(await fire('claude'), event('claude'))
    const direct = await fire('codex')
    assert.deepEqual(direct.env, event('codex').env)
    assert.match(direct.command, /-c 'model_provider="openai"'/)
    assert.match(direct.command, /-c 'openai_base_url="https:\/\/chatgpt\.com\/backend-api\/codex"'/)
    assert.doesNotMatch(direct.command, /127\.0\.0\.1|custom|OPENAI_API_KEY/)
    const response = await request()
    assert.equal(response.status, 503)
    assert.match(await response.text(), /当前已切为官方直连，请新开会话或切回 API 渠道/)
  } finally {
    await worker.deactivate()
    await upstream.close()
  }
})

test('per-channel allowedModels routes models across multi-selected channels and supports official direct in chain', async () => {
  const [dailyUp, fastUp, port] = await Promise.all([mockUpstream('Daily'), mockUpstream('Fast'), freePort()])
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(authedWorkerModule, { host })
  try {
    const s1 = await worker.request('channels.save', {
      ...draft('Daily', dailyUp.url),
      name: '日常',
      allowedModels: ['gpt-6.2-sol'],
    })
    const dailyId = s1.channels[0].id
    const s2 = await worker.request('channels.save', {
      ...draft('Fast', fastUp.url),
      name: '高速',
      allowedModels: ['gpt-6.3*'],
    })
    const fastId = s2.channels.find((c) => c.name === '高速')!.id
    // Non-default official is rejected; official is only allowed as #1 default (cc-switch aggregation rule)
    await worker.request('channels.saveOfficial', { platform: 'openai', allowedModels: ['gpt-fallback'] })
    await assert.rejects(worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: [dailyId, fastId, '__official_direct__'] },
    }), /仅支持作为默认主力/)
    // Relay-default multi-select routes by per-channel allowedModels
    const routed = await worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: [dailyId, fastId] },
    })
    assert.equal(routed.globalRoutes.openai.mode, 'proxy')
    assert.deepEqual(routed.globalRoutes.openai.channelIds, [dailyId, fastId])
    const token = host.data().secrets.proxyToken
    const send = (model: string) => fetch(`http://127.0.0.1:${port}/openai/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: 'hi' }),
    })

    const resDaily = await send('gpt-6.2-sol')
    assert.equal(resDaily.status, 200)
    assert.equal((await resDaily.json() as { name: string }).name, 'Daily')

    const resFast = await send('gpt-6.3-astra')
    assert.equal(resFast.status, 200)
    assert.equal((await resFast.json() as { name: string }).name, 'Fast')

    const resBlocked = await send('gpt-5.0-unknown')
    assert.equal(resBlocked.status, 400)
    assert.match(await resBlocked.text(), /未放行模型 gpt-5\.0-unknown/)

    const state = await worker.request('channels.state')
    assert.equal(state.recentHits.openai[0].channelName, '高速')
    assert.equal(state.recentHits.openai[0].model, 'gpt-6.3-astra')
    assert.equal(state.recentHits.openai[1].channelName, '日常')
    assert.equal(state.recentHits.openai[1].model, 'gpt-6.2-sol')

    // Selecting official alone ALWAYS switches to pure native direct mode (even with officialAllowedModels set)
    const soloOfficial = await worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: ['__official_direct__'] },
    })
    assert.equal(soloOfficial.globalRoutes.openai.mode, 'direct')
  } finally {
    await worker.deactivate()
    await Promise.all([dailyUp.close(), fastUp.close()])
  }
})

test('channel-suffixed models pin strictly without cross-channel failover, rewrite model across gzip/zstd, and reject unchecked channels', async () => {
  let dailyStatus = 200
  const dailyCalls: string[] = []
  const fastCalls: string[] = []
  const makeServer = (label: string, calls: string[], statusFn: () => number) => listen((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      calls.push(text)
      const status = statusFn()
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        upstream: label,
        received: text ? JSON.parse(text) : null,
        contentEncoding: req.headers['content-encoding'] ?? null,
        routingHint: req.headers['x-codex-routing-hint'] ?? null,
      }))
    })
  })
  const [dailyUp, fastUp, offUp, port] = await Promise.all([
    makeServer('Daily', dailyCalls, () => dailyStatus),
    makeServer('Fast', fastCalls, () => 200),
    mockUpstream('Disabled'),
    freePort(),
  ])
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(authedWorkerModule, { host })
  try {
    const s1 = await worker.request('channels.save', {
      ...draft('Daily', dailyUp.url),
      name: '日常',
      allowedModels: ['gpt-6.2-sol', 'gpt-6.3-astra'],
    })
    const dailyId = s1.channels[0].id
    const s2 = await worker.request('channels.save', {
      ...draft('Fast', fastUp.url),
      name: '高速',
      allowedModels: ['gpt-6.2-sol', 'gpt-6.3-astra'],
    })
    const fastId = s2.channels.find((c) => c.name === '高速')!.id
    // Unchecked channel named 备用 to ensure requests to *-备用 are blocked instead of misrouted
    await worker.request('channels.save', {
      ...draft('Backup', offUp.url),
      name: '备用',
      allowedModels: ['gpt-6.2-sol'],
    })
    await worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: [dailyId, fastId] },
    })
    const token = host.data().secrets.proxyToken as string
    const post = (body: Buffer | string, extraHeaders: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/openai/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extraHeaders },
      body,
    })

    // 1. ASCII suffixed model pins to 高速, strips -fast from body AND rewrites x-codex-routing-hint header
    const fastRes = await post(JSON.stringify({ model: 'gpt-6.2-sol-fast', input: 'hi' }), {
      'x-codex-routing-hint': 'model=gpt-6.2-sol-fast',
    })
    assert.equal(fastRes.status, 200)
    const fastPayload = await fastRes.json() as { upstream: string; received: { model: string }; routingHint: string | null }
    assert.equal(fastPayload.upstream, 'Fast')
    assert.equal(fastPayload.received.model, 'gpt-6.2-sol')
    assert.equal(fastPayload.routingHint, 'model=gpt-6.2-sol')

    // 1b. Chinese display suffix alias (-高速) is also accepted in JSON body for backwards compatibility
    const fastAliasRes = await post(JSON.stringify({ model: 'gpt-6.2-sol-高速', input: 'hi' }))
    assert.equal(fastAliasRes.status, 200)
    assert.equal((await fastAliasRes.json() as { upstream: string }).upstream, 'Fast')

    // 1c. Custom modelSuffix routes and strips custom ASCII suffix cleanly
    await worker.request('channels.save', {
      id: fastId, platform: 'openai', name: '高速', baseUrl: fastUp.url, note: '', apiKey: '',
      allowedModels: ['gpt-6.2-sol', 'gpt-6.3-astra'], modelSuffix: 'VIP',
    })
    const customSuffixRes = await post(JSON.stringify({ model: 'gpt-6.2-sol-vip', input: 'custom' }), {
      'x-codex-routing-hint': 'model=gpt-6.2-sol-vip',
    })
    assert.equal(customSuffixRes.status, 200)
    const customPayload = await customSuffixRes.json() as { upstream: string; received: { model: string }; routingHint: string | null }
    assert.equal(customPayload.upstream, 'Fast')
    assert.equal(customPayload.received.model, 'gpt-6.2-sol')
    assert.equal(customPayload.routingHint, 'model=gpt-6.2-sol')
    // Restore auto suffix for remaining checks
    await worker.request('channels.save', {
      id: fastId, platform: 'openai', name: '高速', baseUrl: fastUp.url, note: '', apiKey: '',
      allowedModels: ['gpt-6.2-sol', 'gpt-6.3-astra'], modelSuffix: '',
    })

    // 2. Compressed (gzip & zstd) JSON bodies are decompressed, rewritten, and stripped of stale content-encoding
    const rawFast = Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra-fast', input: 'compressed' }))
    for (const [enc, encoded] of [['gzip', gzipSync(rawFast)], ['zstd', zstdCompressSync(rawFast)]] as const) {
      const res = await post(encoded, { 'Content-Encoding': enc })
      assert.equal(res.status, 200)
      const data = await res.json() as { upstream: string; received: { model: string }; contentEncoding: string | null }
      assert.equal(data.upstream, 'Fast')
      assert.equal(data.received.model, 'gpt-6.3-astra')
      assert.equal(data.contentEncoding, null)
    }

    // 3. Unchecked channel suffix is rejected with 400 (never silently falls back to 日常/高速)
    const disabledRes = await post(JSON.stringify({ model: 'gpt-6.2-sol-backup', input: 'hi' }))
    assert.equal(disabledRes.status, 400)
    assert.match(await disabledRes.text(), /当前未启用/)

    // 4. Legacy ccs-codex-api/gpt-6.2-sol is rejected with 400 + helpful model list (default bare + stacked suffixed)
    const legacyRes = await post(JSON.stringify({ model: 'ccs-codex-api/gpt-6.2-sol', input: 'hi' }))
    assert.equal(legacyRes.status, 400)
    const legacyErr = await legacyRes.text()
    assert.match(legacyErr, /gpt-6\.2-sol/)
    assert.match(legacyErr, /gpt-6\.2-sol-fast/)

    // 5. Strict pinning: when 日常 returns 503, gpt-6.2-sol-daily MUST NOT fail over to 高速!
    dailyStatus = 503
    const fastCountBefore = fastCalls.length
    const pinnedFail = await post(JSON.stringify({ model: 'gpt-6.2-sol-daily', input: 'strict' }))
    assert.equal(pinnedFail.status, 503)
    assert.equal(fastCalls.length, fastCountBefore)

    // 6. Bare model (no suffix) STILL follows #1 -> #2 failover when 日常 returns 503
    const bareFailover = await post(JSON.stringify({ model: 'gpt-6.2-sol', input: 'bare' }))
    assert.equal(bareFailover.status, 200)
    assert.equal((await bareFailover.json() as { upstream: string }).upstream, 'Fast')
    assert.equal(fastCalls.length, fastCountBefore + 1)

    // 7. Recent hits record requestedModel for suffixed calls
    const state = await worker.request('channels.state')
    const suffixedHit = state.recentHits.openai.find((hit) => hit.requestedModel === 'gpt-6.2-sol-fast')
    assert.ok(suffixedHit)
    assert.equal(suffixedHit.channelName, '高速')
    assert.equal(suffixedHit.model, 'gpt-6.2-sol')

    // 8. Status bar cycle rotates relays cleanly, and keeps Official anchored as #1 when in Official-default aggregation
    await worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: [dailyId, fastId] },
    })
    assert.equal(await worker.command('channel-switcher.cycle-openai'), '高速')
    assert.deepEqual((await worker.request('channels.state')).globalRoutes.openai.channelIds, [fastId, dailyId])
    assert.equal(await worker.command('channel-switcher.cycle-openai'), '日常')
    assert.deepEqual((await worker.request('channels.state')).globalRoutes.openai.channelIds, [dailyId, fastId])

    await worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: ['__official_direct__', dailyId, fastId] },
    })
    assert.match(await worker.command('channel-switcher.cycle-openai'), /官方直连.*高速/)
    assert.deepEqual((await worker.request('channels.state')).globalRoutes.openai.channelIds, ['__official_direct__', fastId, dailyId])
    assert.match(await worker.command('channel-switcher.cycle-openai'), /官方直连.*日常/)
    assert.deepEqual((await worker.request('channels.state')).globalRoutes.openai.channelIds, ['__official_direct__', dailyId, fastId])
  } finally {
    await worker.deactivate()
    await Promise.all([dailyUp.close(), fastUp.close(), offUp.close()])
  }
})

test('resumed legacy openai-provider Codex threads authenticate with local auth.json token on HTTP and WS upgrade', async () => {
  const [upstream, port] = await Promise.all([mockUpstream('Daily'), freePort()])
  const oauthToken = 'mock-chatgpt-oauth-access-token-123456'
  const fixture = workerFixture(async (home) => {
    await mkdir(join(home, '.codex'), { recursive: true })
    await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: oauthToken, account_id: 'acct-test' },
    }))
  })
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(fixture, { host })
  try {
    const saved = await worker.request('channels.save', {
      ...draft('Daily', upstream.url),
      name: '日常',
      allowedModels: ['gpt-6.3-astra'],
    })
    await worker.request('channels.activate', { id: saved.channels[0].id })

    // Resumed legacy thread sends auth.json access_token instead of proxyToken -> accepted & routed (including /responses/compact)
    const compact = await fetch(`http://127.0.0.1:${port}/openai/v1/responses/compact`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oauthToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.3-astra-daily', input: 'compact' }),
    })
    assert.equal(compact.status, 200)
    const payload = await compact.json() as { name: string; path: string; body: string }
    assert.equal(payload.name, 'Daily')
    assert.equal(payload.path, '/v1/responses/compact')
    assert.equal(JSON.parse(payload.body).model, 'gpt-6.3-astra')

    // WebSocket upgrade with auth.json token receives 426 Upgrade Required (clean HTTPS fallback), while bad token gets 401
    assert.match(await upgrade(port, oauthToken), /^HTTP\/1\.1 426 /)
    assert.match(await upgrade(port, 'invalid-token'), /^HTTP\/1\.1 401 /)
    assert.equal((await fetch(`http://127.0.0.1:${port}/openai/v1/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer invalid-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.3-astra-daily' }),
    })).status, 401)
  } finally {
    await worker.deactivate()
    await upstream.close()
  }
})

test('rewrites suffixed models on large (>16 MiB) JSON payloads and rewrites x-codex-turn-metadata without touching nested model fields', async () => {
  let dailyHits = 0
  const makeInspectServer = (label: string) => listen((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      if (label === 'Daily') dailyHits++
      const body = Buffer.concat(chunks)
      const parsed = JSON.parse(body.toString('utf8')) as { model?: string; input?: Array<{ model?: string; blob?: string }> }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        upstream: label,
        model: parsed.model,
        nestedModel: parsed.input?.[0]?.model ?? null,
        blobLength: parsed.input?.[0]?.blob?.length ?? 0,
        contentEncoding: req.headers['content-encoding'] ?? null,
        routingHint: req.headers['x-codex-routing-hint'] ?? null,
        turnMeta: req.headers['x-codex-turn-metadata'] ?? null,
      }))
    })
  })
  const [dailyUp, fastUp, port] = await Promise.all([
    makeInspectServer('Daily'),
    makeInspectServer('Fast'),
    freePort(),
  ])
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const s1 = await worker.request('channels.save', {
      ...draft('Daily', dailyUp.url),
      name: '日常',
      allowedModels: ['gpt-6.3-astra'],
    })
    const dailyId = s1.channels[0].id
    const s2 = await worker.request('channels.save', {
      ...draft('Fast', fastUp.url),
      name: '高速',
      allowedModels: ['gpt-6.3-astra'],
    })
    const fastId = s2.channels.find((c) => c.name === '高速')!.id
    await worker.request('channels.route', {
      platform: 'openai',
      policy: { mode: 'proxy', channelIds: [dailyId, fastId] },
    })
    const token = host.data().secrets.proxyToken as string
    // >16 MiB uncompressed JSON payload with nested "model" field and top-level "model" at the very end
    const largeBlob = 'A'.repeat(18 * 1024 * 1024)
    const largeBody = Buffer.from(JSON.stringify({
      input: [{ type: 'input_image', model: 'gpt-6.3-astra-fast', blob: largeBlob }],
      model: 'gpt-6.3-astra-fast',
    }), 'utf8')
    assert.ok(largeBody.length > 16 * 1024 * 1024)
    const largeRes = await fetch(`http://127.0.0.1:${port}/openai/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'x-codex-routing-hint': 'model=gpt-6.3-astra-fast',
        'x-codex-turn-metadata': JSON.stringify({ thread_id: 'th-large', model: 'gpt-6.3-astra-fast', reasoning_effort: 'high' }),
      },
      body: largeBody,
    })
    assert.equal(largeRes.status, 200)
    const largeResult = await largeRes.json() as {
      upstream: string; model: string; nestedModel: string; blobLength: number
      routingHint: string; turnMeta: string
    }
    assert.equal(largeResult.upstream, 'Fast')
    assert.equal(dailyHits, 0)
    assert.equal(largeResult.model, 'gpt-6.3-astra')
    assert.equal(largeResult.nestedModel, 'gpt-6.3-astra-fast')
    assert.equal(largeResult.blobLength, largeBlob.length)
    assert.equal(largeResult.routingHint, 'model=gpt-6.3-astra')
    assert.equal(JSON.parse(largeResult.turnMeta).model, 'gpt-6.3-astra')

    // Large (>18 MiB uncompressed) zstd-compressed payload also decompresses and strips suffix cleanly
    const zstdBody = zstdCompressSync(largeBody)
    const zstdRes = await fetch(`http://127.0.0.1:${port}/openai/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Encoding': 'zstd',
      },
      body: zstdBody,
    })
    assert.equal(zstdRes.status, 200)
    const zstdResult = await zstdRes.json() as { upstream: string; model: string; contentEncoding: string | null; blobLength: number }
    assert.equal(zstdResult.upstream, 'Fast')
    assert.equal(dailyHits, 0)
    assert.equal(zstdResult.model, 'gpt-6.3-astra')
    assert.equal(zstdResult.contentEncoding, null)
    assert.equal(zstdResult.blobLength, largeBlob.length)
  } finally {
    await worker.deactivate()
    await Promise.all([dailyUp.close(), fastUp.close()])
  }
})

test('closes official direct when not logged in, enforces relay default, and toggles dynamically on login/logout', async () => {
  const [relayUp, port] = await Promise.all([mockUpstream('Relay'), freePort()])
  let testHome = ''
  const host = mockHost({
    settings: { proxyPort: port },
    storage: {
      channels: {
        channels: [{
          id: 'relay-1', name: '中转主力', baseUrl: relayUp.url, platform: 'openai',
          note: '', maskedKey: '••••••••', lastCheck: null, updatedAt: 1,
        }],
        globalRoutes: {
          openai: { mode: 'direct', channelIds: [] },
          anthropic: { mode: 'direct', channelIds: [] },
          grok: { mode: 'proxy', channelIds: ['__official_direct__'] },
        },
        workspaceOverrides: {
          ws1: { openai: { mode: 'proxy', channelIds: ['__official_direct__', 'relay-1'] } },
        },
      },
    },
    secrets: { 'channel.key.relay-1': 'relay-1-secret' },
  })
  const worker = await mountWorker(workerFixture(async (home) => {
    testHome = home
  }), { host })
  try {
    // 1. Not logged in: official direct is closed and pre-existing official routes auto-fallback to relay default
    const initial = await worker.request('channels.state')
    assert.equal(initial.officialAuth.openai.loggedIn, false)
    assert.equal(initial.officialAuth.anthropic.loggedIn, false)
    assert.equal(initial.officialAuth.grok.loggedIn, false)
    assert.deepEqual(initial.globalRoutes.openai, { mode: 'proxy', channelIds: ['relay-1'] })
    assert.deepEqual(initial.workspaceOverrides.ws1?.openai, { mode: 'proxy', channelIds: ['relay-1'] })
    assert.deepEqual(initial.globalRoutes.anthropic, { mode: 'proxy', channelIds: [] })
    assert.deepEqual(initial.globalRoutes.grok, { mode: 'proxy', channelIds: [] })

    // 2. Trying to switch to official direct or aggregate with official direct is rejected
    await assert.rejects(worker.request('channels.route', {
      platform: 'openai', policy: { mode: 'direct', channelIds: [] },
    }), /未检测到官方账号登录/)
    await assert.rejects(worker.request('channels.route', {
      platform: 'openai', policy: { mode: 'proxy', channelIds: ['__official_direct__', 'relay-1'] },
    }), /未检测到官方账号登录/)

    // 3. Adding first API channel on a platform with no login automatically makes it #1 default
    const addedClaude = await worker.request('channels.save', draft('ClaudeRelay', relayUp.url, 'anthropic'))
    const claudeRelay = addedClaude.channels.find((item) => item.platform === 'anthropic')!
    assert.deepEqual(addedClaude.globalRoutes.anthropic, { mode: 'proxy', channelIds: [claudeRelay.id] })

    // 4. Proxy forwards to the relay default seamlessly
    const token = host.data().secrets.proxyToken as string
    const res = await fetch(`http://127.0.0.1:${port}/openai/v1/models`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json() as { name: string }).name, 'Relay')

    // 5. After signing in locally, official direct unlocks dynamically
    await mkdir(join(testHome, '.codex'), { recursive: true })
    await writeFile(join(testHome, '.codex', 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'fresh-oauth-token', account_id: 'acct-1' },
    }))
    const afterLogin = await worker.request('channels.route', {
      platform: 'openai', policy: { mode: 'proxy', channelIds: ['__official_direct__', 'relay-1'] },
    })
    assert.equal(afterLogin.officialAuth.openai.loggedIn, true)
    assert.deepEqual(afterLogin.globalRoutes.openai.channelIds, ['__official_direct__', 'relay-1'])

    // 6. After signing out, official direct closes again and relay-1 returns to #1 default
    await rm(join(testHome, '.codex', 'auth.json'))
    const afterLogout = await worker.request('channels.state')
    assert.equal(afterLogout.officialAuth.openai.loggedIn, false)
    assert.deepEqual(afterLogout.globalRoutes.openai, { mode: 'proxy', channelIds: ['relay-1'] })
  } finally {
    await worker.deactivate()
    await relayUp.close()
  }
})
