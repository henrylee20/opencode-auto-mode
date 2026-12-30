import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import { homedir } from "node:os"
import { basename, dirname, parse, resolve } from "node:path"
import { scan } from "./vendor/scan"

export type Invocation = { command: string; cwd: string; shell: string }

export function pair(pending: ShellCreateBefore[], sessionID: string, command: string, cwd: string) {
  const index = pending.findIndex(item =>
    item.env.OPENCODE_SESSION_ID === sessionID && item.command === command && item.cwd === cwd
  )
  if (index !== -1) return pending.splice(index, 1)[0]
}

// Nested permissions expose the outer script ID and command slices, but no inner call ID.
export function pairNested(pending: ShellCreateBefore[], sessionID: string, resources: readonly string[]) {
  const candidates = pending.filter(item => item.env.OPENCODE_SESSION_ID === sessionID &&
    resources.every(slice => item.command.includes(slice)))
  const first = candidates[0]
  if (!first || candidates.some(item => item.command !== first.command || item.cwd !== first.cwd)) return
  return pending.splice(pending.indexOf(first), 1)[0]
}

const shells = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"])
const directoryChanges = new Set(["cd", "pushd", "popd"])
const wrappers = new Set(["command", "exec", "env", "sudo", "time", "xargs", "nice", "nohup", "find", "busybox"])
const removal = /\brm(?:dir)?\b/
const substitution = /(?:\$\(.*\)|`.*`)$/
const variable = /^\$(?:\{([^}]+)\}|(\w+|[@*]))(.*)$/
const assignment = /\b(\w+)=["']?(?:\$\(|`)/g

function absolutePath(cwd: string, target: string) {
  return resolve(cwd, target.replace(/^~(?=\/|$)/, homedir()))
}

// https://code.claude.com/docs/en/permission-modes#critical-paths
function criticalPath(target: string, cwd: string, project: string, changed: boolean) {
  if (/^\\+$/.test(target)) return true
  const path = target.replaceAll("\\", "/").replace(/^\/\/\?\//, "")
  const glob = /(?:^|\/)\*\/?$/.test(path)
  if (glob && (changed || path.endsWith("*/") || path.endsWith("*/*"))) return true
  const base = glob ? path.replace(/\*\/?$/, "") : path
  if (/^(?:[a-z]:|\/\/localhost\/[a-z]\$)(?:\/[^/]*)?\/?$|^Volume\{/i.test(base)) return true
  if (/^[a-z]:\/Users\/[^/]+~\d+\/?$/i.test(base)) return true
  const absolute = absolutePath(cwd, base)
  if (dirname(absolute) === parse(absolute).root) return true
  return absolute === homedir() || [project, cwd].some(dir => dir === absolute || dir.startsWith(absolute + "/"))
}

export function criticalRemoval({ command, shell, cwd }: Invocation, project: string, args: string[] = []): boolean {
  const name = basename(shell).replace(/\.exe$/, "")
  if (name !== "bash" && name !== "zsh" && name !== "sh") return removal.test(command)
  const result = scan(command, name === "sh" ? "posix" : name)
  if (result.kind === "opaque") return removal.test(command)

  const assigned = new Set(Array.from(command.matchAll(assignment), match => match[1]))
  let changed = false
  for (const { words, rawWords } of result.commands) {
    const head = basename(words[0] ?? "")
    if (directoryChanges.has(head)) {
      changed = true
      const directory = words.at(-1)!
      if (head === "popd" || directory === "-" || /[$`*]/.test(directory)) return removal.test(command)
      cwd = words.length === 1 ? homedir() : absolutePath(cwd, directory)
      continue
    }
    const index = wrappers.has(head)
      ? words.findIndex(word => /^(rm|rmdir)$/.test(basename(word)) || shells.has(basename(word)))
      : 0
    if (!words[index]) continue
    const tool = basename(words[index])
    const operands = words.slice(index + 1)
    if (shells.has(tool)) {
      const flag = operands.findIndex(word => /^-[a-zA-Z]*c/.test(word))
      if (flag < 0) continue
      const script = operands[flag + 1]
      if (!script) continue
      const bound = rawWords[index + flag + 2].startsWith("'") ? operands.slice(flag + 3) : []
      if (criticalRemoval({ command: script, shell: tool, cwd }, project, bound)) return true
      continue
    }
    if (tool !== "rm" && tool !== "rmdir") continue
    const recursive = operands.some(word => /^-[^-]*[rR]|^--recursive$/.test(word))
    for (let target of operands) {
      if (target.startsWith("-")) continue
      const match = variable.exec(target)
      if (match) {
        const [key, guard] = (match[1] ?? match[2]).split(":?")
        const suffix = match[3]
        if (assigned.has(key) && /^(?:\/\*?)?$/.test(suffix)) return true
        const value = key === "HOME" ? homedir() : key === "PWD" ? cwd : args[Number(key) - 1]
        if (value) target = value + suffix
        else if (guard === undefined && /^\/[^/]*\/?$/.test(suffix)) return true
      }
      target = target.replace(substitution, "")
      if (!target && recursive) return true
      if (target && criticalPath(target, cwd, project, changed)) return true
    }
  }
  return false
}
