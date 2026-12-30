import type { Plugin } from "@opencode/plugin/tui"
import { Global } from "@opencode/util/global"
import { join } from "node:path"
import { rpc } from "./check"

const flags = new Set(["--auto", "--yolo", "--dangerously-skip-permissions"])

export function localWarnings(file: string, content: string | undefined, argv: string[]) {
  const permissions = (text: string) => (Bun.JSONC.parse(text) as { session?: { permissions?: string } }).session?.permissions
  const mode = (content ? permissions(content) : undefined) ?? permissions(file)
  const risks = argv.filter(arg => flags.has(arg))
  if (mode === "autoaccept") risks.push("session.permissions=autoaccept")
  return risks.length ? ["会自动批准人工询问，请改用 prompt 模式并停用 " + risks.join("、")] : []
}

export default {
  id: rpc.id,
  async setup(ctx) {
    function warn(messages: string[]) {
      if (messages.length) ctx.ui.toast.show({
        title: "Auto Mode", message: messages.join("\n"), variant: "warning", duration: 15000,
      })
    }

    // The first permission check can happen before or after TUI startup.
    const location = ctx.location
    const off = ctx.client.rpc(rpc).events.on("checked", event => {
      if (location && event.location.directory !== location.directory) return
      warn(event.data.warnings as string[])
      off()
    })
    const status = (location: typeof ctx.location) => ctx.client.rpc.call({ rpcID: rpc.id, method: "status", location, input: {} })

    async function chooseModel() {
      try {
        const location = ctx.location ?? ctx.data.location.default()
        const { output } = await status(location)
        if (output.locked) {
          ctx.ui.toast.show({ title: "Auto Mode", message: `审查模型已由配置文件锁定为 ${output.model}`, variant: "info" })
          return
        }

        const models = ctx.data.location.model
        await models.sync(location)
        const current = output.model as string | null
        const selected = await ctx.ui.dialog.select<string | null>({
          title: "选择审查模型",
          current,
          options: [
            { title: "关闭审查", value: null, footer: current === null ? "当前" : undefined },
            ...(models.list(location) ?? []).filter(item => (item.type ?? "chat") === "chat").map(item => ({
              title: item.name,
              value: `${item.providerID}/${item.id}`,
              category: item.providerID,
              description: item.id,
              footer: current === `${item.providerID}/${item.id}` ? "当前" : undefined,
            })),
          ],
        })
        if (selected === undefined) return

        await ctx.client.rpc.call({ rpcID: rpc.id, method: "setModel", location, input: { model: selected } })
        ctx.ui.toast.show({
          title: "Auto Mode", message: selected === null ? "审查已关闭" : `审查模型已设为 ${selected}`, variant: "success",
        })
      } catch (error) {
        ctx.ui.toast.show({ title: "Auto Mode", message: `切换审查模型失败：${error instanceof Error ? error.message : String(error)}`, variant: "error" })
      }
    }

    ctx.keymap.layer(() => ({
      // Slash completion runs outside the default input mode.
      mode: "global",
      commands: [{
        id: "auto-mode.model",
        title: "Auto Mode — 选择审查模型",
        palette: true,
        slash: { name: "auto-mode" },
        run: chooseModel,
      }],
    }))

    const { output } = await status(location)
    if (!output.enabled || output.warnings) off()
    if (output.enabled) {
      const file = Bun.file(join(Global.Path.config, "cli.json"))
      const local = localWarnings(await file.exists() ? await file.text() : "{}", process.env.OPENCODE_CLI_CONFIG_CONTENT, process.argv)
      warn([...local, ...output.warnings ?? []])
    }
    return off
  },
} satisfies Plugin.Definition
