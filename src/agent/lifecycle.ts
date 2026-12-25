import type { Context } from '@deepseek-ai/cordis'
import type { SessionData } from '../session/types.ts'
import type { AgentRuntime } from './runtime.ts'
import type { Agent, AgentStartSource } from './types.ts'

/** 从获取会话写入权开始，启动失败与正常关闭共用同一条释放路径。 */
export class AgentLifecycle {
  private runtime?: AgentRuntime
  private detachSession?: () => void
  private detachAgent?: () => void
  private unbindOwner?: () => Promise<void>
  private closing?: Promise<void>

  constructor(
    private readonly loopCtx: Context,
    private readonly data: SessionData,
    private readonly active: Set<AgentLifecycle>,
  ) {}

  bind(ownerCtx: Context, agent: AgentRuntime) {
    this.runtime = agent
    const { sessionId, scope } = agent
    const close = () => this.closeOnce()

    // Cordis 逆序释放同一 effect 的资源。先等运行时停止，再回收 Scope 的 Fiber。
    this.unbindOwner = ownerCtx.effect(
      () => this.loopCtx.effect(function* () {
        yield scope.rawDispose
        yield close
      }, `agentLoop.scope(${sessionId})`),
      `agentLoop.lifecycle(${sessionId})`,
    )

    this.active.add(this)
  }

  publishSession({ ctx, session }: Agent) {
    this.detachSession = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
  }

  publishAgent(agent: Agent, source: AgentStartSource, signal: AbortSignal) {
    const { agents } = this.loopCtx
    this.detachAgent = agents.enter(agent)
    return agents.announce(agent, source, signal)
  }

  private async closeResources() {
    try {
      await this.runtime?.shutdown()
    }
    finally {
      try {
        await this.data.close()
      }
      finally {
        this.detachAgent?.()
        this.detachSession?.()
        this.active.delete(this)
      }
    }
  }

  private closeOnce() {
    if (this.closing)
      return this.closing

    // shutdown 触发的 abort 回调可能同步再次调用 dispose。
    const done = Promise.withResolvers<void>()
    this.closing = done.promise
    this.closeResources().then(done.resolve, done.reject)
    return this.closing
  }

  readonly dispose = async () => {
    try {
      await this.closeOnce()
    }
    finally {
      await this.unbindOwner?.()
    }
  }
}
