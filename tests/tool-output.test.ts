import type { ToolOutput, ToolPreparation } from '../src/agent/tool-catalog.ts'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, it, vi } from 'vitest'
import z from 'zod'
import { createOutputQueries } from '../src/agent/output-queries.ts'
import { defineTool } from '../src/agent/tool-catalog.ts'
import { processToolOutput } from '../src/agent/tool-output.ts'
import { createHarness } from '../src/harness.ts'
import { createSqliteSessionCatalog } from '../src/storage/sqlite-catalog.ts'
import { batchModel, scriptedModel } from './model.ts'
import { emptyWorkspace } from './test-workspace.ts'

const reference = z.object({
  truncated: z.literal(true),
  resultId: z.uuid(),
  format: z.enum(['json', 'text']),
  totalChars: z.int(),
  preview: z.string(),
})

function chars(text: string): number {
  return Array.from(text).length
}

it('结果恰好达到上限时保留原类型，预算包含序列化的字段和转义字符', () => {
  const output: ToolOutput = {
    type: 'text',
    value: '头😀\n"'.repeat(100),
  }
  const size = chars(JSON.stringify(output))
  expect(processToolOutput(output, size)).toEqual({ output })
  const long = processToolOutput(output, size - 1)
  expect(long.fullOutput?.content).toBe(output.value)
  expect(chars(JSON.stringify(long.output))).toBeLessThan(size)
})

it.each([
  'text',
  'json',
  'error-text',
  'error-json',
] as const)('超长 %s 原文保留首尾、特殊字符和错误语义', (type) => {
  const text = `😃开头${'\0\n"\\😀'.repeat(200)}末尾🚀`
  const isText = type === 'text' || type === 'error-text'
  const raw: ToolOutput = isText
    ? { type, value: text }
    : {
        type,
        value: { text },
      }
  const content = isText
    ? text
    : JSON.stringify({ text })
  const { output, fullOutput } = processToolOutput(raw, 256)
  expect(output.type).toBe(type.startsWith('error')
    ? 'error-json'
    : 'json')
  assert.ok(output.type === 'json' || output.type === 'error-json')
  const { resultId, preview, totalChars, format } = reference.parse(output.value)
  expect(totalChars).toBe(chars(content))
  expect(fullOutput).toEqual({
    id: resultId,
    format,
    totalChars,
    content,
  })
  expect(preview.isWellFormed()).toBe(true)
  expect(preview).toContain('😃开头')
  expect(preview).toContain('末尾🚀')
  expect(chars(JSON.stringify(output))).toBeLessThanOrEqual(256)
})

function source(content: string) {
  const resultId = 'source'
  const queries = createOutputQueries({
    canRead: async id => id === resultId,
    read: async () => ({
      content,
      totalChars: chars(content),
    }),
  }, 8000)

  return {
    read(offset: number, limit: number) {
      return queries.read_tool_output.execute({ resultId, offset, limit })
    },
    search(query: string, offset = 0, limit = 1) {
      return queries.search_tool_output.execute({ resultId, query, offset, limit })
    },
  }
}

it('搜索与分页复用从 0 开始的字符位置，支持空字符、中文、表情和字面量匹配', async () => {
  const { read, search } = source('☀😀\0错%_误\n😀错%_误')
  expect(await read(0, 3)).toEqual({
    type: 'json',
    value: {
      text: '☀😀\0',
      offset: 0,
      totalChars: 13,
      nextOffset: 3,
    },
  })
  expect(await search('错%_误')).toMatchObject({
    value: {
      matches: [
        { offset: 3 },
      ],
      nextOffset: 9,
    },
  })
  expect(await search('错%_误', 9)).toMatchObject({
    value: {
      matches: [
        { offset: 9 },
      ],
      nextOffset: null,
    },
  })
  expect(await read(9, 20)).toEqual({
    type: 'json',
    value: {
      text: '错%_误',
      offset: 9,
      totalChars: 13,
      nextOffset: null,
    },
  })
  expect(await search('错.*误')).toMatchObject({
    value: { matches: [], nextOffset: null },
  })
  expect(await read(13, 2)).toMatchObject({
    value: { text: '', nextOffset: null },
  })
  expect(await read(14, 2)).toMatchObject({ type: 'error-text' })
  expect(await search('错', 14)).toMatchObject({ type: 'error-text' })
})

it('内置查询明确超限时直接跳过，模型收到重试提示', async () => {
  using db = new DatabaseSync(':memory:')
  const resultId = 'source'
  const model = batchModel([
    {
      toolName: 'read_tool_output',
      input: { resultId, limit: 257 },
    },
    {
      toolName: 'search_tool_output',
      input: { resultId, query: '短', limit: 51 },
    },
  ])
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: {},
    maxToolOutputChars: 256,
    async resolveProfile() {
      return {
        workspace: await emptyWorkspace,
        defaultModel: model,
        instructions: '检索日志',
        tools: {},
      }
    },
  })

  try {
    const session = await harness.createSession({ profileId: 'test' })
    const turn = await session.runTurn('搜索并读取')
    expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
    const [saved] = await harness.getTurns(session.id)
    expect(saved?.steps[0]?.localCalls).toMatchObject([
      { outcome: 'skipped', attempts: [] },
      { outcome: 'skipped', attempts: [] },
    ])
    expect(db.prepare('SELECT id FROM tool_approvals').all()).toEqual([])
    expect(db.prepare('SELECT id FROM tool_outputs').all()).toEqual([])
    expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject({
      role: 'tool',
      content: ['读取', '搜索'].map(action => ({
        output: {
          type: 'error-text',
          value: expect.stringMatching(new RegExp(`${action}.*limit`)),
        },
      })),
    })
  }
  finally {
    await harness.close()
  }
})

it('同一轮中拒绝转义或匹配上下文引起的超限，模型可重用原 ID 缩小范围，原文仅有一份', async () => {
  using db = new DatabaseSync(':memory:')
  const content = '\0'.repeat(400) + '出错'.repeat(300)
  const report = defineTool({
    description: '生成报告',
    inputSchema: z.strictObject({}),
    hasSideEffects: false,
    async execute() {
      return { type: 'text', value: content }
    },
  })

  let resultId = ''
  const model = scriptedModel((prompt) => {
    const last = prompt.at(-1)
    if (last?.role === 'user') {
      return [
        { toolName: 'report', input: {} },
      ]
    }

    const first = last?.role === 'tool'
      ? last.content[0]
      : undefined
    if (first?.type !== 'tool-result')
      return []

    if (first.toolName === 'report' && first.output.type === 'json') {
      resultId = reference.parse(first.output.value).resultId
      return [
        {
          toolName: 'read_tool_output',
          input: { resultId, limit: 150 },
        },
        {
          toolName: 'search_tool_output',
          input: { resultId, query: '出错', limit: 10 },
        },
      ]
    }

    if (first.output.type === 'error-text') {
      return [
        {
          toolName: 'read_tool_output',
          input: { resultId, offset: 400, limit: 2 },
        },
        {
          toolName: 'search_tool_output',
          input: {
            resultId,
            query: '出错',
            offset: 500,
            limit: 1,
          },
        },
      ]
    }
    return []
  })

  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: { report },
    maxToolOutputChars: 512,
    maxSteps: 4,
    async resolveProfile() {
      return {
        workspace: await emptyWorkspace,
        defaultModel: model,
        instructions: '分析报告',
        tools: { report: 'allow' },
      }
    },
  })

  try {
    const session = await harness.createSession({ profileId: 'test' })
    const turn = await session.runTurn('执行检查')
    expect(turn).toMatchObject({ status: 'finished', reason: 'stop' })
    expect(model.doStreamCalls[2]?.prompt.at(-1)).toMatchObject({
      role: 'tool',
      content: ['读取', '搜索'].map(action => ({
        output: {
          type: 'error-text',
          value: expect.stringContaining(action),
        },
      })),
    })
    expect(turn.steps[2]?.localToolResults).toMatchObject([
      {
        output: {
          value: { text: '出错', nextOffset: 402 },
        },
      },
      {
        output: {
          value: {
            matches: [
              { offset: 500 },
            ],
            nextOffset: 502,
          },
        },
      },
    ])
    expect(db.prepare('SELECT id, content FROM tool_outputs').all()).toEqual([
      { id: resultId, content },
    ])
  }
  finally {
    await harness.close()
  }
})

it('并行调用及准备阶段拒绝各自保存正确的原文，历史和尝试记录只包含预览', async () => {
  using db = new DatabaseSync(':memory:')
  const inputSchema = z.strictObject({
    n: z.int(),
  })
  const content = `${'🚀'.repeat(600)}只在原文中出现${'x'.repeat(600)}`
  const execute = vi.fn(async (): Promise<ToolOutput> => ({ type: 'text', value: '不应执行' }))
  const report = defineTool({
    hasSideEffects: false,
    executionMode: 'parallel',
    description: '生成报告',
    inputSchema,
    async execute({ n }, context) {
      expect(context).not.toHaveProperty('toolOutputs')
      return {
        type: 'json',
        value: { n, content },
      }
    },
  })
  const reject = defineTool({
    hasSideEffects: true,
    description: '准备阶段返回失败原因',
    inputSchema,
    async prepare(): Promise<ToolPreparation> {
      return {
        status: 'rejected',
        output: { type: 'error-text', value: content },
      }
    },
    execute,
  })
  const model = batchModel(['report', 'report', 'reject'].map((toolName, n) => ({
    toolName,
    input: { n },
  })))
  const harness = createHarness({
    sessionCatalog: createSqliteSessionCatalog(db),
    models: [model],
    tools: { report, reject },
    maxToolOutputChars: 512,
    async resolveProfile() {
      return {
        workspace: await emptyWorkspace,
        defaultModel: model,
        instructions: '生成报告',
        tools: { report: 'allow', reject: 'ask' },
      }
    },
  })

  try {
    const session = await harness.createSession({ profileId: 'test' })
    const turn = await session.runTurn('生成报告')
    const results = turn.steps[0]?.localToolResults
    assert.ok(results && results.length === 3)
    for (const [n, result] of results.entries()) {
      assert.ok(result.output.type === 'json' || result.output.type === 'error-json')
      expect(result.output.type).toBe(n === 2
        ? 'error-json'
        : 'json')
      const { resultId } = reference.parse(result.output.value)
      const row = db.prepare('SELECT call_id, content FROM tool_outputs WHERE id = ?').get(resultId)
      expect(row?.call_id).toBe(result.toolCallId)
      expect(row?.content).toBe(n === 2
        ? content
        : JSON.stringify({ n, content }))
    }

    expect(execute).not.toHaveBeenCalled()
    const [saved] = await harness.getTurns(session.id)
    expect(saved?.steps[0]?.localToolResults).toEqual(results)
    expect(JSON.stringify(saved)).not.toContain('只在原文中出现')
    expect(JSON.stringify(model.doStreamCalls)).not.toContain('只在原文中出现')
  }
  finally {
    await harness.close()
  }
})
