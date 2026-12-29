import { Plugin } from "@opencode/plugin"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { classify, technical, type Decision } from "./classifier"
import { background, credentials, locate, scrub, track } from "./evidence"
import { explicitlyAllowed, remotePath } from "./rules"
import { criticalRemoval, pair, pairNested, type Invocation } from "./shell"
import { decide, finalize, targets } from "./table"

const manual: Decision = { effect: "ask", message: "Auto Mode: manual approval required." }
const critical: Decision = { effect: "ask", message: "Auto Mode: possible critical path removal. Manual approval required." }
const nestedAgent: Decision = { effect: "deny", message: "Auto Mode: use the subagent tool directly outside Code Mode." }

function key(sessionID: string, source: { messageID: string; id: string }) {
  return JSON.stringify([sessionID, source.messageID, source.id])
}

export default Plugin.define({
  id: "opencode-auto-mode",
  async setup(ctx) {
    const model = process.env.OPENCODE_AUTO_MODE_MODEL
    if (!model) return

    const project = ctx.location.project.directory
    const workspace = !!ctx.location.workspaceID
    const pending: ShellCreateBefore[] = []
    const shells = new Map<string, Invocation>()
    const decisions = new Map<string, { targets: string[]; result: Promise<Decision> }>()
    const instructions = await track(ctx)

    // OpenCode fills in the session ID and resolves cwd on this object before assert.
    await ctx.shell.hook("create.before", event => {
      pending.push(event)
      if (pending.length > 64) pending.shift()
    })
    await ctx.tool.hook("execute.after", event => {
      const id = key(event.sessionID, event)
      decisions.delete(id)
      shells.delete(id)
    })

    const evaluate = async (event: PermissionEvaluation): Promise<Decision> => {
      const { sessionID, source, effect, action, metadata, resources } = event
      const unlinked = () => finalize(effect === "ask" ? { effect } : manual, event, undefined, workspace)
      if (!source) return unlinked()
      const messages = await ctx.session.context({ sessionID })
      const call = locate(messages, source)
      if (!call) return unlinked()
      const { tool, input } = call
      const finish = (result: Decision) => finalize(result, event, tool, workspace)
      const script = tool === "execute"
      if (script && action === "subagent") return nestedAgent
      if (effect === "ask") return finish({ effect })
      const id = key(sessionID, source)
      const session = await ctx.session.get({ sessionID })
      const context = instructions(sessionID, messages)
      const directory = context.cwd ?? session.location.directory
      const remote = workspace || remotePath.test(directory)
      const files = await targets(event, tool, input, directory, project, context.paths, remote)

      let invocation = shells.get(id)
      if (tool === "shell" && !invocation) {
        const cwd = resolve(directory, typeof input.workdir === "string" ? input.workdir : ".")
        const item = pair(pending, sessionID, String(input.command), cwd)
        if (!item) return finish(manual)
        invocation = { command: item.command, cwd: item.cwd, shell: item.shell }
        shells.set(id, invocation)
      }
      if (script && action === "shell" && !metadata?.url) {
        const item = pairNested(pending, sessionID, resources)
        if (!item) return finish(manual)
        invocation = { command: item.command, cwd: item.cwd, shell: item.shell }
      }
      const removal = invocation && criticalRemoval(invocation, project)
      const explicit = await explicitlyAllowed(ctx, event, session)
      const mismatch = files.mismatch || (!script && (
        (metadata?.input !== undefined && !isDeepStrictEqual(input, metadata.input)) ||
        (tool === "websearch" && input.query !== resources[0]) ||
        (tool === "shell" && action === "shell" && resources.some(slice => !invocation?.command.includes(slice)))
      ))
      const actionData = {
        tool, input, action, resources, runtime: metadata?.input, cwd: directory, ...invocation,
        cd: metadata?.cd, redirectedFrom: metadata?.redirectedFrom,
        paths: files.requested, resolved: files.resolved,
      }
      const result = decide(event, {
        tool, explicit, ...files, mismatch, critical: removal,
        secret: credentials([actionData, metadata]),
      })
      if (result === "ask") return finish(removal ? critical : manual)
      if (result !== "classify") return { effect: result }

      // Direct writes cover every hunk from the first directory check. Scripts share one outer call.
      const scope = script || tool === "shell" ? [] : files.requested.length ?
        [...files.requested, ...files.resolved] : resources.map(resource => JSON.stringify([action, resource]))
      const redirect = action === "webfetch" && (!script || metadata?.redirectedFrom)
      const previous = decisions.get(id)
      if (!redirect && previous && scope.every(target => previous.targets.includes(target))) return finish(await previous.result)

      const review = async () => {
        const info = await background(ctx, session, messages, source)
        if (!info) return manual
        return classify(ctx.experimental.generate.text, model, {
          ...info, instructions: scrub(context.files), project, ...actionData,
        })
      }
      const promise = review().catch(() => technical)
      if (!redirect) decisions.set(id, { targets: scope, result: promise })
      const decision = await promise
      if ((decision === technical || decision.effect === "ask") && decisions.get(id)?.result === promise) decisions.delete(id)
      return finish(decision)
    }

    await ctx.permission.hook("evaluate", async event => {
      if (event.effect === "deny") return
      Object.assign(event, await evaluate(event).catch(() => finalize(technical, event, undefined, workspace)))
    })
  },
})
