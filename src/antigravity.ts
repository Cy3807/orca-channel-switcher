import { execFile, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AccountState, CodexLoginState } from './protocol.ts'

export type CliRunner = (args: string[]) => Promise<string>
export type ManagedAuthDetail = {
  loggedIn: boolean
  source?: 'oauth' | 'api-key' | 'managed'
  account?: string
  home?: string
}
export type ManagedAuthSummary = {
  openai: ManagedAuthDetail
  anthropic: ManagedAuthDetail
}
const runFile = promisify(execFile)
const deadlineMs = 8000
const loginDeadlineMs = 10 * 60_000
const ansiPattern = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g

function orcaExecutables(): string[] {
  const candidates = [process.env.ORCA_CLI_COMMAND].filter((value): value is string => !!value)
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    const programFiles = process.env.ProgramFiles
    candidates.push('orca.exe', 'orca')
    if (localAppData) {
      candidates.push(
        join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
        join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
      )
    }
    if (programFiles) {
      candidates.push(join(programFiles, 'Orca', 'resources', 'bin', 'orca.exe'))
    }
    candidates.push(join(homedir(), '.orca', 'bin', 'orca.exe'))
  } else {
    candidates.push(
      'orca',
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      '/usr/local/bin/orca',
      '/opt/homebrew/bin/orca',
    )
  }
  return [...new Set(candidates)]
}

export const runOrca: CliRunner = async (args) => {
  const executables = orcaExecutables()
  const until = Date.now() + deadlineMs
  for (const executable of executables) {
    try {
      const timeout = until - Date.now()
      if (timeout <= 0) throw new Error('CLI timeout')
      return (await runFile(executable, args, { timeout, maxBuffer: 1024 * 1024, windowsHide: true })).stdout
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  throw new Error('找不到 Orca CLI')
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function parseManagedAuth(stdout: string): ManagedAuthSummary | null {
  const source = stdout.trim()
  if (!source.startsWith('{')) return null
  let envelope: {
    ok?: unknown
    result?: {
      codex?: {
        accounts?: { id?: unknown; email?: unknown; label?: unknown; home?: unknown; codexHome?: unknown }[]
        activeAccountId?: unknown
        systemDefault?: { hasAuth?: unknown; authKind?: unknown; email?: unknown }
      }
      claude?: {
        accounts?: { id?: unknown; email?: unknown; label?: unknown }[]
        activeAccountId?: unknown
        systemDefaultEmail?: unknown
        systemDefaultOrganizationUuid?: unknown
      }
    }
  }
  try {
    envelope = JSON.parse(source)
  } catch {
    return null
  }
  if (!envelope.ok || !envelope.result) return null

  const codex = envelope.result.codex
  const codexAccounts = Array.isArray(codex?.accounts) ? codex.accounts : []
  const activeCodexId = nonEmpty(codex?.activeAccountId)
  const activeCodex = activeCodexId ? codexAccounts.find((item) => item?.id === activeCodexId) : undefined
  const codexDefault = codex?.systemDefault
  let openai: ManagedAuthDetail = { loggedIn: false }
  if (activeCodex) {
    const account = nonEmpty(activeCodex.email) ?? nonEmpty(activeCodex.label)
    const home = nonEmpty(activeCodex.home) ?? nonEmpty(activeCodex.codexHome)
    openai = { loggedIn: true, source: 'managed', ...(account ? { account } : {}), ...(home ? { home } : {}) }
  } else if (codexDefault?.hasAuth === true) {
    const account = nonEmpty(codexDefault.email)
    const authKind = nonEmpty(codexDefault.authKind)
    openai = {
      loggedIn: true,
      source: authKind === 'api-key' ? 'api-key' : 'oauth',
      ...(account ? { account } : {}),
    }
  } else if (codexAccounts.length > 0) {
    const first = codexAccounts[0]
    const account = nonEmpty(first?.email) ?? nonEmpty(first?.label)
    const home = nonEmpty(first?.home) ?? nonEmpty(first?.codexHome)
    openai = { loggedIn: true, source: 'managed', ...(account ? { account } : {}), ...(home ? { home } : {}) }
  }

  const claude = envelope.result.claude
  const claudeAccounts = Array.isArray(claude?.accounts) ? claude.accounts : []
  const activeClaudeId = nonEmpty(claude?.activeAccountId)
  const activeClaude = activeClaudeId ? claudeAccounts.find((item) => item?.id === activeClaudeId) : claudeAccounts[0]
  const claudeDefaultEmail = nonEmpty(claude?.systemDefaultEmail)
  const claudeDefaultOrg = nonEmpty(claude?.systemDefaultOrganizationUuid)
  let anthropic: ManagedAuthDetail = { loggedIn: false }
  if (activeClaude) {
    const account = nonEmpty(activeClaude.email) ?? nonEmpty(activeClaude.label)
    anthropic = { loggedIn: true, source: 'managed', ...(account ? { account } : {}) }
  } else if (claudeDefaultEmail || claudeDefaultOrg) {
    anthropic = { loggedIn: true, source: 'oauth', ...(claudeDefaultEmail ? { account: claudeDefaultEmail } : {}) }
  }

  return { openai, anthropic }
}

export async function inspectManagedAuth(run: CliRunner = runOrca): Promise<ManagedAuthSummary | undefined> {
  try {
    return parseManagedAuth(await run(['account', 'list', '--json'])) ?? undefined
  } catch {
    return undefined
  }
}

export function parseCodexDevicePrompt(output: string): { url?: string; code?: string } {
  const clean = output.replace(ansiPattern, '')
  const urlMatch = /https:\/\/(?:auth\.openai\.com|chatgpt\.com)[^\s"'<>)]+/i.exec(clean)
    ?? /https:\/\/[^\s"'<>)]+/i.exec(clean)
  const codeMatch = /\b[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b/.exec(clean)
  return {
    ...(urlMatch ? { url: urlMatch[0].replace(/[.,;:]+$/, '') } : {}),
    ...(codeMatch ? { code: codeMatch[0] } : {}),
  }
}

export async function startCodexLogin(
  signal: AbortSignal,
  publish: (state: CodexLoginState) => void,
): Promise<void> {
  publish({ status: 'starting' })
  const executables = orcaExecutables()
  let lastNotFound = false
  for (const executable of executables) {
    if (signal.aborted) throw new Error('已取消登录')
    const outcome = await new Promise<'enoent' | 'ok' | Error>((resolve) => {
      let child
      try {
        child = spawn(executable, ['account', 'add', '--agent', 'codex'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        resolve((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'enoent' : new Error('无法启动 Orca Codex 登录'))
        return
      }
      let settled = false
      let buffer = ''
      let lastUrl = ''
      let lastCode = ''
      const finish = (value: 'enoent' | 'ok' | Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = () => {
        child.kill('SIGTERM')
        finish(new Error('已取消登录'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        finish(new Error('Codex 登录超时，请重试'))
      }, loginDeadlineMs)
      timer.unref?.()
      const handleChunk = (chunk: Buffer | string) => {
        buffer = (buffer + chunk.toString()).slice(-8192)
        const parsed = parseCodexDevicePrompt(buffer)
        const nextUrl = parsed.url ?? lastUrl
        const nextCode = parsed.code ?? lastCode
        if (nextUrl && (nextUrl !== lastUrl || nextCode !== lastCode)) {
          lastUrl = nextUrl
          lastCode = nextCode
          publish({ status: 'pending', url: nextUrl, code: nextCode })
        }
      }
      child.stdout?.on('data', handleChunk)
      child.stderr?.on('data', handleChunk)
      child.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') finish('enoent')
        else finish(new Error('无法启动 Orca Codex 登录'))
      })
      child.on('close', (code) => {
        if (code === 0) finish('ok')
        else finish(new Error('Codex 登录未完成，请重试或在 Orca 账号设置中登录'))
      })
    })
    if (outcome === 'enoent') {
      lastNotFound = true
      continue
    }
    if (outcome === 'ok') return
    throw outcome
  }
  if (lastNotFound) throw new Error('找不到 Orca CLI')
}

export function parseAccounts(stdout: string): AccountState {
  const source = stdout.trim()
  if (source.startsWith('{')) {
    const envelope = JSON.parse(source)
    const result = envelope.result
    if (!envelope.ok || !Array.isArray(result?.accounts)) throw new Error('账号列表格式无效')
    const accounts = result.accounts.map((item: { id: string; email?: string; label?: string }) => {
      if (typeof item.id !== 'string' || !item.id) throw new Error('账号列表格式无效')
      const label = [item.label, item.email].find((value) => typeof value === 'string' && value) ?? item.id
      return { id: item.id, label, active: item.id === result.activeAccountId }
    })
    return { accounts, selectedAccountId: result.selectedAccountId ?? result.activeAccountId ?? null }
  }
  const lines = source.split(/\r?\n/)
  const header = /^Managed Antigravity accounts \((\d+)\):$/.exec(lines.shift() ?? '')
  if (!header) {
    if (/^No managed Antigravity accounts\.?$/i.test(source)) return { accounts: [], selectedAccountId: null }
    throw new Error('账号列表格式无效')
  }
  const accounts = lines.slice(0, Number(header[1])).map((line) => {
    const row = /^\s*(\S+)\s{2,}(.+?)( \(active\))?$/.exec(line)
    if (!row) throw new Error('账号列表格式无效')
    return { id: row[1], label: row[2], active: !!row[3] }
  })
  if (accounts.length !== Number(header[1])) throw new Error('账号列表格式无效')
  return { accounts, selectedAccountId: accounts.find((account) => account.active)?.id ?? null }
}

export function antigravity(run: CliRunner = runOrca) {
  const listArgs = ['account', 'list', '--agent', 'antigravity']
  async function list() {
    try {
      return parseAccounts(await run([...listArgs, '--json']))
    } catch (error) {
      const { message, stderr } = error as { message?: string; stderr?: string }
      if (/unknown|unrecognized|unsupported|unexpected|invalid/i.test(`${message} ${stderr}`)
        && /--json\b/.test(`${message} ${stderr}`)) {
        try {
          return parseAccounts(await run(listArgs))
        } catch {
          // CLI errors can contain local account details.
        }
      }
      throw new Error('无法读取 Antigravity 托管账号')
    }
  }
  return {
    list,
    async select(id: string) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)
        || !(await list()).accounts.some((account) => account.id === id)) throw new Error('托管账号不存在')
      try {
        await run(['account', 'select', '--agent', 'antigravity', '--account', id])
      } catch {
        throw new Error('无法切换 Antigravity 账号')
      }
      return list()
    },
  }
}
