export const maxLength = 10_000
export const redirects = ["2>&1", ">/dev/null", "2>/dev/null", "&>/dev/null"]

type Flag = string | RegExp
type Rule = {
  flags: Flag[]
  paths: string[]
  glob: boolean
  subcommands?: Record<string, Flag[]>
  operands?: string[]
  text?: boolean
}

const diff = ["--stat", "--numstat", "--shortstat", "--name-only", "--name-status", "--check", "--no-color", "--no-ext-diff", "-w", "-b", "-U"]
const log = [/^-(?:n)?\d+$/, "--oneline", "--graph", "--decorate", "--all", "--reverse", "--no-merges", "-n", "-p", ...diff]

export const commands: Record<string, Rule> = {
  ls: { flags: ["-a", "-A", "-l", "-h", "-t", "-r", "-S", "-d", "-R", "-F", "-i", "-1", "--all", "--long", "--color=auto"], paths: [], glob: true },
  cat: { flags: ["-n", "-b", "-s", "-v", "-A", "-E", "-T", "--number"], paths: [], glob: true },
  realpath: { flags: ["-e", "-m", "-L", "-P", "-q", "-s", "-z"], paths: [], glob: true },
  readlink: { flags: ["-f", "-e", "-m", "-n", "-q", "-s", "-v", "-z"], paths: [], glob: true },
  cut: {
    flags: ["-b", "-c", "-d", "-f", "-s", "-z", "--complement", "--only-delimited", /^-[bcf][0-9,-]+$/, /^-d[:,=|; ]$/],
    paths: [], glob: true,
  },
  basename: { text: true, flags: ["-a", "-s", "-z", "--multiple"], paths: [], glob: true },
  dirname: { text: true, flags: ["-z", "--zero"], paths: [], glob: true },
  echo: { text: true, flags: ["-n", "-e", "-E"], paths: [], glob: true },
  pwd: { flags: ["-L", "-P"], paths: [], glob: false },
  head: { flags: [/^-(?:[nc])?\d+$/, "-n", "-c", "-q", "-v", "--lines", "--bytes"], paths: [], glob: true },
  tail: { flags: [/^-(?:[nc])?\d+$/, "-n", "-c", "-q", "-v", "--lines", "--bytes"], paths: [], glob: true },
  grep: {
    flags: ["-i", "-n", "-r", "-v", "-c", "-l", "-L", "-w", "-x", "-o", "-q", "-s", "-h", "-H", "-E", "-F", "-e", "-A", "-B", "-C", "-m", "-I", "--line-number", "--ignore-case"],
    paths: ["-f", "--file", "--exclude-from"], glob: true,
  },
  find: {
    flags: ["-name", "-iname", "-path", "-ipath", "-type", "-size", "-mtime", "-mmin", "-maxdepth", "-mindepth", "-empty", "-print", "-print0", "-not", "-o", "-a", "-prune"],
    paths: ["-newer", "-samefile"], glob: false,
  },
  wc: { flags: ["-l", "-c", "-w", "-m", "-L", "--lines", "--words", "--bytes"], paths: [], glob: true },
  which: { flags: ["-a", "--all"], paths: [], glob: false },
  diff: { flags: ["-u", "-U", "-r", "-q", "-w", "-b", "-i", "-N", "--brief", "--stat"], paths: ["-X", "--exclude-from"], glob: false },
  stat: { flags: ["-c", "-f", "-t", "-L", "--format", "--terse"], paths: [], glob: true },
  du: { flags: ["-a", "-h", "-s", "-k", "-m", "-c", "-d", "--max-depth", "--summarize"], paths: ["-X", "--exclude-from"], glob: true },
  cd: { flags: [], paths: [], glob: false },
  sort: { flags: ["-n", "-r", "-u", "-f", "-h", "-V", "-b", "-d", "-k", "-t", "--reverse", "--unique"], paths: [], glob: false },
  file: { flags: ["-b", "-i", "-L", "-h", "--brief", "--mime", "--mime-type"], paths: [], glob: false },
  ps: { flags: ["-ef", "-A", "-a", "-u", "-x", "-f", "-p"], operands: ["aux", "ax", "auxww", "axu"], paths: [], glob: false },
  git: {
    flags: [], paths: [], glob: false,
    subcommands: {
      status: ["-s", "-b", "-u", "--short", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2", "--ignored"],
      diff: ["--cached", "--staged", "--summary", ...diff],
      log, show: log, blame: ["-w", "-L", "--porcelain"],
      "ls-files": ["-s", "-z", "-m", "-o", "--cached", "--others", "--exclude-standard"],
      "ls-tree": ["-r", "-l", "--name-only"],
      "rev-parse": ["--show-toplevel", "--is-inside-work-tree", "--short", "--abbrev-ref", "--verify"],
      grep: ["-n", "-i", "-l", "-w", "-E", "-F", "--cached"],
      describe: ["--tags", "--always", "--dirty"],
    },
  },
}
