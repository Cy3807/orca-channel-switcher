import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request, type RequestListener } from 'node:http'
import { test } from 'orca/testing'
import { startProxy } from '../src/proxy.ts'

async function origin(id: string, handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  return {
    id, name: id, baseUrl: `http://127.0.0.1:${port}`, apiKey: `${id}-key`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}

test('replays requests for 503, 429, disconnect and timeout, streams SSE and recovers from cooldown', async () => {
  const calls: string[] = []
  let now = 100
  let mode: number | 'disconnect' | 'timeout' = 503
  let end: (() => void) | undefined
  const primary = await origin('primary', async (req, res) => {
    calls.push('primary')
    if (mode === 'disconnect') return req.socket.destroy()
    if (mode === 'timeout') return
    req.resume()
    res.writeHead(mode)
    res.end('primary')
  })
  const backup = await origin('backup', async (req, res) => {
    calls.push('backup')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${Buffer.concat(chunks)}\n\n`)
    end = () => res.end('data: [DONE]\n\n')
  })
  const proxy = await startProxy(0, {
    token: 'local', now: () => now, attemptTimeoutMs: 150,
    upstream: () => ({ mode: 'proxy', chain: [primary, backup] }),
    health: () => ({ interceptEnabled: true, openaiChannel: 'primary', anthropicChannel: null }),
  })
  const url = `http://127.0.0.1:${proxy.port}/openai/ws/A/v1/responses`
  const send = () => fetch(url, {
    method: 'POST', body: '{"stream":true}', headers: { authorization: 'Bearer local' },
    signal: AbortSignal.timeout(5000),
  })
  async function sse() {
    const response = await send()
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
    const reader = response.body!.getReader()
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: {"stream":true}\n\n')
    end?.()
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: [DONE]\n\n')
    assert.equal((await reader.read()).done, true)
  }
  try {
    for (const failure of [503, 429, 'disconnect', 'timeout'] as const) {
      mode = failure
      now += 30_001
      calls.length = 0
      await sse()
      assert.deepEqual(calls, ['primary', 'backup'])
      calls.length = 0
      await sse()
      assert.deepEqual(calls, ['backup'])
    }
    now += 30_001
    mode = 401
    calls.length = 0
    const result = await send()
    assert.equal(result.status, 401)
    assert.equal(await result.text(), 'primary')
    assert.deepEqual(calls, ['primary'])
  } finally {
    await proxy.close()
    await Promise.all([primary.close(), backup.close()])
  }
})

test('tries the original order if all channels are cooling and streams large fixed-length and chunked uploads', async () => {
  let fallbackCalls = 0
  let observed: (() => void) | undefined
  let failed = true
  const primary = await origin('primary', async (req, res) => {
    if (failed) {
      req.resume()
      res.writeHead(503)
      res.end()
      return
    }
    let bytes = 0
    for await (const part of req) {
      bytes += part.length
      observed?.()
    }
    res.end(String(bytes))
  })
  const backup = await origin('backup', (req, res) => {
    fallbackCalls++
    req.resume()
    res.writeHead(429)
    res.end()
  })
  const proxy = await startProxy(0, {
    token: 'local', upstream: () => ({ mode: 'proxy', chain: [primary, backup] }),
    health: () => ({ interceptEnabled: true, openaiChannel: 'primary', anthropicChannel: null }),
  })
  const url = `http://127.0.0.1:${proxy.port}/v1/responses`
  try {
    assert.equal((await fetch(url, { method: 'POST', body: 'small', headers: { authorization: 'Bearer local' } })).status, 429)
    assert.equal(fallbackCalls, 1)
    failed = false
    const size = 16 * 1024 * 1024 + 1024
    for (const fixed of [true, false]) {
      const upstreamFirstBytes = new Promise<void>((resolve) => { observed = resolve })
      const req = request(url, {
        method: 'POST',
        headers: { authorization: 'Bearer local', ...(fixed ? { 'content-length': size } : {}) },
        signal: AbortSignal.timeout(5000),
      })
      const received = once(req, 'response')
      // A chunked upload only starts streaming once the bounded replay prefix fills.
      const prefix = fixed ? 1024 : size - 512
      req.write(Buffer.alloc(prefix))
      await Promise.race([upstreamFirstBytes, received.then(() => assert.fail('response sent before streaming'))])
      req.end(Buffer.alloc(size - prefix))
      const [response] = await received
      const body = []
      for await (const chunk of response) body.push(chunk)
      assert.equal(Buffer.concat(body).toString(), String(size))
    }
    assert.equal(fallbackCalls, 1)
  } finally {
    await proxy.close()
    await Promise.all([primary.close(), backup.close()])
  }
})

test('rejects oversized suffixed-model JSON requests with 413 instead of leaking suffix or misrouting', async () => {
  let upstreamHits = 0
  const makeCounted = (id: string, tag: string) => origin(id, (req, res) => {
    upstreamHits++
    req.resume()
    res.writeHead(200)
    res.end(id)
  }).then((server) => ({ ...server, tag, allowedModels: ['gpt-6.3-astra'] }))
  const [daily, official] = await Promise.all([makeCounted('daily', 'daily'), makeCounted('official', 'official')])
  const proxy = await startProxy(0, {
    token: 'local',
    maxJsonBodyBytes: 1024,
    upstream: () => ({ mode: 'proxy', chain: [daily, official], allChannels: [daily, official] }),
    health: () => ({ interceptEnabled: true, openaiChannel: 'daily', anthropicChannel: null }),
  })
  const url = `http://127.0.0.1:${proxy.port}/openai/v1/responses`
  const oversized = JSON.stringify({ model: 'gpt-6.3-astra-official', input: 'x'.repeat(4096) })
  try {
    const resHint = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer local',
        'content-type': 'application/json',
        'x-codex-routing-hint': 'model=gpt-6.3-astra-official',
      },
      body: oversized,
    })
    assert.equal(resHint.status, 413)
    assert.match(await resHint.text(), /模型改写上限/)

    const resMeta = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer local',
        'content-type': 'application/json',
        'x-codex-turn-metadata': JSON.stringify({ model: 'gpt-6.3-astra-official' }),
      },
      body: oversized,
    })
    assert.equal(resMeta.status, 413)
    assert.equal(upstreamHits, 0)
  } finally {
    await proxy.close()
    await Promise.all([daily.close(), official.close()])
  }
})

test('cc-switch official-default aggregation tunnels native WebSockets (101), passes through native OAuth without relay failover, and routes stacked relays via HTTP', async () => {
  let officialStatus = 200
  let relayHits = 0
  let wsObservedAuth = ''
  let wsObservedAcct = ''
  let wsObservedPath = ''
  let httpObservedAuth = ''
  let httpObservedAcct = ''
  let httpObservedEnc: string | null = null
  const officialServer = createServer((req, res) => {
    httpObservedAuth = req.headers.authorization ?? ''
    httpObservedAcct = String(req.headers['chatgpt-account-id'] ?? '')
    httpObservedEnc = req.headers['content-encoding'] ?? null
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      res.writeHead(officialStatus, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ upstream: 'official', path: req.url, bytes: Buffer.concat(chunks).length }))
    })
  })
  const wsSockets = new Set<import('node:net').Socket>()
  officialServer.on('upgrade', (req, socket) => {
    wsSockets.add(socket)
    socket.once('close', () => wsSockets.delete(socket))
    socket.once('end', () => socket.destroy())
    socket.once('error', () => socket.destroy())
    wsObservedAuth = req.headers.authorization ?? ''
    wsObservedAcct = String(req.headers['chatgpt-account-id'] ?? '')
    wsObservedPath = req.url ?? ''
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: mock-accept\r\n\r\n')
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
    })
  })
  officialServer.listen(0, '127.0.0.1')
  await once(officialServer, 'listening')
  const officialPort = (officialServer.address() as { port: number }).port

  const relay = await origin('daily', (req, res) => {
    relayHits++
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        upstream: 'daily',
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }))
    })
  })
  const officialCandidate = {
    id: '__official_direct__', name: '官方直连（账号登录）', official: true as const,
    tag: 'official', displayTag: '官方', baseUrl: '', apiKey: '', allowedModels: ['gpt-6.3-astra'],
  }
  const relayCandidate = { ...relay, tag: 'daily', displayTag: '日常', allowedModels: ['gpt-6.3-astra'] }
  const nativeOauth = 'eyJ-native-codex-fresh-oauth-token'
  const hits: Array<{ channelName: string; status: number | null; model?: string }> = []
  const proxy = await startProxy(0, {
    token: 'proxy-secret',
    extraTokens: async () => [nativeOauth],
    upstream: () => ({ mode: 'proxy', chain: [officialCandidate, relayCandidate], allChannels: [officialCandidate, relayCandidate] }),
    officialUpstream: async () => ({
      baseUrl: `http://127.0.0.1:${officialPort}/backend-api/codex`,
      apiKey: 'stale-disk-token',
      extraHeaders: { 'chatgpt-account-id': 'acct-from-disk' },
      stripVersionPrefix: true,
    }),
    onHit: (hit) => hits.push({ channelName: hit.channelName, status: hit.status, model: hit.model }),
    health: () => ({ interceptEnabled: true, openaiChannel: '官方直连（账号登录）', anthropicChannel: null }),
  })
  try {
    // 1. Bare official model upgrades transparently via WebSocket tunnel (101) with native OAuth passthrough
    const wsTunnelResult = await new Promise<{ head: string; echoed: string }>((resolve, reject) => {
      const req = request(`http://127.0.0.1:${proxy.port}/openai/v1/responses`, {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          Authorization: `Bearer ${nativeOauth}`,
          'chatgpt-account-id': 'acct-live-codex',
          'x-codex-routing-hint': 'model=gpt-6.3-astra',
        },
      })
      req.once('error', reject)
      req.once('response', (res) => {
        res.resume()
        reject(new Error(`Expected 101 upgrade, got HTTP ${res.statusCode}`))
      })
      req.once('upgrade', (res, socket) => {
        socket.once('data', (data) => {
          const echoed = data.toString('utf8')
          socket.destroy()
          resolve({ head: `${res.statusCode} ${res.headers['sec-websocket-accept']}`, echoed })
        })
        socket.write('ping-from-codex')
      })
      req.end()
    })
    assert.equal(wsTunnelResult.head, '101 mock-accept')
    assert.equal(wsTunnelResult.echoed, 'echo:ping-from-codex')
    assert.equal(wsObservedAuth, `Bearer ${nativeOauth}`)
    assert.equal(wsObservedAcct, 'acct-live-codex')
    assert.equal(wsObservedPath, '/backend-api/codex/responses')
    assert.ok(hits.some((h) => h.status === 101 && h.model === 'gpt-6.3-astra'))

    // 2. Stacked relay model WS upgrade cleanly returns 426 Upgrade Required
    const relayWsStatus = await new Promise<number>((resolve, reject) => {
      const req = request(`http://127.0.0.1:${proxy.port}/openai/v1/responses`, {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          Authorization: `Bearer ${nativeOauth}`,
          'x-codex-routing-hint': 'model=gpt-6.3-astra-daily',
        },
      })
      req.once('error', reject)
      req.once('response', (res) => { res.resume(); resolve(res.statusCode ?? 0) })
      req.end()
    })
    assert.equal(relayWsStatus, 426)

    // 3. Bare official HTTP passes native OAuth + raw body untouched, and 401 NEVER fails over to paid relay
    const { zstdCompressSync } = await import('node:zlib')
    const zstdBare = zstdCompressSync(Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: 'bare' })))
    const offOk = await fetch(`http://127.0.0.1:${proxy.port}/openai/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${nativeOauth}`,
        'chatgpt-account-id': 'acct-live-codex',
        'Content-Type': 'application/json',
        'Content-Encoding': 'zstd',
      },
      body: zstdBare,
    })
    assert.equal(offOk.status, 200)
    await offOk.text()
    assert.equal(httpObservedAuth, `Bearer ${nativeOauth}`)
    assert.equal(httpObservedAcct, 'acct-live-codex')
    assert.equal(httpObservedEnc, 'zstd', 'bare official compressed body passed through untouched')
    assert.equal(relayHits, 0)

    officialStatus = 401
    const off401 = await fetch(`http://127.0.0.1:${proxy.port}/openai/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${nativeOauth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'expire' }),
    })
    assert.equal(off401.status, 401)
    await off401.text()
    assert.equal(relayHits, 0, 'official 401 must return to Codex for native OAuth refresh and NEVER bill stacked relay')

    // 4. Stacked relay HTTP strips -daily suffix and swaps in relay API key
    const relayRes = await fetch(`http://127.0.0.1:${proxy.port}/openai/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${nativeOauth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.3-astra-daily', input: 'stacked' }),
    })
    assert.equal(relayRes.status, 200)
    const relayData = await relayRes.json() as { upstream: string; auth: string; body: { model: string } }
    assert.equal(relayData.upstream, 'daily')
    assert.equal(relayData.auth, 'Bearer daily-key')
    assert.equal(relayData.body.model, 'gpt-6.3-astra')
    assert.equal(relayHits, 1)
  } finally {
    for (const s of wsSockets) s.destroy()
    await proxy.close()
    await relay.close()
    await new Promise<void>((resolve) => {
      officialServer.close(() => resolve())
      officialServer.closeAllConnections()
    })
  }
})

test('flags misalignmentPolicyViolation in RecentHit across 403 JSON, 400 SSE and 200 SSE without retrying or altering body', async () => {
  const calls: string[] = []
  const hits: Array<{ status: number | null; errorFlag?: string }> = []
  let scenario: '403-json' | '400-sse' | '200-sse' | '400-other' = '403-json'
  const payloads = {
    '403-json': {
      status: 403,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: { message: 'This request was blocked by our safety systems.', codexErrorInfo: 'misalignmentPolicyViolation' } }),
    },
    '400-sse': {
      status: 400,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"type":"invalid_request_error","code":"misalignment_policy_violation","message":"Blocked"}}}\n\n',
    },
    '200-sse': {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"misalignment_policy_violation","message":"Blocked"}}}\n\n',
    },
    '400-other': {
      status: 400,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: { code: 'invalid_request_error', message: 'bad param' } }),
    },
  }
  const primary = await origin('primary', (req, res) => {
    calls.push('primary')
    req.resume()
    const item = payloads[scenario]
    res.writeHead(item.status, item.headers)
    res.end(item.body)
  })
  const backup = await origin('backup', (req, res) => {
    calls.push('backup')
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const proxy = await startProxy(0, {
    token: 'local',
    upstream: () => ({ mode: 'proxy', chain: [primary, backup] }),
    health: () => ({ interceptEnabled: true, openaiChannel: 'primary', anthropicChannel: null }),
    onHit: (hit) => hits.push({ status: hit.status, ...(hit.errorFlag ? { errorFlag: hit.errorFlag } : {}) }),
  })
  const send = () => fetch(`http://127.0.0.1:${proxy.port}/openai/v1/responses`, {
    method: 'POST', body: '{"model":"gpt-6.3-astra"}', headers: { authorization: 'Bearer local', 'content-type': 'application/json' },
  })
  try {
    for (const key of ['403-json', '400-sse', '200-sse'] as const) {
      scenario = key
      calls.length = 0
      hits.length = 0
      const res = await send()
      assert.equal(res.status, payloads[key].status)
      assert.equal(await res.text(), payloads[key].body)
      assert.deepEqual(calls, ['primary'], `${key} must not retry across channels`)
      await new Promise((r) => setTimeout(r, 20))
      assert.ok(hits.some((h) => h.errorFlag === 'misalignment'), `${key} should flag misalignment`)
    }
    scenario = '400-other'
    calls.length = 0
    hits.length = 0
    const res = await send()
    assert.equal(res.status, 400)
    await res.text()
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(hits.every((h) => !h.errorFlag))
  } finally {
    await proxy.close()
    await Promise.all([primary.close(), backup.close()])
  }
})
