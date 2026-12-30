import type { DatabaseSync } from 'node:sqlite'
import type { ModelRef } from '../agent/model-catalog.ts'
import type { SessionStore } from '../agent/store.ts'
import { modelRefSchema } from '../agent/model-catalog.ts'
import { TurnConflictError } from '../agent/store.ts'
import { loadTurnContext, readReadySessionConfig } from './sqlite-history.ts'
import { createSqliteTurnRecorder } from './sqlite-recorder.ts'

export function openSqliteSession(db: DatabaseSync, id: string): SessionStore {
  readReadySessionConfig(db, id)

  const updateActivity = db.prepare(`
    UPDATE sessions
    SET last_activity_at = :at
    WHERE id = :id AND last_activity_at < :at
  `)

  async function recordActivity(at: string) {
    updateActivity.run({ id, at })
  }

  async function setModel(model: ModelRef) {
    const { provider, modelId } = modelRefSchema.parse(model)
    const result = db.prepare(`
      UPDATE sessions
      SET model_provider = :provider, model_id = :modelId
      WHERE id = :id
        AND NOT EXISTS (
          SELECT 1 FROM turns WHERE session_id = :id AND reason IS NULL
        )
    `).run({ id, provider, modelId })

    if (result.changes === 1)
      return

    if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id))
      throw new Error('会话不存在')

    throw new TurnConflictError('会话有未结束轮次，暂时不能切换模型')
  }

  return {
    id,
    recordActivity,
    setModel,
    loadTurnContext: () => loadTurnContext(db, id),
    prepareTurn: (message, snapshot, lastTurnId) =>
      createSqliteTurnRecorder(db, id, message, snapshot, lastTurnId),
  }
}
