import type SessionController from '../plugins/session-controller.ts'
import { createInterface } from 'node:readline/promises'

export async function selectSession(controller: SessionController) {
  const items = controller.list()
  const { stdin, stdout } = process

  for (const [index, item] of items.entries()) {
    const time = new Date(item.updatedAt).toLocaleString('zh-CN')
    const label = item.blank ? '（空会话）' : ''

    stdout.write(`${index + 1}. ${time}  ${item.id}${label}\n`)
  }

  const menu = createInterface({
    input: stdin,
    output: stdout,
  })

  try {
    while (true) {
      const answer = (await menu.question('输入编号继续，0 新建，q 退出 > ')).trim()

      if (answer === 'q')
        return

      if (answer === '0')
        return controller.create()

      const selected = items[Number(answer) - 1]

      if (selected)
        return controller.resolveAgent(selected.id)

      stdout.write('请输入列表中的编号。\n')
    }
  }
  finally {
    menu.close()
  }
}
