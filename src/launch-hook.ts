import type { PluginHooks } from 'orca/worker'
import type { Platform } from './protocol.ts'

type Launch = PluginHooks['agent.launch.before']['event']
export type Workspace = { id: string; hostId?: string | null; path: string }
type Intercept = {
  port: number
  token: string
  codexCommandOverride: boolean
  officialDefault?: boolean
}

export function isLocalWorkspace(workspace: Workspace): boolean {
  return (workspace.hostId == null || workspace.hostId === 'local')
    && !/^[/\\]{2}wsl(?:\.localhost|\$)[/\\]/i.test(workspace.path)
}

export function launchPlatform(agent: string): Platform | undefined {
  if (agent === 'codex') return 'openai'
  if (agent === 'claude') return 'anthropic'
  if (agent === 'grok') return 'grok'
}

function codexCommand(command: string, baseUrl: string | null, officialDefault = false): string {
  // Rewrite Codex directly or after the known provider wrapper's argument separator.
  // Keep the original bytes, including quoting in executable paths, assignments and arguments.
  const word = /(?:'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|\\[^\n]|\$(?:\{[A-Za-z_][A-Za-z_0-9]*\}|[A-Za-z_][A-Za-z_0-9]*)|[^\s'"\\;&|<>()[\]`$])+/gy
  let allowEnv = true
  let wrapper: 'options' | 'executable' | undefined
  let index = 0
  while (index < command.length) {
    while (command[index] === ' ' || command[index] === '\t') index++
    word.lastIndex = index
    const match = word.exec(command)
    if (!match?.[0]) return command
    index = word.lastIndex
    if (!wrapper && allowEnv && /^(?:\/usr\/bin\/)?env$/.test(match[0])) {
      allowEnv = false
      continue
    }
    if (!wrapper && /^[A-Za-z_][A-Za-z_0-9]*=/.test(match[0])) continue

    const executable = match[0].replace(/['"]/g, '').replace(/\\(.)/g, '$1')
    if (wrapper === 'options') {
      if (executable === '--') wrapper = 'executable'
      continue
    }
    if (!wrapper && /^(?:.*\/)?orca-provider-exec$/.test(executable)) {
      wrapper = 'options'
      continue
    }
    if (!/^(?:.*\/)?codex$/.test(executable)) return command
    if (command[index] && !/[ \t\r\n;&|<>]/.test(command[index])) return command

    // The shell expands the launch environment. Its terminal command text contains no token.
    const overrides = baseUrl === null ? [
      `-c 'model_provider="openai"'`,
      `-c 'openai_base_url="https://chatgpt.com/backend-api/codex"'`,
    ] : officialDefault ? [
      // Official-default aggregation: keep native built-in openai provider so Codex uses its own OAuth & refresh.
      `-c 'model_provider="openai"'`,
      `-c 'openai_base_url="${baseUrl}"'`,
    ] : [
      `-c 'openai_base_url="${baseUrl}"'`,
      // The Codex app server can use stored login credentials for the built-in provider.
      // Select the custom provider so the loopback endpoint always receives its own token.
      `-c 'model_provider="custom"'`,
      `-c 'model_providers.custom.name="Orca Channel Switcher"'`,
      `-c 'model_providers.custom.base_url="${baseUrl}"'`,
      `-c 'model_providers.custom.env_key="OPENAI_API_KEY"'`,
      '-c "model_providers.custom.experimental_bearer_token=\\"$OPENAI_API_KEY\\""',
    ]
    return command.slice(0, index) + ' ' + overrides.join(' ') + command.slice(index)
  }
  return command
}

export function directLaunch(event: Launch, override: boolean): Launch {
  if (event.agent !== 'codex' || !override || process.platform === 'win32') return event
  return { ...event, command: codexCommand(event.command, null) }
}

export function interceptLaunch(event: Launch, platform: Platform, config: Intercept): Launch {
  const { port, token } = config
  const workspace = event.workspaceId && encodeURIComponent(event.workspaceId).replaceAll("'", '%27')
  const base = `http://127.0.0.1:${port}/${platform}${workspace ? '/ws/' + workspace : ''}`
  if (platform === 'anthropic') {
    return {
      ...event,
      env: {
        ...event.env,
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_AUTH_TOKEN: token,
        ANTHROPIC_API_KEY: token,
      },
    }
  }
  const baseUrl = `${base}/v1`
  if (platform === 'grok') {
    return {
      ...event,
      env: {
        ...event.env,
        XAI_BASE_URL: baseUrl, GROK_BASE_URL: baseUrl, OPENAI_BASE_URL: baseUrl,
        XAI_API_KEY: token, GROK_API_KEY: token, OPENAI_API_KEY: token,
      },
    }
  }
  const command = config.codexCommandOverride && process.platform !== 'win32'
    ? codexCommand(event.command, baseUrl, !!config.officialDefault)
    : event.command
  if (config.officialDefault) {
    return {
      ...event,
      command,
      env: {
        ...event.env,
        OPENAI_BASE_URL: baseUrl,
      },
    }
  }
  return {
    ...event,
    command,
    env: {
      ...event.env,
      OPENAI_BASE_URL: baseUrl,
      OPENAI_API_KEY: token,
      CODEX_API_KEY: token,
    },
  }
}
