import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { RequestListener } from 'node:http'
import { once } from 'node:events'
import { mockHost, mountWorker, test } from 'orca/testing'
import { workerFixture } from './worker-fixture.ts'

const workerModule = workerFixture()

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

test('billing monitor probes Sub2API, New API fallback and unsupported upstreams, and tracks SSE/JSON spend ledger', async () => {
  const sub2api = await listen((req, res) => {
    if (req.url?.startsWith('/v1/usage')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        mode: 'unrestricted',
        isValid: true,
        balance: 6.5,
        remaining: 6.5,
        unit: 'USD',
        usage: {
          today: { requests: 4, input_tokens: 40000, output_tokens: 1200, cache_read_tokens: 30000, total_tokens: 41200, cost: 0.25, actual_cost: 0.12 },
          total: { requests: 88, input_tokens: 900000, output_tokens: 24000, cache_read_tokens: 700000, total_tokens: 924000, cost: 6.4, actual_cost: 3.1 },
        },
        daily_usage: [
          { date: '2026-12-14', requests: 4, total_tokens: 41200, cost: 0.25, actual_cost: 0.12 },
          { date: '2026-12-13', requests: 12, total_tokens: 120000, cost: 0.8, actual_cost: 0.4 },
        ],
        model_stats: [
          { model: 'gpt-6.2-sol', requests: 70, total_tokens: 700000, cost: 4.5, actual_cost: 2.2 },
        ],
      }))
      return
    }
    if (req.url === '/v1/responses') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n')
      res.write('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","usage":{"input_tokens":10000,"input_tokens_details":{"cached_tokens":8000},"output_tokens":500,"total_tokens":10500}}}\n\n')
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  const newapi = await listen((req, res) => {
    if (req.url?.startsWith('/v1/usage')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"error":"not found"}')
      return
    }
    if (req.url === '/v1/dashboard/billing/subscription') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ hard_limit_usd: 50 }))
      return
    }
    if (req.url?.startsWith('/v1/dashboard/billing/usage')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ total_usage: 1250 })) // $12.50 in cents
      return
    }
    if (req.url === '/v1/messages') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1000,"cache_read_input_tokens":4000,"cache_creation_input_tokens":500}}}\n\n')
      res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":300}}\n\n')
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  const unsupported = await listen((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not_found"}')
  })

  const port = await freePort()
  const host = mockHost({ settings: { proxyPort: port } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const s1 = await worker.request('channels.save', {
      platform: 'openai', name: '日常', baseUrl: sub2api.url, note: '', apiKey: 'sub-secret-key',
      allowedModels: ['gpt-6.2-sol'],
    })
    const dailyId = s1.channels[0].id
    const s2 = await worker.request('channels.save', {
      platform: 'anthropic', name: 'Claude站', baseUrl: newapi.url, note: '', apiKey: 'newapi-secret-key',
    })
    const claudeId = s2.channels.find((c) => c.name === 'Claude站')!.id
    const s3 = await worker.request('channels.save', {
      platform: 'grok', name: '无余额站', baseUrl: unsupported.url, note: '', apiKey: 'grok-secret-key',
    })
    const grokId = s3.channels.find((c) => c.name === '无余额站')!.id

    await worker.request('channels.activate', { id: dailyId })
    await worker.request('channels.activate', { id: claudeId })

    // 1. Refresh balances across all three upstream types
    const refreshed = await worker.request('billing.refresh')
    const subBil = refreshed.billing.channels[dailyId]
    assert.equal(Object.hasOwn(subBil, 'planName'), false)
    const state = await worker.request('channels.state')
    assert.deepEqual(state, JSON.parse(JSON.stringify(state)))
    assert.equal(subBil.ok, true)
    assert.equal(subBil.source, 'sub2api')
    assert.equal(subBil.remaining, 6.5)
    assert.equal(subBil.today?.actualCost, 0.12)
    assert.equal(subBil.total?.actualCost, 3.1)
    assert.equal(subBil.daily?.length, 2)
    assert.equal(subBil.models?.[0]?.model, 'gpt-6.2-sol')

    const newBil = refreshed.billing.channels[claudeId]
    assert.equal(newBil.ok, true)
    assert.equal(newBil.source, 'openai-billing')
    assert.equal(newBil.quotaLimit, 50)
    assert.equal(newBil.quotaUsed, 12.5)
    assert.equal(newBil.remaining, 37.5)

    const unsupBil = refreshed.billing.channels[grokId]
    assert.equal(unsupBil.ok, false)
    assert.equal(unsupBil.supported, false)
    assert.equal(unsupBil.source, 'unsupported')

    // 2. Threshold update
    const thresholdUpdated = await worker.request('billing.threshold', { threshold: 20 })
    assert.equal(thresholdUpdated.billing.lowBalanceThreshold, 20)
    await assert.rejects(worker.request('billing.threshold', { threshold: -1 }))

    // 3. Proxy SSE usage extraction for OpenAI Responses & Anthropic Messages + local ledger recording
    const token = host.data().secrets.proxyToken as string
    const resOpenai = await fetch(`http://127.0.0.1:${port}/openai/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.2-sol-日常', input: 'hi' }),
    })
    assert.equal(resOpenai.status, 200)
    await resOpenai.text()

    const resClaude = await fetch(`http://127.0.0.1:${port}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', messages: [] }),
    })
    assert.equal(resClaude.status, 200)
    await resClaude.text()

    const after = await worker.request('channels.state')
    assert.equal(after.ledger.entries.length, 2)
    const claudeEntry = after.ledger.entries[0]
    assert.equal(claudeEntry.channelName, 'Claude站')
    assert.equal(claudeEntry.inputTokens, 5500)
    assert.equal(claudeEntry.cachedTokens, 4000)
    assert.equal(claudeEntry.cacheCreationTokens, 500)
    assert.equal(claudeEntry.outputTokens, 300)
    assert.equal(claudeEntry.totalTokens, 5800)
    assert.ok((claudeEntry.estimatedCostUsd ?? 0) > 0)

    const openaiEntry = after.ledger.entries[1]
    assert.equal(openaiEntry.channelName, '日常')
    assert.equal(openaiEntry.model, 'gpt-6.2-sol')
    assert.equal(openaiEntry.requestedModel, 'gpt-6.2-sol-日常')
    assert.equal(openaiEntry.inputTokens, 10000)
    assert.equal(openaiEntry.cachedTokens, 8000)
    assert.equal(openaiEntry.outputTokens, 500)
    assert.equal(openaiEntry.totalTokens, 10500)
    // (2000*1.75 + 8000*0.175 + 500*14) / 1e6 = (3500 + 1400 + 7000)/1e6 = 0.0119
    assert.equal(openaiEntry.estimatedCostUsd, 0.0119)
    assert.equal(after.ledger.daily.length, 1)
    assert.equal(after.ledger.daily[0].requests, 2)
    assert.equal(after.ledger.daily[0].totalTokens, 16300)

    // 4. Clear local ledger
    const cleared = await worker.request('ledger.clear')
    assert.deepEqual(cleared.ledger, { entries: [], daily: [] })
  } finally {
    await worker.deactivate()
    await Promise.all([sub2api.close(), newapi.close(), unsupported.close()])
  }
})
