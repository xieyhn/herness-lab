import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { openWorkspace } from '../src/workspace/workspace.ts'

// 不访问文件的测试共用本测试套件的空目录。文件操作测试自行创建独立工作区。
const directory = mkdtempDisposableSync(join(tmpdir(), 'harness-empty-'))
afterAll(() => directory.remove())

export const emptyWorkspace = openWorkspace(directory.path)
