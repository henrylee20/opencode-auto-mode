import { Plugin } from "@opencode/plugin"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { classify, parseModel, reviewModel, technical, type Decision } from "./classifier"
import { rpc, selfCheck } from "./check"
import { background, credentials, lineage, locate, scrub, track } from "./evidence"
import { explicitlyAllowed, remotePath } from "./rules"
import { criticalRemoval, needsVcs, pair, pairNested, type Invocation } from "./shell"
import { Fallback } from "./fallback"
import { readOnly } from "./readonly"
import { warnResults } from "./warning"
import { decide, delegations, finalize, targets } from "./table"

const manual: Decision = { effect: "ask", message: "Auto Mode: manual approval required." }
const critical: Decision = { effect: "ask", message: "Auto Mode: possible critical path removal. Manual approval required." }
const nestedAgent: Decision = { effect: "deny", message: "Auto Mode: use the subagent tool directly outside Code Mode." }

function key(sessionID: string, source: { messageID: string; id: string }) {
  return JSON.stringify([sessionID, source.messageID, source.id])
}

export default Plugin.define({
  id: rpc.id,
  async setup(ctx) {
    let check: { model: unknown; warnings: Promise<string[]> } | undefined
    const registration = await ctx.rpc.register(rpc, {
      status: async () => {
        const model = await reviewModel(ctx)
        return {
          enabled: model != null, model: model ?? null, locked: ctx.options.model != null,
          warnings: check && check.model === model ? await check.warnings : null,
        }
      },
      setModel: async (input, { error }) => {
        if (ctx.options.model != null) return error("locked", "Auto Mode: the review model is locked by configuration.", {})
        const { model } = input as { model: string | null }
        if (model === null) await ctx.storage.remove("model")
        else {
          if (!parseModel(model)) return error("invalid_model", "Auto Mode: the review model must be in provider/model format.", {})
          await ctx.storage.set("model", model)
        }
        return {}
      },
    })

    const project = ctx.location.project.directory
    const workspace = !!ctx.location.workspaceID
    const pending: ShellCreateBefore[] = []
    const shells = new Map<string, Invocation>()
    const decisions = new Map<string, { targets: string[]; result: Promise<Decision> }>()
    const instructions = await track(ctx)
    await warnResults(ctx)
    const fallback = new Fallback()

    const rootOf = (sessionID: string) => ctx.session.get({ sessionID })
      .then(session => lineage(ctx, session)).then(chain => chain?.at(-1)?.id)
      .catch(() => undefined)

    async function failed(sessionID: string) {
      const root = await rootOf(sessionID)
      return root ? fallback.review(root, technical) : technical
    }

    async function permissions() {
      for await (const event of ctx.event.subscribe({ types: ["permission.asked", "permission.replied"] })) {
        if (event.type === "permission.replied" && event.data.reply === "reject") continue
        const root = await rootOf(event.data.sessionID)
        if (!root) continue
        if (event.type === "permission.asked") fallback.asked(root, event.data.message)
        else fallback.replied(root, event.data.reply)
      }
    }
    permissions().catch(() => {})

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

    const evaluate = async (event: PermissionEvaluation, model: unknown): Promise<Decision> => {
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
        tool, input, action, resources, runtime: delegations.has(action) ? undefined : metadata?.input, cwd: directory, ...invocation,
        cd: metadata?.cd, redirectedFrom: metadata?.redirectedFrom,
        paths: files.requested, resolved: files.resolved,
      }
      if (action === "opencode_session_create") {
        const target = typeof input.directory === "string" ? input.directory.trim() : "."
        actionData.resources = [resolve(session.location.directory, target.replace(/^~(?=\/|$)/, homedir()))]
      }
      if (action === "opencode_session_prompt") actionData.resources = [String(input.sessionID)]
      const result = decide(event, {
        tool, explicit, ...files, mismatch, critical: removal,
        readOnly: tool === "shell" && !!invocation && !explicit && !metadata?.reason &&
          await readOnly(invocation, remote).catch(() => false),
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
        const info = await background(ctx, session, messages, source, script || (!!invocation && needsVcs(invocation)))
        if (!info) return manual
        const result = await classify(ctx.experimental.generate.text, model, {
          ...info.evidence, instructions: scrub(context.files), project, ...actionData,
        })
        return fallback.review(info.root, result)
      }
      const promise = review().catch(() => failed(sessionID))
      if (!redirect) decisions.set(id, { targets: scope, result: promise })
      const decision = await promise
      if ((decision === technical || decision.effect === "ask") && decisions.get(id)?.result === promise) decisions.delete(id)
      return finish(decision)
    }

    await ctx.tool.hook("execute.before", async event => {
      if (!delegations.has(event.tool) || (event.info && event.info.options?.namespace !== "opencode.session")) return
      const model = await reviewModel(ctx)
      if (model == null) return
      if (event.codemode) throw new Error(nestedAgent.message)
      const { sessionID, agent, messageID, id } = event
      const result = await evaluate({
        sessionID, agent, action: event.tool, effect: "allow", resources: [],
        metadata: { input: event.input }, source: { type: "tool", messageID, id },
      }, model).catch(() => failed(sessionID))
      if (result.effect !== "allow") throw new Error(result.message)
    })

    await ctx.permission.hook("evaluate", async event => {
      const model = await reviewModel(ctx)
      if (model == null) return
      if (!check || check.model !== model) {
        const first = !check
        const warnings = selfCheck(ctx, event, model).catch(() => ["服务端自检失败"])
        check = { model, warnings }
        if (first) warnings.then(warnings => registration.events.emit("checked", { warnings })).catch(() => {})
      }
      if (event.effect === "deny") return
      const decision = await evaluate(event, model).catch(async () => finalize(await failed(event.sessionID), event, undefined, workspace))
      Object.assign(event, decision)
    })
  },
})
