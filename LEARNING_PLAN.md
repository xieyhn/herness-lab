# Harness Lab 学习计划

本页记录学习路线和进度。授课方式、代码组织和进度更新规则见 [AGENTS.md](./AGENTS.md)。

**目标**　掌握能迁移到实际业务的 Agent Harness 架构。用 Node.js、TypeScript 和 Cordis 实现一个可以独立运行的 Agent，能解释模型看到了什么、工具为何允许执行、任务何时暂停或结束，以及如何确认任务确实完成。以 DeepSeek Harness 为参考，沿真实任务学习。

**当前进度**　前六阶段已完成。下一课是第七阶段第 1 课「会话工作区与工具执行上下文」。从这里开始用 [src/index.ts](./src/index.ts) 直接驱动任务，无需交互界面。

**近期验收**　让两个会话分别读取不同项目的 `package.json`。提示词里的项目名、工具实际读取的目录、恢复与分支使用的工作区保持一致。复用同一个工具定义，模型只选择依赖分组，工作目录和取消信号由运行时提供。

## 已完成的基础

| 能力 | 已验证的行为 | 主要代码 |
| --- | --- | --- |
| 应用启动 | 读取 Profile 和 YAML 补丁，启动 Cordis，检查插件和依赖 | [bootProfile](./src/bootstrap/boot.ts)、[配置](./src/bootstrap/profile.ts)、[补丁](./src/bootstrap/patches.ts)、[启动检查](./src/bootstrap/audit.ts) |
| 会话与历史 | 会话服务统一管理事件序号和写入权，恢复时补齐未结束的 Step 和 Turn。SQLite 是唯一的会话存储 | [Session](./src/session/session.ts)、[事件定义](./src/session/events.ts)、[派生状态](./src/session/projection.ts)、[中断修复](./src/session/repair.ts)、[会话数据服务](./src/session/data.ts)、[SQLite 存储](./src/session/sqlite.ts) |
| 消息与模型选择 | 消息入队、领取、归还和恢复，记录模型选择 | [用户消息](./src/message/user-message.ts)、[Inbox](./src/agent/inbox.ts)、[模型选择](./src/agent/model.ts) |
| Agent 启动 | 注册工厂、创建和恢复实例、装配局部插件、处理启动取消 | [插件入口](./src/plugins/agent-loop.ts)、[注册表](./src/plugins/agent.ts)、[工厂](./src/agent/factory.ts)、[启动取消](./src/agent/startup.ts) |
| 运行时 | 管理维护任务、作用域、事件分发和资源回收 | [运行时](./src/agent/runtime.ts)、[作用域](./src/agent/scope.ts)、[事件](./src/agent/events.ts)、[生命周期](./src/agent/lifecycle.ts) |
| 模型调用 | 按 Provider 路由请求，通过 DeepSeek Messages API 获取文本回答 | [请求类型](./src/llm/types.ts)、[LLM 服务](./src/plugins/llm.ts)、[Provider 注册](./src/plugins/llm-deepseek.ts)、[DeepSeek 适配器](./src/llm/deepseek.ts) |
| 模型协议 | 保留截断的文本和用量，区分拒答、无效响应、请求失败与取消 | [结果与用量](./src/llm/types.ts)、[协议转换](./src/llm/deepseek.ts)、[调用错误](./src/llm/error.ts) |
| 上下文构建 | 取最新的系统提示词，按顺序组装用户和助手消息，排除仍在 Inbox 排队的内容 | [消息类型](./src/message/types.ts)、[会话事件](./src/session/events.ts)、[上下文构建](./src/agent/model-context.ts) |
| 消息驱动 | 按 Turn 和 Step 消费队列，在 `step/start` 确认领取，失败时归还尚未确认的消息 | [运行时](./src/agent/runtime.ts)、[轮次执行](./src/agent/turn.ts)、[Inbox](./src/agent/inbox.ts)、[事件通知](./src/agent/events.ts) |
| 一轮完整执行 | 记录有效请求参数，通过事件序号还原上下文、关联失败记录，恢复会话时沿用上次的输出上限 | [请求准备](./src/agent/step-reply.ts)、[事件定义](./src/session/events.ts)、[上下文构建](./src/agent/model-context.ts)、[调用错误](./src/llm/error.ts) |
| 多轮对话 | 会话 A 的追问携带上一轮的用户消息和助手回答，会话 B 的相同追问只包含自己的输入 | [模型上下文](./src/agent/model-context.ts)、[会话存储](./src/session/sqlite.ts) |
| Provider 流式文本 | 从 SSE 事件提取正文增量，用同一条流的最终消息获取完整文本、结束原因和 Token 用量，识别异常断流 | [流式事件类型](./src/llm/types.ts)、[DeepSeek 适配器](./src/llm/deepseek.ts)、[LLM 服务](./src/plugins/llm.ts) |
| Agent 实时输出 | 按 Agent、Turn 和 Step 分发正文增量，隔离不同会话，最终文本和用量随助手回答写入一次 | [事件通知](./src/agent/events.ts)、[轮次上下文](./src/agent/types.ts)、[模型请求](./src/agent/request.ts)、[轮次执行](./src/agent/turn.ts) |
| 停止生成 | 中止当前请求，保留非空正文和待处理消息，区分取消、超时和异常断流，取消期间的新输入可以唤醒下一轮 | [运行时](./src/agent/runtime.ts)、[轮次执行](./src/agent/turn.ts)、[模型请求](./src/agent/request.ts)、[助手消息](./src/session/events.ts) |
| 终端连续对话 | 同一会话连续提问，停止后追问保留已显示的正文，历史无重复，按 Step 显示用量、按 Turn 显示结束原因 | [终端交互](./src/terminal/chat.ts)、[上下文构建](./src/agent/model-context.ts) |
| 第一个只读工具 | 由同一份 Zod 定义生成参数说明并校验输入，读取项目指定的依赖分组，在读文件前拒绝无效分组和额外参数 | [依赖读取工具](./src/tools/read-dependencies.ts)、[项目依赖](./package.json) |
| 工具注册与查找 | 按名称注册工具，拒绝重名注册，通过当前 Step 的工具集合查找定义，插件卸载时移除工具 | [工具类型](./src/tools/types.ts)、[ToolsService](./src/plugins/tools.ts)、[注册插件](./src/plugins/tool-read-dependencies.ts) |
| 模型选择工具 | 记录并发送本次工具描述，保留正文和工具调用的顺序、ID、名称和参数，截断时不保留待执行的调用 | [消息类型](./src/message/types.ts)、[模型配置](./src/llm/types.ts)、[请求准备](./src/agent/step-reply.ts)、[DeepSeek 适配器](./src/llm/deepseek.ts) |
| 工具执行与结果回传 | 只执行本次请求提供的工具，记录调用与结果，区分工具失败和模型请求失败，按 ID 关联结果并放在后续正文之前 | [工具执行](./src/agent/execute-tools.ts)、[轮次执行](./src/agent/turn.ts)、[会话事件](./src/session/events.ts)、[上下文构建](./src/agent/model-context.ts)、[协议转换](./src/llm/deepseek.ts) |
| 多步执行 | 本地模拟模型响应并实际读取项目依赖。一次提问触发两个 Step，第二次请求携带工具结果，Session 只有一条用户消息。工具失败后可继续，停止后不再发起请求，最后一步答完记为 `completed`，仍需继续才记为 `step-limit` | [轮次执行](./src/agent/turn.ts)、[步数配置](./src/agent/factory.ts)、[终端输出](./src/terminal/chat.ts) |
| 多个工具调用与并发调度 | 并发上限设为 1、2、3 时峰值均符合配置。独占调用与其他调用不重叠，完成顺序不影响结果顺序。部分失败时下一步仍收到全部结果。停止时等待已启动的调用结束，为其余调用补齐取消结果 | [工具声明](./src/tools/types.ts)、[工具注册](./src/plugins/tools.ts)、[并发配置](./src/agent/factory.ts)、[分组与执行](./src/agent/execute-tools.ts) |
| 动态系统提示词与项目环境信息 | 本地模拟模型响应时，三次请求只写入两条系统提示词。用请求序号还原的内容与 SDK 请求体一致。工具执行后切换文件，下一步使用新路径。恢复会话后相同内容不会重复写入 | [系统提示词服务](./src/plugins/system-prompt.ts)、[Agent 配置](./src/agent/types.ts)、[轮次执行](./src/agent/turn.ts)、[上下文构建](./src/agent/model-context.ts) |
| 工具可见性与动态工具选择范围 | 本地模拟模型响应，核对每步工具声明与 SDK 请求一致。隐藏时不发送工具字段，开放后可读取真实依赖。请求期间新增的工具到下一步才可用，撤销、卸载或同名替换会阻止尚未启动的调用。历史结果保留，不同 Agent 的过滤规则相互独立 | [工具集合](./src/tools/types.ts)、[工具服务](./src/plugins/tools.ts)、[请求准备](./src/agent/step-reply.ts)、[工具执行](./src/agent/execute-tools.ts) |
| Token 统计与上下文预算管理 | 本地模拟流式响应并读取项目依赖，工具结果回传后估算输入从 217 增至 334。输入预算恰好够用时发送，少 1 个 Token 时拦截。失败记录能关联到本步预算，响应中的实际输入用量计入缓存读写 | [预算估算](./src/llm/context-budget.ts)、[配置校验](./src/agent/factory.ts)、[请求准备](./src/agent/step-reply.ts)、[事件定义](./src/session/events.ts) |
| 按 Turn 裁剪历史消息 | 本地模拟流式响应并读取项目依赖。第二轮第一步剩余 50 个 Token，工具结果回传后保留全部历史会超出 68 个，裁掉第一轮后剩余 482 个。工具调用和结果成对保留，系统提示词仍生效。旧请求可还原，当前轮单独超限时被拦截，下一轮可继续 | [历史选择与还原](./src/agent/model-context.ts)、[请求准备](./src/agent/step-reply.ts)、[事件定义](./src/session/events.ts) |
| 手动压缩会话历史 | 本地模拟模型响应，确认普通对话与摘要请求分别记录。压缩后追问携带摘要，早期请求仍能还原原文。重复压缩合并旧摘要，恢复会话后仍有效。截断、未缩短、生成失败或超出预算都保留原文，生成失败时排队的消息仍会被处理 | [手动压缩](./src/agent/compact-history.ts)、[模型请求](./src/agent/request.ts)、[上下文构建](./src/agent/model-context.ts)、[会话事件](./src/session/events.ts) |
| 自动压缩与历史保留策略 | 本地模拟模型响应并读取真实依赖，工具结果使预估输入从 821 增至 939 个 Token，触发压缩后降至 546 个。只压缩第一轮，保留第二轮原文和第三轮工具调用与结果。压缩失败时继续裁剪，主动停止时不追加请求，当前轮单独超限时跳过摘要 | [压缩策略](./src/agent/compact-history.ts)、[请求准备](./src/agent/step-reply.ts)、[上下文还原](./src/agent/model-context.ts) |
| 长工具结果预览与按需读取 | 本地模拟模型调用，读取一次 ESLint 依赖后从第二页找到 chai 的版本声明。原文、预览及工具调用 ID 均可核对。并发完成顺序不影响取回位置，更改页长恢复会话后仍按原页长续读。短结果、失败结果及续读返回的页面不再分页 | [结果分页](./src/agent/tool-result.ts)、[工具执行](./src/agent/execute-tools.ts)、[续读工具](./src/tools/read-tool-result.ts)、[事件定义](./src/session/events.ts) |
| 历史工具结果裁剪 | 本地模拟模型响应，第二轮开始前缩短两页工具结果，估算输入从 786 降至 651 个 Token。阈值为 750 时跳过摘要，降到 600 时按 651 触发摘要。摘要失败仍保留裁剪效果。恢复会话后可还原两次请求并重读原页 | [裁剪计划](./src/agent/tool-result.ts)、[历史还原](./src/agent/model-context.ts)、[自动压缩](./src/agent/compact-history.ts)、[事件定义](./src/session/events.ts) |
| SQLite 持久化与跨进程恢复 | 使用临时 SQLite 数据库和模拟模型响应，在两个独立进程中完成两轮对话。第二次启动只传 ID，模型选择只记录一次，21 条事件序号从 0 到 20。批量写入失败会回滚，内存序号不前进。新会话不带入旧历史 | [存储接口](./src/session/types.ts)、[会话数据服务](./src/session/data.ts)、[SQLite 存储](./src/session/sqlite.ts)、[存储插件](./src/plugins/sqlite-session-data.ts)、[装配配置](./bundles/base/cordis.patch.yml) |
| SessionController 与会话列表 | 在临时 SQLite 数据库中验证列表查询不启动 Agent、不补写事件。按编号恢复后能查看历史并从第 3 轮继续提问。并发打开同一会话复用一个 Agent，空会话使用默认模型，已有模型选择优先 | [列表查询](./src/session/sqlite.ts)、[会话管理](./src/plugins/session-controller.ts)、[终端选择](./src/terminal/select-session.ts)、[连续对话](./src/terminal/chat.ts) |
| 会话标题与自动命名 | 使用临时 SQLite 数据库和模拟模型响应，确认后台命名不阻塞回答，失败或截断保留临时标题，迟到的结果不覆盖手动改名。重启后列表显示最新标题，排序和主对话不受改名影响 | [标题生成](./src/agent/session-title.ts)、[请求发送](./src/agent/request.ts)、[手动改名](./src/plugins/session-controller.ts)、[列表查询](./src/session/sqlite.ts)、[终端选择](./src/terminal/select-session.ts) |
| 会话级模型切换 | 使用临时 SQLite 数据库和模拟模型响应，切换后先退出，再用新进程恢复，下一次主请求使用 Pro 并保留 Flash 历史。来回切换但未提问时不加提示。无效选择不写入，手动压缩使用当前模型，新会话沿用配置默认值 | [Provider 目录](./src/plugins/llm.ts)、[模型选择](./src/agent/model.ts)、[会话管理](./src/plugins/session-controller.ts)、[轮次执行](./src/agent/turn.ts)、[手动压缩](./src/agent/compact-history.ts)、[终端](./src/terminal/chat.ts) |
| 会话 Preset 选择与锁定 | 使用临时 SQLite 数据库和模拟模型响应。`standard` 成功读取并回传真实依赖，`chat` 不提供项目环境和工具，并拒绝未开放的工具调用。历史会话未记录预设时仍可选择，已锁定的预设跨进程恢复，模型可独立切换 | [预设配置](./bundles/web/cordis.patch.yml)、[预设状态](./src/agent/preset.ts)、[预设服务](./src/plugins/agent-presets.ts)、[系统提示词](./src/plugins/system-prompt.ts)、[工具筛选](./src/agent/step-reply.ts) |
| 会话分支（Session Fork） | 临时 SQLite 和模拟模型响应验证了指定轮次、默认切点和再次分支。分支沿用原工具结果与锁定的预设，原会话和分支重启后保留各自的第 2 轮与模型。写入重复事件序号时，会话头与事件一起回滚 | [分支历史](./src/session/fork.ts)、[会话创建](./src/plugins/session-controller.ts)、[写入事务](./src/session/sqlite.ts)、[终端切换](./src/terminal/chat.ts) |
| 模型请求超时与有限重试 | 临时 SQLite 和模拟模型响应验证了单次超时后重试、总超时、取消等待和正文输出后停止重试。连续 3 次 HTTP 503 只记录 1 次最终失败。工具结果回传后重试使用相同的请求体，用户消息和工具调用各记录 1 次。标题与摘要只尝试 1 次 | [请求策略](./src/llm/request-policy.ts)、[模型请求](./src/agent/request.ts)、[错误分类](./src/llm/deepseek.ts)、[事件](./src/session/events.ts)、[终端](./src/terminal/chat.ts) |
| 限流与并发控制 | 在临时 SQLite 中模拟模型响应。并发上限为 1 时取消排队的 B，只有 A 和 C 发出请求。上限为 2 时 8 个会话全部完成，峰值为 2。HTTP 429 按 `Retry-After` 等待，其他会话可先执行。排队超出总时限不会调用 SDK | [Provider 并发控制](./src/plugins/llm.ts)、[重试策略](./src/llm/request-policy.ts)、[响应头解析](./src/llm/deepseek.ts)、[请求调度与记录](./src/agent/request.ts) |
| Trace 与成本分析 | 使用临时 SQLite 和模拟响应。一次提问调用工具后遇到 HTTP 503，主对话准备 2 次、尝试 3 次、重试 1 次，已上报 40 个 Token，另有 1 次用量未知。晚到的标题仍归第一轮，手动压缩独立统计，自动压缩归入触发轮次。分支不重算继承的用量，恢复后汇总一致 | [执行轨迹](./src/session/trace.ts)、[用量汇总](./src/session/usage.ts)、[费用估算](./src/llm/cost.ts)、[终端展示](./src/terminal/trace.ts) |
| 提示词版本与密钥管理 | 临时 SQLite 和模拟响应验证了主对话、标题、摘要指令与请求内容一致。重试复用同一输入，分支继承提示词，切换文件后版本更新。未设置密钥时 Provider 仍能注册，请求记录 `missing-credential` 且未发送 HTTP 请求。模拟 401 回显的凭据未出现在终端、日志、异常与 SQLite 记录中，手动改名取消标题请求时无警告 | [提示词版本](./src/session/trace.ts)、[凭据与错误转换](./src/llm/deepseek.ts)、[失败分类](./src/llm/error.ts)、[标题日志](./src/agent/session-title.ts) |

前六个阶段通过终端对话验证运行时。历史记录中的终端示例仅供回顾，后续停止维护 `src/terminal/`。Web、Electron 与界面部署移出主线。需要接入现有系统时，可在已有运行时外增加 HTTP 或任务队列入口。

后续沿用 [SessionController](./src/plugins/session-controller.ts)、[Agent 运行时](./src/agent/runtime.ts)、[工具服务](./src/plugins/tools.ts) 和 SQLite 会话记录。`web` 目前只是 [Profile](./src/bootstrap/profile.ts) 的装配名称，无需启动 HTTP 服务。

### 从现有代码接着学

1. 从 [入口](./src/index.ts) 跟到 `bootProfile('web')`，观察 Cordis 如何加载 [基础插件配置](./bundles/base/cordis.patch.yml)，注册 LLM 服务和 DeepSeek 适配器。
2. 在 [工厂](./src/agent/factory.ts) 中沿 `startAgent → initializeAgent` 阅读。先取得会话写入权、重建历史，再建立运行时。Session 已可写时执行 `setup`，同步 `commit` 完成后才登记并通知 Agent 创建。
3. 通过 [生命周期](./src/agent/lifecycle.ts) 理解正常关闭和启动失败如何共享清理顺序。对照 [Agent 类型](./src/agent/types.ts) 和 [会话事件表](./src/session/events.ts) 理解公开接口与事件数据的关系。
4. 从[运行时](./src/agent/runtime.ts)的 `send → driveInbox` 跟到[轮次执行](./src/agent/turn.ts)的 `runTurn → runStep`。对照 [Inbox](./src/agent/inbox.ts) 和 [readContextHistory](./src/agent/model-context.ts)，观察消息何时离开队列、确认领取并写入 `user/message`。
5. [模型选择](./src/agent/model.ts) 优先使用会话记录，其次使用创建 Agent 时传入的 Provider 和模型。[LLM 服务](./src/plugins/llm.ts) 按 Provider 找到[适配器](./src/llm/deepseek.ts)。从 `toDeepSeekRequest()` 看发送的字段，从 `toLlmResult()` 和 `toTokenUsage()` 看响应如何转换为应用结果。
6. [generateStepReply](./src/agent/step-reply.ts) 将起始轮次、摘要序号、配置和预算写入 `request/prepared`。将同一会话的事件和这条请求记录传给 [restoreRequestContext](./src/agent/model-context.ts)，对照适配器传给 SDK 的 `body.messages` 检查实际请求。通过 `request/failed` 的 `data.requestSeq` 关联调用失败。
7. 在 [DeepSeek 适配器](./src/llm/deepseek.ts) 中，`readTextDelta()` 提取正文，`stream.finalMessage()` 提供完整响应。[LLM 服务](./src/plugins/llm.ts) 的 `generate()` 消费 `stream()`，通过回调传递正文增量，从 `finish` 取得完整结果。
8. 对照 [AgentEvents.assistantDelta](./src/agent/events.ts) 与 [runStep](./src/agent/turn.ts)，观察实时事件如何通过目标对象过滤监听器，以及助手回答何时写入 Session。
9. 从 [stopGeneration](./src/agent/runtime.ts) 跟到 [runStep](./src/agent/turn.ts) 的取消处理。已分发的非空正文写入 `assistant/message`，用量为 `null`。若新输入在旧请求结束前到达，`wakeRequested` 会让运行时在收尾后重新检查 Inbox。
10. 在 [runTerminalChat](./src/terminal/chat.ts) 中，输入循环通过 `whenIdle()` 等待本轮结束，独立的 `SIGINT` 监听器可在等待期间停止生成。`bindOutput()` 只注册一次，实时增量负责正文，会话事件提供用量和结束原因。
11. [注册插件](./src/plugins/tool-read-dependencies.ts) 使用 `ctx.baseUrl` 指定项目文件地址，调用 [createReadDependenciesTool](./src/tools/read-dependencies.ts) 创建工具。调用方只选择 `section`，工具先校验参数，再读取文件并返回所选分组。
12. 在 [ToolsService](./src/plugins/tools.ts) 中，`register()` 保存工具描述、并发声明与执行函数。注册随 Cordis 插件卸载而释放。
13. [请求准备](./src/agent/step-reply.ts) 把工具描述写入 `request/prepared` 的 `data.config.tools` 并复用这份配置。[适配器](./src/llm/deepseek.ts) 把 `parameters` 转为 `input_schema`，将响应中的 `tool_use` 转为 `tool-call`。[轮次执行](./src/agent/turn.ts) 写入完整的 `assistant/message`。
14. [runStep](./src/agent/turn.ts) 保存助手消息后调用 [executeToolCalls](./src/agent/execute-tools.ts)，每个调用对应一条 `tool/call` 和一条 `tool/result`。[readContextHistory](./src/agent/model-context.ts) 从助手消息取调用，从结果事件取返回值。[toDeepSeekMessages](./src/llm/deepseek.ts) 将多份结果和后续追问合并为一条 `user` 消息。
15. [runTurn](./src/agent/turn.ts) 第一步领取 `next-turn`，后续步骤领取 `next-step`。工具调用或排队的补充输入都能触发下一步。先判断是否还需要继续，再检查 [maxStepsPerTurn](./src/agent/factory.ts)，避免最后一步正常答完却误报达到上限。
16. [ToolsService](./src/plugins/tools.ts) 保存工具的 `parallelSafe` 声明。[groupToolCalls](./src/agent/execute-tools.ts) 将连续允许并发的调用放在同一组，其余调用各自独占一组。`executeToolCalls` 按组顺序执行，组内有空位就启动下一个调用，`nextResultIndex` 控制结果写入顺序。停止后仍会为跳过的调用记录 `tool/call` 和取消结果。
17. [SystemPromptService.build](./src/plugins/system-prompt.ts) 从 YAML 读取角色指令，结合项目目录名、运行环境和当前 Agent 的 `getActiveFile()` 生成完整提示词。[runStep](./src/agent/turn.ts) 对照上一条 `system/message` 决定是否写入。[readContextHistory](./src/agent/model-context.ts) 只取请求序号之前的最新提示词，核对时查看 [DeepSeek 适配器](./src/llm/deepseek.ts) 的 `body.system`。
18. [generateStepReply](./src/agent/step-reply.ts) 将当前 Agent 的 `isToolVisible` 交给 [captureForStep](./src/plugins/tools.ts)。`stepTools.schemas` 随请求配置写入 Session，`stepTools.resolve()` 留在内存中，供[分组和实际执行](./src/agent/execute-tools.ts)时核对声明、当前可见性与注册对象。
19. [measureContextBudget](./src/llm/context-budget.ts) 分别估算系统提示词、消息和本步工具声明的用量。[generateStepReply](./src/agent/step-reply.ts) 将配置和预算一起写入 `request/prepared`，剩余输入预算为负时通过 `requestSeq` 关联失败原因。请求成功后，从 [TokenUsage](./src/llm/types.ts) 的 `totalTokens` 扣除 `outputTokens` 得到实际输入用量。
20. [readContextHistory](./src/agent/model-context.ts) 记录每个 `turn/start` 对应的消息下标。`prepareModelContext` 先保留当前轮，预算允许时携带摘要，再尝试加入更早的原始消息。`restoreRequestContext` 使用请求的 `seq`、`firstIncludedTurn` 和 `summarySeq` 还原当时的上下文，不重新选择轮次。
21. [compactHistory](./src/agent/compact-history.ts) 通过 [runMaintenance](./src/agent/runtime.ts) 在空闲时合并旧摘要和后续消息，关闭工具后调用 [sendPreparedRequest](./src/agent/request.ts)。`compaction/prepared` 记录覆盖轮次、指令、配置和预算，`compaction/result` 记录是否采用和实际用量。只有 `applied` 会改变后续模型上下文。
22. [generateStepReply](./src/agent/step-reply.ts) 确定模型和工具后调用 [compactIfNeeded](./src/agent/compact-history.ts)。每轮最多尝试一次自动压缩，按完整轮次保留近期原文。[readLatestSummary](./src/agent/model-context.ts) 根据成功摘要的 `requestSeq` 找到 `throughTurn`，还原请求时只跳过已经被摘要覆盖的消息。
23. [executeToolCalls](./src/agent/execute-tools.ts) 在按顺序写入 `tool/result` 前调用 [prepareToolResult](./src/agent/tool-result.ts)。[readContextHistory](./src/agent/model-context.ts) 优先使用事件中保存的 `preview`。[read_tool_result](./src/tools/read-tool-result.ts) 通过 [ToolExecutionContext](./src/tools/types.ts) 按当前会话的 `resultSeq` 和 `offset` 续读原文。
24. [readContextHistory](./src/agent/model-context.ts) 在 `turn/end` 的原因为 `completed` 时收集候选结果。[planToolPruning](./src/agent/tool-result.ts) 只缩短有实际收益的成功结果。[compactIfNeeded](./src/agent/compact-history.ts) 把替换内容写入 `compaction/prune` 并重新估算输入。回放时 `targetSeq` 定位要替换的页面事件，`resultSeq` 与 `offset` 仍指向原文。
25. [Agent 工厂](./src/agent/factory.ts) 通过 `sessionData.create()` 或 `open()` 获取会话。[createSessionDataService](./src/session/data.ts) 在写入前校验序号，[SQLite 存储](./src/session/sqlite.ts) 提交事务后才更新内存历史。恢复时按 `seq` 读取事件，再由[中断修复](./src/session/repair.ts)和[会话登记服务](./src/plugins/session-store.ts)分别补齐未结束的轮次与恢复标记。
26. [SessionController.list](./src/plugins/session-controller.ts) 将 [SQLite](./src/session/sqlite.ts) 返回的会话信息与 Agent 当前状态合并。列表不调用 `open()`。[终端选择器](./src/terminal/select-session.ts) 使用展示时的编号查找会话，`resolveAgent()` 复用进行中的恢复任务或已有实例，按需恢复后交给 [runTerminalChat](./src/terminal/chat.ts)。
27. [setupSessionTitle](./src/agent/session-title.ts) 监听首条有效提问和对应的主请求，用提问生成临时标题，再在后台请求短标题。[手动改名](./src/plugins/session-controller.ts) 写入 `session/title` 并触发取消自动命名。[会话列表](./src/session/sqlite.ts) 读取最新标题，仍按最近提问与创建时间的较晚者排序。
28. [SessionController.selectModel](./src/plugins/session-controller.ts) 从 [Provider](./src/plugins/llm-deepseek.ts) 声明的列表校验模型，调用 [AgentModel.select](./src/agent/model.ts) 记录选择。[runStep](./src/agent/turn.ts) 在首次等待前确定模型，和上一条主请求比较。发生切换时在用户输入之后追加 `source.kind` 为 `model-selection` 的提示，[终端历史](./src/terminal/chat.ts) 隐藏这条提示。
29. [AgentPresetService](./src/plugins/agent-presets.ts) 在 Agent 发布前准备预设状态。[runTurn](./src/agent/turn.ts) 在 `turn/start` 前补记默认选择，[advancePreset](./src/agent/preset.ts) 在预设已记录时锁定选择。[系统提示词](./src/plugins/system-prompt.ts) 按预设决定是否提供环境信息，[请求准备](./src/agent/step-reply.ts) 同时应用预设和 Agent 的工具范围。
30. [buildForkSeed](./src/session/fork.ts) 按 `turn/end` 选取历史。默认分支还保留下一次输入或新轮次、步骤之前的独立事件，指定轮次时精确截止该轮结束。[SessionController.fork](./src/plugins/session-controller.ts) 通过 [Agent 工厂](./src/agent/factory.ts) 启动新的会话，[存储层](./src/session/sqlite.ts) 在同一事务内写入会话头、历史和继承标记。[Inbox](./src/agent/inbox.ts) 保留队列并清除原会话的领取状态。
31. [sendPreparedRequest](./src/agent/request.ts) 先检查预算，再由 `generateWithRetry` 按 [Provider 配置](./bundles/base/cordis.patch.yml) 控制总时限和重试次数。[适配器](./src/llm/deepseek.ts) 关闭 SDK 自动重试。主请求的 `request/retry-scheduled` 和 `request/retry-started` 用 `requestSeq` 关联同一条 `request/prepared`，取消等待时只留下前者。
32. [LlmService](./src/plugins/llm.ts) 为每个 Provider 创建共享信号量。`stream()` 等待名额时使用请求总时限，取得名额后开始单次计时，响应流结束时归还名额。[Agent](./src/agent/request.ts) 通过 `onQueued` 和 `onStart` 分别记录排队和重试开始。[getRetryDelayMs](./src/llm/request-policy.ts) 在重试次数允许时优先采用服务端给出的有效等待时间，超过上限则停止重试。
33. [buildTrace](./src/session/trace.ts) 按准备事件序号关联排队、尝试、重试和结果，按用户消息序号找到标题所属轮次。[summarizeUsage](./src/session/usage.ts) 分用途汇总已上报的用量，单列未知用量与未定价次数。[estimateCost](./src/llm/cost.ts) 用本地价表估算已知部分的费用区间。
34. [buildTrace](./src/session/trace.ts) 先从完整历史读取 `system/message`，再跳过分支继承的用量。事件序号定位原文，文本短标识用于比较实际内容。[DeepSeek 适配器](./src/llm/deepseek.ts) 在请求时读取环境变量，只向上层传递经过筛选的错误信息。

## 一次请求的完整流程

```text
用户输入 → Inbox → 开始 Turn → 领取消息 → 确定模型和系统提示词
  → 开始 Step 并确认领取 → 记录本步输入 → 收集系统提示词与工具声明 → 达到阈值时裁剪历史工具结果 → 重新估算并按需生成摘要 → 按预算选择摘要与历史轮次 → 记录范围、配置和预算
  → 预算超限时记录失败并结束本轮，预算充足时申请 Provider 并发名额 → 获得名额后开始单次计时并请求模型 → 响应流结束时释放名额
      ├─ 用户停止 → 保留已分发的非空正文 → 结束 Step 和 Turn → 等待后续输入或处理新的唤醒请求
      ├─ 主请求尚未输出正文且符合重试策略 → 等待后重新申请名额，重发同一份请求
      ├─ 最终调用失败 → 记录失败原因 → 结束 Step 和 Turn
      ├─ 按工具分组 → 记录调用并校验执行 → 按调用顺序记录完整结果及可选预览 → 结束 Step → 准备下一个 Step
      └─ 实时分发正文 → 记录最终回答和用量 → 结束 Step → 处理待补充的输入，或结束 Turn 并检查下一轮队列
```

一个 Turn 对应一轮用户请求。一个 Turn 可以包含多个 Step。每个 Step 都要能解释模型看到了什么、返回了什么、应用随后采取了什么动作。需要区分请求模型前的失败、模型调用失败和工具失败，避免丢失或重复消费用户输入。

## 第一阶段　真实模型与两轮对话

按依赖顺序推进，每课都能从 `src/index.ts` 单独验证。

- [x] **1. 模型服务与 Provider**　对照官方 `dsh-llm` 的注册和路由流程，使用 `@anthropic-ai/sdk` 调用 DeepSeek Messages API。通过环境变量读取凭据，发出一次真实 DeepSeek 请求并拿到回答。
- [x] **2. 模型协议**　用实际响应明确应用消息与 Provider 请求、响应的转换，分开处理文本、结束原因、用量和错误。
- [x] **3. 上下文构建**　将系统提示词、当前 Session 的对话历史和本轮输入组装成可检查的请求。区分队列事件与聊天消息，避免重复发送。
- [x] **4. 消息驱动**　让运行时进入 `running`，消费 Inbox。用实际输入区分 `next-turn` 和 `next-step`，验证何时领取、确认和归还消息。
- [x] **5. 一轮完整执行**　串联 Turn、Step、真实请求和回答。记录用户消息、模型选择、必要的上下文及模型输出。验证成功、失败和再次输入。
- [x] **6. 多轮对话**　在同一 Session 中告知项目代号，再追问“刚才的代号是什么？”。对照 SDK 请求与会话日志，确认用户消息没有重复，新会话中也没有旧会话的历史。

## 第二阶段　流式交互

- [x] **1. Provider 流式文本**　用 SDK 接收 SSE，把文本增量和最终结果转换为应用内的异步事件流，保留获取完整回答的方式。
- [x] **2. Agent 实时输出**　将增量送到当前 Agent 的监听器，核对增量合并结果与 Session 内的最终回答，区分正文和推理内容。
- [x] **3. 停止生成**　让用户主动取消当前生成，区分取消、超时和异常断流，处理已收到的内容与结束原因。
- [x] **4. 终端连续对话**　连续提问时实时显示回答，停止一次生成后可以继续对话，核对历史消息和 Token 用量。

## 第三阶段　工具调用与 Agent Loop

目标是让 Agent 读取当前项目的 `package.json`，根据真实文件解释依赖。先做只读工具，写入和命令执行前落实权限与确认。

- [x] **1. 第一个只读工具**　定义 `read_package_dependencies`，由同一份参数定义生成 JSON Schema 并校验输入，实际读取所选依赖分组。
- [x] **2. 工具注册与查找**　通过 Cordis 注册工具，列出模型可以看到的定义，并按名称找到本地执行函数。
- [x] **3. 模型选择工具**　在请求中记录并发送可用工具，从流式响应获取完整调用 ID、名称和参数，保留同一回答中的正文。
- [x] **4. 工具执行与结果回传**　记录模型发起的调用，校验参数、执行工具，按调用 ID 关联结果，区分工具失败与模型请求失败。
- [x] **5. 多步执行**　让工具结果驱动同一 Turn 的下一个 Step，模型读取结果后回答，支持停止生成和步数限制。
- [x] **6. 多个工具调用与并发调度**　处理同一 Step 中的多个调用，按工具特性选择并发或独占执行，核对结果顺序、失败记录和后续对话。

## 第四阶段　上下文工程

- [x] **1. 动态系统提示词与项目环境信息**　每步读取当前环境，按内容变化记录完整提示词，按请求序号还原历史。
- [x] **2. 工具可见性与动态工具选择范围**　按 Agent 和当前任务决定每步向模型声明的工具，在执行前核对工具仍然可用。
- [x] **3. Token 统计与上下文预算管理**　估算本步输入，预留输出与余量，超预算时停止发送，正常返回后核对实际用量。
- [x] **4. 按 Turn 裁剪历史消息**　按预算保留最近的连续轮次，保护当前轮的工具调用和结果。保留完整 Session，按记录的起始轮次和请求序号还原输入。
- [x] **5. 手动压缩会话历史**　在空闲时通过 LLM Service 生成摘要，记录覆盖范围与用量。后续请求将摘要纳入预算，保留系统提示词及新消息，验证原始历史和旧请求仍可还原。
- [x] **6. 自动压缩与历史保留策略**　按 Token 用量触发压缩，按完整轮次保留最近的原文，保护当前轮的工具调用与结果。压缩成功后重新构建上下文，未采用摘要时继续按预算裁剪。
- [x] **7. 长工具结果预览与按需读取**　保留完整工具结果，按页向模型提供内容，支持在当前会话中继续读取。确认后续页面不会重复截短，失败结果和短结果保持原样。
- [x] **8. 历史工具结果裁剪**　在生成摘要前缩短已进入上下文的长工具结果，重新估算输入，保留原文及历史请求记录。

## 第五阶段　持久化与会话服务

- [x] **1. SQLite 持久化与跨进程恢复**　复用 `SessionDataService`，将会话头和有序事件写入 SQLite。启动新进程后按 ID 恢复会话，继续对话并核对请求历史。
- [x] **2. SessionController 与会话列表**　从存储只读查询会话，结合运行时状态排序展示。复用已启动的 Agent，按需恢复选中的会话，在终端继续对话。
- [x] **3. 会话标题与自动命名**　从首条有效用户消息生成临时标题，通过独立模型请求自动命名，支持手动改名。将标题事件写入 SQLite，在会话列表中读取最新标题。
- [x] **4. 会话级模型切换**　由 Provider 声明可选模型，SessionController 校验并记录会话选择。每个 Step 固定本次请求的模型，在主请求使用的模型发生变化时加入切换提示。
- [x] **5. 会话 Preset 选择与锁定**　通过预设组合提示词、环境信息和工具可见性。在使用已记录预设的首轮开始前允许切换，之后锁定。重启时恢复已记录的预设，保留独立的模型选择。
- [x] **6. 会话分支（Session Fork）**　按已结束的轮次选择分支点，将新会话头、继承的事件和分支标记一并写入 SQLite。通过新 Agent 继续对话，验证原会话与分支互不覆盖。

**暂缓**　轮次中途分支与工具调用中断修复暂不排课。保留按已结束轮次分支的功能。当前进程异常退出后，[恢复逻辑](./src/session/repair.ts) 会补齐 Step 和 Turn 的结束事件，但不会补齐缺失的工具结果。

## 第六阶段　工程化与运行分析

- [x] **1. 模型请求超时与有限重试**　按 Provider 配置单次超时、总时限和重试间隔。主请求仅在输出正文前遇到临时故障时重试，不重复执行工具。区分用户取消与最终失败。
- [x] **2. 限流与并发控制**　多个会话同时请求模型时限制并发，支持取消排队中的请求，处理服务端限流。
- [x] **3. Trace 与成本分析**　沿一次提问追踪各个 Step、工具调用、模型请求和重试，区分主对话、自动命名和压缩的用量与成本。
- [x] **4. 提示词版本与密钥管理**　定位请求使用的提示词版本，区分环境配置与敏感凭据，检查日志和会话记录中是否泄露密钥。

## 第七阶段　工具执行与权限控制

沿用已有的依赖读取工具，从只读查询扩展到可审批、可取消、能核对结果的操作。用工作区练习资源隔离，把相同思路迁移到按用户、租户或订单授权的业务工具。

- [ ] **1. 会话工作区与工具执行上下文**　[会话创建](./src/plugins/session-controller.ts) 已保存 `cwd`，但[依赖工具](./src/plugins/tool-read-dependencies.ts)和[系统提示词](./src/plugins/system-prompt.ts)使用应用目录。按调用传入当前会话的工作目录与取消信号，用两个项目验证读取、恢复和分支。
- [ ] **2. 受限的文件读取与搜索**　允许模型在授权工作区内定位文件，限制可读范围和结果大小。复用已有的工具结果分页，验证访问被拒时模型能调整下一步。
- [ ] **3. 工具策略与人工审批**　把模型可见性、执行时授权与审批分开。按调用选择允许、拒绝或询问，由程序传入审批答复。未获批准时保持资源不变，并将结果反馈给模型。
- [ ] **4. 文件修改与结果回验**　先读取目标，批准后按预期版本修改。文件已发生变化时让模型重新读取，避免覆盖他人修改。核对实际差异并记录结果。
- [ ] **5. 受限命令与进程生命周期**　以执行已授权的项目检查为例，限制程序、参数、工作目录与环境，保留退出码及受限输出。停止任务时取消执行，核对子进程已退出。

## 第八阶段　任务编排与可靠完成

以「检查一个项目，提出修改，获得批准后执行并核对结果」为连续任务。区分单轮结束、工作暂停与目标达成。

- [ ] **1. 项目指令与上下文来源**　按工作区读取适用的项目说明，跟踪内容变化和预算。区分应用规则、项目指令、用户输入和工具返回的资料，能从历史还原请求。
- [ ] **2. 计划、澄清与人工决策**　先只读调查，缺少业务信息时等待答复。用程序给出补充信息或拒绝方案，观察后续步骤如何改变。将必须由应用保证的顺序和权限写进执行逻辑。
- [ ] **3. 跨轮目标与停止条件**　在会话中保留目标、进展与待办。通过 Inbox 衔接下一轮，处理无进展的重复调用、预算用尽和主动暂停。恢复会话时能继续未完成工作。
- [ ] **4. 结构化结果与任务验收**　用已有 Zod 校验结果字段，结合文件实际内容、工具结果或业务记录判断完成状态。覆盖模型宣称完成但检查失败的情形，决定继续修正、请求帮助或明确失败。
- [ ] **5. 后台任务与恢复**　将长耗时操作交给后台任务，按归属会话查询进度、取消并收取结果。区分可重试的读取与可能已经生效的操作，恢复时先核对状态，避免重复执行。

## 第九阶段　扩展能力与业务实战

用同一套 Agent 运行时完成可迁移的业务任务。每次只在实际需要时增加一种能力。

- [ ] **1. Skills 与按需加载**　先提供技能名称和说明，任务需要时再加载操作指引与资源。观察加载前后模型输入、工具选择及 Token 开销。
- [ ] **2. MCP 与外部工具**　接入一个本地 MCP 服务，将发现的工具注册到已有工具服务，复用权限、取消和结果处理。断开连接后撤销失效工具。
- [ ] **3. 子 Agent 与任务委派**　将独立的只读调查委派给上下文隔离的子 Agent，限制权限和预算。父 Agent 收取结果，处理取消和部分失败，并对最终结论负责。
- [ ] **4. 无界面业务实战**　示例任务为处理一张项目变更工单。接收结构化输入，查询资料，必要时澄清，提出方案，审批后执行，核对实际状态并返回结构化结果。用正常完成、拒绝执行和中途恢复三种场景对照 Trace、耗时与成本，解释哪些步骤由代码控制、哪些交给模型。
