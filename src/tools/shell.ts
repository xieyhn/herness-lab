import type { ToolContext, ToolOutput, ToolPreparation } from '../agent/tool-catalog.ts'
import type { ProjectWorkspace } from '../workspace/workspace.ts'
import z from 'zod'
import { defineTool } from '../agent/tool-catalog.ts'
import { executeShell } from '../shell/execute.ts'

type Context = ToolContext<ProjectWorkspace>

const inputSchema = z.strictObject({
  command: z.string().refine(command =>
    command.trim().length > 0 && !command.includes('\0') && command.isWellFormed(),
  ),
})

export const shell = defineTool({
  description: [
    '在项目根目录运行测试、类型检查或 Git 等命令。每次调用启动独立的非交互式进程，不支持后台常驻任务。',
    process.platform === 'win32'
      ? '使用 PowerShell 语法。'
      : '使用 /bin/sh 语法。',
    '操作文件时优先使用可用的专用工具。用 find_files 查找路径，search_text 搜索内容，read_file 读取文件。',
    '新建文件用 create_file，修改已有文件先用 read_file 读取，再用 edit_file 编辑。不要通过命令绕过工具权限。',
    '返回退出状态和有限的标准输出、错误输出。超时或中止前的更改可能已生效。',
  ].join(''),
  inputSchema,
  hasSideEffects: true,
  executionMode: 'exclusive',

  async prepare({ command }, { resource }: Context): Promise<ToolPreparation> {
    const plan = await resource.prepareShell(command)
    if (!plan) {
      return {
        status: 'rejected',
        output: { type: 'error-text', value: '工作区或命令执行环境不可用，操作未执行。' },
      }
    }

    const { cwd, executable, timeoutMs } = plan.execution
    return {
      status: 'prepared',
      recoveryData: plan.recoveryData,
      preview: [
        `工作目录 ${cwd}`,
        `执行程序 ${executable}`,
        `超时限制 ${timeoutMs} 毫秒`,
        '执行命令',
        command,
      ].join('\n'),
    }
  },

  async execute({ command }, { resource, signal }: Context, recoveryData): Promise<ToolOutput> {
    const plan = await resource.prepareShell(command)
    if (!plan || plan.recoveryData !== recoveryData)
      return { type: 'error-text', value: '工作区或命令执行计划已变化，操作未执行。' }

    const result = await executeShell({ ...plan.execution, signal })
    switch (result.status) {
      case 'spawn-failed':
        return { type: 'error-text', value: '执行程序无法启动，操作未执行。' }
      case 'cleanup-unconfirmed':
        return { type: 'error-text', value: '无法确认相关进程是否已全部退出，操作可能仍在进行。' }
      case 'output-failed':
        return { type: 'error-text', value: '无法完整读取进程输出，操作可能已生效。' }
      default:
        return {
          type: 'json',
          value: {
            ...result,
            stdout: { ...result.stdout },
            stderr: { ...result.stderr },
          },
        }
    }
  },
})
