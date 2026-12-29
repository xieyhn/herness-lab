import type { DatabaseSync } from 'node:sqlite'

type SyncResult<T> = T extends PromiseLike<unknown>
  ? never
  : T

function transaction<T>(
  db: DatabaseSync,
  begin: 'BEGIN' | 'BEGIN IMMEDIATE',
  work: () => SyncResult<T>,
): T {
  db.exec(begin)

  try {
    const result = work()

    db.exec('COMMIT')

    return result
  }
  catch (error) {
    if (db.isTransaction)
      db.exec('ROLLBACK')

    throw error
  }
}

export function writeTransaction<T>(
  db: DatabaseSync,
  write: () => SyncResult<T>,
) {
  return transaction<T>(db, 'BEGIN IMMEDIATE', write)
}

export function readTransaction<T>(
  db: DatabaseSync,
  read: () => SyncResult<T>,
) {
  return transaction<T>(db, 'BEGIN', read)
}
