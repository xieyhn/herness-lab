import { runProjectAgent } from './project-agent.ts'

async function main() {
  const result = await runProjectAgent(
    '当前项目的 devDependencies 中是否声明了 typescript？版本声明是什么？',
    process.cwd(),
  )

  console.log(result.messages.map(message => message.role))
  console.log(result.reason, result.steps, result.text)
}

main().catch(() => {
  console.error('Agent 运行失败')
  process.exitCode = 1
})
