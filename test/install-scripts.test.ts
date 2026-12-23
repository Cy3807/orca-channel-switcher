import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'orca/testing'

test('install.ps1 has no BOM, which would break irm | iex before param()', async () => {
  const script = await readFile(new URL('../scripts/install.ps1', import.meta.url))
  assert.equal(script.subarray(0, 6).toString('latin1'), 'param(')
})

test('install.sh never toggles errexit, which aborted before the archive fallback', async () => {
  const script = await readFile(new URL('../scripts/install.sh', import.meta.url), 'utf8')
  assert.doesNotMatch(script, /set \+e/)
})
