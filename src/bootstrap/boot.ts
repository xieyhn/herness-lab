import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { Context } from '@deepseek-ai/cordis'
import { Include } from '@deepseek-ai/cordis-plugin-include'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { auditStartupEntries, inspectEntries } from './audit.ts'
import { readPatches } from './patches.ts'
import { loadProfile, projectRootUrl } from './profile.ts'

async function mountRootInclude(ctx: Context, patches: PatchOptions[]): Promise<string> {
  ctx.loader.builtins.include = Include

  const rootInclude: EntryOptions = {
    id: 'include',
    name: 'cordis:include',
    config: {
      path: './cordis.yml',
      patches,
    },
  }

  return ctx.loader.create(rootInclude)
}

export async function boot(patches: PatchOptions[]): Promise<Context> {
  const ctx = new Context()

  try {
    ctx.baseUrl = projectRootUrl

    await ctx.plugin(Loader)

    const rootEntryPath = await mountRootInclude(ctx, patches)

    await ctx.loader.await()

    auditStartupEntries(inspectEntries(ctx), rootEntryPath)

    return ctx
  }
  catch (error) {
    await ctx.fiber.dispose()

    throw error
  }
}

export async function bootProfile(name: string): Promise<Context> {
  const { layers } = loadProfile(name)
  return boot(layers.flatMap(layer => readPatches(layer.patchPath)))
}
