import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { MediaChannel, MediaDraft, MediaState } from '../src/protocol.ts'
import { mcpHandler } from '../src/mcp.ts'
import { mediaTools, type MediaStore } from '../src/media.ts'
import { workerFixture } from './worker-fixture.ts'

const workerModule = workerFixture()

async function listen(handler?: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  return { port, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }) }
}

test('real MCP transport generates and edits local images, polls video jobs, and keeps upstream keys private', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMqQAAAAASUVORK5CYII=', 'base64')
  const mp4 = Buffer.from('000000146674797069736f6d0000000069736f6d', 'hex')
  const hits: { path: string; at: number; authorization?: string; google?: string | string[]; body: string; type?: string }[] = []
  const assets = await listen((req, res) => {
    hits.push({ path: req.url!, at: performance.now(), authorization: req.headers.authorization, body: '' })
    res.setHeader('content-type', req.url === '/video.mp4' ? 'video/mp4' : 'image/png')
    res.end(req.url === '/video.mp4' ? mp4 : png)
  })
  const upstream = await listen(async (req, res) => {
    const data = []
    for await (const chunk of req) data.push(chunk)
    const body = Buffer.concat(data).toString()
    const path = req.url ?? ''
    hits.push({ path, at: performance.now(), authorization: req.headers.authorization, google: req.headers['x-goog-api-key'],
      body, type: req.headers['content-type'] })
    const json = (value: object, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (path === '/failed/v1/images/generations') return json({ leaked: req.headers.authorization }, 503)
    if (path === '/v1/models') return json({ data: [] })
    if (path === '/v1/images/generations') return json({ data: [{ b64_json: png.toString('base64') }] })
    if (path === '/v1/images/edits') return json({ data: [{ url: `${assets.url}/edit.png` }] })
    if (path.startsWith('/v1beta/models/')) {
      if (req.headers['x-goog-api-key']) return json({}, 403)
      return json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] } }] })
    }
    if (path === '/v1/chat/completions') return json({ choices: [{ message: { content: `![asset](${assets.url}/chat.png)` } }] })
    if (path === '/chat-video/v1/chat/completions') return json({ task_id: 'chat', poll_url: '/chat-video/status' })
    if (path === '/chat-video/status') return json({ state: 'done', video_url: `${assets.url}/video.mp4` })
    if (path === '/v1/videos') return json({ id: 'job/one', status: 'queued' })
    if (path === '/v1/videos/job%2Fone') return json({ id: 'job/one', status: 'completed' })
    if (path === '/v1/videos/job%2Fone/content') return res.writeHead(200, { 'content-type': 'video/mp4' }).end(mp4)
    return json({}, 404)
  })
  const socket = await listen()
  await socket.close()
  const port = socket.port
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(workerModule, { host })
  const dir = await mkdtemp(join(tmpdir(), 'orca-mcp-media-'))
  const endpoint = `http://127.0.0.1:${port}/mcp`
  const encoded = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const privateKey = 'synthetic-secret-'
  let rpcId = 0
  const post = (payload: object, extra: Record<string, string> = {}) =>
    fetch(endpoint, { method: 'POST', headers: { ...encoded, ...extra }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) })
  async function rpc(method: string, params?: object) {
    const id = ++rpcId
    const response = await post({ jsonrpc: '2.0', id, method, params })
    assert.equal(response.status, 200)
    const payload = await response.text()
    assert.ok(!payload.includes(privateKey))
    const body = JSON.parse(payload)
    assert.equal(body.jsonrpc, '2.0')
    assert.equal(body.id, id)
    return body
  }
  async function save(config: Omit<MediaDraft, 'apiKey' | 'baseUrl'>, prefix = '') {
    const state = await worker.request('media.save', { ...config, baseUrl: `${upstream.url}${prefix}`, apiKey: privateKey + config.name })
    assert.ok(!JSON.stringify(state).includes(privateKey))
    return state.media.channels.at(-1)!
  }
  const call = (name: string, args?: object) => rpc('tools/call', { name, arguments: args })
  async function generate(tool: string, name: string, expected: Buffer, args: object) {
    const output = join(dir, 'generated', name)
    const body = await call(tool, { prompt: 'Example', output_path: output, ...args })
    const text = body.result.content[0].text
    assert.ok(!body.result.isError, text)
    const result = JSON.parse(text)
    assert.equal(result.path, output)
    assert.equal(result.bytes, expected.length)
    assert.deepEqual(await readFile(output), expected)
    return result
  }
  try {
    const { result: init } = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    assert.equal(init.protocolVersion, '2025-11-25')
    assert.deepEqual(init.capabilities, { tools: {} })
    assert.equal(init.serverInfo.version, '0.2.0')
    const notification = { jsonrpc: '2.0', method: 'notifications/initialized' }
    assert.equal((await post(notification)).status, 202)
    assert.equal((await post(notification, { origin: 'http://localhost' })).status, 202)
    assert.equal((await post(notification, { origin: 'http://127.0.0.1' })).status, 202)
    for (const origin of ['null', 'https://example.test', 'http://localhost.example.test', 'http://127.0.0.1:4444']) {
      assert.equal((await post(notification, { origin })).status, 403)
    }
    const forgedHost = request(endpoint, { method: 'POST', headers: { ...encoded, host: 'untrusted.example' } })
    const response = once(forgedHost, 'response')
    forgedHost.end(JSON.stringify(notification))
    const [rejected] = await response
    assert.equal(rejected.statusCode, 403)
    rejected.resume()
    assert.equal((await post(notification, { 'mcp-protocol-version': 'wrong' })).status, 400)
    assert.equal((await fetch(endpoint)).status, 405)
    assert.equal((await fetch(endpoint, { method: 'DELETE' })).status, 200)
    assert.deepEqual((await rpc('ping')).result, {})
    const { result: catalog } = await rpc('tools/list')
    assert.deepEqual(catalog.tools.map((tool: { name: string }) => tool.name),
      ['list_media_channels', 'generate_image', 'edit_image', 'generate_video', 'fetch_video'])

    const failure = await save({ kind: 'image', name: 'Failing', protocol: 'openai-images', defaultModel: 'fail' }, '/failed')
    const openai = await save({
      kind: 'image', name: 'Images', protocol: 'openai-images', defaultModel: 'gpt-image-2.6-flare',
      defaultSize: '1024x1024', defaultBackground: 'transparent', defaultQuality: 'medium',
    }, '/v1')
    const gemini = await save({ kind: 'image', name: 'Gemini', protocol: 'gemini-native', defaultModel: 'gemini-image' }, '/v1beta')
    const chat = await save({ kind: 'image', name: 'Chat', protocol: 'chat-completions', defaultModel: 'chat-image' })
    const video = await save({ kind: 'video', name: 'Video', protocol: 'openai-videos', defaultModel: 'video',
      defaultSize: '1280x720', defaultSeconds: 4 })
    const chatVideo = await save({ kind: 'video', name: 'Chat video', protocol: 'chat-completions', defaultModel: 'chat-video' }, '/chat-video')
    await worker.request('media.route', { kind: 'image', channelIds: [failure.id, openai.id, gemini.id, chat.id] })
    await worker.request('media.route', { kind: 'video', channelIds: [video.id, chatVideo.id] })
    const list = JSON.parse((await call('list_media_channels')).result.content[0].text)
    assert.deepEqual(list.map((item: { order: number }) => item.order), [1, 2, 3, 4, 1, 2])
    assert.equal(list[1].defaultQuality, 'medium')
    assert.ok(!JSON.stringify(host.data().storage).includes(privateKey))
    assert.equal(host.data().secrets[`media.key.${openai.id}`], privateKey + 'Images')
    assert.equal((await worker.request('media.test', { id: openai.id })).ok, true)
    assert.equal((await generate('generate_image', 'base64.png', png, { output_format: 'png' })).channel, 'Images')
    assert.deepEqual(hits.slice(-2).map(({ path }) => path), ['/failed/v1/images/generations', '/v1/images/generations'])
    assert.deepEqual(JSON.parse(hits.at(-1)!.body), {
      model: 'gpt-image-2.6-flare', prompt: 'Example', size: '1024x1024',
      quality: 'medium', background: 'transparent', output_format: 'png',
    })

    const reference = join(dir, 'ref.png')
    await writeFile(reference, png)
    assert.equal((await generate('generate_image', 'gemini.png', png, { channel: gemini.id, size: '16:9' })).channel, 'Gemini')
    const geminiHits = hits.slice(-2)
    assert.equal(geminiHits[0].google, privateKey + 'Gemini')
    assert.equal(geminiHits[1].authorization, `Bearer ${privateKey}Gemini`)
    assert.deepEqual(JSON.parse(geminiHits[1].body).generationConfig.imageConfig, { aspectRatio: '16:9' })
    assert.equal((await generate('generate_image', 'chat.png', png, { channel: chat.id })).channel, 'Chat')
    assert.equal(hits.at(-1)!.authorization, undefined)
    await generate('edit_image', 'edit.png', png, { channel: openai.id, reference_images: [reference, reference] })
    const edit = hits.at(-2)!
    assert.match(edit.type!, /^multipart\/form-data; boundary=/)
    assert.equal(edit.body.match(/name="image\[\]"/g)?.length, 2)
    await generate('edit_image', 'gemini-edit.png', png, { channel: gemini.id, reference_images: [reference, reference] })
    assert.equal(JSON.parse(hits.at(-1)!.body).contents[0].parts.filter((part: { inlineData?: object }) => part.inlineData).length, 2)

    const videoResult = await generate('generate_video', 'async.mp4', mp4, { reference_image: reference, timeout_seconds: 12 })
    assert.equal(videoResult.channel, 'Video')
    assert.equal(videoResult.job_id, 'job/one')
    const videoHits = hits.slice(-3)
    assert.deepEqual(videoHits.map(({ path }) => path), ['/v1/videos', '/v1/videos/job%2Fone', '/v1/videos/job%2Fone/content'])
    assert.ok(videoHits[1].at - videoHits[0].at >= 5000, `expected default poll interval >= 5s, got ${videoHits[1].at - videoHits[0].at}ms`)
    assert.match(videoHits[0].body, /name="input_reference"/)
    await generate('generate_video', 'chat.mp4', mp4, { channel: chatVideo.id, timeout_seconds: 12 })
    assert.equal(hits.at(-1)!.authorization, undefined)

    assert.equal((await call('generate_image', { prompt: 'x', output_path: '' })).error.code, -32602)
    assert.equal((await call('generate_image', { prompt: 'x', output_path: dir + '/' })).result.isError, true)
    await worker.request('media.route', { kind: 'image', channelIds: [failure.id] })
    const failed = await call('generate_image', { prompt: 'x', output_path: join(dir, 'failed.png') })
    assert.equal(failed.result.isError, true)
    assert.match(failed.result.content[0].text, /HTTP 503/)
    assert.ok(!worker.logs.join(' ').includes(privateKey))
    const removed = await worker.request('media.delete', { id: failure.id })
    assert.deepEqual(removed.media.routes.image, [])
    assert.equal(host.data().secrets[`media.key.${failure.id}`], undefined)
  } finally {
    await worker.deactivate()
    await Promise.all([upstream.close(), assets.close(), rm(dir, { recursive: true, force: true })])
  }
})

test('video polling honors upstream interval, backs off on 429/5xx, preserves job_id without failover on timeout, and recovers via fetch_video', async () => {
  const mp4 = Buffer.from('000000146674797069736f6d0000000069736f6d', 'hex')
  const secret = 'synthetic-video-key-'
  const events: { path: string; method: string; at: number }[] = []
  let rateJobPolls = 0
  let rateJobDownloads = 0
  let slowJobReady = false
  let failPrimarySubmit = false

  const upstream = await listen(async (req, res) => {
    for await (const _ of req) {}
    const path = req.url ?? ''
    const method = req.method ?? 'GET'
    events.push({ path, method, at: performance.now() })
    const json = (value: object, status = 200, extra: Record<string, string> = {}) =>
      res.writeHead(status, { 'content-type': 'application/json', ...extra }).end(JSON.stringify(value))

    if (path === '/primary/v1/videos' && method === 'POST') {
      if (failPrimarySubmit) return json({ error: 'temporary outage', secret }, 503)
      const count = events.filter((e) => e.path === '/primary/v1/videos' && e.method === 'POST').length
      if (count === 1) return json({ id: 'vid-rate-1', status: 'queued', poll_interval_ms: 150 })
      if (count === 2) return json({ id: 'vid-slow-99', status: 'queued', poll_interval_ms: 120 })
      return json({ id: 'vid-err-404', status: 'queued' })
    }
    if (path === '/primary/v1/videos/vid-rate-1') {
      rateJobPolls++
      if (rateJobPolls === 1) return json({ error: '请求太频繁', leaked: secret }, 429, { 'retry-after': '1' })
      if (rateJobPolls === 2) return json({ error: 'upstream busy' }, 503)
      if (rateJobPolls === 3) return json({ id: 'vid-rate-1', status: 'in_progress', poll_interval_ms: 140 })
      return json({ id: 'vid-rate-1', status: 'completed', video_url: '/primary/dl/vid-rate-1.mp4' })
    }
    if (path === '/primary/dl/vid-rate-1.mp4') {
      rateJobDownloads++
      if (rateJobDownloads === 1) return json({ error: 'download rate limited' }, 429)
      return res.writeHead(200, { 'content-type': 'video/mp4' }).end(mp4)
    }
    if (path === '/primary/v1/videos/vid-slow-99') {
      if (!slowJobReady) return json({ id: 'vid-slow-99', status: 'in_progress' })
      return json({ id: 'vid-slow-99', status: 'completed', video_url: '/primary/dl/vid-slow-99.mp4' })
    }
    if (path === '/primary/dl/vid-slow-99.mp4') {
      return res.writeHead(200, { 'content-type': 'video/mp4' }).end(mp4)
    }
    if (path === '/primary/v1/videos/vid-err-404') {
      return json({ error: 'task expired', leaked: secret }, 404)
    }
    if (path === '/backup/v1/videos' && method === 'POST') {
      return json({ id: 'vid-backup-1', status: 'completed', video_url: '/backup/dl/vid-backup-1.mp4' })
    }
    if (path === '/backup/dl/vid-backup-1.mp4') {
      return res.writeHead(200, { 'content-type': 'video/mp4' }).end(mp4)
    }
    return json({}, 404)
  })

  const channels: MediaChannel[] = [
    {
      id: 'v1', name: 'V1 Primary', kind: 'video', protocol: 'openai-videos',
      baseUrl: `${upstream.url}/primary`, maskedKey: 'sk-***', defaultModel: 'muse-video',
      defaultSeconds: 6, lastCheck: null, updatedAt: 1,
    },
    {
      id: 'v2', name: 'V2 Backup', kind: 'video', protocol: 'openai-videos',
      baseUrl: `${upstream.url}/backup`, maskedKey: 'sk-***', defaultModel: 'muse-video',
      defaultSeconds: 6, lastCheck: null, updatedAt: 1,
    },
  ]
  const state: MediaState = { channels, routes: { image: [], video: ['v1', 'v2'] } }
  const keys = new Map([['v1', secret + 'v1'], ['v2', secret + 'v2']])
  const store = { data: () => state, key: (id: string) => keys.get(id) } as unknown as MediaStore
  const mcpServer = await listen(mcpHandler(mediaTools(store, 50)))
  const dir = await mkdtemp(join(tmpdir(), 'orca-video-poll-'))
  let rpcId = 0

  async function call(name: string, args: object) {
    const id = ++rpcId
    const response = await fetch(mcpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(10_000),
    })
    assert.equal(response.status, 200)
    const raw = await response.text()
    assert.ok(!raw.includes(secret), 'response must never leak API keys')
    return JSON.parse(raw).result as { isError?: boolean; content: { text: string }[] }
  }

  try {
    // 1) Honors poll_interval_ms, backs off on 429 + Retry-After + 503 + download 429, never double-submits.
    const out1 = join(dir, 'rate.mp4')
    const res1 = await call('generate_video', { prompt: 'Mist cliff', output_path: out1, timeout_seconds: 10 })
    assert.ok(!res1.isError, res1.content[0].text)
    const parsed1 = JSON.parse(res1.content[0].text)
    assert.equal(parsed1.job_id, 'vid-rate-1')
    assert.equal(parsed1.channel, 'V1 Primary')
    assert.deepEqual(await readFile(out1), mp4)

    const submit1 = events.filter((e) => e.path === '/primary/v1/videos' && e.method === 'POST')
    assert.equal(submit1.length, 1)
    const polls1 = events.filter((e) => e.path === '/primary/v1/videos/vid-rate-1')
    assert.equal(polls1.length, 4)
    assert.ok(polls1[0].at - submit1[0].at >= 120, `expected initial poll >= 120ms, got ${polls1[0].at - submit1[0].at}ms`)
    assert.ok(polls1[1].at - polls1[0].at >= 900, `expected Retry-After backoff >= 900ms, got ${polls1[1].at - polls1[0].at}ms`)
    assert.equal(events.filter((e) => e.path.startsWith('/backup/')).length, 0)

    // 2) Timeout after task creation returns job_id + channel name, does NOT fail over to backup, and fetch_video retrieves it.
    const out2 = join(dir, 'slow.mp4')
    const res2 = await call('generate_video', { prompt: 'Slow clip', output_path: out2, timeout_seconds: 1 })
    assert.equal(res2.isError, true)
    const errText2 = res2.content[0].text
    assert.match(errText2, /vid-slow-99/)
    assert.match(errText2, /V1 Primary/)
    assert.match(errText2, /fetch_video/)
    assert.equal(events.filter((e) => e.path.startsWith('/backup/')).length, 0)

    slowJobReady = true
    const submitsBeforeFetch = events.filter((e) => e.method === 'POST').length
    const fetched = await call('fetch_video', { job_id: 'vid-slow-99', output_path: out2, channel: 'V1 Primary', timeout_seconds: 5 })
    assert.ok(!fetched.isError, fetched.content[0].text)
    const parsedFetch = JSON.parse(fetched.content[0].text)
    assert.equal(parsedFetch.job_id, 'vid-slow-99')
    assert.equal(parsedFetch.channel, 'V1 Primary')
    assert.deepEqual(await readFile(out2), mp4)
    assert.equal(events.filter((e) => e.method === 'POST').length, submitsBeforeFetch)

    // 3) Non-retryable 404 during poll preserves job_id without leaking upstream body or failing over.
    const out3 = join(dir, 'missing.mp4')
    const res3 = await call('generate_video', { prompt: 'Missing task', output_path: out3, timeout_seconds: 5 })
    assert.equal(res3.isError, true)
    assert.match(res3.content[0].text, /HTTP 404/)
    assert.match(res3.content[0].text, /vid-err-404/)
    assert.ok(!res3.content[0].text.includes('task expired'))
    assert.equal(events.filter((e) => e.path.startsWith('/backup/')).length, 0)

    // 4) Failure BEFORE task creation (submit 503) still fails over cleanly to backup channel.
    failPrimarySubmit = true
    const out4 = join(dir, 'failover.mp4')
    const res4 = await call('generate_video', { prompt: 'Failover submit', output_path: out4, timeout_seconds: 5 })
    assert.ok(!res4.isError, res4.content[0].text)
    const parsed4 = JSON.parse(res4.content[0].text)
    assert.equal(parsed4.channel, 'V2 Backup')
    assert.equal(parsed4.job_id, 'vid-backup-1')
    assert.deepEqual(await readFile(out4), mp4)
  } finally {
    await Promise.all([upstream.close(), mcpServer.close(), rm(dir, { recursive: true, force: true })])
  }
})
