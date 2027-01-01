import type { DatabaseSync } from 'node:sqlite'
import type { ModelRef } from '../agent/model-catalog.ts'
import type { RuntimeOwnership, SessionCatalog, SessionOpening } from '../agent/store.ts'
import type { ActiveRuntime } from './sqlite-state.ts'
import { randomUUID } from 'node:crypto'
import { modelRefSchema } from '../agent/model-catalog.ts'
import { profileIdSchema, TurnConflictError } from '../agent/store.ts'
import { decideApproval } from './sqlite-approvals.ts'
import { readSqliteTurns } from './sqlite-history.ts'
import { cancelTurn, repairTurns } from './sqlite-repair.ts'
import { acquireSqliteRuntime } from './sqlite-runtime.ts'
import { assertSqliteSchemaSupported, initializeSqliteSchema } from './sqlite-schema.ts'
import { openSqliteSession } from './sqlite-session.ts'
import { getSqliteSessionState, listSqliteSessions } from './sqlite-state.ts'
import { writeTransaction } from './sqlite-transaction.ts'

export function createSqliteSessionCatalog(db: DatabaseSync): SessionCatalog {
  let runtime: ActiveRuntime | undefined

  function acquireRuntime(runningTurn: ActiveRuntime['runningTurn']): RuntimeOwnership {
    // 先取得执行权再读取主库结构，避免并发冷启动与建表争用主库。
    const lock = acquireSqliteRuntime(db)
    try {
      assertSqliteSchemaSupported(db)
      initializeSqliteSchema(db)
      const owner = {
        runningTurn,
        repairFailures: repairTurns(db),
      }
      runtime = owner

      return {
        release() {
          if (runtime === owner) {
            runtime = undefined
            lock.release()
          }
        },
      }
    }
    catch (error) {
      lock.release()
      throw error
    }
  }

  function assertRepaired(owner: ActiveRuntime, sessionId: string): void {
    const failedTurn = owner.repairFailures.get(sessionId)
    if (failedTurn === undefined)
      return

    const pending = db.prepare(`
      SELECT 1 FROM turns WHERE session_id = ? AND id = ? AND reason IS NULL
    `).get(sessionId, failedTurn)
    if (pending)
      throw new TurnConflictError('该会话上次修复失败，暂时无法执行')

    owner.repairFailures.delete(sessionId)
  }

  function requireRuntime(sessionId?: string): ActiveRuntime {
    if (!runtime)
      throw new Error('当前会话目录未取得执行权')
    if (sessionId !== undefined)
      assertRepaired(runtime, sessionId)

    return runtime
  }

  // 只读访问不触发建表、修复或执行权申请。
  function hasSessionsTable(): boolean {
    if (runtime)
      return true

    assertSqliteSchemaSupported(db)
    return !!db.prepare(`
      SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'
    `).get()
  }

  async function create(model: ModelRef, profileId: string): Promise<string> {
    requireRuntime()
    const { provider, modelId } = modelRefSchema.parse(model)
    const id = randomUUID()

    db.prepare(`
      INSERT INTO sessions(id, profile_id, model_provider, model_id)
      VALUES (?, ?, ?, ?)
    `).run(id, profileIdSchema.parse(profileId), provider, modelId)

    return id
  }

  async function fork(sourceId: string, turnId: number): Promise<string> {
    requireRuntime()
    const id = randomUUID()

    return writeTransaction(db, () => {
      const result = db.prepare(`
        INSERT INTO sessions(id, profile_id, model_provider, model_id)
        SELECT ?, s.profile_id, t.model_provider, t.model_id
        FROM session_turns t
        JOIN sessions s ON s.id = t.visible_session_id
        WHERE t.visible_session_id = ?
          AND t.id = ?
          AND t.reason IS NOT NULL
      `).run(id, sourceId, turnId)

      if (result.changes !== 1)
        throw new Error('分支点必须是来源会话中已结束的轮次')

      db.prepare(`
        INSERT INTO inherited_turns (session_id, turn_id)
        SELECT ?, id
        FROM session_turns
        WHERE visible_session_id = ?
          AND turn_no <= (SELECT turn_no FROM turns WHERE id = ?)
          AND reason IS NOT NULL
      `).run(id, sourceId, turnId)

      return id
    })
  }

  async function rename(id: string, title: string): Promise<void> {
    requireRuntime()
    const result = db.prepare('UPDATE sessions SET manual_title = ? WHERE id = ?').run(title, id)
    if (result.changes !== 1)
      throw new Error('会话不存在')
  }

  async function open(id: string): Promise<SessionOpening> {
    const owner = requireRuntime(id)

    function assertOwner(): void {
      if (runtime !== owner)
        throw new TurnConflictError('会话执行权已失效')

      assertRepaired(owner, id)
    }

    return openSqliteSession(db, id, assertOwner, turnId => owner.repairFailures.set(id, turnId))
  }

  return {
    acquireRuntime,
    create,
    fork,
    rename,
    open,

    async list() {
      return hasSessionsTable()
        ? listSqliteSessions(db, runtime)
        : []
    },

    async getSessionState(id) {
      if (!hasSessionsTable())
        throw new Error('会话不存在')

      return getSqliteSessionState(db, id, runtime)
    },

    async getTurns(id) {
      if (!hasSessionsTable())
        throw new Error('会话不存在')

      return readSqliteTurns(db, id)
    },

    async decideApproval(ref, reply) {
      requireRuntime(ref.sessionId)
      return decideApproval(db, ref, reply)
    },

    async cancelTurn(ref) {
      requireRuntime(ref.sessionId)
      return cancelTurn(db, ref)
    },
  }
}
