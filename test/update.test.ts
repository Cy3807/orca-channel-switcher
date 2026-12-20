import assert from 'node:assert/strict'
import { test } from 'orca/testing'
import { createUpdateChecker, defaultUpdateCommand, isNewerVersion, parseSemver } from '../src/update.ts'

test('update semver parsing and comparison handle v-prefix and multi-digit segments', () => {
  assert.deepEqual(parseSemver('v0.7.1'), [0, 7, 1])
  assert.deepEqual(parseSemver('1.10.2'), [1, 10, 2])
  assert.equal(parseSemver('latest'), null)
  assert.equal(isNewerVersion('v0.7.1', '0.7.0'), true)
  assert.equal(isNewerVersion('0.10.0', '0.9.9'), true)
  assert.equal(isNewerVersion('0.7.0', '0.7.0'), false)
  assert.equal(isNewerVersion('0.6.9', '0.7.0'), false)
})

test('github update checker uses release latest, falls back to tags, caches and handles force errors', async () => {
  let calls = 0
  let mode: 'release' | 'tags' | 'error' = 'release'
  let now = 1_000
  const fetchImpl = (async (input: string | URL) => {
    calls++
    const url = String(input)
    if (mode === 'error') throw new TypeError('offline')
    if (mode === 'release' && url.endsWith('/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: 'v0.8.0',
        html_url: 'https://github.com/Cy3807/orca-channel-switcher/releases/tag/v0.8.0',
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (mode === 'tags' && url.endsWith('/releases/latest')) {
      return new Response('not found', { status: 404 })
    }
    if (mode === 'tags' && url.includes('/tags')) {
      return new Response(JSON.stringify([
        { name: 'v0.7.0' },
        { name: 'v0.7.2' },
        { name: 'nightly' },
      ]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('bad', { status: 500 })
  }) as typeof fetch

  const checker = createUpdateChecker({
    feed: { edition: 'github', repo: 'Cy3807/orca-channel-switcher' },
    currentVersion: '0.7.1',
    fetchImpl,
    now: () => now,
  })
  const first = await checker.check(false)
  assert.equal(first.hasUpdate, true)
  assert.equal(first.latestVersion, '0.8.0')
  assert.equal(first.updateCommand, 'orca plugin update cy3807.channel-switcher')
  assert.equal(calls, 1)

  const cached = await checker.check(false)
  assert.equal(cached.latestVersion, '0.8.0')
  assert.equal(calls, 1, 'cache should suppress repeated auto-check within TTL')

  mode = 'tags'
  const forced = await checker.check(true)
  assert.equal(forced.hasUpdate, true)
  assert.equal(forced.latestVersion, '0.7.2')
  assert.match(forced.releaseUrl ?? '', /releases\/tag\/v0\.7\.2/)
  assert.equal(calls, 3)

  mode = 'error'
  now += 100
  const silentFail = await checker.check(false)
  assert.equal(silentFail.error, null)
  const manualFail = await checker.check(true)
  assert.equal(manualFail.error, '检查更新失败，请稍后重试')
})

test('manifest update checker reads version.json and preserves custom update command', async () => {
  const checker = createUpdateChecker({
    feed: {
      edition: 'manifest',
      versionUrl: 'https://example.com/guide/version.json',
      guideUrl: 'https://example.com/guide/',
      updateCommand: 'curl -fsSL https://example.com/install.sh | bash',
    },
    currentVersion: '0.7.1',
    fetchImpl: (async () => new Response(JSON.stringify({
      version: '0.7.1',
      url: 'https://example.com/guide/',
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  })
  const status = await checker.check(true)
  assert.equal(status.hasUpdate, false)
  assert.equal(status.latestVersion, '0.7.1')
  assert.equal(status.error, null)
  assert.equal(status.updateCommand, 'curl -fsSL https://example.com/install.sh | bash')
  assert.equal(
    defaultUpdateCommand({ edition: 'manifest', versionUrl: 'https://example.com/version.json', guideUrl: 'https://example.com/' }),
    'orca plugin update --all',
  )
})
