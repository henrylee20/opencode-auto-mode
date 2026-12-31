# OpenCode Auto Mode

给 OpenCode v2.6.7 的交互会话加一道执行前审查，借鉴 [Claude Code Auto Mode](https://code.claude.com/docs/en/permission-modes) 的两阶段分类。比如要求“修复测试，先别推送”时，审查模型可以拦下推送并告诉 Agent 原因，让它在同一轮继续跑测试。

> **只配合 JS TUI 默认的 `prompt` 逐项询问模式使用。**
> 不要在 `cli.json` 或启动时传入的 CLI 配置中把 `session.permissions` 设为 `autoaccept`。不要用 `--auto`、`--yolo`、`--dangerously-skip-permissions` 启动 TUI 或 `opencode run`，包括 `opencode run --auto`。关闭桌面端自动接受。
> [真实 TUI 实测](docs/stage1-findings.md)中，同一请求在 `prompt` 下等到按键才写入文件，`autoaccept` 下无人按键就写入了文件。插件的告警不会关闭自动接受。

## 安装和启停

运行下面的命令安装，它会把插件加入用户配置 `~/.config/opencode/opencode.jsonc` 的 `plugins` 数组。

```sh
opencode plugin add github:henrylee20/opencode-auto-mode
```

把插件放在 `plugins` 数组末尾。如需固定版本，在包名后加 `#<commit>`。

`options.model` 可选。安装后在 TUI 输入 `/auto-mode`，从当前项目可用的对话模型中选择审查模型。选择保存在 OpenCode 服务端，所有未锁定的项目共享，重启后仍然有效。没有配置也没有选择模型时，插件不介入权限决定。

如需锁定审查模型，把插件条目改成下面的形式，将 `provider/model` 换成已配置的对话模型。此时 `/auto-mode` 只显示锁定的模型。

```jsonc
{
  "plugins": [
    { "package": "github:henrylee20/opencode-auto-mode", "options": { "model": "provider/model" } }
  ]
}
```

- **确认启用**　在 TUI 用 `/plugins` 确认加载。客户端 RPC `opencode-auto-mode` 的 `status` 方法返回启用状态 `enabled`、当前模型 `model`、配置锁定状态 `locked` 和自检结果 `warnings`。切换模型后，下一次权限检查会重新自检。
- **更换模型**　用 `/auto-mode` 重新选择，所有未锁定的项目从下一次审查起使用新模型。已锁定时，修改 `options.model` 并保存，等插件自动重载。禁用文件监听时请重启服务。
- **关闭审查**　在 `/auto-mode` 中选「关闭审查」，清除全局选择。已锁定时，先删除 `options.model` 并等待插件重载。如果之前保存过全局选择，还需在 `/auto-mode` 中清除它。也可以移除整个插件条目。

**打开不可信仓库前，必须在启动服务前设置 `OPENCODE_CONFIG_PROJECT_DISABLE=1`。** 已运行的服务需带此设置重启。它会同时禁用项目配置和项目指令文件。

项目配置可以用 `"-opencode-auto-mode"` 移除插件，用 `options.model` 锁定为其他审查模型，或添加直接放行规则。如果项目重复声明同一插件却不带选项，用户配置中的模型锁定会失效。此时插件改用全局选择，没有全局选择时就关闭审查。后加载的插件仍可改写决定，只使用可信插件。

## 哪些操作会被拦下

| 请求 | 处理 |
| --- | --- |
| 原生拒绝或询问 | 保留原决定，不送审 |
| 关键路径删除、经符号链接写入受保护路径、MCP 事件订阅、无法关联调用、疑似凭据 | 转人工 |
| Code Mode 内委派子任务 | 拒绝，提示直接用 `subagent` |
| 用户具体放行、项目内常规文件操作、内置工具读取项目外文件、本地只读 Shell 白名单、提问、待办、本地技能、MCP 列表查询 | 放行，受保护路径写入除外 |
| 其余 Shell、项目外或受保护路径写入、网页、MCP、Code Mode、直接委派、跨会话创建和投递、其他插件工具 | 按完整输入审查，WebFetch 每跳重审 |

宽泛放行仍按默认权限处理。模型配置无效、必需证据缺失或超出 64 KiB 时转人工。超时或审查异常按拒绝计，连续第 3 次或累计第 20 次拒绝起转人工。**无法等待人工确认时一律拒绝**，包括 WebFetch 和跨会话委派的询问。

审查材料优先完整保留待审动作、当前上下文中的用户原话和委派、项目指令及环境信息。剩余空间最多容纳最近 40 条工具调用，每条最多 4 KiB。超长参数保留首尾，省略整条调用时会提示审查模型。

## 成本、隐私与限制

每次分类向所选模型发送一至两次请求，共用 10 秒，可能产生费用。仅当命令可能丢弃未提交的工作、命令无法解析或审查对象为 Code Mode 脚本时，才附上版本控制状态。凭据检测可能遗漏敏感信息。插件默认不把原始输入、结果或模型回复写入日志。

历史排除内置 `read`、`glob`、`grep` 查询，保留 Shell 调用。子会话只从上级继承用户原话和委派。会话压缩后，审查模型看不到压缩前的历史和压缩摘要，早先的用户限制可能丢失。

**执行后警告只覆盖 WebFetch 文本和直接 `subagent` 的报告。** 插件另发一次无工具请求，最多检查原文前 8 KiB，不附用户授权或会话历史。疑似凭据会跳过发送。发现可疑指令、检测失败或有未检查内容时，插件在发给主模型的请求中给原文加提示，界面和会话存储保留原文。[查看实测记录](docs/stage1-findings.md#阶段三)

- 告警只检查本机 JS TUI 启动时的设置，无法发现其他客户端、运行中切换或区分人工和自动回复。Rust TUI、网页、桌面端和 `run` 不受此提示保护。
- 与 Claude Code 相比，插件无法识别“始终允许”的来源或 MCP 交互标记，人工询问无倒计时。Code Mode 只审整段脚本，运行时值可能未知。尚未用真实模型抽查误拦和漏拦。
- 只覆盖接入的权限检查和委派入口。其他插件直接执行的代码及无人值守运行不在保证内。敏感环境仍需沙箱和最小权限。

开发验证用 `bun run typecheck` 和 `bun test`。集成测试需要 PATH 中的 OpenCode v2.6.7、Git 和本地回环网络，使用临时仓库和假模型，无需个人密钥。
