import type { Context } from '@deepseek-ai/cordis'
import type { Agent, CreateAgentOptions } from '../agent/types.ts'
import type { ModelSelection } from '../session/types.ts'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Service } from '@deepseek-ai/cordis'
import { normalizeTitle, setupSessionTitle } from '../agent/session-title.ts'
import { buildForkSeed } from '../session/fork.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionController: SessionController
  }
}

export default class SessionController extends Service {
  static inject = ['agents', 'sessionData', 'llm']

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

  getModelOptions(agent: Agent) {
    const current = agent.model.requireCurrent()

    return {
      current,
      models: this.ctx.llm.listModels(current.provider),
    }
  }

  selectModel(agent: Agent, model: string) {
    const { current, models } = this.getModelOptions(agent)

    if (!models.includes(model))
      return

    const selected = { ...current, model }

    agent.model.select(selected)

    return selected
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

  private async startNewSession(
    options: Pick<CreateAgentOptions, 'meta' | 'seed'>,
  ) {
    const { agent } = await this.ctx.agents.create({
      ...options,
      sessionId: randomUUID(),
      agentOptions: this.defaultModel,
      setup: setupSessionTitle,
    })

    return agent
  }

  create() {
    const cwd = fileURLToPath(new URL('.', this.ctx.baseUrl))

    return this.startNewSession({
      meta: { cwd },
    })
  }

  async fork(source: Agent, turn?: number) {
    const events = await source.session.readEvents()

    const presetId = source.ctx.agentPresets.options(source).current

    const seed = buildForkSeed(events, presetId, turn)

    if (!seed)
      return

    const { cwd } = source.session.header

    return this.startNewSession({
      meta: cwd === undefined
        ? {}
        : { cwd },
      seed,
    })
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
