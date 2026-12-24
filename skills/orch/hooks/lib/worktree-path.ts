// git worktree 의 대상 경로와, 그 저장소가 Orca 자리를 쓰는지 판정한다.
// block-worktree-path.ts, worktree-create.ts, block-direct-merge.ts 가 이 파일을 같이 쓴다. hooks 맨 위의 .ts 는 hooks.json 이나 lib/bash-rules.ts 에 올리는 대상이라 여기 둔다.
//
// 자리:
//     허용 자리는 <주 checkout>/worktrees/<저장소 이름>/ 아래다.
//     주 checkout 은 `git rev-parse --path-format=absolute --git-common-dir` 가 `/.git` 으로 끝날 때만 dirname 이다.
//     bare 처럼 그 꼴이 아니면 저장소를 못 찾은 것으로 본다. lib/git.ts 의 mainCheckout 은 bare 에서 폴더를 돌려주므로 쓰지 않는다.
//
// orch 저장소:
//     주 checkout 에 `.orch` 디렉터리가 있으면 orch 저장소다.
//     없더라도 ORCH_DIR 이 그 저장소 안(루트 자신은 아님)을 가리키면 orch 저장소다. 상대 경로는 주 checkout 기준이다.
//     저장소 밖 절대 경로는 증거가 아니다. 워커 환경의 ORCH_DIR 가 다른 저장소까지 orch 로 만들면 안 된다.
//     `~` 와 `~/` 만 풀고, `~사용자` 는 풀지 않는다.
//
// 경로 판정은 judge 가 맡는다. 저장소를 못 찾거나 orch 저장소가 아니면 거부하지 않는다(null).
// 명령 앞의 괄호와 제어문은 지나서 보고, 괄호 안의 cd 는 괄호가 닫히면 되돌린다. 심볼릭 링크로 들어간 자리는 실제 경로로도 견준다.
// `for 이름 in 낱말...` 의 낱말을 글자 그대로 알면 값마다 판정하고, 모르면 그 이름은 값을 알 수 없는 변수다. `read` 가 넣는 이름과, 그런 변수를 옮긴 변수도 같다.
// 값을 알 수 없는 `$변수` 가 대상에 남으면, 그 세그먼트의 저장소가 orch 일 때만 거부하고 뒤 세그먼트는 보지 않는다.

import { realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { git } from "../../scripts/lib/git.ts"
import { shSplit } from "../../scripts/lib/py.ts"

const SEPARATORS = [";", "\n", "&&", "||", "|"]
const OPTIONS_WITH_VALUE = new Set(["-b", "-B", "--reason"])
const WRAPPERS = new Set(["sudo", "env", "command"])
const SUDO_WITH_VALUE = new Set([
  "-u",
  "--user",
  "-g",
  "--group",
  "-h",
  "--host",
  "-p",
  "--prompt",
  "-C",
  "--close-from",
  "-D",
  "--chdir",
  "-R",
  "--chroot",
  "-T",
  "--command-timeout",
  "-U",
  "--other-user",
  "-r",
  "--role",
  "-t",
  "--type",
])
const ENV_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
// 조건부 cd 가 늘리는 후보 폴더의 상한. 폴더마다 git 을 부른다
const MAX_BASES = 4
// for 의 값이 늘리는 변수 묶음의 상한. 넘으면 그 변수를 모르는 값으로 본다
const MAX_VARS = 256
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function expandUser(value: string): string {
  if (value === "~") return homedir()
  return value.startsWith("~/") ? join(homedir(), value.slice(2)) : value
}

// 절대 경로인 둘째 인자는 첫째를 버린다. node 의 path.join 은 그렇게 하지 않는다.
function pyJoin(base: string, extra: string): string {
  return extra.startsWith("/") ? extra : join(base, extra)
}

export function resolvePath(base: string, extra: string): string {
  return normalize(pyJoin(base, expandUser(extra)))
}

// 같은 명령에서 정한 변수. null 은 정했지만 값을 모르는 것이라 환경 변수로 풀지 않는다
type Vars = Map<string, string | null>

function expand(text: string, assigned: Vars): { text: string; missing: string[] } {
  const missing: string[] = []
  const expanded = text.replace(VARIABLE, (full, braced: string | undefined, plain: string | undefined) => {
    const name = braced || plain || ""
    const value = assigned.get(name)
    if (value !== undefined && value !== null) return value
    if (value === undefined && Object.hasOwn(process.env, name)) return process.env[name] ?? ""
    missing.push(name)
    return full
  })
  return { text: expanded, missing }
}

// for 가 변수에 넣는 값들. 셸이 펼치거나 나눌 낱말이 있으면 null 이다
function loopValues(words: string[], vars: Vars): string[] | null {
  if (words[2] !== "in" || words.length < 4) return null
  const values: string[] = []
  for (const word of words.slice(3)) {
    const { text, missing } = expand(word, vars)
    if (missing.length > 0 || /[$`*?[{]/.test(text) || (text !== word && /\s/.test(text))) return null
    values.push(text)
  }
  return values
}

// for 의 값마다 변수 묶음을 하나씩 둔다
function loopVars(words: string[], list: Vars[]): Vars[] {
  const name = words[1]
  if (!/^[A-Za-z_]\w*$/.test(name ?? "")) return list
  const values = list.map((vars) => loopValues(words, vars))
  const out = new Map<string, Vars>()
  for (const [i, vars] of list.entries()) {
    for (const value of values[i] ?? [null]) {
      const next: Vars = new Map(vars).set(name, value)
      out.set(JSON.stringify([...next]), next)
      if (out.size > MAX_VARS) return list.map((each) => new Map(each).set(name, null))
    }
  }
  return [...out.values()]
}

type PendingDoc = { delimiter: string; stripTabs: boolean }

// `<<<` 는 한 줄 문자열이라 여기서 나누지 않는다. 구분자 줄은 탭을 뺀 줄 전체와 같아야 한다.
function readHeredocOp(command: string, start: number): { delimiter: string; stripTabs: boolean; end: number } | null {
  if (!command.startsWith("<<", start) || command.startsWith("<<<", start)) return null
  let index = start + 2
  const stripTabs = command[index] === "-"
  if (stripTabs) index += 1
  while (command[index] === " " || command[index] === "\t") index += 1
  if (index >= command.length || command[index] === "\n") return null
  let delimiter = ""
  const quote = command[index]
  if (quote === "'" || quote === '"') {
    const close = command.indexOf(quote, index + 1)
    delimiter = command.slice(index + 1, close < 0 ? command.length : close)
    index = close < 0 ? command.length : close + 1
  } else {
    while (index < command.length && !" \t\n;|&<>".includes(command[index])) {
      if (command[index] === "\\" && index + 1 < command.length && command[index + 1] !== "\n") {
        delimiter += command[index + 1]
        index += 2
        continue
      }
      delimiter += command[index]
      index += 1
    }
  }
  if (!delimiter) return null
  return { delimiter, stripTabs, end: index }
}

// 따옴표 밖에서 낱말 처음의 # 만 주석이다. foo#bar 의 # 는 그 낱말에 남는다.
function startsComment(command: string, index: number): boolean {
  if (command[index] !== "#") return false
  if (index === 0) return true
  return " \t\n;|&()<>".includes(command[index - 1])
}

function consumeHeredocBodies(command: string, start: number, pending: PendingDoc[]): number {
  let index = start
  for (const doc of pending) {
    while (index < command.length) {
      const nl = command.indexOf("\n", index)
      const lineEnd = nl < 0 ? command.length : nl
      const raw = command.slice(index, lineEnd)
      const line = doc.stripTabs ? raw.replace(/^\t+/, "") : raw
      index = nl < 0 ? command.length : nl + 1
      if (line === doc.delimiter) break
    }
  }
  return index
}

type Segment = { text: string; piped: boolean }

// piped 는 `|` 의 앞이나 뒤에 물린 조각이다
function splitSegments(command: string): Segment[] {
  const segments: Segment[] = []
  let piped = false
  const pending: PendingDoc[] = []
  let current = ""
  let quote = ""
  let i = 0
  while (i < command.length) {
    const char = command[i]
    if (quote) {
      if (char === "\\" && quote === '"' && i + 1 < command.length) {
        // 큰따옴표 안의 \<줄바꿈> 도 지운다. 경로가 두 줄로 나뉘어 있어도 한 인자로 본다.
        if (command[i + 1] === "\n") {
          i += 2
          continue
        }
        current += command.slice(i, i + 2)
        i += 2
        continue
      }
      if (char === quote) quote = ""
      current += char
      i += 1
      continue
    }
    if (char === "\\" && command[i + 1] === "\n") {
      i += 2
      continue
    }
    if (char === "\\" && i + 1 < command.length) {
      current += command.slice(i, i + 2)
      i += 2
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      i += 1
      continue
    }
    if (char === "<" && command.startsWith("<<", i) && !command.startsWith("<<<", i)) {
      const doc = readHeredocOp(command, i)
      if (doc) {
        current += command.slice(i, doc.end)
        pending.push({ delimiter: doc.delimiter, stripTabs: doc.stripTabs })
        i = doc.end
        continue
      }
    }
    if (startsComment(command, i)) {
      const nl = command.indexOf("\n", i)
      i = nl < 0 ? command.length : nl
      continue
    }
    if (char === "\n" && pending.length > 0) {
      i = consumeHeredocBodies(command, i + 1, pending)
      pending.length = 0
      segments.push({ text: current, piped })
      piped = false
      current = ""
      continue
    }
    const separator = SEPARATORS.find((item) => command.startsWith(item, i))
    if (separator) {
      segments.push({ text: current, piped: piped || separator === "|" })
      piped = separator === "|"
      current = ""
      i += separator.length
      continue
    }
    current += char
    i += 1
  }
  segments.push({ text: current, piped })
  return segments
}

function gitOk(directory: string, args: string[]): string | null {
  try {
    const done = git(directory, args, { timeoutMs: 5_000 })
    if (done.code !== 0) return null
    return done.stdout.trim() || null
  } catch {
    return null
  }
}

function mainRepoRoot(directory: string): string | null {
  const common = gitOk(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (!common?.endsWith("/.git")) return null
  return dirname(common)
}

// WorktreeCreate 와 직접 머지 검사가 쓸 루트다. common dir 가 `/.git` 이 아니면 show-toplevel 로 넘어간다.
export function createRoot(directory: string): string | null {
  const common = gitOk(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (common === null) return null
  if (common.endsWith("/.git")) return dirname(common)
  return gitOk(directory, ["rev-parse", "--show-toplevel"])
}

export function repoUsesOrch(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isDirectory(join(root, ".orch"))) return true
  const configured = env.ORCH_DIR
  if (!configured) return false
  const abs = isAbsolute(expandUser(configured)) ? expandUser(configured) : resolve(root, expandUser(configured))
  const rel = relative(root, abs)
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  return true
}

function optionTakesValue(wrapper: string, name: string): boolean {
  if (wrapper === "sudo") return SUDO_WITH_VALUE.has(name)
  if (wrapper === "env") return ENV_WITH_VALUE.has(name)
  return false
}

// sudo, env, command 만 벗긴다. echo 의 인자로 적힌 git 은 실행 명령이 아니다.
// command 의 -v 와 -V 는 명령을 실행하지 않으므로 그 세그먼트는 보지 않는다.
function skipWrapperArgs(wrapper: string, tokens: string[]): string[] {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (token === "--") return tokens.slice(index + 1)
    if ((wrapper === "sudo" || wrapper === "env") && ASSIGNMENT.test(token)) {
      index += 1
      continue
    }
    if (!token.startsWith("-")) return tokens.slice(index)
    if (wrapper === "command" && /[vV]/.test(token)) return []
    const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token
    index += optionTakesValue(wrapper, name) && !token.includes("=") ? 2 : 1
  }
  return tokens.slice(index)
}

function executedCommand(tokens: string[]): string[] {
  let rest = tokens
  while (rest.length > 0 && WRAPPERS.has(rest[0])) {
    rest = skipWrapperArgs(rest[0], rest.slice(1))
  }
  return rest
}

function worktreeTarget(tokens: string[]): { sub: string; gitDir: string | null; target: string } | null {
  const command = executedCommand(tokens)
  if (basename(command[0] ?? "") !== "git") return null
  let rest = command.slice(1)
  let gitDir: string | null = null
  while (rest.length > 0 && rest[0].startsWith("-")) {
    if (rest[0] === "-C" && rest.length > 1) {
      gitDir = rest[1]
      rest = rest.slice(2)
    } else if (rest[0] === "-c" && rest.length > 1) {
      rest = rest.slice(2)
    } else {
      rest = rest.slice(1)
    }
  }
  if (rest.length < 2 || rest[0] !== "worktree" || (rest[1] !== "add" && rest[1] !== "move")) return null
  const sub = rest[1]
  const positional: string[] = []
  let skip = false
  for (const arg of rest.slice(2)) {
    if (skip) {
      skip = false
      continue
    }
    if (OPTIONS_WITH_VALUE.has(arg)) {
      skip = true
      continue
    }
    if (arg.startsWith("-")) continue
    positional.push(arg)
  }
  if (sub === "add" && positional.length > 0) return { sub, gitDir, target: positional[0] }
  if (sub === "move" && positional.length >= 2) return { sub, gitDir, target: positional[1] }
  return null
}

// 명령 앞의 제어문과 괄호. 이것을 지나야 뒤의 cd 와 git 이 명령으로 보인다
const LEAD = /^\s*(?:(?:\{|!|if|then|elif|else|while|until|do|time)(?=\s)|\(|([A-Za-z_][A-Za-z0-9_]*)=\$\()/

// 따옴표 밖에서 짝이 없는 첫 `)` 의 자리(없으면 끝)와, 그 앞에서 닫히지 않은 `(` 의 수
function closing(text: string): { at: number; opened: number } {
  let opened = 0
  let quote = ""
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === "\\" && quote !== "'") i++
    else if (quote) quote = char === quote ? "" : quote
    else if (char === "'" || char === '"') quote = char
    else if (char === "(") opened++
    else if (char === ")" && opened-- === 0) return { at: i, opened: 0 }
  }
  return { at: text.length, opened }
}

// 심볼릭 링크를 푼 경로. 아직 없는 폴더는 있는 조상까지만 푼다
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(realPath(parent), basename(path))
  }
}

function outsideReason(root: string, sub: string, targetAbs: string): string {
  const allowed = join(root, "worktrees", basename(root)) + sep
  const leaf = basename(targetAbs) || "<이름>"
  return (
    `워크트리 자리 밖입니다: ${targetAbs}\n` +
    `워크트리는 ${allowed}<이름> 에만 둡니다. ` +
    `\`orca worktree create --repo path:${root} --name ${leaf}\` 로 만들거나 ` +
    `\`git worktree ${sub} ... ${allowed}${leaf}\` 로 경로를 고쳐 다시 실행하세요.`
  )
}

// 변수를 푼 명령 하나를 후보 폴더마다 본다. unresolved 는 값을 모르는 변수의 이름이다
function targetReason(tokens: string[], unresolved: Set<string>, bases: string[], rootOf: (directory: string) => string | null, env: NodeJS.ProcessEnv): string | null {
  const found = worktreeTarget(tokens)
  if (!found) return null
  for (const base of bases) {
    const runDir = found.gitDir ? resolvePath(base, found.gitDir) : base
    const root = rootOf(runDir)
    if (!root || !repoUsesOrch(root, env)) continue
    if (unresolved.size > 0 && found.target.includes("$")) {
      const names = [...unresolved]
        .sort()
        .map((name) => `$${name}`)
        .join(", ")
      return (
        `워크트리 경로에 값을 알 수 없는 변수가 있습니다: ${found.target} (${names})\n` +
        "이 점검은 같은 명령 안에서 대입한 변수, for 에 글자 그대로 적은 값, 환경 변수만 풉니다. " +
        "변수 대신 경로를 그대로 적어 다시 실행하세요."
      )
    }
    const allowed = join(root, "worktrees", basename(root)) + sep
    const targetAbs = resolvePath(runDir, found.target)
    if (`${targetAbs}${sep}`.startsWith(allowed) || `${realPath(targetAbs)}${sep}`.startsWith(realPath(join(root, "worktrees", basename(root))) + sep)) continue
    return outsideReason(root, found.sub, targetAbs)
  }
  return null
}

// 자리 밖이거나 풀 수 없는 변수가 있으면 거절 사유를 낸다. 통과면 null.
export function judge(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  // 앞선 cd 를 따라간 폴더. 조건문이나 파이프 안의 cd 는 실행되지 않거나 바깥을 바꾸지 않을 수 있어 옮기기 전 폴더도 함께 본다
  let bases = [cwd]
  // 변수 값의 묶음들. for 의 값마다 하나이고, for 가 없으면 하나다
  let assigned: Vars[] = [new Map()]
  // 묶음과 폴더마다 git 을 다시 부르지 않는다
  const roots = new Map<string, string | null>()
  const rootOf = (directory: string) => {
    const root = roots.has(directory) ? (roots.get(directory) ?? null) : mainRepoRoot(directory)
    roots.set(directory, root)
    return root
  }
  // 열린 괄호마다 닫힐 때 돌아갈 폴더. 인자 안의 `$(` 처럼 명령 앞이 아닌 괄호는 null 이고 폴더를 되돌리지 않는다
  const scopes: (string[] | null)[] = []
  // 열린 if, while, for 마다 그 앞의 폴더. 안의 cd 는 돌지 않았을 수 있어 else 와 fi, done 에서 다시 후보로 넣는다
  const blocks: string[][] = []
  const merge = (...lists: string[][]) => [...new Set(lists.flat())].slice(0, MAX_BASES)
  // null 은 괄호가 닫힌 자리다
  const rest: (Segment | null)[] = splitSegments(command).toReversed()
  while (rest.length > 0) {
    const next = rest.pop() ?? null
    if (next === null) {
      bases = scopes.pop() ?? bases
      continue
    }
    let segment = next.text
    let certain = !next.piped
    for (let lead = LEAD.exec(segment); lead; lead = LEAD.exec(segment)) {
      if (lead[1]) for (const vars of assigned) vars.set(lead[1], /\$\(\S*/.exec(segment)?.[0] ?? "")
      const word = lead[0].trim()
      if (word.endsWith("(")) scopes.push(bases)
      else if (word === "if" || word === "while" || word === "until") blocks.push(bases)
      else {
        if (word === "else" || word === "elif") bases = merge(blocks.at(-1) ?? bases, bases)
        // 조건의 cd 는 성공해야 then 으로 가므로 옮긴 폴더만 본다
        if (word !== "elif") certain = false
      }
      segment = segment.slice(lead[0].length)
    }
    const { at, opened } = closing(segment)
    if (at < segment.length) {
      // 괄호를 닫은 뒤의 글(`X=$(pwd) git ...` 의 git)은 바깥 폴더에서 도는 다음 명령이다
      rest.push({ text: segment.slice(at + 1).replace(/^[^\s)]+/, ""), piped: next.piped }, null)
      segment = segment.slice(0, at)
    }
    for (let i = 0; i < opened; i++) scopes.push(null)
    let tokens: string[]
    try {
      tokens = shSplit(segment)
    } catch {
      continue
    }
    while (tokens.length > 0 && ASSIGNMENT.test(tokens[0])) {
      const raw = tokens.shift() ?? ""
      const eq = raw.indexOf("=")
      for (const vars of assigned) {
        const { text, missing } = expand(raw.slice(eq + 1), vars)
        vars.set(raw.slice(0, eq), missing.some((name) => vars.get(name) === null) ? null : text)
      }
    }
    if (tokens.length === 0) continue
    if (tokens[0] === "for" || tokens[0] === "select") {
      blocks.push(bases)
      assigned = loopVars(tokens, assigned)
    }
    // read 가 넣는 값은 모른다. 옵션의 값이 이름처럼 보여도 모르는 쪽으로 둔다
    if (tokens[0] === "read") for (const name of tokens.slice(1)) for (const vars of assigned) vars.set(name, null)
    if (tokens[0] === "fi" || tokens[0] === "done") bases = merge(blocks.pop() ?? bases, bases)
    const before = bases
    let moved: string[] = []
    for (const vars of assigned) {
      const parts = tokens.map((token) => expand(token, vars))
      const words = parts.map((part) => part.text)
      if (words[0] === "cd" && words.length > 1) {
        const target = words.slice(1).find((word) => !/^-[LPe@-]+$/.test(word)) ?? "~"
        moved = merge(
          moved,
          before.map((base) => resolvePath(base, target)),
        )
        continue
      }
      const reason = targetReason(words, new Set(parts.flatMap((part) => part.missing)), before, rootOf, env)
      if (reason) return reason
    }
    if (moved.length > 0) bases = certain ? moved : merge(before, moved)
  }
  return null
}
