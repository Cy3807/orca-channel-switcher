import assert from 'node:assert/strict'
import { mockHost, mountWorker, test } from 'orca/testing'
import { loadLedger } from '../src/ledger.ts'
import type { MediaLedgerHit, UsageLedger } from '../src/protocol.ts'

test('media receipts update the settled charge without counting a generation twice', async () => {
  const host = mockHost()
  let data: UsageLedger | undefined
  const worker = await mountWorker({
    async default(api) {
      const ledger = await loadLedger(api)
      const hit: MediaLedgerHit = {
        id: 'media:video:job', at: Date.now(), platform: 'video', channelId: 'video',
        channelName: 'MCBase 生视频', model: 'muse-video', path: '/v1/videos',
        status: 200, latencyMs: 1200, mediaCount: 1,
      }
      assert.equal(ledger.record(hit).costSource, 'pending')
      await ledger.flush()

      const resumed = await loadLedger(api)
      assert.equal(resumed.record(hit, 0.12).costSource, 'upstream')
      assert.equal(resumed.record(hit).estimatedCostUsd, 0.12)
      data = resumed.data()
      await resumed.flush()
    },
  }, { host })
  try {
    assert.equal(data?.entries.length, 1)
    assert.equal(data?.entries[0].mediaCount, 1)
    assert.equal(data?.daily[0].requests, 1)
    assert.equal(data?.daily[0].estimatedCostUsd, 0.12)
  } finally {
    await worker.deactivate()
  }
})
