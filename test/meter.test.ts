import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ledgerEntriesToSamples,
  parseAntigravityTranscript,
  parseClaudeJsonl,
  parseCodexJsonl,
} from '../src/meter-parsers.ts'
import {
  aggregateSamples,
  buildSessionSummaries,
  formatMeterStatus,
  toCsv,
} from '../src/meter-types.ts'

test('parseCodexJsonl computes exact OpenAI cache rate and wall tok/s', () => {
  const lines = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-12-18T00:00:00.000Z', payload: { id: 'sess-1', cwd: '/work/demo' } }),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-18T00:00:00.100Z', payload: { model: 'gpt-6.2-sol' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-18T00:00:01.000Z', payload: { type: 'task_started' } }),
    JSON.stringify({
      type: 'token_usage_record',
      timestamp: '2026-12-18T00:00:06.000Z',
      payload: {
        response_id: 'r1',
        model: 'gpt-6.2-sol',
        usage: { input_tokens: 10000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 },
      },
    }),
  ].join('\n')
  const [s] = parseCodexJsonl(lines, 'fallback')
  assert.equal(s.cacheHitRate, 0.8)
  assert.equal(s.tokPerSec, 40)
})

test('parseClaudeJsonl deduplicates streaming blocks by message.id', () => {
  const lines = [
    JSON.stringify({ type: 'user', timestamp: '2026-12-18T01:00:00.000Z' }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T01:00:03.000Z', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 100 } } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T01:00:05.000Z', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 400 } } }),
  ].join('\n')
  const [s] = parseClaudeJsonl(lines, 'c1')
  assert.equal(s.inputTokens, 1000)
  assert.equal(s.cacheHitRate, 0.9)
  assert.equal(s.tokPerSec, 80)
})

test('parseAntigravityTranscript uses last contiguous GENERIC and ignores slow tools', () => {
  const lines = [
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-12-18T10:00:00Z', model: 'gemini-helium-high', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 1000, tool_calls: [{ name: 'write_file' }, { name: 'write_file' }] }),
    JSON.stringify({ step_index: 1, type: 'GENERIC', created_at: '2026-12-18T10:00:02Z' }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-12-18T10:00:10Z' }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-18T10:00:11Z', model: 'gemini-helium-high', input_tokens: 500, cache_read_tokens: 9500, output_tokens: 300, tool_calls: [{ name: 'run_command' }] }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', created_at: '2026-12-18T10:00:40Z' }),
  ].join('\n')
  const [a, b] = parseAntigravityTranscript(lines, 's1')
  assert.equal(a.durationMs, 10000)
  assert.equal(a.tokPerSec, 100)
  assert.equal(a.cacheHitRate, 0.9)
  assert.equal(b.tokPerSec, null)
  assert.equal(b.cacheHitRate, 0.95)
})

test('buildSessionSummaries, formatMeterStatus, ledger conversion and CSV', () => {
  const now = Date.now()
  const samples = ledgerEntriesToSamples([
    {
      id: 'ok', at: now, platform: 'openai', channelId: 'c1', channelName: '主力', model: 'gpt-6.2-sol',
      path: '/v1/responses', status: 200, latencyMs: 4000, inputTokens: 10000, cachedTokens: 9000,
      cacheCreationTokens: 0, outputTokens: 200, totalTokens: 10200, estimatedCostUsd: 0.01, costSource: 'estimated',
    },
  ])
  assert.equal(samples.length, 1)
  assert.equal(aggregateSamples(samples).cacheHitRate, 0.9)
  assert.ok(toCsv(samples).split('\n').length === 2)

  const [ses] = buildSessionSummaries([
    { ...samples[0], agent: 'codex', sessionId: 'sess-1' },
  ])
  assert.equal(ses.lastTokPerSec, 50)
  const status = formatMeterStatus(ses)
  assert.equal(status.text, '50.0 tok/s · 90%')
})
