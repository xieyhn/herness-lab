import type { JSONValue } from 'ai'
import type { ToolContext, ToolOutput } from '../agent/tool-catalog.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import z from 'zod'
import { defineTool } from '../agent/tool-catalog.ts'

const stringMap = z.record(z.string(), z.string()).default({})

const dependencySections = z.object({
  dependencies: stringMap,
  devDependencies: stringMap,
})

const scriptSection = z.object({
  scripts: stringMap,
})

const managerSection = z.object({
  packageManager: z.string().optional(),
})

export interface Project {
  cwd: string
}

async function queryPackage(
  { resource, signal }: ToolContext<Project>,
  select: (manifest: unknown) => JSONValue,
): Promise<ToolOutput> {
  try {
    const source = await readFile(join(resource.cwd, 'package.json'), { encoding: 'utf-8', signal })

    const manifest: unknown = JSON.parse(source)

    const value = select(manifest)

    return { type: 'json', value }
  }
  catch {
    if (signal.aborted)
      return { type: 'error-text', value: '已停止读取项目配置' }

    return {
      type: 'error-json',
      value: {
        code: 'package-query-failed',
        message: '无法读取或解析项目配置',
      },
    }
  }
}

export const packageTools = {
  read_dependencies: defineTool({
    executionMode: 'parallel',
    description: '读取指定分组的依赖及版本声明。',
    inputSchema: z.strictObject({
      section: dependencySections.keyof(),
    }),
    execute: ({ section }, context: ToolContext<Project>) => queryPackage(context, manifest => ({
      section,
      packages: dependencySections.parse(manifest)[section],
    })),
  }),

  check_package_script: defineTool({
    executionMode: 'parallel',
    description: '检查脚本是否存在，不执行脚本。',
    inputSchema: z.strictObject({
      name: z.string().trim().min(1),
    }),
    execute: ({ name }, context: ToolContext<Project>) => queryPackage(context, manifest => ({
      name,
      exists: Object.hasOwn(scriptSection.parse(manifest).scripts, name),
    })),
  }),

  read_package_manager: defineTool({
    executionMode: 'parallel',
    description: '读取 package.json 中声明的包管理器和版本。',
    inputSchema: z.strictObject({}),
    execute: (_, context: ToolContext<Project>) => queryPackage(context, manifest => ({
      packageManager: managerSection.parse(manifest).packageManager ?? null,
    })),
  }),
}
