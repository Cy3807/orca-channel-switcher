import assert from 'node:assert/strict'
import { test } from 'orca/testing'
import { antigravity, parseAccounts, parseManagedAuth } from '../src/antigravity.ts'

test('parses Orca account JSON and refreshes the list after selecting a managed account', async () => {
  let activeAccountId = 'a'
  const calls: string[][] = []
  const accounts = antigravity(async (args) => {
    calls.push(args)
    if (args[1] === 'select') {
      activeAccountId = args.at(-1)!
      return ''
    }
    return JSON.stringify({ ok: true, result: {
      accounts: [{ id: 'a', email: 'alpha@example.test' }, { id: 'b', label: 'Beta' }],
      activeAccountId, selectedAccountId: activeAccountId,
    } })
  })
  assert.equal((await accounts.list()).accounts[0].active, true)
  assert.deepEqual(await accounts.select('b'), {
    accounts: [{ id: 'a', label: 'alpha@example.test', active: false }, { id: 'b', label: 'Beta', active: true }],
    selectedAccountId: 'b',
  })
  assert.deepEqual(calls, [
    ['account', 'list', '--agent', 'antigravity', '--json'],
    ['account', 'list', '--agent', 'antigravity', '--json'],
    ['account', 'select', '--agent', 'antigravity', '--account', 'b'],
    ['account', 'list', '--agent', 'antigravity', '--json'],
  ])
  await assert.rejects(accounts.select('--help'), /托管账号不存在/)
  await assert.rejects(accounts.select('unknown'), /托管账号不存在/)
})

test('uses text output only when JSON is unsupported, and strips CLI failure details', async () => {
  const stdout = 'Managed Antigravity accounts (2):\n  a  Alpha account\n  b  beta@example.test (active)\n'
  let reads = 0
  const accounts = antigravity(async (args) => {
    if (args[1] === 'select') throw new Error('credential details')
    reads++
    if (args.includes('--json')) throw new Error('Unknown option --json')
    return stdout
  })
  assert.deepEqual(await accounts.list(), {
    accounts: [{ id: 'a', label: 'Alpha account', active: false }, { id: 'b', label: 'beta@example.test', active: true }],
    selectedAccountId: 'b',
  })
  assert.equal(reads, 2)
  await assert.rejects(accounts.select('a'), { message: '无法切换 Antigravity 账号' })
  await assert.rejects(antigravity(async () => { throw new Error('credentials') }).list(), { message: '无法读取 Antigravity 托管账号' })
  assert.throws(() => parseAccounts('bad output'), /账号列表格式无效/)
})

test('parses managed Codex and Claude login flags from orca account list JSON', () => {
  assert.deepEqual(parseManagedAuth(JSON.stringify({
    ok: true,
    result: {
      codex: { accounts: [] },
      claude: { accounts: [{ id: 'c1' }], systemDefaultEmail: null },
    },
  })), { openai: false, anthropic: true })
  assert.deepEqual(parseManagedAuth(JSON.stringify({
    ok: true,
    result: {
      codex: { accounts: [{ id: 'o1' }] },
      claude: { accounts: [], systemDefaultEmail: 'user@example.test' },
    },
  })), { openai: true, anthropic: true })
  assert.deepEqual(parseManagedAuth('not json'), { openai: false, anthropic: false })
})
