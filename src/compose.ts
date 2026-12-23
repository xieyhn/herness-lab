import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { readFileSync } from 'node:fs'
import { applyEntryPatches, parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'

export function readPatches(patchPath: string): PatchOptions[] {
  const patches = parseEntryYaml(readFileSync(patchPath, 'utf-8'))

  if (!Array.isArray(patches)) {
    throw new TypeError(`Invalid patch file: ${patchPath}`)
  }

  for (let i = 0; i < patches.length; i++) {
    if (!patches[i] || typeof patches[i] !== 'object') {
      throw new TypeError(`Invalid patch file: ${patchPath}, patch at index ${i} is not an object`)
    }

    if (Array.isArray(patches[i]))
      throw new TypeError(`Invalid patch file: ${patchPath}, patch at index ${i} is an array`)
  }

  return patches
}

export function composeEntries(layers: PatchOptions[][]): EntryOptions[] {
  const patchResult = applyEntryPatches([], structuredClone(layers.flat()))
  return patchResult.data
}
