import type { ToolDefinition } from './types.ts'
import { readFile } from 'node:fs/promises'
import z from 'zod'

const dependencyMap = z.record(z.string(), z.string()).default({})

const dependencySections = z.object({
  dependencies: dependencyMap,
  devDependencies: dependencyMap,
})

const inputSchema = z.strictObject({
  section: dependencySections
    .keyof()
    .describe(`dependencies 为运行依赖，devDependencies 为开发依赖`),
})

export function createReadDependenciesTool(packageUrl: URL): ToolDefinition {
  return {
    parallelSafe: true,
    schema: {
      name: 'read_package_dependencies',
      description: '读取当前项目 package.json 中指定分组的依赖名称和版本声明。',
      parameters: z.toJSONSchema(inputSchema, { io: 'input' }),
    },

    async execute(input: unknown) {
      const { section } = inputSchema.parse(input)

      const source = await readFile(packageUrl, 'utf-8')
      const manifest = dependencySections.parse(JSON.parse(source))

      return {
        section,
        packages: manifest[section],
      }
    },
  }
}
