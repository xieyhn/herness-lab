import type { Agent } from '../agent/types.ts'
import { stripVTControlCharacters } from 'node:util'
import { buildTrace } from '../session/trace.ts'
import { summarizeUsage } from '../session/usage.ts'

const labels = {
  chat: '主对话',
  title: '自动命名',
  compaction: '历史压缩',
}

export async function showTrace(agent: Agent, value: string) {
  const { stdout } = process

  const turn = value
    ? Number(value)
    : undefined

  if (turn !== undefined && (!Number.isSafeInteger(turn) || turn < 1)) {
    stdout.write('请输入正整数轮次，例如 /trace 1\n')
    return
  }

  const { session } = agent
  const events = await session.readEvents()

  const { rows, requests } = buildTrace(events, {
    turn,
    inheritedEventCount: session.header.inheritedEventCount ?? 0,
  })

  if (!rows.length) {
    stdout.write('当前会话没有匹配的新增记录。\n')
    return
  }

  for (const row of rows) {
    const pos = `T${row.turn ?? '-'} S${row.step ?? '-'}`

    const ref = row.request === undefined
      ? ''
      : ` R${row.request}`

    const detail = stripVTControlCharacters(row.detail)

    stdout.write(
      `#${row.seq} +${row.ms}ms ${pos}${ref} ${row.event} ${detail}\n`,
    )
  }

  for (const item of summarizeUsage(requests)) {
    const cost = item.knownCost

    const range = cost
      ? `¥${cost.low.toFixed(8)} ~ ¥${cost.high.toFixed(8)}`
      : '未知'

    stdout.write(
      `${labels[item.purpose]} · 准备 ${item.prepared} · 已确认尝试 ${item.attempts} · 重试 ${item.retries}\n`,
    )

    stdout.write(
      `已上报 Token ${item.knownTokens ?? '—'} · 已知部分估算 ${range} · 用量未知 ${item.unknown} · 未定价 ${item.unpriced}\n`,
    )
  }
}
