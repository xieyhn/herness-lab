import { runProjectAgent } from './project-agent.ts'

async function main() {
  const controller = new AbortController()
  const stopEarly = process.argv.includes('--stop')

  const result = await runProjectAgent(
    '查出 typescript 的开发依赖版本和 typecheck 脚本是否存在，再解释这两项信息各有什么用。',
    {
      cwd: process.cwd(),
      signal: controller.signal,

      onText(delta) {
        process.stdout.write(delta)

        if (stopEarly)
          controller.abort()
      },
    },
  )

  console.log('\n结束原因', result.reason)
  console.log('最后一步保留的字符数', result.text.length)

  if (result.reason !== 'stop' && result.reason !== 'aborted')
    process.exitCode = 1
}

main().catch(() => {
  console.error('Agent 运行异常')
  process.exitCode = 1
})
