import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AccountState } from './protocol.ts'

export type CliRunner = (args: string[]) => Promise<string>
const runFile = promisify(execFile)
const deadlineMs = 8000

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

export function parseManagedAuth(stdout: string): { openai: boolean; anthropic: boolean } {
  const source = stdout.trim()
  if (!source.startsWith('{')) return { openai: false, anthropic: false }
  const envelope = JSON.parse(source) as {
    ok?: unknown
    result?: {
      codex?: { accounts?: unknown[] }
      claude?: { accounts?: unknown[]; systemDefaultEmail?: unknown; systemDefaultOrganizationUuid?: unknown }
    }
  }
  if (!envelope.ok || !envelope.result) return { openai: false, anthropic: false }
  const codex = envelope.result.codex
  const claude = envelope.result.claude
  const openai = Array.isArray(codex?.accounts) && codex.accounts.length > 0
  const anthropic = (Array.isArray(claude?.accounts) && claude.accounts.length > 0)
    || (typeof claude?.systemDefaultEmail === 'string' && claude.systemDefaultEmail.trim().length > 0)
    || (typeof claude?.systemDefaultOrganizationUuid === 'string' && claude.systemDefaultOrganizationUuid.trim().length > 0)
  return { openai, anthropic }
}

export async function inspectManagedAuth(run: CliRunner = runOrca): Promise<{ openai: boolean; anthropic: boolean }> {
  try {
    return parseManagedAuth(await run(['account', 'list', '--json']))
  } catch {
    return { openai: false, anthropic: false }
  }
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
