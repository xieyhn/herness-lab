import { runProjectAgent } from './project-agent.ts'

async function main() {
  const result = await runProjectAgent(
    '请查出 devDependencies 中 typescript 的版本声明，并确认项目有没有 typecheck 脚本。',
    process.cwd(),
    3,
  )

  console.table(result.steps.map((step, index) => ({
    step: index + 1,
    inputCount: step.inputCount,
    output: step.outputMessages.map(message => message.role).join(', '),
    finish: step.finishReason === null
      ? `请求失败 ${step.httpStatus ?? ''}`
      : step.finishReason,
    inputTokens: step.usage?.inputTokens ?? '-',
    outputTokens: step.usage?.outputTokens ?? '-',
  })))

  console.log(result.reason, result.text)

  if (result.reason !== 'stop')
    process.exitCode = 1
}

main().catch(() => {
  console.error('Agent 运行异常')
  process.exitCode = 1
})
