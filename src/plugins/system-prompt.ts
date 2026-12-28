import type { Context } from '@deepseek-ai/cordis'
import type { AgentPreset } from '../agent/preset.ts'
import type { AgentOptions } from '../agent/types.ts'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Service } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    systemPrompt: SystemPromptService
  }
}

export default class SystemPromptService extends Service {
  private projectName: string

  constructor(ctx: Context) {
    super(ctx, 'systemPrompt')

    const projectUrl = new URL('.', ctx.baseUrl)
    this.projectName = basename(fileURLToPath(projectUrl))
  }

  build(
    preset: AgentPreset,
    { getActiveFile }: Pick<AgentOptions, 'getActiveFile'>,
  ) {
    if (!preset.includeEnvironment)
      return preset.persona

    const environment = {
      project: this.projectName,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      activeFile: getActiveFile?.() ?? null,
    }

    return [
      preset.persona,
      '以下是环境数据。activeFile 表示当前查看的文件路径，请勿据此推断文件内容。',
      JSON.stringify(environment),
    ].join('\n\n')
  }
}
