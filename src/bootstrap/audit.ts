import type { Context, FiberState } from '@deepseek-ai/cordis'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'

const fiberStateNames = {
  0: 'PENDING',
  1: 'LOADING',
  2: 'ACTIVE',
  3: 'FAILED',
  4: 'DISPOSED',
  5: 'UNLOADING',
} as const satisfies Record<FiberState, string>

const requiredStartupIds = new Set([
  'agent-loop',
  'session-controller',
])

type FiberStateName = (typeof fiberStateNames)[FiberState]
type EntryState = FiberStateName | 'DISABLED' | 'NO_FIBER'

export interface EntryInspection {
  path: string
  id: string
  name: string
  state: EntryState
  missing: string[]
}

function inspectEntry(entry: Entry): EntryInspection {
  const { id, name } = entry.options
  const meta = { id, name, path: entry.id }

  if (entry.disabled)
    return { ...meta, state: 'DISABLED', missing: [] }

  const { fiber } = entry

  if (!fiber)
    return { ...meta, state: 'NO_FIBER', missing: [] }

  const state = fiberStateNames[fiber.state]

  const missing = state === 'PENDING'
    ? Object.keys(fiber.inject).filter((service) => {
        return fiber.ctx.get(service) === undefined
      })
    : []

  return { ...meta, state, missing }
}

export function inspectEntries(ctx: Context): EntryInspection[] {
  return Array.from(ctx.loader.entries(), inspectEntry)
}

function describeEntry(entry: EntryInspection): string {
  const detail = entry.missing.length
    ? `，缺少服务 ${entry.missing.join('，')}`
    : ''

  return `${entry.path} (${entry.name}) ${entry.state}${detail}`
}

export function auditStartupEntries(
  entries: EntryInspection[],
  rootEntryPath: string,
  warn: (message: string) => void = console.warn,
) {
  const root = entries.find(entry => entry.path === rootEntryPath)

  if (!root)
    throw new Error(`启动失败，找不到根配置条目 ${rootEntryPath}`)

  const inactive = entries.filter((entry) => {
    return entry.state !== 'ACTIVE' && (entry === root || entry.state !== 'DISABLED')
  })

  if (!inactive.length)
    return

  const details = inactive.map(describeEntry).join('\n')

  if (inactive.some(entry => entry === root || requiredStartupIds.has(entry.id)))
    throw new Error(`启动失败，必要插件未激活\n${details}`)

  warn(`以下可选插件未激活\n${details}`)
}
