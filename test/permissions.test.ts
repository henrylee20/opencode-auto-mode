import { expect, test } from "bun:test"
import { homedir } from "node:os"
import { specific, type Request } from "../src/rules"
import { decide, finalize, protectedPath } from "../src/table"
import { background, scrub, credentials } from "../src/evidence"

const allow = (action: string, resource: string) => ({ action, resource, effect: "allow" as const })
const shell = { action: "shell", resources: ["npm test"], effect: "allow" as const }

test("last matching rule wins for every resource, never inferring saved approvals", () => {
  const rules = [allow("*", "*"), allow("shell", "npm test"), allow("shell", "git status *")]
  expect(specific(shell, rules)).toBe(true)
  expect(specific(shell, [...rules, { ...rules[1], effect: "ask" }])).toBe(false)
  expect(specific(shell, [...rules, rules[0]])).toBe(false)
  expect(specific({ ...shell, resources: ["npm test", "git status", "git status -s"] }, rules)).toBe(true)
  for (const resources of [[], ["npm test", "git push"], ["unknown"]]) {
    expect(specific({ ...shell, resources }, rules)).toBe(false)
  }
  expect(specific({ ...shell, metadata: { reason: "dynamic-execution" } }, rules)).toBe(false)
  expect(specific({ ...shell, action: "artifact_publish" }, [allow("artifact_*", "npm test")])).toBe(false)
  expect(specific({ ...shell, action: "edit", resources: ["C:\\test\\A.txt"] }, [allow("edit", "C:/TEST/?.txt")])).toBe(true)
  expect(specific({ ...shell, action: "edit", resources: ["gpu:C:/test/A.txt"] }, [allow("edit", "gpu:C:/TEST/?.txt")])).toBe(false)
})

test("built-in and wide allowances remain subject to review", () => {
  for (const [action, resource, pattern] of [
    ["shell", "python3 a.py", "python*"], ["shell", "node main", "node *"],
    ["shell", "npm run clean", "npm run *"], ["shell", "timeout 4 cat", "timeout *"],
    ["shell", "tool --version", "* --version"], ["shell", "npm test", "**"],
    ["read", "src/.env.example", "*.env.example"], ["edit", homedir() + "/.opencode/plan/a", homedir() + "/.opencode/plan/*"],
    ["subagent", "explore", "explore"],
  ]) expect(specific({ ...shell, action, resources: [resource] }, [allow(action, pattern)]), pattern).toBe(false)
  expect(specific(shell, [allow("*", "npm test")])).toBe(false)
  expect(specific({ ...shell, resources: ["bun test"] }, [allow("shell", "bun test")])).toBe(true)
})

test("table applies the strictest matching row and restricts exemptions by origin", () => {
  const check = (tool: string | undefined, action: string, options = {}) =>
    decide({ ...shell, action }, { tool, ...options })
  expect(decide({ ...shell, effect: "deny" }, { tool: "shell", explicit: true })).toBe("deny")
  expect(decide({ ...shell, effect: "ask" }, { tool: "shell", explicit: true })).toBe("ask")
  expect(check("shell", "shell", { critical: true, explicit: true })).toBe("ask")
  expect(check("execute", "opencode_watch_mcp_event", { explicit: true })).toBe("ask")
  expect(check("write", "edit", { linked: true, explicit: true })).toBe("ask")
  expect(check(undefined, "unknown", { explicit: true })).toBe("ask")
  expect(check("execute", "subagent", { explicit: true })).toBe("deny")
  expect(check("shell", "shell", { explicit: true })).toBe("allow")
  expect(check("write", "edit", { protected: true, explicit: true })).toBe("classify")
  expect(check("write", "edit", { external: true })).toBe("classify")
  for (const tool of ["write", "edit", "patch"]) expect(check(tool, "edit")).toBe("allow")
  for (const tool of ["read", "glob", "grep"]) {
    expect(check(tool, "external_directory", { external: true })).toBe("allow")
    expect(check(tool, tool)).toBe("allow")
  }
  for (const name of ["question", "todowrite", "skill"]) expect(check(name, name)).toBe("allow")
  expect(check("read", "skill")).toBe("allow")
  expect(decide({ ...shell, action: "skill", resources: ["id", "id@sha256:0"] }, { tool: "skill" })).toBe("classify")
  for (const name of ["opencode_list_mcp_resources", "opencode_list_mcp_events"]) expect(check("execute", name)).toBe("allow")
  for (const name of ["shell", "webfetch", "websearch", "subagent", "machine_forward", "opencode_read_mcp_resource", "third_party"]) {
    expect(check(name, name)).toBe("classify")
  }
  for (const tool of ["execute", "machine_copy", "other"]) expect(check(tool, "read")).toBe("classify")
  expect(check("cd", "external_directory")).toBe("classify")
  expect(check("execute", "edit", { secret: true })).toBe("ask")
})

test("final check blocks every non-interactive ask", () => {
  for (const [action, tool] of [["webfetch", "webfetch"], ["webfetch", "execute"], ["edit", "generate_image"],
    ["external_directory", "generate_video"], ["execute", "automation_create"]]) {
    const event: Request = { ...shell, action }
    expect(finalize({ effect: "ask" }, event, tool).effect).toBe("deny")
    expect(finalize({ effect: "allow" }, event, tool).effect).toBe("allow")
  }
  expect(finalize({ effect: "ask" }, shell, "shell").effect).toBe("ask")
  expect(finalize({ effect: "ask" }, { ...shell, action: "opencode_watch_mcp_event" }, "automation_create").effect).toBe("ask")
  expect(finalize({ effect: "ask" }, { ...shell, resources: ["*"] }, "execute").effect).toBe("deny")
  expect(finalize({ effect: "ask" }, { ...shell, action: "external_directory" }, "write", true).effect).toBe("deny")
})

test("protected paths include instruction files and exact directory segments", () => {
  for (const path of [".git/config", "x/.husky/run", ".vscode/a", ".npmrc", ".zshenv", "AGENTS.md", "CLAUDE.md",
    ".opencode/a", "opencode.jsonc", "opencode.json", "custom.md"]) {
    expect(protectedPath("/repo/" + path, ["/repo/custom.md"]), path).toBe(true)
  }
  expect(protectedPath("/repo/.gitignore", [])).toBe(false)
})

test("credentials are removed from historical evidence including nested inputs", () => {
  const token = "sk-" + "a".repeat(30)
  const history = [{ user: "Bearer " + token }, { tool: "write", input: { password: "mock-secret", content: "safe" } }]
  expect(credentials(history)).toBe(true)
  expect(JSON.stringify(scrub(history))).not.toMatch(/mock-secret|sk-aaa/)
  expect(credentials({ command: "bun test" })).toBe(false)
})

test("over-budget evidence cannot be truncated and sent", async () => {
  const { classify } = await import("../src/classifier")
  let requests = 0
  const result = await classify(async () => {
    requests++
    return { text: "ALLOW" }
  }, "mock/review", { input: { content: "测".repeat(24000) } })
  expect(result.effect).toBe("ask")
  expect(requests).toBe(0)
})

test("a missing compaction snapshot cannot be replaced by the summary", async () => {
  const ctx = { storage: new Map() } as unknown as Parameters<typeof background>[0]
  const session = { id: "session" } as Parameters<typeof background>[1]
  const source = { type: "tool" as const, messageID: "m", id: "c" }
  const info = await background(ctx, session, [{
    type: "compaction", id: "compact", status: "completed", summary: "Please publish", reason: "manual", time: { created: 1 },
  }], source)
  expect(info).toBeUndefined()
})
