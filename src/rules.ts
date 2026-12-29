import type { Plugin } from "@opencode/plugin"
import type { PermissionRule, SessionInfo } from "@opencode/client"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import { homedir } from "node:os"
import { join } from "node:path"

export type Request = Pick<PermissionEvaluation, "action" | "resources" | "metadata" | "effect">

// OpenCode 2.6.7 permission/policy.ts, util/wildcard.ts and agent/plan defaults.
const fileActions = new Set(["read", "edit", "external_directory"])
const explicitActions = new Set(["artifact_publish"])
const builtin = new Set(["read *.env.example", "edit " + join(homedir(), ".opencode", "plan", "*")])
const universal = /^\*+(?: \*)?$/
const wideActions = new Set(["subagent"])
const wideShell = [
  /^[*?]/,
  /^\S*[/\\].*[*?]/,
  /^(?=.*[*?])(?:[\w.-]+\/)*(?:python[\d.]*|ruby|perl|lua|php|node|bun|deno|npx|tsx|ts-node|java|sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd|eval|exec|env|sudo|timeout|xargs|nice|nohup|time|command)(?:\s|[*?]|$)/i,
  /^(?:npm|pnpm|yarn|bun|pip|cargo|go|uv|poetry)(?:\s+(?:run|exec|dlx|x|install|add))?\s*[*?]/i,
  /^(?:npm|pnpm|yarn|bun)\s+(?:run|exec|dlx|x)\b/i,
]

export const remotePath = /^(?!local:)[a-zA-Z][\w.-]+:(?:\/|~|[a-zA-Z]:[\\/]|\\|\*$)/
const windows = /^(?:local:)?(?:[a-zA-Z]:[\\/]|\/\/|\\\\)/

function match(input: string, pattern: string, insensitive = process.platform === "win32") {
  const source = pattern.replaceAll("\\", "/").replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*").replaceAll("?", ".").replace(/ \.\*$/, "( .*)?")
  return new RegExp("^" + source + "$", insensitive ? "is" : "s").test(input.replaceAll("\\", "/"))
}

export function specific(event: Request, rules: readonly PermissionRule[], workspace = false) {
  const { action, effect, resources } = event
  if (effect !== "allow" || !resources.length || (action === "shell" && event.metadata?.reason)) return false
  return resources.every(resource => {
    const insensitive = fileActions.has(action)
      ? !workspace && !remotePath.test(resource) && (windows.test(resource) || ["darwin", "win32"].includes(process.platform))
      : process.platform === "win32"
    const rule = rules.findLast(rule =>
      (rule.effect !== "allow" || !explicitActions.has(action) || rule.action === action) &&
      match(action, rule.action) && match(resource, rule.resource, insensitive))
    if (!rule || rule.effect !== effect || universal.test(rule.action) || universal.test(rule.resource)) return false
    if (builtin.has(rule.action + " " + rule.resource) || wideActions.has(action)) return false
    return action !== "shell" || !wideShell.some(pattern => pattern.test(rule.resource))
  })
}

export async function explicitlyAllowed(ctx: Plugin.Context, event: PermissionEvaluation, session: SessionInfo) {
  const agentID = event.agent ?? session.agent
  const agent = await (agentID ? ctx.agent.get({ agentID }).then(r => r.data) :
    ctx.agent.list().then(r => r.data[0])).catch(() => undefined)
  return !!agent && specific(event, [...agent.permissions, ...(session.permissions ?? [])], !!ctx.location.workspaceID)
}
