import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { readFileSync } from 'node:fs'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'

export function readPatches(patchPath: string): PatchOptions[] {
  const patches = parseEntryYaml(readFileSync(patchPath, 'utf-8'))

  if (!Array.isArray(patches))
    throw new TypeError(`配置补丁 ${patchPath} 必须是列表`)

  for (const [index, patch] of patches.entries()) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch))
      throw new TypeError(`配置补丁 ${patchPath} 的第 ${index + 1} 项必须是对象`)
  }

  return patches
}
