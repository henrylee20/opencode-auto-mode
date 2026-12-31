import { parse } from "@opencode/util/patch"
import { lstat, readlink } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import type { Decision } from "./classifier"
import { remotePath, type Request } from "./rules"

const directories = new Set([
  ".git", ".vscode", ".idea", ".husky", ".cargo", ".devcontainer", ".yarn", ".mvn", ".claude", ".opencode",
])
const files = new Set([
  "AGENTS.md", "CLAUDE.md", "opencode.json", "opencode.jsonc", ".gitconfig", ".gitmodules",
  ".bashrc", ".bash_profile", ".bash_login", ".bash_aliases", ".bash_logout", ".zshrc", ".zprofile", ".zshenv",
  ".zlogin", ".zlogout", ".profile", ".envrc", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnp.cjs", ".pnp.loader.mjs",
  ".pnpmfile.cjs", "bunfig.toml", ".bunfig.toml", ".bazelrc", ".bazelversion", ".bazeliskrc", ".pre-commit-config.yaml",
  "lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml", "gradle-wrapper.properties", "maven-wrapper.properties",
  ".devcontainer.json", ".ripgreprc", "pyrightconfig.json", ".mcp.json", ".claude.json", "remote-settings.json",
].map(file => file.toLowerCase()))

export function protectedPath(path: string, instructions: string[]) {
  const normalized = path.replaceAll("\\", "/").toLowerCase()
  const parts = normalized.split("/")
  return parts.some(part => directories.has(part)) || normalized.includes("/.config/git/") ||
    files.has(parts.at(-1)!) || instructions.some(file => file.replaceAll("\\", "/").toLowerCase() === normalized)
}

// A new file or the destination of a dangling link need not exist yet.
export async function destination(path: string, depth = 0): Promise<string> {
  if (depth > 40) throw Error("Symlink loop")
  if (dirname(path) === path) return path
  const parent = await destination(dirname(path), depth)
  const file = resolve(parent, basename(path))
  if (!(await lstat(file, { throwIfNoEntry: false }))?.isSymbolicLink()) return file
  return destination(resolve(parent, await readlink(file)), depth + 1)
}

export const reads = new Set(["read", "grep", "glob"])
const writes = new Set(["edit", "write", "patch"])
const ordinary = new Set(["question", "todowrite"])
const queries = new Set(["opencode_list_mcp_resources", "opencode_list_mcp_events"])

function writePaths(tool: string, input: Record<string, unknown>) {
  if (tool !== "patch") return typeof input.path === "string" ? [input.path] : []
  const patch = parse(String(input.patchText))
  if (patch._tag === "Failure") return []
  return patch.success.flatMap(h => h.type === "update" && h.movePath ? [h.path, h.movePath] : [h.path])
}

export async function targets(event: Request, tool: string, input: Record<string, unknown>, cwd: string,
  project: string, instructions: string[], workspace: boolean) {
  const direct = writes.has(tool)
  const transfer = tool === "machine_copy" || tool === "machine_move"
  const actual = event.action === "edit" ? event.resources :
    typeof event.metadata?.filepath === "string" ? [event.metadata.filepath] : []
  const paths = direct ? writePaths(tool, input) : transfer ? [String(input.from), String(input.to)] : actual
  const absolute = (path: string) => remotePath.test(path) ? path :
    resolve(cwd, path.replace(/^local:/, "").replace(/^~(?=\/|$)/, homedir()))
  const requested = paths.map(absolute)
  const mismatch = direct && (!requested.length || actual.some(path => !requested.includes(absolute(path))) ||
    (event.action === "external_directory" && event.resources.some(resource =>
      !remotePath.test(resource) && !requested.some(path => join(dirname(path), "*") === absolute(resource)))))
  const resolved = await Promise.all(requested.map(path => workspace || remotePath.test(path) ? path : destination(path)))
  const protectedFile = (path: string) => protectedPath(path, instructions)
  return {
    mismatch, requested, resolved,
    external: [...requested, ...resolved].some(path => remotePath.test(path) || !(path === project || path.startsWith(join(project, "/")))),
    protected: requested.some(protectedFile),
    linked: resolved.some((path, i) => protectedFile(path) && !protectedFile(requested[i])),
  }
}

type Facts = {
  tool?: string
  explicit?: boolean
  readOnly?: boolean
  critical?: boolean
  protected?: boolean
  external?: boolean
  linked?: boolean
  mismatch?: boolean
  secret?: boolean
}

export function decide({ action, effect, resources }: Request, f: Facts) {
  const tool = f.tool ?? ""
  const routine = (reads.has(tool) && (action === tool || action === "external_directory")) ||
    (writes.has(tool) && !f.external && ["edit", "external_directory", "read"].includes(action)) ||
    (ordinary.has(tool) && action === tool) || queries.has(action) ||
    (action === "skill" && ["read", "skill"].includes(tool) && resources.length === 1)
  if (effect === "deny" || (tool === "execute" && action === "subagent")) return "deny"
  if (effect === "ask" || !tool || f.mismatch || f.secret || f.critical || f.linked || action === "opencode_watch_mcp_event") return "ask"
  return !f.protected && (f.explicit || f.readOnly || routine) ? "allow" : "classify"
}

export const delegations = new Set(["opencode_session_create", "opencode_session_prompt"])
const media = new Set(["generate_image", "generate_video"])
const automation = new Set(["automation_create", "automation_update"])
const unconfirmed: Decision = { effect: "deny", message: "Auto Mode: could not obtain approval for this request." }

export function finalize(result: Decision, { action, resources, metadata }: Request, tool?: string, workspace = false) {
  if (result.effect !== "ask") return result
  const preflight = resources[0] === "*" && !metadata && (!tool || tool === "execute")
  const denyOnly = delegations.has(action) || action === "webfetch" || (action !== "opencode_watch_mcp_event" && automation.has(tool ?? "")) || preflight ||
    (action === "external_directory" && (workspace || resources.some(path => remotePath.test(path)))) ||
    (["edit", "external_directory"].includes(action) && (media.has(tool ?? "") || (!metadata && (!tool || tool === "execute"))))
  return denyOnly ? unconfirmed : result
}
