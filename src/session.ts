import type { SessionData, SessionEvent, SessionEventInput } from './session-data.ts'

export class Session {
  constructor(
    private readonly data: SessionData,
    private readonly canAppend: (session: Session) => boolean,
  ) {}

  get header() {
    return this.data.header
  }

  get id() {
    return this.header.id
  }

  get seq() {
    return this.data.seq
  }

  append(input: SessionEventInput) {
    if (!this.canAppend(this))
      throw new Error(`会话 ${this.id} 当前不可写`)

    const event: SessionEvent = {
      ...input,
      seq: this.seq,
      time: Date.now(),
    }

    this.data.append([event])
  }

  async readEvents(): Promise<readonly SessionEvent[]> {
    return this.data.readEvents()
  }
}
