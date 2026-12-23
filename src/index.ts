import type { AgentLoop } from './plugins/agent-loop.ts'
import { boot } from './boot.ts'
import { readPatches } from './compose.ts'
import { loadProfile } from './profile.ts'

async function main() {
  const profile = loadProfile('web')

  const patches = profile.layers.flatMap(layer => readPatches(layer.patchPath))

  const ctx = await boot(patches)

  try {
    const loop: AgentLoop | undefined = ctx.get('agentLoop')

    if (loop)
      console.log(loop.getPrompt())
  }
  finally {
    await ctx.fiber.dispose()
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
