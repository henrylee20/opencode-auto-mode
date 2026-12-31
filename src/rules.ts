import type { Plugin } from "@opencode/plugin"
import type { PermissionRule, SessionInfo } from "@opencode/client"
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission"
import { homedir } from "node:os"
import { join } from "node:path"

export type Request = Pick<PermissionEvaluation, "action" | "resources" | "metadata" | "effect">

// OpenCode 2.6.7 permission/policy.ts, util/wildcard.ts and agent/plan defaults.
const fileActions = new Set(["read", "edit", "external_directory"])
const explicitActions = new Set(["artifact_publish"])
const builtin = new Set(["* *", "question *", "read *.env.example", "edit " + join(homedir(), ".opencode", "plan", "*")])
const universal = /^\*+(?: \*)?$/
const wideActions = new Set(["subagent"])
const unreviewed = new Set(["question", "todowrite", "opencode_list_mcp_resources", "opencode_list_mcp_events", "opencode_watch_mcp_event"])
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

function allowance(rule: PermissionRule, action = rule.action) {
  if (builtin.has(rule.action + " " + rule.resource)) return "builtin"
  if (universal.test(rule.action) || universal.test(rule.resource) || wideActions.has(action) ||
    (action === "shell" && wideShell.some(pattern => pattern.test(rule.resource)))) return "broad"
  return "specific"
}

function matchesAction(action: string, rule: PermissionRule) {
  return (rule.effect !== "allow" || !explicitActions.has(action) || rule.action === action) && match(action, rule.action)
}

export function ruleSummary(rules: readonly PermissionRule[]) {
  const summary: Record<"ask" | "broad" | "specific", string[]> = { ask: [], broad: [], specific: [] }
  for (const rule of rules) {
    const { action, resource, effect } = rule
    if (effect === "deny" || (effect === "ask" && (!universal.test(resource) || unreviewed.has(action)))) continue
    const kind = effect === "ask" ? "ask" : allowance(rule)
    const label = action + " " + resource
    if (kind !== "builtin" && !summary[kind].includes(label)) summary[kind].push(label)
  }
  return summary
}

export function specific(event: Request, rules: readonly PermissionRule[], workspace = false) {
  const { action, effect, resources } = event
  if (effect !== "allow" || !resources.length || (action === "shell" && event.metadata?.reason)) return false
  return resources.every(resource => {
    const insensitive = fileActions.has(action)
      ? !workspace && !remotePath.test(resource) && (windows.test(resource) || ["darwin", "win32"].includes(process.platform))
      : process.platform === "win32"
    const rule = rules.findLast(rule => matchesAction(action, rule) && match(resource, rule.resource, insensitive))
    return rule?.effect === effect && allowance(rule, action) === "specific"
  })
}

export async function mergedRules(ctx: Plugin.Context, event: PermissionEvaluation, session: SessionInfo) {
  const agentID = event.agent ?? session.agent
  const agent = await (agentID ? ctx.agent.get({ agentID }).then(r => r.data) :
    ctx.agent.list().then(r => r.data[0])).catch(() => undefined)
  return agent && [...agent.permissions, ...(session.permissions ?? [])]
}

export async function explicitlyAllowed(ctx: Plugin.Context, event: PermissionEvaluation, session: SessionInfo) {
  const rules = await mergedRules(ctx, event, session)
  return !!rules && specific(event, rules, !!ctx.location.workspaceID)
}
