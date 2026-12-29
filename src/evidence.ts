import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"

const secrets = [
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{16,}/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
  /https?:\/\/[^\s/:]+:[^\s/@]+@/gi,
  /\bBearer\s+[\w.+/=~-]+/gi,
  /\b[\w-]*(?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?[^\s"'&;,]+/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
]
const secretKey = /(?:api[_-]?key|token|password|secret)$/i

function redacted(value: unknown) {
  return JSON.stringify(value, (key, item) => {
    if (secretKey.test(key)) return "[REDACTED]"
    if (typeof item !== "string") return item
    return secrets.reduce((text, pattern) => text.replace(pattern, "[REDACTED]"), item)
  })
}

export function scrub<T>(value: T): T {
  return JSON.parse(redacted(value))
}

export function credentials(value: unknown) {
  return JSON.stringify(value) !== redacted(value)
}

type Source = NonNullable<PermissionEvaluation["source"]>
type Messages = readonly SessionMessageInfo[]

export function locate(messages: Messages, source: Source) {
  const message = messages.find(m => m.id === source.messageID)
  if (message?.type !== "assistant") return
  for (const part of message.content) {
    if (part.type === "tool" && part.id === source.id && part.state.status === "running") {
      return { tool: part.name, input: part.state.input }
    }
  }
}

async function history(ctx: Plugin.Context, session: SessionInfo, messages: Messages, source?: Source) {
  const entries: object[] = []
  for (const message of messages) {
    if (message.type === "compaction" && message.status === "completed") {
      const saved = await ctx.storage.get(session.id + ":history:" + message.id)
      if (typeof saved !== "string") return
      entries.push(...JSON.parse(saved))
    }
    if (message.type === "user" && !message.metadata?.sessionOrigin) {
      entries.push(session.parentID ? { delegation: message.text } : { user: message.text })
    }
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status === "streaming") continue
      if (message.id === source?.messageID && part.id === source.id) return entries
      entries.push({ tool: part.name, input: part.state.input })
    }
  }
  return entries
}

const fileSources = new Set(["core/instructions", "core/cwd-instructions"])
type Instruction = { key: string; text: string }

export async function track(ctx: Plugin.Context) {
  const instructions = new Map<string, Instruction[]>()
  // Only trust a snapshot tied to this compaction, never the model's summary or recent-text replay.
  await ctx.session.hook("compaction", async ({ sessionID }) => {
    const session = await ctx.session.get({ sessionID })
    const messages = await ctx.session.context({ sessionID })
    const current = messages.findLast(m => m.type === "compaction" && m.status === "running")
    if (!current) return
    const entries = await history(ctx, session, messages)
    if (entries) await ctx.storage.set(sessionID + ":history:" + current.id, redacted(entries))
  })
  await ctx.session.hook("context", ({ sessionID, system }) => {
    const entries = system.flatMap(part => {
      const metadata = part.metadata as { experimental?: { instructions?: Instruction[] } }
      return metadata?.experimental?.instructions ?? []
    })
    instructions.set(sessionID, entries.filter(i => fileSources.has(i.key) || i.key === "core/environment"))
  })
  await ctx.session.hook("experimental.idle", ({ sessionID }) => { instructions.delete(sessionID) })
  return (sessionID: string, messages: Messages) => {
    const entries = instructions.get(sessionID) ?? []
    const files = entries.filter(i => fileSources.has(i.key)).map(i => i.text)
    let environment = entries.find(i => i.key === "core/environment")?.text
    for (const m of messages) {
      if (m.type !== "system" || m.metadata?.notice !== "instructions") continue
      const sources = m.metadata.instructionSources
      if (!Array.isArray(sources)) continue
      if (sources.some(key => fileSources.has(String(key)))) files.push(m.text)
      if (sources.includes("core/environment")) environment = m.text
    }
    const paths = files.flatMap(text => Array.from(text.matchAll(/^Instructions from: (.+)$/gm), m => m[1]))
    return { files, paths, cwd: environment?.match(/^  Working directory: (.+)$/m)?.[1] }
  }
}

export async function lineage(ctx: Plugin.Context, session: SessionInfo) {
  const chain = [session]
  while (session.parentID) {
    const sessionID = session.parentID
    if (chain.some(s => s.id === sessionID)) return
    session = await ctx.session.get({ sessionID })
    chain.push(session)
  }
  return chain
}

export async function background(ctx: Plugin.Context, session: SessionInfo, messages: Messages, source: Source) {
  const chain = await lineage(ctx, session)
  if (!chain) return
  const entries = await history(ctx, session, messages, source)
  if (!entries) return
  for (const ancestor of chain.slice(1)) {
    const parent = await history(ctx, ancestor, await ctx.session.context({ sessionID: ancestor.id }))
    if (!parent) return
    entries.unshift(...parent)
  }
  const root = chain.at(-1)!.id
  const { provider, branch } = ctx.location.workspaceID ? {} : (await ctx.vcs.get()).data
  const vcs = provider ? { provider, branch: branch?.current, changes: (await ctx.vcs.status()).data } : "unavailable"
  return { root, evidence: scrub({ history: entries, vcs }) }
}
