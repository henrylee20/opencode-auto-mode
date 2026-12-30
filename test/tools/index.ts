import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "test-actions",
  async setup(ctx) {
    await ctx.tool.transform(editor => {
      // Expose the same built-ins directly so the source is the tool, not execute.
      for (const id of ["cd", "machine_forward", "opencode_worktree_remove", "opencode_session_create", "opencode_session_prompt"]) {
        editor.update(id, info => { info.options = { ...info.options, codemode: false } })
      }
      editor.add({
        name: "probe", description: "Request a permission", options: { codemode: false },
        input: { type: "object", properties: { mode: { type: "string" } }, required: ["mode"] },
        async execute(input, { sessionID, messageID, id }) {
          const { mode } = input as { mode: string }
          const source = mode === "unlinked" ? undefined : { type: "tool" as const, messageID, id }
          if (mode === "additional") {
            for (const resources of [["one", "two"], ["two"], ["three"]]) {
              await ctx.permission.assert({ sessionID, source, action: "probe_action", resources })
            }
            return { content: "success" }
          }
          await ctx.permission.assert({
            sessionID, ...(source && { source }), action: "probe_action", resources: mode === "empty" ? [] : ["one"],
            metadata: { input: mode === "mismatch" ? { mode: "other" } : input },
          })
          return { content: "success" }
        },
      })
    })
  },
})
