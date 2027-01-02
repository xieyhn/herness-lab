import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export interface ShellOptions {
  env: NodeJS.ProcessEnv
  timeoutMs?: number
  maxOutputBytes?: number
  terminationGraceMs?: number
}

export interface ShellConfig extends Required<ShellOptions> {
  executable: string
}

export interface ShellCommand extends ShellConfig {
  cwd: string
  command: string
}

function shellExecutable(env: NodeJS.ProcessEnv): string {
  if (process.platform !== 'win32')
    return '/bin/sh'

  const path = env.PATH ?? env.Path ?? ''
  for (const directory of path.split(';')) {
    if (!isAbsolute(directory))
      continue

    const pwsh = join(directory, 'pwsh.exe')
    if (existsSync(pwsh))
      return pwsh
  }

  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export function resolveShellConfig(options: ShellOptions): ShellConfig {
  const {
    env,
    timeoutMs = 120_000,
    maxOutputBytes = 32_768,
    terminationGraceMs = 2_000,
  } = options

  for (const [name, value] of Object.entries({ timeoutMs, maxOutputBytes, terminationGraceMs })) {
    if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647)
      throw new RangeError(`${name} 必须是 1 到 2147483647 之间的整数`)
  }

  // 固定环境的副本和键顺序，重启后用同一配置复核原调用。
  const environment = Object.fromEntries(Object.keys(env).sort().map(key => [key, env[key]]))
  return {
    executable: shellExecutable(environment),
    env: environment,
    timeoutMs,
    maxOutputBytes,
    terminationGraceMs,
  }
}
