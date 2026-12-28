import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '../agent/types.ts'
import type { ModelSelection } from '../session/types.ts'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Service } from '@deepseek-ai/cordis'
import { normalizeTitle, setupSessionTitle } from '../agent/session-title.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionController: SessionController
  }
}

export default class SessionController extends Service {
  static inject = ['agents', 'sessionData']

  private pendingResumes = new Map<string, Promise<Agent>>()

  constructor(ctx: Context, private defaultModel: ModelSelection) {
    super(ctx, 'sessionController')
  }

  list() {
    const items = this.ctx.sessionData.list().map((entry) => {
      const agent = this.ctx.agents.get(entry.id)

      return {
        ...entry,
        updatedAt: Math.max(entry.createdAt, entry.lastPromptAt ?? 0),
        agentAvailable: agent !== undefined,
        running: agent?.status === 'running',
      }
    })

    return items.sort((a, b) =>
      b.updatedAt - a.updatedAt
      || b.createdAt - a.createdAt
      || a.id.localeCompare(b.id),
    )
  }

  rename(agent: Agent, value: string) {
    const title = normalizeTitle(value)

    if (!title)
      return

    agent.session.append({
      type: 'session/title',
      data: {
        source: 'user',
        title,
      },
    })

    return title
  }

  async create() {
    const cwd = fileURLToPath(new URL('.', this.ctx.baseUrl))

    const { agent } = await this.ctx.agents.create({
      sessionId: randomUUID(),
      meta: { cwd },
      agentOptions: this.defaultModel,
      setup: setupSessionTitle,
    })

    return agent
  }

  async resolveAgent(sessionId: string): Promise<Agent> {
    const pending = this.pendingResumes.get(sessionId)

    if (pending)
      return pending

    const active = this.ctx.agents.get(sessionId)

    if (active)
      return active

    const resume = this.ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: this.defaultModel,
      setup: setupSessionTitle,
    }).then(handle => handle.agent)

    this.pendingResumes.set(sessionId, resume)

    try {
      return await resume
    }
    finally {
      this.pendingResumes.delete(sessionId)
    }
  }
}
