import type { DatabaseSync } from 'node:sqlite'
import type { ModelRef } from '../agent/model-catalog.ts'
import type { ResumeTurnContext, SessionOpening, SessionStore, StartTurnContext, TurnRecorder } from '../agent/store.ts'
import { modelRefSchema } from '../agent/model-catalog.ts'
import { TurnConflictError } from '../agent/store.ts'
import { loadResumeContext } from './sqlite-approvals.ts'
import { loadStartContext, readSessionState } from './sqlite-history.ts'
import { createSqliteTurnRecorder } from './sqlite-recorder.ts'

export function openSqliteSession(db: DatabaseSync, id: string): SessionOpening {
  const { profileId, assertCanOpen } = readSessionState(db, id)

  const updateActivity = db.prepare(`
    UPDATE sessions
    SET last_activity_at = :at
    WHERE id = :id AND profile_id = :profileId AND last_activity_at < :at
  `)

  async function recordActivity(at: string): Promise<void> {
    updateActivity.run({ id, profileId, at })
  }

  async function setModel(model: ModelRef): Promise<void> {
    const { provider, modelId } = modelRefSchema.parse(model)
    const result = db.prepare(`
      UPDATE sessions
      SET model_provider = :provider, model_id = :modelId
      WHERE id = :id
        AND profile_id = :profileId
        AND NOT EXISTS (
          SELECT 1 FROM turns WHERE session_id = :id AND reason IS NULL
        )
    `).run({ id, profileId, provider, modelId })

    if (result.changes === 1)
      return

    const row = db.prepare('SELECT profile_id FROM sessions WHERE id = ?').get(id)
    if (!row)
      throw new Error('会话不存在')
    if (row.profile_id !== profileId)
      throw new TurnConflictError('会话的 Profile 已变化，请重新打开会话后再试')

    throw new TurnConflictError('会话有未结束轮次，暂时不能切换模型')
  }

  const store: SessionStore = {
    id,
    profileId,
    recordActivity,
    setModel,
    loadStartContext: (): Promise<StartTurnContext> => loadStartContext(db, id, profileId),
    loadResumeContext: (ref): Promise<ResumeTurnContext> => loadResumeContext(db, id, profileId, ref),
    createTurnRecorder: (message, snapshot, lastTurnId): TurnRecorder =>
      createSqliteTurnRecorder(db, id, profileId, message, snapshot, lastTurnId),
  }

  return { store, assertCanOpen }
}
