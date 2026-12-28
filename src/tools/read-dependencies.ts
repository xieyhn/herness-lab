import type { ToolResultPart } from 'ai'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import z from 'zod'

const dependencies = z.record(z.string(), z.string()).default({})

const manifest = z.object({
  dependencies,
  devDependencies: dependencies,
})

export const readDependenciesTool = {
  description: '读取当前项目 package.json 中指定分组的依赖及版本声明。',
  inputSchema: z.strictObject({
    section: manifest.keyof(),
  }),
}

export async function readDependencies(
  cwd: string,
  { section }: z.infer<typeof readDependenciesTool.inputSchema>,
): Promise<ToolResultPart['output']> {
  try {
    const source = await readFile(join(cwd, 'package.json'), 'utf8')
    const packages = manifest.parse(JSON.parse(source))[section]

    return {
      type: 'json',
      value: { section, packages },
    }
  }
  catch {
    return {
      type: 'error-text',
      value: '无法读取或解析项目的 package.json。',
    }
  }
}
