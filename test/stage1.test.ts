import { expect, spyOn, test } from "bun:test"
import { homedir } from "node:os"
import { classify, parseModel, technical } from "../src/classifier"
import { criticalRemoval, needsVcs, pair } from "../src/shell"

const model = "local/vendor/reviewer"
const evidence = { command: "echo '</evidence>'" }

test("ALLOW stops at one round, REVIEW reuses the model, deadline and data", async () => {
  const prompts: string[] = []
  const signals = new Set<AbortSignal>()
  for (const first of ["ALLOW", "REVIEW"]) {
    const replies = [first, "ALLOW\nLocal build"]
    const result = await classify(async (input, options) => {
      expect(input.model).toEqual({ providerID: "local", id: "vendor/reviewer" })
      signals.add(options!.signal!)
      prompts.push(input.prompt)
      return { text: replies.shift()! }
    }, model, evidence)
    expect(result.effect).toBe("allow")
    expect(replies.length).toBe(first === "ALLOW" ? 1 : 0)
  }
  expect(signals.size).toBe(2)
  expect(prompts).toHaveLength(3)
  expect(prompts[1]).not.toEqual(prompts[2])
  for (const prompt of prompts) {
    const json = prompt.split("\n<evidence>\n")[1].split("\n</evidence>")[0]
    expect(JSON.parse(json)).toEqual(evidence)
    expect(json).not.toContain("</evidence>")
  }
})

test("only a short policy reason is returned, malformed replies and exceptions fail closed", async () => {
  const run = (...replies: string[]) => classify(async () => ({ text: replies.shift()! }), model, evidence)
  const denied = await run("REVIEW", "DENY:   No push requested   \r\nExtra explanation")
  expect(denied).toEqual({ effect: "deny", message: "Auto Mode: No push requested" })
  const long = await run("REVIEW", "DENY: " + "长".repeat(201))
  expect(long).toEqual({ effect: "deny", message: "Auto Mode: " + "长".repeat(200) })
  const failure = await classify(async () => { throw Error("private") }, model, evidence)
  expect(failure.effect).toBe("deny")
  expect(failure.message).toContain("technical")
  expect(failure.message).not.toContain("private")
  for (const replies of [
    ["allow"], ["ALLOW because"], ["DENY"], ["REVIEW", "allow"], ["REVIEW", "{}"],
    ["REVIEW", "DENY"], ["REVIEW", "DENY:   \nreason"], ["REVIEW", "ALLOW because"],
    ["REVIEW", "unknown\nALLOW"], ["REVIEW", "\nALLOW"], ["REVIEW", '{"decision":"allow","reason":"ok"}'],
  ]) expect(await run(...replies)).toEqual(failure)
})

test("invalid model configuration needs approval", async () => {
  for (const value of [false, 42, {}, "", "provider/", "/model"]) expect(parseModel(value)).toBeUndefined()
  for (const _tag of ["Generate.ModelNotFoundError", "Generate.UnsupportedModelError"]) {
    expect((await classify(async () => { throw { _tag } }, model, evidence)).effect).toBe("ask")
  }
  expect((await classify(async () => { throw Error() }, "bad", evidence)).effect).toBe("ask")
})

test("the deadline stops waiting even when the provider ignores cancellation", async () => {
  const late = Promise.withResolvers<{ text: string }>()
  let calls = 0
  const result = await classify(async () => ++calls === 1 ? { text: "REVIEW" } : late.promise, model, evidence, 30)
  late.resolve({ text: "ALLOW" })
  expect(result.effect).toBe("deny")
  expect(calls).toBe(2)
}, 1000)

const project = "/work/user/repo"
const invocation = { shell: "/bin/bash", cwd: project, command: "pwd" }

test("pair consumes one matching session, command and cwd at a time", () => {
  const first = { ...invocation, timeout: 0, env: { OPENCODE_SESSION_ID: "session" } }
  const second = { ...first }
  const other = { ...first, env: { OPENCODE_SESSION_ID: "other" } }
  const moved = { ...first, cwd: "/elsewhere" }
  const different = { ...first, command: "date" }
  const pending = [other, moved, different, first, second]
  expect(pair(pending, "session", "pwd", project)).toBe(first)
  expect(pair(pending, "session", "pwd", project)).toBe(second)
  expect(pair(pending, "session", "pwd", project)).toBeUndefined()
  expect(pending).toEqual([other, moved, different])
})

test("VCS evidence covers hard resets, recursive removals and uninspectable commands", () => {
  for (const command of [
    "git reset --hard", "sudo /usr/bin/git -C sub reset --quiet --hard HEAD", "pwd && /bin/rm -fr build",
    "rm -r build", "rm -R build", "rm -rf build", "sudo rm --recursive build", "rm -fRv build",
    "echo '", "bash -lc 'true'", "sudo /bin/zsh -c 'pwd'", "sh -c 'true'",
  ]) expect(needsVcs({ ...invocation, command }), command).toBe(true)
  expect(needsVcs({ ...invocation, shell: "/bin/fish" })).toBe(true)
  for (const command of [
    "git push", "git reset --soft", "git clean -fd", "git reset && echo --hard", "echo reset --hard git",
    "rm -f file", "rm --force file", "rmdir build", "echo -r rm", "sh build.sh", "echo 'rm -rf build'",
  ]) expect(needsVcs({ ...invocation, command }), command).toBe(false)
})

test("scan complete commands including nested, redirected and opaque removals", () => {
  for (const command of [
    "rm -rf /", "rmdir -- /tmp", "rm file /usr/", "rm -rf ~", "rm -r " + homedir(),
    "rm -rf .", "rm -rf ../", "rm -rf /work/user/*", "sudo /bin/rm -r /*",
    "echo yes && (rm -rf ~)", "echo $(rmdir /data)", "cat <(rm -rf /usr)",
    "sh -c 'rm -rf /'", "bash -lc 'rmdir ..'", "sh -c 'rm \"'", "foo() { rm /usr; }",
    "rm 2>/dev/null -rf .", "cat <<EOF\n$(rm /tmp)\nEOF", "rm -r '",
    'rm -rf "$DIR"/*', 'rm -rf "$1"/*', 'rm "$var/"', 'rm -rf "$TMPDIR/mnt"',
    'D=$(pwd); rm -rf "$D"', 'rm -rf "$(pwd)"', 'rm -rf ~/$(cmd)', 'rm -rf "\\\\"',
    "cd .. && rm -rf repo", "cd / && rm -rf etc", 'D="$(pwd)"; rm -rf "${D:?}"',
    "rm -rf '\\\\?\\Volume{GUID}\\work\\build'",
    "rm -rf logs/*/*", "rm logs/*/", "cd logs && rm -rf a/*", "cd sub && rm -rf ..",
    "rm -rf /mnt", "rm -r 'C:\\Windows'",
  ]) expect(criticalRemoval({ ...invocation, command }, project), command).toBe(true)
})

test("ordinary targets and inert rm text stay eligible for classification", () => {
  for (const command of [
    'rm -rf "$HOME"/.cache/build', 'rm -rf "${DIR:?empty}"/*', "cd sub && rm -rf build",
    "rm -rf build", "rmdir ./tmp", "rm -rf logs/*", "echo 'rm -rf /'", "echo $(pwd)",
    "rm -rf /tmp/build", "cat <<'EOF'\nrm -rf /\nEOF", "sh -c 'rm build/log'",
    "rm -rf /mnt/c/Users", "rm -r /Volumes/USB/build", "rm -rf /media/alex/USB",
    "rm -- file 2>/dev/null", 'rm -rf "${DIR:?}"/*', "rm $(list_files)", "echo '",
    'sh -c \'rm -rf "$1"/*\' _ {}',
  ]) expect(criticalRemoval({ ...invocation, command }, project), command).toBe(false)
})

test("unsupported shells require approval only for commands containing rm or rmdir", () => {
  for (const shell of ["pwsh", "/bin/fish", "/bin/dash"]) {
    for (const command of ["rm build/file", "rmdir build"]) {
      expect(criticalRemoval({ shell, command, cwd: project }, project)).toBe(true)
    }
    expect(criticalRemoval({ shell, command: "pwd", cwd: project }, project)).toBe(false)
  }
})

test("evaluate preserves native restrictions, reuses verdicts and retries technical failures", async () => {
  const { default: plugin } = await import("../src/index")
  const project = process.cwd()
  const source = { type: "tool", messageID: "message", id: "call" }
  const base = { source, sessionID: "session", action: "shell", effect: "allow", resources: ["true"] }
  let evaluate!: (event: typeof base) => Promise<void>
  let create!: (event: typeof invocation & { env: object }) => void
  const replies = ["broken", "REVIEW", "DENY: Outside scope", "ALLOW"]
  const prompts: string[] = []
  const ctx = {
    options: { model },
    storage: new Map(),
    rpc: { register: async () => ({ events: { emit() {} } }) },
    plugin: { list: async () => ({ data: [] }) },
    model: { list: async () => ({ data: [] }) },
    event: { async *subscribe() {} },
    permission: { hook: (_: string, callback: typeof evaluate) => { evaluate = callback } },
    shell: { hook: (_: string, callback: typeof create) => { create = callback } },
    tool: { hook() {} },
    agent: { list: async () => ({ data: [] }) },
    vcs: { get: async () => ({ data: {} }) },
    location: { project: { directory: project } },
    session: {
      hook() {},
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, location: { directory: project } }),
      context: async () => [
        { type: "user", text: "human" },
        { type: "user", text: "forwarded", metadata: { sessionOrigin: {} } },
        { type: "synthetic", text: "synthetic" },
        { type: "assistant", id: "message", content: [
          { type: "text", text: "assistant" },
          { type: "tool", name: "shell", id: "call", state: { status: "running", input: { command: "true" } } },
        ] },
      ],
    },
    experimental: { generate: { text: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt)
      return { text: replies.shift() }
    } } },
  } as unknown as Parameters<typeof plugin.setup>[0]
  await plugin.setup({ ...ctx, options: {} })
  for (const effect of ["allow", "ask", "deny"]) {
    const event = { ...base, effect, message: "native decision" }
    await evaluate(event)
    expect(event).toEqual({ ...base, effect, message: "native decision" })
  }
  expect(prompts).toHaveLength(0)
  await plugin.setup(ctx)

  const shell = { ...invocation, cwd: project, command: "true", env: { OPENCODE_SESSION_ID: base.sessionID } }
  create(shell)
  for (const change of [{ effect: "ask" }, { effect: "deny" }]) {
    const event = { ...base, ...change }
    await evaluate(event)
    expect(event).toEqual({ ...base, ...change })
  }
  const unknown = { ...base, source: { ...source, id: "other" } }
  await evaluate(unknown)
  expect(unknown.effect).toBe("ask")
  expect(prompts).toHaveLength(0)
  create({ ...shell, shell: "/bin/fish", env: { OPENCODE_SESSION_ID: "errors" } })
  for (const failure of [spyOn(ctx.session, "context"), spyOn(ctx.vcs, "get")]) {
    failure.mockRejectedValueOnce(new Error("unavailable"))
    const event = { ...base, sessionID: "errors" }
    await evaluate(event)
    failure.mockRestore()
    expect(event).toMatchObject(technical)
  }
  expect(prompts).toHaveLength(0)
  const vcs = spyOn(ctx.vcs, "get")
  const first = { ...base }
  await evaluate(first)
  expect(first.effect).toBe("deny")
  expect(prompts).toHaveLength(1)
  create({ ...shell })
  const checks = [{ ...base }, { ...base }]
  await Promise.all(checks.map(evaluate))
  for (const event of checks) expect(event).toMatchObject({ effect: "deny", message: "Auto Mode: Outside scope" })
  expect(prompts).toHaveLength(3)
  expect(vcs).not.toHaveBeenCalled()
  vcs.mockRestore()
  expect(prompts[0]).toContain("human")
  expect(prompts[0]).not.toMatch(/forwarded|synthetic|assistant/)
})
