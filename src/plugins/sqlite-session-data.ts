import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createSessionDataService } from '../session/data.ts'
import { createSqliteStorage } from '../session/sqlite.ts'

export function apply(ctx: Context) {
  const directory = new URL('.harness-lab/', ctx.baseUrl)

  mkdirSync(directory, { recursive: true })

  const db = new DatabaseSync(
    new URL('sessions.sqlite', directory),
  )

  ctx.effect(() => () => db.close(), 'sessionData.closeDatabase()')

  const storage = createSqliteStorage(db)

  ctx.provide('sessionData', createSessionDataService(storage))
}
