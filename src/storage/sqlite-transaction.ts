import type { DatabaseSync } from 'node:sqlite'

type SyncResult<T> = T extends PromiseLike<unknown>
  ? never
  : T

export function writeTransaction<T>(
  db: DatabaseSync,
  write: () => SyncResult<T>,
): T {
  db.exec(`BEGIN IMMEDIATE`)

  try {
    const result = write()

    db.exec('COMMIT')

    return result
  }
  catch (error) {
    if (db.isTransaction)
      db.exec('ROLLBACK')

    throw error
  }
}
