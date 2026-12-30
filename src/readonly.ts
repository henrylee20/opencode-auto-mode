import { realpath, stat } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { commands, maxLength, redirects } from "./readonly-rules"
import type { Invocation } from "./shell"
import { destination } from "./table"
import { scan } from "./vendor/scan"

// The scanner omits assignments and redirects from rawWords. Consume the complete slice in order.
function aligned(text: string, words: string[]) {
  let index = 0
  let rest = text.trimStart()
  while (rest) {
    const word = words[index]
    if (word && rest.startsWith(word)) {
      rest = rest.slice(word.length).trimStart()
      index++
      continue
    }
    const redirect = redirects.find(r => rest.startsWith(r) && (!rest[r.length] || /[ \t]/.test(rest[r.length])))
    if (!redirect) return false
    rest = rest.slice(redirect.length).trimStart()
  }
  return index === words.length
}

const separators = /^(?:[ \t\n|;]|&&)*$/
const glob = /[*?\[]/
const sensitive = /(?:^|[/:])\.env(?:\.|\/|$)/i

async function pathTarget(cwd: string, value: string, wildcard: boolean, directory: boolean, root: string) {
  if (wildcard) {
    if (value.includes("..") || value.split("/").some(part => part.startsWith("."))) return
    const prefix = value.slice(0, value.search(glob))
    value = prefix.slice(0, prefix.lastIndexOf("/") + 1)
  }
  // Normalizing a/../b before following a symlink at a can change the target.
  const parts = value.split("/").filter(p => p && p !== ".")
  if (parts.slice(0, parts.lastIndexOf("..") + 1).some(p => p !== "..")) return
  const inside = (path: string) => (path === root || path.startsWith(join(root, "/"))) && !sensitive.test(path)
  const path = resolve(cwd, value)
  if (!inside(path)) return
  const target = await destination(path)
  if (!inside(target)) return
  if ((wildcard || directory) && !(await stat(target, { throwIfNoEntry: false }))?.isDirectory()) return
  return target
}

export async function readOnly({ command, cwd, shell }: Invocation, project: string, remote = false) {
  const name = basename(shell)
  if (remote || command.length > maxLength || (name !== "bash" && name !== "zsh" && name !== "sh")) return false
  const parsed = scan(command, name === "sh" ? "posix" : name)
  if (parsed.kind === "opaque" || !parsed.commands.length) return false
  const root = await realpath(project)
  const initial = await pathTarget(cwd, ".", false, true, root)
  if (!initial) return false
  cwd = initial
  let cursor = 0
  let changed = false
  for (const { resource, words, rawWords } of parsed.commands) {
    const offset = command.indexOf(resource, cursor)
    if (offset < 0 || !separators.test(command.slice(cursor, offset)) || !aligned(resource, rawWords)) return false
    cursor = offset + resource.length
    const tool = words[0]
    if (tool !== rawWords[0] || !Object.hasOwn(commands, tool)) return false
    const rule = commands[tool]
    let flags = rule.flags
    let start = 1
    if (rule.subcommands) {
      if (changed || !Object.hasOwn(rule.subcommands, words[1]) || words[1] !== rawWords[1]) return false
      flags = rule.subcommands[words[1]]
      start++
    }
    const cd = tool === "cd"
    if (cd) {
      if (words.length !== 2 || !words[1] || words[1].startsWith("-")) return false
      // A pipeline or conditional may leave the following command in a different directory.
      if (command.slice(0, offset).includes("|") || /^\s*\|/.test(command.slice(cursor))) return false
    }

    for (let i = start; i < words.length; i++) {
      let value = words[i]
      const raw = rawWords[i]
      const quoted = raw === "'" + value + "'" || raw === '"' + value + '"'
      if ((!quoted && raw !== value) || /[$`]/.test(raw) || (!quoted && /[~{}()\\]|^=/.test(raw))) return false
      if (rule.operands && !value.startsWith("-")) {
        if (!rule.operands.includes(value) && !/^\d+$/.test(value)) return false
        continue
      }
      if (value.startsWith("-") && value !== "-") {
        const [flag] = value.split("=", 1)
        if (rule.paths.includes(flag)) {
          if (flag === value) {
            if (!words[i + 1] || words[i + 1].startsWith("-")) return false
            continue
          }
          value = value.slice(flag.length + 1)
        } else {
          if (value === "--" || flags.some(f => typeof f === "string" ? value === f : f.test(value))) continue
          if (/^-[a-zA-Z]+$/.test(value) && [...value.slice(1)].every(c => flags.includes("-" + c))) continue
          return false
        }
      }
      const wildcard = !quoted && glob.test(value)
      if (rule.text && !wildcard) continue
      if (wildcard && !rule.glob) return false
      const path = await pathTarget(cwd, value, wildcard, cd, root)
      if (!path) return false
      if (cd) {
        cwd = path
        changed ||= cwd !== initial
      }
    }
  }
  return separators.test(command.slice(cursor))
}
