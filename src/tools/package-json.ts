import type { StaticToolCall, ToolResultPart } from 'ai'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import z from 'zod'

const stringMap = z.record(z.string(), z.string()).default({})

const dependencySections = z.object({
  dependencies: stringMap,
  devDependencies: stringMap,
})

const scriptSection = z.object({
  scripts: stringMap,
})

export const packageTools = {
  read_dependencies: {
    description: '读取当前项目 package.json 中指定分组的依赖及版本声明。',
    inputSchema: z.strictObject({
      section: dependencySections.keyof(),
    }),
  },

  check_package_script: {
    description: '检查 package.json 是否声明了指定名称的脚本，不执行脚本。',
    inputSchema: z.strictObject({
      name: z.string().trim().min(1),
    }),
  },
}

type PackageToolCall = StaticToolCall<typeof packageTools>

function queryPackage(manifest: unknown, call: PackageToolCall) {
  switch (call.toolName) {
    case 'read_dependencies': {
      const { section } = call.input
      const packages = dependencySections.parse(manifest)[section]

      return { section, packages }
    }

    case 'check_package_script': {
      const { name } = call.input
      const { scripts } = scriptSection.parse(manifest)
      const exists = Object.hasOwn(scripts, name)

      return { name, exists }
    }
  }
}

export async function executePackageTool(cwd: string, call: PackageToolCall): Promise<ToolResultPart['output']> {
  try {
    const source = await readFile(join(cwd, 'package.json'), 'utf-8')
    const manifest: unknown = JSON.parse(source)

    return {
      type: 'json',
      value: queryPackage(manifest, call),
    }
  }
  catch {
    return {
      type: 'error-json',
      value: {
        code: 'package-query-failed',
        message: `无法读取 package.json 或解析所需字段。`,
      },
    }
  }
}
