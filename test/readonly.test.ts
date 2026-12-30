import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readOnly } from "../src/readonly"

const root = mkdtempSync(join(tmpdir(), "auto-mode-readonly-"))
const project = join(root, "repo")
for (const dir of ["sub", "x", ".cache"]) mkdirSync(join(project, dir), { recursive: true })
for (const path of ["note", "sub/a.ts", "sub/.env", ".env.local", "a b"]) writeFileSync(join(project, path), "test")
mkdirSync(join(root, "other"))
symlinkSync(join(root, "other"), join(project, "external"))
symlinkSync(".env.local", join(root, "alias"))
symlinkSync(".env.dir", join(project, "~"))
symlinkSync(project, join(root, ".env.dir"))
symlinkSync(root, join(project, "link"))
symlinkSync("sub/.env", join(project, "secret"))
symlinkSync("sub", join(project, "inside"))
afterAll(() => rmSync(root, { force: true, recursive: true }))

const check = (command: string, shell = "/bin/bash", cwd = project, remote = false) =>
  readOnly({ command, shell, cwd }, remote)

test("read-only commands, quoted arguments, flags and local paths", async () => {
  for (const command of [
    "ls -lah", "cat 'a b'", "echo hello", "pwd", "head -n 1 note", "tail -n 10 note",
    "grep -in test note", "grep -f note sub/a.ts", "grep --file=note note",
    "find sub -type f -name '*.ts' -print", "wc -l note", "which -a node", "diff -u note sub/a.ts",
    "stat note", "du -sh sub", "cd sub && cat ../note", "sort -ru note", "file -b note", "ps aux", "ps -ef",
    "git status --short", "git diff --cached --stat", "git log --oneline -5", "git show HEAD", "git ls-files",
    "cd . && git status", "ls *.ts", "head sub/*.ts", "cat inside/*", "cat sub/a.ts | wc -l",
    "pwd; pwd && pwd || pwd", "ls\nls", "ls 2>&1", "ls>/dev/null", "ls 2>/dev/null", "ls &>/dev/null",
    "ls 2>&1 >/dev/null", "echo " + "a".repeat(9995),
  ]) expect(await check(command), command).toBe(true)
  for (const shell of ["bash", "/bin/zsh", "/bin/sh"]) expect(await check("pwd", shell)).toBe(true)
})

test("coverage rejects redirects, skipped words, assignments and shell expansions", async () => {
  for (const command of [
    "ls > evil.txt", "ls < /etc/passwd", "ls>>evil.txt", "ls 2>evil.txt", "ls >evil.txt note",
    "ls >/dev/null2>/dev/null", "ls >&2", "ls >/dev/null; ls >evil", "ls 2>&1 >evil", "ls <&0",
    "FOO=1 ls", "FOO=1", "ls; FOO=1; ls", "export FOO=1; ls", "ls; FOO=1", "ls; ls; FOO=1 ls",
    "cat <<EOF\nhello\nEOF", "cat <<<hello", "cat <(pwd)", "echo $(pwd)", "echo `pwd`", "(ls)",
    "ls & pwd", "ls #comment", "echo $HOME", 'cat "${file}"', "echo {a,b}", "echo 'open",
    "echo " + "a".repeat(9996),
  ]) expect(await check(command), command).toBe(false)
})

test("unlisted commands, wrappers, flags and mutating or ambiguous forms require review", async () => {
  for (const command of [
    "ls --unknown", "/bin/ls", "'ls'", "env ls", "time ls", "sudo ls", "command ls", "nice ls", "sed -n p note",
    "docker ps", "xargs echo", "pwd && touch x", "find . -delete", "find . -exec echo {} \\;", "find . -fprint out",
    "file -m note", "file --magic-file=note", "file -f note", "sort -o out note", "which --read-functions node",
    "which -i node", "ps auxe", "ps aux -e", "ps eww", "ps -o environ", "git push", "git branch feature",
    "git -C /etc status", "git -c core.pager=cat log", "git diff --output=out", "git log --exec=cmd",
    "cd x && git status", "cd", "cd -", "cd --", "cd sub | cat ../note",
  ]) expect(await check(command), command).toBe(false)
})

test("local paths can leave the project, including cwd, cd, flags and glob prefixes", async () => {
  for (const command of [
    "cat /etc/passwd", "ls ..", "cat ../note", "cd sub && cat ../../outside", "cd link && pwd",
    "cat link/note", "cat link/../note", "cat link/*", "ls .cache/*", "grep -f ../pattern note",
    "grep --file=../pattern note", "find . -newer /etc/passwd",
    "realpath -e note", "readlink -f link", "cut -d: -f1 /etc/passwd", "basename .env", "dirname ../.env",
  ]) expect(await check(command), command).toBe(true)
  expect(await check("pwd", "bash", root)).toBe(true)
})

test("only unquoted, word-initial ~ and ~/ expand to the home directory", async () => {
  expect(await check("cd ~ && ls ~/*")).toBe(true)
  for (const command of ["cat ~user/file", "ls ~+", "cd ~-", "cat ~/.env", "cat '~/alias'", "grep --file=~user/file note", "cat foo~bar"])
    expect(await check(command), command).toBe(false)
})

test("sensitive paths, unsafe globs and unsupported shells require review", async () => {
  for (const command of [
    "cat .env.local", "cd sub && cat .env", "cat secret", "cat ../.env", "cat link/alias", "cat external/../alias",
    "cd external && cd .. && cat secret", "cut -f1 ../.env.local", "cat */.env", "cat sub/.e*", "cat ../*", "cat sub/../*", "cat missing/*", "cat note/*",
    "find . -name *.ts", "sort *.ts", "git diff *.ts", "file *", "git show HEAD:.env",
  ]) expect(await check(command), command).toBe(false)
  expect(await check("pwd", "bash", join(root, ".env.dir"))).toBe(false)
  expect(await check("pwd", "bash", project, true)).toBe(false)
  for (const shell of ["fish", "pwsh", "dash"]) expect(await check("pwd", shell)).toBe(false)
})
