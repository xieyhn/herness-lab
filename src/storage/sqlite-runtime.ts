import type { RuntimeOwnership } from '../agent/store.ts'
import { DatabaseSync } from 'node:sqlite'
import { RuntimeInUseError } from '../agent/store.ts'

const memoryOwners = new WeakSet<DatabaseSync>()
const SQLITE_BUSY = 5

function acquireMemoryRuntime(db: DatabaseSync): RuntimeOwnership {
  if (memoryOwners.has(db))
    throw new RuntimeInUseError()

  memoryOwners.add(db)
  let released = false

  return {
    release() {
      if (!released) {
        memoryOwners.delete(db)
        released = true
      }
    },
  }
}

export function acquireSqliteRuntime(db: DatabaseSync): RuntimeOwnership {
  const filename = db.location()
  if (filename === null)
    return acquireMemoryRuntime(db)

  // 独立连接持有写锁，主库仍可逐次提交。文件本身在释放后保留，避免其他进程锁定不同的文件。
  const lock = new DatabaseSync(`${filename}.runtime.sqlite`, { timeout: 0 })
  try {
    lock.exec('BEGIN IMMEDIATE')
  }
  catch (error) {
    lock.close()
    if (error instanceof Error && 'errcode' in error && error.errcode === SQLITE_BUSY)
      throw new RuntimeInUseError()

    throw error
  }

  return {
    release() {
      if (lock.isOpen)
        lock.close()
    },
  }
}
