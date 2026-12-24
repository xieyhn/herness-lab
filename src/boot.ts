import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { Context } from '@deepseek-ai/cordis'
import { Include } from '@deepseek-ai/cordis-plugin-include'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { auditStartupEntries, inspectEntries } from './audit.ts'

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
    ctx.baseUrl = new URL('../', import.meta.url).href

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
