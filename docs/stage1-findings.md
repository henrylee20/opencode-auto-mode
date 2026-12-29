# 阶段一验证记录

Linux，OpenCode v2.6.7，Bun 1.5.0。测试使用临时 Git 仓库、独立 HOME 和 XDG 目录，以及回环地址上的 OpenAI 兼容假模型。通过 `OPENCODE_FLAGS=-full_codemode` 直接调用 Shell。以下前四项由 `bun test` 覆盖，后四项用临时探针和伪终端另测。

- **已实测**　权限求值时，`session.context` 中能按消息 ID 和调用 ID 读到运行中 Shell 的完整输入，包括命令开头的 `cd . &&` 和相对 `workdir: "tests"`。`create.before` 没有调用 ID，但同一事件对象在 `assert` 前已补上 `env.OPENCODE_SESSION_ID` 和绝对 cwd。两条不同命令并行时各自得到正确决定。命令与 cwd 都相同的两次并行调用也各自送审。
- **已实测**　拒绝推送后，前置标记文件和临时裸仓库引用都未产生。主模型收到了简短拒绝理由，随后在同一轮完成本地测试。原生拒绝没有请求分类器。
- **已实测**　分类请求仅含一条消息且不带工具。两轮共用 10 秒截止时间。故意挂起请求后，假模型端观察到 HTTP 请求中断，主模型收到技术问题提示。随后返回 ALLOW，标记文件仍不存在。其他服务商是否停止计算或计费未能实测。
- **已实测**　关键路径删除和不存在的模型都产生待审批请求。客户端回复 `once` 前文件不存在，回复后才生成。两者均未向假分类模型发送请求。
- **已实测**　`session.hook("prompt")` 能结合 `session.get` 区分三种来源。根会话直接输入没有父会话或来源标记，内置 `subagent` 的会话有 `parentID`，跨会话 `opencode.session.create` 的首条消息有 `metadata.sessionOrigin.sessionID`。这些字段不能证明无标记的输入一定来自真人。
- **已实测**　按“前置探针、本插件、后置探针”配置三个目录插件，加载列表与配置顺序一致。同一次 Shell 权限检查中，前置探针读到 allow，后置探针读到 deny。后续插件仍可改写决定。
- **已实测**　真实 TUI 通过伪终端连接已有待审批请求的会话。设置 `session.permissions=prompt` 后显示 Permission required，等待 3.5 秒仍未执行，按回车选择 Allow once 后才生成标记文件。
- **已实测**　同样条件下设置 `session.permissions=autoaccept`，未按键就生成了标记文件，待审批请求消失。依赖人工把关时必须使用 prompt 模式。
