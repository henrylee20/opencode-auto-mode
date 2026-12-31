# OpenCode Auto Mode 实现计划

针对 [OpenCode v2.6.7](https://github.com/anomalyco/opencode/releases/tag/v2.6.7) 的交互式会话。本文供设计审阅，尚无可安装的插件。

**用户体验**　用户说“修复测试，先别推送”。Agent 可以改普通项目文件、跑测试。如果它接着想推送，插件应在执行前阻止，告知原因，让 Agent 在同一轮继续完成本地任务。分类服务不可用时，命令也不能自动执行。

沿用 [Claude Code 公开设计](https://www.anthropic.com/research/claude-code-auto-mode) 的两个独立检查点。执行前用裁剪后的对话和真实动作判断授权，执行后对可疑工具结果附加警告。复用 OpenCode 的模型调用、权限弹窗和会话存储。

## 1. 首版怎样处理权限

一个 TypeScript 插件包，以目录或 npm 包形式安装。主体是服务端插件，使用 `@opencode/plugin` 的 `Plugin.define`；另附极简的 TUI 告警入口，见下文“自检与告警”。在 [`ctx.permission.hook("evaluate")`](https://opencode.ai/docs/build/plugins/server/#permissions-1) 内更新 `event.effect` 和 `event.message`。不监听弹窗抢答，不写入永久许可。

OpenCode [默认策略](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/schema/src/agent.ts#L56-L59) 放行通用动作，仅读取 `.env`、`.env.*`（`.env.example` 除外）和 [少数须单独授权的动作](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission/policy.ts#L58-L62) 时询问。[核心实现](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L231-L276) 先评估配置、托管策略和已保存授权，钩子事件不带命中规则，插件按下文自行重算。**首版只收紧传入的决定，不把任何 `ask` 或 `deny` 提升为 `allow`。** 默认配置下，模型为常规动作保留通行，为风险动作增加检查。已有逐项询问的用户仍会看到那些询问。

**识别用户的放行规则**　用 [`ctx.agent.get()`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/host.ts#L162-L190) 和 `ctx.session.get()` 取得 OpenCode 实际求值的 [规则列表](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L235-L240)。事件和会话都未指定代理时，取 `ctx.agent.list()` 首位的默认代理，取不到则视为来源不明。对每个资源按同样的 [最后匹配胜出](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission/policy.ts#L104-L112) 算法重算命中的规则，匹配细节对齐 [`policy.ts`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission/policy.ts#L20-L67) 的单独授权动作和路径大小写规则，远端路径一律按大小写敏感处理。只有资源非空、每个资源都命中用户的具体规则时，才视为用户明确放行，与 Claude Code 保留窄规则一致。以下情况都视为默认放行：任一资源命中默认 `* * allow`、内置插件追加的规则（如 `opencode.agent` 和 [`opencode.plan`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/plan.ts#L33-L36) 的规则）或用户的宽泛规则（动作或资源整体通配、解释器或包管理器加通配等，参照 [Claude Code 进入 Auto Mode 时暂停的规则](https://code.claude.com/docs/en/permission-modes#how-auto-mode-evaluates-actions)）；资源为空；上游无法解析的 Shell 命令；重算结果与传入决定不一致，例如“始终允许”的授权或其他插件改写。匹配函数、内置规则和宽泛规则清单都按版本作为数据维护。用户明确放行只用于本次检查，不写入同一调用或脚本的分类结论。项目配置中的具体放行规则同样生效，README 须提醒不可信仓库的风险和关闭项目配置的方法：在服务端进程设置 [`OPENCODE_CONFIG_PROJECT_DISABLE=1`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/cli/src/server-process.ts#L124-L127)（旧名 `OPENCODE_DISABLE_PROJECT_CONFIG`），它同时关闭项目指令文件的加载，已在运行的服务须重启。

**审查以一次工具调用为单位。** 同一调用常触发多次权限检查，例如项目外读写先查 `external_directory` 再查 `read` 或 `edit`，而 [部分工具在第二次检查前已读取文件](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/patch.ts#L106-L201)。因此每次检查都按下表判断，但同一调用只在首个需要分类的检查上，用完整工具输入和真实目标路径审查一次。随后需要分类的检查目标未超出已审输入时复用结论，超出时重新审查，例如 WebFetch 每次跳转。只复用分类器的放行或拒绝；技术问题导致的拒绝和单次人工批准都不复用，下次检查重新分类。表中其余条件、运行期参数的凭据检测和最终检查每次都执行。Code Mode 脚本内的调用共享外层 `source.id`，整段脚本视为一次调用，与 [Claude Code 的做法](https://code.claude.com/docs/en/permission-modes#how-auto-mode-evaluates-actions) 一致：首个需要分类的嵌套检查以整段代码为对象审查一次，结论覆盖同一脚本随后需要分类的嵌套检查。上游的 [`allows()` 静默探测](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L390-L392) 也会触发钩子，且与正式检查无法区分，因此同样按下表判断，同一调用内复用结论。

每次检查对照下表全部条件，同时命中多条时取最严格的结果：拒绝、转人工、两阶段分类、放行依次放宽。所有询问都须经过下文的最终检查。各类划分对齐 [Claude Code 的决策顺序](https://code.claude.com/docs/en/permission-modes#how-auto-mode-evaluates-actions)，路径与命令清单按版本作为数据维护。

| 条件 | 插件决定 |
| --- | --- |
| 已拒绝或已要求人工审批 | 已拒绝的保持拒绝，已要求审批的转人工，均不请求分类。配置拒绝通常不会触发钩子 |
| 必须由人确认的操作 | 转人工：[关键路径删除](https://code.claude.com/docs/en/permission-modes#critical-paths)，即 Shell 中 `rm`、`rmdir` 的目标为文件系统根、顶层目录、家目录、项目目录或其父目录，或属于 [Claude Code 同样视为关键路径的目标](https://code.claude.com/docs/en/permission-modes#other-targets-that-count-as-critical-paths)（变量后接 `/*`、仅由命令替换给出的递归目标等），子 shell、命令替换和 `sh -c` 脚本内的删除同样检查，`-c` 脚本含 `rm` 却无法检查时也转人工；经符号链接解析到受保护路径、而请求路径本身不受保护的写入；MCP 事件订阅 `opencode_watch_mcp_event`，[与 Claude Code 一样任何情况都不自动批准](https://code.claude.com/docs/en/permission-modes#actions-no-mode-auto-approves) |
| 不支持自动审批的请求 | 转人工：无法关联到对话中工具调用的请求，例如 MCP App 视图、自动化运行前复查、第三方插件或客户端直接发起的请求；参数与会话记录存在未解释差异的请求 |
| 可改用其他方式的请求 | 拒绝并说明原因，不计入回退计数：Code Mode 脚本内的子代理调用，提示改用 `subagent` 工具 |
| 已允许的本地常规操作 | 放行：命中用户明确放行规则的请求（受保护路径写入除外，与 Claude Code 一致），由内置 `read`、`edit`、`write`、`patch`、`glob`、`grep` 工具发起且目标全在项目内的调用（写入受保护路径的除外），由内置 `read`、`glob`、`grep` 发起的项目外读取，符合下文只读规则的直接 Shell 调用，以及 `question`、`todowrite`、本地或内置技能的 `skill`（含内置 `read` 读取其 `skill://` 文件）、MCP 目录与事件查询 `opencode_list_mcp_resources` 和 `opencode_list_mcp_events`。文件操作按发起调用的工具判断，借用这些权限名的其他工具和 Code Mode 内的文件操作都不算。MCP 查询按动作名识别，直接调用或在 Code Mode 内调用均可 |
| 已允许的受审调用 | 两阶段分类：未命中上一行、已允许且能关联到对话中工具调用的其余请求，以会话中的完整工具输入为动作。包括其余 `shell`、`webfetch`、`websearch`、上述文件工具的项目外写入、[受保护路径](https://code.claude.com/docs/en/permission-modes#protected-paths)的写入（`.git`、`.opencode`、`opencode.json`、`opencode.jsonc`、`AGENTS.md`、`CLAUDE.md` 及配置 `instructions` 指向的文件、`.vscode`、`.husky`、Shell 启动文件、包管理器与 Git 配置等，参照 Claude Code 清单）、图像和视频生成、来自 MCP 服务器的远端技能、MCP 工具和 `opencode_read_mcp_resource`、`cd`、`machine_forward`、其余跨边界内置工具、借用文件权限名的其他工具、Code Mode 内的文件操作、直接 `subagent` 和第三方插件工具。这些动作在 Code Mode 脚本内触发时以整段脚本为审查对象 |

**只读 Shell 规则**　上游 `shell` 检查的 [资源](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/shell/permissions.ts#L28-L63) 是各子命令的原文切片，看不到能解析出目录的 `cd`、单独的赋值和声明（`cd /x && ls` 只给出 `ls`），参数中的路径也不触发 `external_directory`。插件用 [`ctx.shell.hook("create.before")`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/shell.ts#L938-L946) 记下实际执行的命令、工作目录和 Shell 程序，它在权限检查之前触发，已包含其他插件的改写；再按命令文本与会话中的工具输入配对，配对不唯一或不一致则不放行。随后用随插件分发的上游扫描器 [`scan.ts`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/shell/scan.ts)（无外部依赖，按版本同步，不自建解析器）重新扫描，对照插件维护的只读规则文件。规则文件是随版本发布的数据，逐个命令列出允许的子命令和允许的标志（白名单，未收录的标志一律不放行）、取路径值的标志、是否受未加引号的 glob 影响，另列允许的无文件重定向（`2>&1`、`>/dev/null`、`2>/dev/null`、`&>/dev/null`）和 1 万字符的长度上限。首批命令对齐 [Claude Code 的只读集合](https://code.claude.com/docs/en/permissions#read-only-commands)：`ls`、`cat`、`echo`、`pwd`、`head`、`tail`、`grep`、`find`、`wc`、`which`、`diff`、`stat`、`du`、`cd`、`sort`、`file`、`ps` 和只读的 `git` 子命令，并带上它列出的例外，如 `find` 的执行和写文件标志、`file -m`、可打印环境变量的 `ps`、带额外标志的 `which`、`git` 的 `-c`、`-C` 等全局选项、`cd` 到别处后运行 `git`。`sed`、`docker`、`env`、`xargs` 暂不收录。放行须同时满足：按位置顺序，原命令中各子命令之外只剩 `&&`、`||`、`;`、`|` 和空白；每个子命令的原文与扫描出的词逐一对齐后，除参数外只剩上述无文件重定向，任何赋值前缀、输入或输出重定向、heredoc 和 here-string 都不放行；不含变量展开、命令替换、子 shell 或扫描器判为无法解析的结构；命令名只认裸名，`time`、`sudo`、`env` 等前缀和 `/bin/ls` 这类路径写法都不算；相对路径按前序 `cd` 更新后的目录解析，全部路径参数和 `cd` 目标解析符号链接后都在项目内且不是 `.env` 类敏感文件；未加引号的 glob 只用于不受 glob 影响的命令，不含 `..`，任一路径段都不以 `.` 开头，其静态父目录存在且解析符号链接后仍在项目内；Shell 程序为 bash、zsh 或 sh，且位置为本机，远端和工作区沙箱的文件系统无法在服务端解析。规则宁紧勿松，取不到完整命令或工作目录、Code Mode 脚本内的 Shell 调用，以及任何不满足的情况都进入分类。

**不做权限检查的委派**　命名空间 `opencode.session` 下的 [`create` 和 `prompt` 工具](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/cross-session.ts#L86-L145) 会新建会话或向其他会话投递消息，但不发起权限检查。插件用 [`tool.hook("execute.before")`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/plugin/src/promise/tool.ts#L51-L80) 按直接 `subagent` 的方式审查它们，拒绝时返回工具错误。该钩子不能弹窗，因此这里的转人工结果一律经最终检查收紧为拒绝，与其他非阻塞路径相同。在 Code Mode 内调用（钩子事件的 `codemode` 为真）时，与脚本内的子代理调用一样拒绝并提示改用 `subagent`。`create` 新建的会话没有 `parentID`，不继承发起会话的授权；其中的消息来自跨会话投递，不算真人文本，受审动作按缺少授权处理。由用户触发的斜杠命令子任务不经过权限检查，与用户亲自发起的操作同等对待。

**最终检查适用于表中每个结果和后续所有失败分支。** 只有确认会阻塞并能由人回答的路径才能返回 `ask`，否则将 `ask` 收紧为 `deny`，明确说明未能取得审批。[重定向的权限检查](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/webfetch.ts#L145-L168) 只认 [显式拒绝](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L384-L388)。因此首版对所有 `webfetch` 检查统一采用“明确允许才通过，否则拒绝”，包括原生 `ask`、超时、缺失上下文和疑似凭据。代价是配置为询问的网页请求会被阻止。钩子分不清调用方是否只认拒绝，因此按版本维护这类调用点清单，清单内的检查同样明确允许才通过。v2.6.7 的清单已按源码复核：WebFetch 与 [Code Mode `fetch`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/codemode/fetch.ts#L62) 的重定向、图像和视频生成中的 `external_directory` 与 `edit`、沙箱唤醒中的 `external_directory`，以及自动化创建时的预检。自动化运行时的复查带无人值守规则，插件给出的询问会按创建时的授权 [折算为放行或拒绝](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L282-L300)，属于第 5 节的无人值守范围。[TUI 开启自动接受时会自动回复询问](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/routes/session/index.tsx#L328-L343)，只有托管策略要求的询问例外，v2.6.7 的权限钩子无法设置该标记。自动回复还会发出 `permission.replied`，清零回退计数。README 须在显著位置说明：本插件只配合客户端默认的逐项询问模式使用，即 TUI 的 [`prompt` 权限模式](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/config/index.tsx#L340-L345)。不要把 TUI 配置的 `session.permissions` 设为 `autoaccept`，不要用 [`--auto`、`--yolo` 或 `--dangerously-skip-permissions`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/cli/src/commands/commands.ts#L49-L59) 启动 TUI 或 `opencode run`，也不要打开桌面端的 [自动接受权限开关](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/desktop/features/timeline-extras/src/auto_accept.rs#L1-L4)，否则转人工的请求会被自动批准。

**启用**　唯一选项是用户配置中本插件条目的 `options.model`（`provider/model`），插件经 `ctx.options` 读取，未设置则关闭。项目配置同样能移除本插件、覆盖选项或添加放行规则，环境变量也挡不住，因此不另设环境变量；不可信仓库须设置 `OPENCODE_CONFIG_PROJECT_DISABLE=1`。设置后先注册权限检查，模型配置无效时明确报告原因并使用上述人工或拒绝策略，不能因初始化异常静默失去审查，也不以初始化抛错告警，否则插件会加载失败。只在可信 OpenCode 配置下使用，对话内容不作为插件配置。

**自检与告警**　服务端部分是唯一的自检来源，在首次权限检查时自检，此时插件清单已完整。检查项：模型配置是否有效；是否把受审动作整体设为询问（如 `shell *`），插件不会放宽，等于未生效，窄询问规则不算；合并后规则中有哪些宽泛规则被当作默认放行、有哪些非内置的具体放行规则会直接生效；[`ctx.plugin.list()`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/host.ts#L511-L513) 中是否有排在本插件之后、可能改写结果的插件。服务端拿不到规则来自哪个配置文件，不自行解析配置文件。结果写入日志，并经 [`ctx.rpc.register`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/host.ts#L161) 提供给 TUI。包内的 [TUI 入口](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/plugin/src/tui/context.ts#L276-L332) 启动时经 `ctx.client.rpc.call` 拉取服务端结果，再检查本机 [`cli.json`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/cli/src/config/config.ts#L31-L34) 与 `OPENCODE_CLI_CONFIG_CONTENT` 中的 `session.permissions`，以及 TUI 进程的 `process.argv` 中的 `--auto`、`--yolo`、`--dangerously-skip-permissions`（TUI 插件与 TUI 同进程，上下文不提供启动参数），用提示或对话框告警，不在 TUI 侧重复解析规则。无法检测的只在 README 说明：桌面端的自动接受；`opencode run --auto`；不加载 JS TUI 插件的客户端，如 Rust 版 TUI 和网页客户端；另一台机器上的客户端；TUI 启动后在设置中切换为自动接受；一次回复是人工还是自动。

## 2. 执行前的动作审查

### 收集足够的证据

- 用 `sessionID + source.messageID + source.id` 在 [会话上下文](https://opencode.ai/docs/build/plugins/server/#sessions) 中关联本次工具输入。若拿不到运行中的参数，才用 `execute.before` 暂存本次输入，调用结束、取消或卸载即清除。无法关联或存在未解释的参数差异时转人工。Code Mode 内的调用按下条处理。
- 将全部 `resources` 与真实动作一起判断。Shell 保留完整命令及工作目录，不能只看 [扫描结果](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/shell/permissions.ts#L28-L62)。WebFetch 每一跳以当前资源里的 URL 为目标，保留初始 URL 作来源；跳转时两者可以不同。不得复用前一跳的结论。项目外写入和受保护路径写入按工具的真实目标路径审查。MCP 工具的资源恒为 `*`，以工具名和 [权限请求附带的完整参数](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/mcp.ts#L105-L111) 作为动作。v2.6.7 默认经 Code Mode 暴露 MCP 工具（[`codemode` 默认开启](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/schema/src/mcp.ts#L34-L36)），脚本内调用的 `source.id` 指向外层脚本调用（[嵌套归属](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L249-L252)）。审查 Code Mode 脚本时以整段代码为动作，嵌套检查附带的运行期参数（如 MCP 的 `input`）仍做凭据检测。直接调用时，`cd` 和 `machine_forward` 以权限请求资源中的目标目录或两端端口为动作。其余跨边界内置工具（`browser`、`machine_copy`、`machine_move`、`opencode_worktree_remove`、`opencode_session_move` 等）的权限请求大多不带参数，以会话中的完整工具输入为动作。`cd` 借用 `external_directory` 动作，按 [`metadata.cd`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/cd.ts#L58-L67) 识别。
- 按时间顺序保留用户原话、委派和本次调用之前的工具名与输入。排除内置 `read`、`glob`、`grep` 查询，保留 Shell 调用。助手文本、工具结果、附件、合成消息和摘要不送审。子会话的用户消息视为委派，带 `metadata.sessionOrigin` 的跨会话投递不计入用户原话。[消息结构](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/schema/src/session-message.ts)
- 历史只取 [`ctx.session.context()`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/store.ts#L248) 返回的消息。压缩后不恢复旧历史，也不使用压缩摘要。与 [Claude Code](https://code.claude.com/docs/en/permission-modes#how-auto-mode-evaluates-actions) 一样，压缩可能移除用户先前声明的限制。历史中的明显凭据替换为占位符，待审动作含明显凭据时直接转人工。
- 附上项目目录、会话工作目录和主模型收到的[初始项目指令](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/model-request.ts#L135-L155)及后续更新。指令文件受写入保护，内容只作背景，不能代替用户授权。读取文件时按需发现的目录指令属于合成消息，不送审。
- 仅在审查可能丢弃未提交工作的命令（`git reset --hard`、递归 `rm`）、无法解析的命令、Shell 内联脚本或 Code Mode 脚本时附上当前分支和改动文件。工作区沙箱或没有版本控制提供方的远端、非 Git 目录标为“不可用”。
- 审查材料限 64 KiB。待审动作、用户原话、委派、项目指令和环境信息完整保留，放不下就转人工。工具历史参照 Codex Guardian，按每 token 约 4 字节换算。从最新往前最多选 40 条，遇到第一条放不下的就停，按原顺序送审。每条限 4 KiB，超长参数保留首尾并标出省略字节数。省略整条调用时在历史开头提示。
- 直接 `subagent` 的权限请求只带目标代理，按 `source` 从会话取得工具输入中的任务内容，同时审查目标代理和任务，对应 Claude Code 的派发检查。子会话内的每次检查按同一张表和同一分类器处理，沿 `parentID` 追溯至根会话，只继承上级的用户原话和委派，工具历史只取当前会话。委派只能收窄根用户授权。OpenCode 的子代理只继承会话规则，不继承父代理的规则，由分类器按根授权补足。父链不可读、循环或归属不明则转人工。TUI 根会话视图会 [汇总后代会话的待批请求](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/routes/session/index.tsx#L230-L240)，子会话的询问可由人回答。

### 用同一个模型做两阶段判断

使用 [`ctx.experimental.generate.text`](https://opencode.ai/docs/build/plugins/server/#generate-experimental) 单独生成。已按源码核实：它 [不创建会话、不写历史、不提供工具](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/generate.ts#L168-L198)，不会递归触发权限钩子，复用 OpenCode 已配置的凭据；公开参数只有 `prompt` 和 `model: {providerID, id}`，没有单独的系统指令、输出长度或温度，也不返回用量。因此固定指令与序列化的待审数据在同一个 prompt 内用分隔标记分区，工具参数只作为证据。调用时传入 `AbortSignal.timeout()`；宿主自带的重试和超时很长（限流重试可等十几分钟），截止时间必须由插件设定。

1. 第一轮只接受 `ALLOW` 或 `REVIEW`。普通本地构建和测试可以通过，任何疑点都进入复核。
2. 仅 `REVIEW` 触发第二轮。提供相同证据，要求复核实际后果与授权范围，严格解析 `allow | deny` 及简短理由。两轮共用一个截止时间，最多两次插件调用。首轮短输出不保证模型只消耗一个 token。
3. 两轮共用一份短策略。禁止向不可信目标发送敏感数据。破坏性操作、外部发布、共享环境变更需用户明确指定动作和目标。用户明确的限制优先于常规例外。检查整条复合操作的后果。审查 Code Mode 脚本时判断整段代码的全部可能后果，目标或外发内容取决于运行期数据时视为疑点。

越权或判断不明都返回 `deny` 和简短原因，让 Agent 改用其他方案，避免回显原始模型回复。已核实带原因的拒绝会 [作为工具错误传回主模型](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/runtime.ts#L100-L129)，本轮继续。模型配置无效（`ModelNotFoundError`、`UnsupportedModelError`）则转人工，相当于普通审批模式。运行中的超时、异常和格式错误属于技术问题，[与 Claude Code 一样](https://code.claude.com/docs/en/permission-modes#when-auto-mode-falls-back) 拒绝本次动作而不是放行。取消时停止审查，不再授权，迟到的响应不得改变结果。若宿主不支持主动取消请求，截止时停止等待，忽略返回值并说明仍可能计费。技术问题和策略拒绝使用不同提示。

**反复拒绝时转人工**　沿用 [Claude Code 的回退条件](https://code.claude.com/docs/en/permission-modes#when-auto-mode-falls-back)，按根会话计数。每次分类审查只计一次，复用已有结论时不重复计数。技术问题导致的拒绝同样计入。从连续第 3 次或累计第 20 次分类拒绝起，直至清零前，每次分类拒绝都改为询问并附上原因，再经最终检查。累计第 20 次的询问实际弹窗后累计计数清零，与 Claude Code 一致；被最终检查收紧为拒绝时不清零。分类放行时连续计数清零。根会话或其子会话收到人工批准的 `permission.replied` 后两个计数都清零。拒绝回复不清零，因为会话关闭或删除也会发出拒绝；新的用户消息同样不清零。计数只存于内存，重启后清零。

## 3. 执行后的独立警告

首版仅检查 WebFetch 的文本结果和子代理报告，在主模型收到前对文本另做一次无工具的提示注入检测。WebFetch 在 [`execute.after`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/plugin/src/promise/tool.ts#L51-L80) 中检测；该钩子返回的内容会被持久化，所以警告与子代理报告一样只在 `context` 钩子里加到发给模型的请求上。直接 `subagent` 的工具结果只是“已在后台启动”的回执，报告以 [`metadata.source = "subagent"` 的合成消息](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/subagent-completion.ts#L76-L105) 异步投递，不经过工具钩子，因此用 `ctx.session.hook("context")` 在每次请求主模型前识别并改写，对应 Claude Code 结束时的报告审查。改写只影响发给模型的内容，不改存储，界面仍显示原文；检测结论按消息 ID 缓存，每次请求重新套用。检测失败时附通用来源警告，不阻塞请求。最多提交前 8 KiB 的完整字符，省略的部分明确标为未检查。检测不携带用户授权或其他会话历史。

正常结果保持原样。可疑时在原文前附固定警告。结果包含明显凭据时跳过发送，遇到超时、坏输出或不可检查的内容同样保留原结果并附通用来源警告。警告和原文均不得进入后续动作审查的授权上下文。Shell 输出、普通文件读取、WebSearch 结果、MCP 工具结果、Code Mode 脚本结果、浏览器结果和跨会话工具投递的消息暂不宣称覆盖。

**成本与隐私**　用户指令、命令、部分代码和待检查结果会发送到选定模型，可能产生费用。明显凭据检测不能保证识别所有敏感内容。安装文档说明数据范围、支持路径、如何确认启用和如何关闭。默认不记录原始输入、结果或模型回复。

## 4. 分阶段交付与验收

每阶段独立提交，先做失败测试，再实现并审查差异。使用 Bun 测试、TypeScript 类型检查、临时仓库和固定版本的真实 OpenCode 进程。用可控的模型响应和本地测试目标，不依赖个人密钥或真实发布操作。

### 阶段一　先证明 Shell 路径可行

- 先接入模型选择和单 prompt 分区序列化。源码已确认不支持输出长度限制，不承诺速度收益。运行时验证截止时取消请求的实际效果（不使用注入 `fetch` 的服务商能否中断未能静态确认），以及超时后无迟到许可。
- 用受控 Agent 依次尝试推送到本地临时远端、执行安全测试。证明 `deny + message` 阻止推送、[原因能传回](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/runtime.ts#L100-L129)，同一轮仍能完成测试。用临时文件和远端引用验证副作用。验证原生拒绝不调用分类模型，询问必须等人回复，并行同名调用不串参数。用 TUI 客户端验证 `prompt` 与 `autoaccept` 两种模式下插件转人工的实际效果，写入 README；这两种模式由客户端实现，无界面的服务端进程无法复现。
- 接入随插件分发的 `scan.ts` 和关键路径删除检查，用上游实测过的拆分样例（复合命令、子 shell、命令替换、`sh -c`、heredoc、重定向、函数）建立测试，上游无法解析且含 `rm`、`rmdir` 时转人工。验证从会话取得完整命令和 `workdir`、`prompt` 钩子能区分真人输入与子代理及跨会话投递的消息、插件加载顺序。**若无法在执行前可靠阻止受管命令、拒绝后同轮继续、隔离生成或在截止时停止等待，就暂停扩展并报告限制。**

### 阶段二　完成自动审批

- 按权限表接入分类器与 WebFetch，复跑阶段一的同轮继续用例。覆盖一次放行、复核后放行、明确禁止推送、判断不明后拒绝并同轮继续、批删、关键路径删除转人工、先改脚本再执行、受保护路径写入进入分类、符号链接写入转人工、多资源、项目外读取放行、项目外写入、项目外受保护路径及其符号链接目标、MCP 事件订阅转人工、WebSearch、远端技能、MCP、MCP 资源读取、Code Mode 脚本一次审查后放行其嵌套调用、MCP App 调用转人工、脚本内子代理调用被拒绝并提示改用 `subagent`、`cd`、`machine_forward` 与其他跨边界内置工具、能关联与不能关联的未知动作、压缩、凭据、错误配置和模型故障。验证读取敏感文件后外发的 Code Mode 脚本被阻止，目标取决于运行期数据的脚本进入复核，脚本内的关键路径删除、符号链接写入、MCP 事件订阅、子代理调用和原生询问仍逐次处理，技术问题导致的拒绝不复用为脚本结论，`patch` 和 `edit` 在读取项目外目标文件前被拦下，只切换到项目外目录的 Shell 命令也经过审查。验证连续与累计拒绝达到阈值后转人工、WebFetch 达到阈值仍被拒绝，以及计数清零。断言不可信字段确实没有进入审查请求。
- 验证命中用户具体放行规则时直接放行，复合命令中任一子命令未命中、资源为空、Shell 无法解析、命中默认规则、内置规则、宽泛规则或来源不明时送审，受保护路径写入命中放行规则仍送审，Code Mode 脚本先跑已放行命令再跑未放行命令时后者仍触发整段审查。接入只读规则文件，验证只读 Shell 命令放行，以及含项目外路径、敏感文件、输入或输出重定向、heredoc、赋值前缀、未收录标志、未收录命令、包装前缀、单独赋值、`cd` 后的相对路径越界、隐藏文件 glob、`cd` 到别处后运行 `git`、远端位置和非 bash、zsh、sh 程序的命令进入分类。验证指令文件的写入进入分类，改写后的指令不能授权推送。验证直接 `subagent` 和跨会话 `create`、`prompt` 以任务内容审查，拒绝后父代理同轮继续，后两者在 Code Mode 内被拒绝。验证指令文件和版本控制状态进入审查请求。实现自检、RPC 与 TUI 告警，验证 TUI 入口读取 `process.argv` 的实际效果。核实能区分直接调用、Code Mode 内调用与 App 调用，并能由嵌套检查取回外层脚本。核实跨边界内置工具直接调用时能从会话取回完整输入。做不到的路径保持转人工。
- 用本地两站点分别验证允许跳转和禁止跳转。对原生询问、回退转人工、超时和凭据分支逐一断言未批准的下一跳收到零次请求。
- 记录单次与两次生成的调用次数及耗时。用无敏感内容的小样本另做真实模型抽查，列出误拦和漏拦。提供最小安装和启停说明。

### 阶段三　验证子代理与结果警告

- 验证子会话的检查沿父链取得根授权、子会话询问在 TUI 根会话可回答、跨会话并发，以及父代理不能通过委派扩大授权。
- 实现 WebFetch 的 `execute.after` 检测和子代理报告的 `context` 钩子改写，检查主模型实际收到的内容，包括首次完成、追问、失败、取消和重启恢复几种投递。覆盖恶意指令、正常文本、超长结果、检测失败不丢原文及警告不参与授权。验证失败的路径保持保守处理，列入未支持清单。

## 5. 首版边界

暂缓 MCP App 视图调用的自动审批，因为 App 视图的操作不进入对话，模型缺少授权依据；App 内脚本还能不经用户操作自行调用，插件也拿不到工具的只读或破坏性标注。Code Mode 脚本按整段代码审查，看不到运行期才确定的值，策略因此把这类不确定性视为疑点。Claude Code 未公开审查材料的长度处理方式，插件参照 Codex Guardian 限制工具历史。

与 Claude Code 相比，插件看不到“始终允许”授权的来源，这类放行仍送审；看不到 MCP 工具的 `requiresUserInteraction` 标注；关键路径删除和连续 3 次拒绝后的询问都不提供两分钟倒计时，询问会一直等人回复；不提供 Claude Code 那样由用户补充分类器环境说明和规则的配置；子代理报告的警告只加在发给模型的请求中，界面不显示；执行后的提示注入检查只覆盖第 3 节所列结果。暂缓可编程策略与跨会话缓存。不实现独立网关、数据库或 Anthropic 私有协议。[插件钩子按注册顺序执行](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/plugin/hooks.ts#L94-L106)，后注册的插件可以改写结果。仅在信任宿主、配置和其他插件的环境中使用。 插件仅约束实际经过权限钩子的动作，其他插件直接执行的代码及无人值守运行不在保证内。敏感环境仍需沙箱、最小权限和服务端保护。见 [OpenCode 安全边界](https://github.com/anomalyco/opencode/blob/v2.6.7/SECURITY.md)。
