import type { Context } from '@deepseek-ai/cordis'
import type { SessionRecord } from '../session/data.ts'
import { createSessionDataService } from '../session/data.ts'

export function apply(ctx: Context) {
  const records = new Map<string, SessionRecord>()

  const service = createSessionDataService({
    create(header) {
      if (records.has(header.id))
        throw new Error(`会话 ${header.id} 已存在`)

      records.set(header.id, { header, events: [] })
    },

    load: id => records.get(id),

    append(id, batch) {
      const record = records.get(id)

      if (!record)
        throw new Error(`会话 ${id} 不存在`)

      record.events.push(...batch)
    },
  })

  ctx.provide('sessionData', service)
}
