import { APICallError } from 'ai'
import { runProjectAgent } from './project-agent.ts'

async function main() {
  const result = await runProjectAgent(
    '请查出 devDependencies 中 typescript 的版本声明，并确认项目有没有 typecheck 脚本。',
    process.cwd(),
  )

  for (const message of result.messages) {
    if (message.role !== 'tool')
      continue

    for (const part of message.content) {
      if (part.type === 'tool-result')
        console.log(part.toolCallId, part.toolName, part.output.type)
    }
  }

  console.log(result.reason, result.steps, result.text)
}

main().catch((error: unknown) => {
  if (APICallError.isInstance(error))
    console.error('模型请求失败', error.statusCode)
  else
    console.error('Agent 运行失败')

  process.exitCode = 1
})
