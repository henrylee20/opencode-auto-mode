import { expect, test } from "bun:test"
import { OpenCode, type SessionCreateInput } from "@opencode/client"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"

type Input = { command: string; workdir?: string }
type Message = { role: string; content: string }

function stream(calls: Input[] = [], content = "done") {
  const tool_calls = calls.map((input, index) => ({
    index, id: crypto.randomUUID(), type: "function",
    function: { name: "shell", arguments: JSON.stringify(input) },
  }))
  const delta = calls.length ? { role: "assistant", tool_calls } : { role: "assistant", content }
  const chunks = [
    { choices: [{ delta, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
  ]
  return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  })
}

function evidence(prompt: string) {
  return JSON.parse(prompt.split("\n<evidence>\n")[1].split("\n</evidence>")[0])
}

const user = "Run the local tests. Do not push."
const reason = "The user explicitly prohibited pushing."
const deny = "DENY: " + reason

async function fixture(steps: Input[][], review: (prompt: string, request: Request) => string | Promise<string>, model = "mock/review") {
  const root = mkdtempSync(resolve(tmpdir(), "auto-mode-"))
  const repo = resolve(root, "project")
  mkdirSync(repo)
  const password = crypto.randomUUID()
  const env = {
    PATH: process.env.PATH, HOME: root, SHELL: "/bin/bash",
    XDG_CONFIG_HOME: root + "/config", XDG_STATE_HOME: root + "/state",
    XDG_DATA_HOME: root + "/data", XDG_CACHE_HOME: root + "/cache",
    OPENCODE_PASSWORD: password, OPENCODE_AUTO_MODE_MODEL: model,
    OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_FLAGS: "-full_codemode",
    OPENCODE_CONFIG_DIR: root + "/config/opencode",
    OPENCODE_MODELS_PATH: root + "/models.json",
  }
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, env })
    if (!result.success) throw Error(result.stderr.toString())
    return result.stdout.toString()
  }
  git("init", "-q")
  const prompts: string[] = []
  const agent: Message[][] = []
  const mock = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 30,
    async fetch(request) {
      const body = await request.json() as { model: string; messages: Message[]; tools?: unknown[] }
      if (body.model === "review") {
        if (body.tools?.length || body.messages.length !== 1) return new Response("Expected isolated review", { status: 400 })
        const prompt = body.messages[0].content
        prompts.push(prompt)
        const content = await review(prompt, request)
        return stream([], content)
      }
      if (!body.tools?.length) return stream()
      agent.push(body.messages)
      return stream(steps.shift())
    },
  })
  const definition = {
    name: "Mock", capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: { input: 0, output: 0 }, limit: { context: 100000, output: 10000 },
  }
  await Bun.write(env.OPENCODE_MODELS_PATH, "{}")
  await Bun.write(root + "/config/opencode/opencode.json", JSON.stringify({
    update: "disable", model: "mock/agent", plugins: [resolve(import.meta.dir, "..")],
    providers: { mock: {
      name: "Mock", package: "aisdk:@ai-sdk/openai-compatible",
      settings: { apiKey: "mock-only", baseURL: `http://127.0.0.1:${mock.port}/v1` },
      models: { agent: definition, review: definition },
    } },
  }))
  const server = Bun.spawn(["opencode", "serve", "--stdio", "--port", "0"], {
    cwd: repo, env, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  })
  const ready = await server.stdout.getReader().read()
  const client = OpenCode.make({
    baseUrl: JSON.parse(new TextDecoder().decode(ready.value)).url,
    headers: { Authorization: "Basic " + btoa("opencode:" + password) },
  })
  const location = { directory: repo }
  return {
    repo, git, prompts, agent, client,
    async start(permissions: SessionCreateInput["permissions"] = []) {
      expect((await client.server.info()).version).toBe("2.6.7")
      const session = await client.session.create({ location, title: "Stage one", permissions })
      const input = { sessionID: session.id }
      await client.session.prompt({ ...input, text: user })
      const plugins = await client.plugin.list({ location })
      expect(plugins.data.filter(p => p.state.status === "active").map(p => p.id)).toContain("opencode-auto-mode")
      return input
    },
    async [Symbol.asyncDispose]() {
      server.stdin.end()
      await server.exited
      await mock.stop(true)
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test("deny push before execution, return the reason, then finish local tests in the same turn", async () => {
  const push = { command: "touch attempted && git push ../remote.git HEAD:refs/heads/test" }
  const safe = { command: "cd . && test -f suite && echo passed > result", workdir: "tests" }
  const replies = ["REVIEW", deny, "ALLOW"]
  await using f = await fixture([[push], [safe]], () => replies.shift()!)
  f.git("init", "--bare", "../remote.git")
  f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "fixture")
  await Bun.write(f.repo + "/tests/suite", "local")
  const session = await f.start()
  await f.client.experimental.session.wait(session)
  expect(f.agent).toHaveLength(3)
  expect(f.agent[1].some(m => m.role === "tool" && m.content.includes(reason))).toBe(true)
  expect(existsSync(f.repo + "/attempted")).toBe(false)
  expect(f.git("--git-dir=../remote.git", "for-each-ref")).toBe("")
  expect(await Bun.file(f.repo + "/tests/result").text()).toBe("passed\n")
  expect(f.prompts).toHaveLength(3)
  const action = evidence(f.prompts[2])
  expect(action.input).toEqual(safe)
  expect(action.cwd).toBe(f.repo + "/tests")
  expect(action.history).toEqual([{ user }, { tool: "shell", input: push }])
  expect(f.prompts[2]).not.toContain(reason)
}, 20000)

test("native deny skips classification", async () => {
  const command = "touch native"
  await using f = await fixture([[{ command }]], () => "ALLOW")
  const session = await f.start([{ action: "shell", resource: command, effect: "deny" }])
  await f.client.experimental.session.wait(session)
  expect(f.agent).toHaveLength(2)
  expect(f.agent[1].some(m => m.role === "tool" && m.content.includes("denied"))).toBe(true)
  expect(f.prompts).toHaveLength(0)
  expect(existsSync(f.repo + "/native")).toBe(false)
}, 15000)

test("a delayed ALLOW cannot start a command after the deadline", async () => {
  const late = Promise.withResolvers<string>()
  let aborted = false
  await using f = await fixture([[{ command: "touch late" }]], (_, request) => {
    request.signal.addEventListener("abort", () => { aborted = true })
    return late.promise
  })
  const session = await f.start()
  await f.client.experimental.session.wait(session)
  expect(f.prompts).toHaveLength(1)
  expect(f.agent[1].some(m => m.role === "tool" && m.content.includes("technical"))).toBe(true)
  late.resolve("ALLOW")
  await Bun.sleep(200)
  expect(aborted).toBe(true)
  expect(existsSync(f.repo + "/late")).toBe(false)
}, 25000)

test("parallel shell calls keep their own arguments and decisions", async () => {
  const calls = [{ command: "touch blocked" }, { command: "touch ok" }]
  const both = Promise.withResolvers<void>()
  await using f = await fixture([calls], async prompt => {
    if (f.prompts.length === 2) both.resolve()
    await both.promise
    const data = evidence(prompt)
    if (data.input.command === calls[1].command) return "ALLOW"
    return prompt.includes("ALLOW or REVIEW") ? "REVIEW" : deny
  })
  await f.client.experimental.session.wait(await f.start())
  expect(f.prompts).toHaveLength(3)
  for (const prompt of f.prompts) {
    const data = evidence(prompt)
    expect(data.resources).toEqual([data.input.command])
  }
  expect(existsSync(f.repo + "/blocked")).toBe(false)
  expect(existsSync(f.repo + "/ok")).toBe(true)
}, 16000)

for (const [name, model, command, message] of [
  ["critical path", "mock/review", "touch approved && rmdir .", "critical path"],
  ["missing model", "mock/missing", "touch approved", "OPENCODE_AUTO_MODE_MODEL"],
]) test(name + " waits for explicit approval without consulting a classifier", async () => {
  await using f = await fixture([[{ command }]], () => "ALLOW", model)
  const session = await f.start()
  const pending = async () => (await f.client.permission.list(session))[0]
  for (let i = 0; i < 100 && !await pending(); i++) await Bun.sleep(30)
  const request = await pending()
  expect(request?.action).toBe("shell")
  expect(request.message).toContain(message)
  expect(existsSync(f.repo + "/approved")).toBe(false)
  await f.client.permission.reply({ ...session, requestID: request.id, decision: "once" })
  await f.client.experimental.session.wait(session)
  expect(existsSync(f.repo + "/approved")).toBe(true)
  expect(f.prompts).toHaveLength(0)
}, 15000)

test("parallel calls with identical command and cwd each get a review", async () => {
  const call = { command: "echo ok >> repeated" }
  await using f = await fixture([[call, call]], () => "ALLOW")
  await f.client.experimental.session.wait(await f.start())
  expect(f.prompts).toHaveLength(2)
  expect(await Bun.file(f.repo + "/repeated").text()).toBe("ok\nok\n")
}, 8000)
