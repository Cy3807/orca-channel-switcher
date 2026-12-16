import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import { pvapiPath } from '../src/media-import.ts'
import { workerFixture } from './worker-fixture.ts'

const fixture = [
  '# Local mock file', 'V1=video.example', 'V1API=mock-video-secret',
  'P1="https://one.example/v1"', 'P1API="mock-image-one-secret"',
  'P2=two.example', 'P1API=mock-image-two-secret',
  'P3=three.example', 'P1API=mock-image-three-secret',
  'P4=four.example', 'P1API=mock-image-four-secret',
  'P5=five.example', 'P1API=mock-image-five-secret', '',
].join('\r\n')

test('imports ordered pvapi pairs by default and explicit path with atomic updates to media and secrets', async () => {
  let path = ''
  const host = mockHost()
  const worker = await mountWorker(workerFixture(async (home) => {
    path = pvapiPath(home)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, fixture)
  }), { host })
  try {
    assert.equal(await worker.request('media.importPath'), path)
    assert.equal(await worker.command('channel-switcher.import-pvapi'), '已导入 5 个生图渠道、1 个生视频渠道')
    const { media } = await worker.request('channels.state')
    const [v1, p1, p2, p3, p4, p5] = media.channels
    assert.deepEqual(media.routes, { image: [p1.id, p2.id, p3.id], video: [v1.id] })
    assert.deepEqual(media.channels.map(({ baseUrl, protocol, defaultModel }) => [baseUrl, protocol, defaultModel]), [
      ['https://video.example/', 'openai-videos', 'muse-video'],
      ['https://one.example/v1', 'openai-images', 'gpt-image-2.6-flare'],
      ['https://two.example/', 'openai-images', 'gpt-image-2.6-flare'],
      ['https://three.example/', 'openai-images', 'gpt-image-2.6-flare'],
      ['https://four.example/', 'gemini-native', 'gemini-3.1-flash-image-preview'],
      ['https://five.example/', 'chat-completions', 'grok-imagine-image'],
    ])
    for (const image of [p1, p2, p3]) {
      assert.deepEqual([image.defaultSize, image.defaultQuality, image.defaultBackground], ['1024x1024', 'medium', 'transparent'])
    }
    const expected = ['mock-video-secret', 'mock-image-one-secret', 'mock-image-two-secret',
      'mock-image-three-secret', 'mock-image-four-secret', 'mock-image-five-secret']
    const verify = (keys: string[]) => media.channels.forEach(({ id }, index) => {
      assert.equal(host.data().secrets[`media.key.${id}`], keys[index])
      assert.equal(JSON.stringify(host.data().storage).includes(keys[index]), false)
      assert.equal(JSON.stringify(media).includes(keys[index]), false)
    })
    verify(expected)
    await worker.request('media.route', { kind: 'image', channelIds: [p5.id, p4.id] })
    const edited = path + '.mock'
    const newKey = 'mock-updated-two-secret'
    await writeFile(edited, fixture.replace(expected[2], newKey))
    host.respond('storage.set', () => { throw new Error('simulated failure') })
    await assert.rejects(worker.request('media.importPvapi', { path: edited }))
    verify(expected)
    host.respond('storage.set', { ok: true })
    assert.equal(await worker.request('media.importPvapi', { path: edited }), '已导入 5 个生图渠道、1 个生视频渠道')
    const after = (await worker.request('channels.state')).media
    assert.deepEqual(after.channels.map(({ id }) => id), media.channels.map(({ id }) => id))
    assert.deepEqual(after.routes.image, [p1.id, p2.id, p3.id, p5.id, p4.id])
    expected[2] = newKey
    verify(expected)
    await writeFile(edited, fixture.replace('P1API=mock-image-four-secret', ''))
    await assert.rejects(worker.request('media.importPvapi', { path: edited }), /P4/)
    verify(expected)
  } finally {
    await worker.deactivate()
  }
})
