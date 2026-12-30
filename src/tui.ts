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
    const { output } = await ctx.client.rpc.call({ rpcID: rpc.id, method: "status", location, input: {} })
    if (!output.enabled || output.warnings) off()
    if (output.enabled) {
      const file = Bun.file(join(Global.Path.config, "cli.json"))
      const local = localWarnings(await file.exists() ? await file.text() : "{}", process.env.OPENCODE_CLI_CONFIG_CONTENT, process.argv)
      warn([...local, ...output.warnings ?? []])
    }
    return off
  },
} satisfies Plugin.Definition
