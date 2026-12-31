import { expect, test } from "bun:test"
import { ruleSummary } from "../src/rules"
import { rpc, selfCheck } from "../src/check"
import { localWarnings } from "../src/tui"

const allow = (action: string, resource: string) => ({ action, resource, effect: "allow" as const })
const ask = (action: string, resource: string) => ({ action, resource, effect: "ask" as const })

test("self-check lists each blanket ask and non-default allowance even when later rules override it", () => {
  expect(ruleSummary([
    allow("*", "*"), allow("question", "*"), allow("read", "*.env.example"),
    ask("shell", "*"), ask("shell", "git push *"), ask("read", "*.env"), ask("question", "*"),
    ask("webfetch", "*"), allow("webfetch", "*"), allow("shell", "node *"), allow("shell", "bun test"),
    allow("shell", "git push origin"), ask("shell", "git push *"),
    allow("subagent", "explore"), allow("*", "all"), allow("edit", "src/*"),
    allow("shell", "bun test"), allow("webfetch", "*"), ask("shell", "*"),
  ])).toEqual({
    ask: ["shell *", "webfetch *"],
    broad: ["webfetch *", "shell node *", "subagent explore", "* all"],
    specific: ["shell bun test", "shell git push origin", "edit src/*"],
  })
})

const plugin = (id: string, type = "local") => ({ id, features: { server: true }, state: { status: "active" }, source: { type } })
const event = { sessionID: "session" } as Parameters<typeof selfCheck>[1]
function context(plugins = [plugin("earlier"), plugin(rpc.id), plugin("internal", "builtin")]) {
  return {
    model: { list: async ({ types }: { types: string[] }) => {
      expect(types).toEqual(["chat"])
      return { data: [{ providerID: "mock", id: "chat/v1" }] }
    } },
    agent: { get: async () => ({ data: { permissions: [ask("shell", "*")] } }) },
    session: { get: async () => ({ agent: "build", permissions: [allow("shell", "*")] }) },
    plugin: { list: async () => ({ data: plugins }) },
  } as unknown as Parameters<typeof selfCheck>[0]
}

test("self-check uses available chat models and merged session rules without generating", async () => {
  const check = (name: string) => selfCheck(context(), event, name)
  expect(await check("mock/chat/v1")).toEqual([
    expect.stringMatching(/整类询问.*shell \*/), expect.stringMatching(/宽泛.*shell \*/),
  ])
  expect((await check("invalid"))[0]).toContain("provider/model")
  expect((await check("mock/missing"))[0]).toContain("不可用")
  expect((await check("unknown/chat/v1"))[0]).toContain("不可用")
})

test("self-check reports only active non-builtin server plugins following Auto Mode", async () => {
  const ctx = context([plugin("earlier"), plugin(rpc.id), plugin("later"), plugin("internal", "builtin"),
    { ...plugin("failed"), state: { status: "failed" } }, { ...plugin("ui"), features: { server: false } }])
  const warnings = await selfCheck(ctx, event, "mock/chat/v1")
  expect(warnings.at(-1)).toBe("后续插件可能改写决定：later")
})

test("TUI respects CLI JSONC permissions and environment overrides", () => {
  const auto = '{ // default\n "session": { "permissions": "autoaccept", }, }'
  const prompt = '{"session":{"permissions":"prompt"}}'
  expect(localWarnings("{}", undefined, [])).toEqual([])
  expect(localWarnings(auto, "{}", [])[0]).toContain("autoaccept")
  expect(localWarnings(prompt, auto, [])[0]).toContain("autoaccept")
  expect(localWarnings(auto, prompt, [])).toEqual([])
})

test("TUI detects each automatic approval switch in process arguments", () => {
  for (const flag of ["--auto", "--yolo", "--dangerously-skip-permissions"])
    expect(localWarnings("{}", undefined, ["opencode", flag])[0]).toContain(flag)
  expect(localWarnings("{}", undefined, ["opencode", "--auto-update"])).toEqual([])
})
