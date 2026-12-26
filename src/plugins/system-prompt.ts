import type { Context } from '@deepseek-ai/cordis'
import type { AgentOptions } from '../agent/types.ts'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Service } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    systemPrompt: SystemPromptService
  }
}

interface Config {
  personaPrefix: string
}

export default class SystemPromptService extends Service {
  private projectName: string

  constructor(ctx: Context, private config: Config) {
    super(ctx, 'systemPrompt')

    const projectUrl = new URL('.', ctx.baseUrl)
    this.projectName = basename(fileURLToPath(projectUrl))
  }

  build({ getActiveFile }: Pick<AgentOptions, 'getActiveFile'>) {
    const environment = {
      project: this.projectName,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      activeFile: getActiveFile?.() ?? null,
    }

    return [
      this.config.personaPrefix.trim(),
      '以下是环境数据。activeFile 表示当前查看的文件路径，请勿据此推断文件内容。',
      JSON.stringify(environment),
    ].filter(Boolean).join('\n\n')
  }
}
