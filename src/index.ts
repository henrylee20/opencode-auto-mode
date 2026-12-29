import { Plugin } from "@opencode/plugin"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import { resolve } from "node:path"
import { classify, technical, type Decision } from "./classifier"
import { criticalRemoval, pair } from "./shell"

type Messages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type Source = NonNullable<PermissionEvaluation["source"]>

function evidence(messages: Messages, source: Source) {
  const history = []
  for (const message of messages) {
    if (message.type === "user" && !message.metadata?.sessionOrigin) history.push({ user: message.text })
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status === "streaming") continue
      const input = part.state.input
      if (message.id === source.messageID && part.id === source.id) {
        if (part.name === "shell" && part.state.status === "running" && typeof input.command === "string") {
          return { history, input, command: input.command }
        }
        return
      }
      history.push({ tool: part.name, input })
    }
  }
}

const unconfirmed: Decision = { effect: "deny", message: "Auto Mode: could not obtain approval for this request." }
const mismatch: Decision = { effect: "ask", message: "Auto Mode: cannot verify shell input or user context." }
const critical: Decision = { effect: "ask", message: "Auto Mode: possible critical path removal. Manual approval required." }

function key(sessionID: string, source: { messageID: string; id: string }) {
  return JSON.stringify([sessionID, source.messageID, source.id])
}

export default Plugin.define({
  id: "opencode-auto-mode",
  async setup(ctx) {
    const model = process.env.OPENCODE_AUTO_MODE_MODEL
    if (!model) return

    const pending: ShellCreateBefore[] = []
    const decisions = new Map<string, Promise<Decision>>()

    // OpenCode fills in the session ID and resolves cwd on this object before assert.
    await ctx.shell.hook("create.before", event => {
      pending.push(event)
      if (pending.length > 64) pending.shift()
    })
    await ctx.tool.hook("execute.after", event => {
      if (event.tool !== "shell") return
      decisions.delete(key(event.sessionID, event))
    })

    const evaluate = async ({ sessionID, resources }: PermissionEvaluation, source: Source): Promise<Decision> => {
      const messages = await ctx.session.context({ sessionID })
      const call = evidence(messages, source)
      if (!call) return unconfirmed
      const session = await ctx.session.get({ sessionID })
      if (session.parentID || messages.some(m => m.type === "compaction")) return mismatch

      const workdir = typeof call.input.workdir === "string" ? call.input.workdir : "."
      const invocation = pair(pending, sessionID, call.command, resolve(session.location.directory, workdir))
      if (!invocation) return mismatch
      const project = ctx.location.project.directory
      if (criticalRemoval(invocation, project)) return critical

      const { cwd, shell } = invocation
      return classify(ctx.experimental.generate.text, model, {
        history: call.history, input: call.input, resources, cwd, shell, project,
      })
    }

    await ctx.permission.hook("evaluate", async event => {
      if (event.action !== "shell" || event.effect !== "allow") return
      if (!event.source) return void Object.assign(event, unconfirmed)
      const id = key(event.sessionID, event.source)
      const cached = decisions.get(id)
      if (cached) return void Object.assign(event, await cached)

      const decision = evaluate(event, event.source).catch(() => technical)
      decisions.set(id, decision)
      const result = await decision
      if (result === technical || result === unconfirmed || result.effect === "ask") decisions.delete(id)
      Object.assign(event, result)
    })
  },
})
