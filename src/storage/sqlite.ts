import type { DatabaseSync } from 'node:sqlite'
import type {
  SessionCatalog,
  SessionSelection,
  SessionStore,
} from '../agent/store.ts'
import { createSqliteSessionDirectory, readReadySelection } from './sqlite-directory.ts'
import { loadTurnContext, readSqliteTurns } from './sqlite-history.ts'
import { createSqliteTurnRecorder } from './sqlite-recorder.ts'

export function createSqliteSessionCatalog(
  db: DatabaseSync,
  defaultSelection: SessionSelection,
): SessionCatalog {
  const directory = createSqliteSessionDirectory(db, defaultSelection)

  async function open(id: string): Promise<SessionStore> {
    readReadySelection(db, id)

    return {
      id,

      loadTurnContext: () => loadTurnContext(db, id),

      getTurns: () => readSqliteTurns(db, id),

      prepareTurn: (message, snapshot, lastTurnId) =>
        createSqliteTurnRecorder(db, id, message, snapshot, lastTurnId),
    }
  }

  return { ...directory, open }
}
