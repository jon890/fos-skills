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
// 명령 앞의 괄호와 제어문은 지나서 보고, 괄호 안의 cd 는 괄호가 닫히면 되돌린다. `echo $(git worktree add ...)` 처럼 인자에 든 명령 치환 안은 그 자리의 폴더에서 도는 명령으로 따로 본다. 심볼릭 링크로 들어간 자리는 실제 경로로도 견준다.
// `for 이름 in 낱말...` 의 낱말을 글자 그대로 알면 값마다 판정하고, 모르면 그 이름은 값을 알 수 없는 변수다. `{1..3}` 은 셸처럼 펼친다. `read` 가 넣는 이름과, 그런 변수를 옮긴 변수도 같다.
// 값을 알 수 없는 `$변수` 가 대상에 남으면, 그 세그먼트의 저장소가 orch 일 때만 거부하고 뒤 세그먼트는 보지 않는다.

import { realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { git } from "../../scripts/lib/git.ts"
import { shSplit } from "../../scripts/lib/py.ts"
import { stripHeredocs } from "../shell-text.ts"

const SEPARATORS = [";;", ";", "\n", "&&", "||", "|"]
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
// for 의 값이 늘리는 상태의 상한. 넘으면 그 변수를 모르는 값으로 본다
const MAX_STATES = 256
// 명령 치환 안의 치환을 따라 들어가는 상한. 넘으면 보지 않는다
const MAX_NESTED = 20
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

// `{1..3}` 이나 `t{01..10..3}` 이 펼쳐지는 값들. 숫자 범위 하나가 아니거나 너무 많으면 null 이다
function rangeValues(word: string): string[] | null {
  const found = /^([^{}]*)\{(-?\d{1,9})\.\.(-?\d{1,9})(?:\.\.(-?\d{1,9}))?\}([^{}]*)$/.exec(word)
  if (!found) return null
  const [, head, from, to, by, tail] = found
  const step = Math.abs(Number(by ?? 1)) || 1
  const count = Math.floor(Math.abs(Number(to) - Number(from)) / step) + 1
  if (count > MAX_STATES) return null
  // 한쪽이라도 0 으로 시작하면 셸은 긴 쪽의 너비에 맞춰 0 을 채운다
  const width = [from, to].some((end) => /^-?0\d/.test(end)) ? Math.max(from.length, to.length) : 0
  return Array.from({ length: count }, (_, i) => {
    const value = Number(from) + (Number(to) < Number(from) ? -i : i) * step
    const sign = value < 0 ? "-" : ""
    return head + sign + String(Math.abs(value)).padStart(width - sign.length, "0") + tail
  })
}

// for 가 변수에 넣는 값들. 셸이 펼치거나 나눌 낱말이 있으면 null 이다
function loopValues(words: string[], vars: Vars): string[] | null {
  if (words[2] !== "in" || words.length < 4) return null
  const values: string[] = []
  for (const word of words.slice(3)) {
    const { text, missing } = expand(word, vars)
    // 변수에서 온 중괄호는 셸이 펼치지 않는다
    const range = text === word ? rangeValues(word) : null
    if (range && !/[$`*?[]/.test(word)) {
      values.push(...range)
      continue
    }
    if (missing.length > 0 || /[$`*?[{]/.test(text) || (text !== word && /\s/.test(text))) return null
    values.push(text)
  }
  return values
}

// 남은 조각의 맨 앞이 `|` 로 이어지는가
const endsPiped = (rest: (Segment | null)[]) => rest.at(-1)?.join === "|"

type Block = {
  // 묶음 앞의 폴더. 안의 cd 는 돌지 않았을 수 있어 닫을 때 다시 후보로 넣는다
  before: string[]
  // if 의 조건을 지난 폴더. 조건의 cd 가 성공하고도 else 로 갈 수 있다
  tested: string[]
  // 끝난 갈래마다 남긴 폴더. null 은 case 의 첫 갈래 앞이다
  ends: string[] | null
  // 안의 명령이 이 셸에서 꼭 한 번 도는가. 늘 도는 `{ }`, else 가 있는 if, `*)` 가 있는 case 다
  always: boolean
  // `&&`, `||`, 파이프, 함수 이름 뒤라 통째로 돌지 않거나 하위 셸에서 돌 수 있는가
  maybe: boolean
  // case 가 열린 괄호 수. 갈래의 `)` 를 하위 셸의 `)` 와 가린다. 다른 묶음은 null 이다
  depth: number | null
}

// for 의 값 하나를 따라가는 상태. 폴더와 변수 값이 짝지어 있어야 `cd $r` 뒤의 `$r` 을 다른 폴더와 섞지 않는다
type State = {
  vars: Vars
  // 앞선 cd 를 따라간 폴더. 파이프 안의 cd 처럼 바깥을 바꾸지 않을 수 있으면 옮기기 전 폴더도 함께 둔다
  bases: string[]
  // 열린 괄호마다 닫힌 뒤에 돌아갈 폴더. `cd X $(...)` 의 괄호는 X 로 옮긴 폴더다
  scopes: string[][]
  // 열린 if, while, for, case, `{`
  blocks: Block[]
}

// 갈래가 exit 로 끝나면 그 뒤로 이어지는 폴더가 없어 bases 가 빈다
const merge = (...lists: string[][]) => [...new Set(lists.flat())].slice(0, MAX_BASES)

function openBlock({ bases, blocks, scopes }: State, kind: "{" | "case" | "", maybe: boolean): void {
  blocks.push({ before: bases, tested: [], ends: kind === "case" ? null : [], always: kind === "{", maybe, depth: kind === "case" ? scopes.length : null })
}

// 다음 갈래로 간다. 앞 갈래에서 옮긴 폴더는 묶음을 닫을 때 쓴다
function nextBranch(state: State, last: boolean): void {
  const block = state.blocks.at(-1)
  if (!block) return
  block.ends = block.ends === null ? [] : merge(block.ends, state.bases)
  block.always ||= last
  state.bases = merge(block.before, block.tested)
}

function closeBlock(state: State, piped: boolean): void {
  const block = state.blocks.pop()
  if (!block) return
  const skipped = block.always && !block.maybe && !piped ? [] : merge(block.before, block.tested)
  state.bases = merge(skipped, block.ends ?? [], state.bases)
}

// for 의 값마다 상태를 하나씩 둔다
function loopStates(words: string[], states: State[]): State[] {
  const name = words[1]
  if (!/^[A-Za-z_]\w*$/.test(name ?? "")) return states
  const withValue = (state: State, value: string | null): State => ({
    vars: new Map(state.vars).set(name, value),
    bases: state.bases,
    scopes: [...state.scopes],
    blocks: state.blocks.map((block) => ({ ...block })),
  })
  const out = new Map<string, State>()
  for (const state of states) {
    for (const value of loopValues(words, state.vars) ?? [null]) {
      const next = withValue(state, value)
      out.set(JSON.stringify([[...next.vars], next.bases, next.scopes, next.blocks]), next)
      if (out.size > MAX_STATES) return states.map((each) => withValue(each, null))
    }
  }
  return [...out.values()]
}

// 따옴표 밖에서 낱말 처음의 # 만 주석이다. foo#bar 의 # 는 그 낱말에 남는다.
function startsComment(command: string, index: number): boolean {
  if (command[index] !== "#") return false
  if (index === 0) return true
  return " \t\n;|&()<>".includes(command[index - 1])
}

type Segment = { text: string; piped: boolean; join: string }

// command 는 heredoc 본문을 지운 글이다. join 은 앞 구분자이고, piped 는 `|` 의 앞이나 뒤에 물린 조각이다
function splitSegments(command: string): Segment[] {
  const segments: Segment[] = []
  let piped = false
  let join = ""
  let current = ""
  let quote = ""
  let ticked = false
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
    if (startsComment(command, i)) {
      const nl = command.indexOf("\n", i)
      i = nl < 0 ? command.length : nl
      continue
    }
    // 백틱은 `$( )` 와 같은 명령 치환이라 같은 글로 바꿔 읽는다
    if (char === "`") {
      ticked = !ticked
      current += ticked ? "$(" : ")"
      i += 1
      continue
    }
    const separator = SEPARATORS.find((item) => command.startsWith(item, i))
    if (separator) {
      segments.push({ text: current, piped: piped || separator === "|", join })
      join = separator
      piped = separator === "|"
      current = ""
      i += separator.length
      continue
    }
    current += char
    i += 1
  }
  segments.push({ text: current, piped, join })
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

// 명령 앞의 제어문, 함수 이름, 괄호. 제어문이 줄 끝에 홀로 있어도 읽는다. 이것을 지나야 뒤의 cd 와 git 이 명령으로 보인다
const LEAD = /^\s*(?:(?:\{|!|if|then|elif|else|while|until|do|time)(?=\s|$)|function\s+[\w-]+(?:\s*\(\))?|[\w-]+\s*\(\)|\(|([A-Za-z_][A-Za-z0-9_]*)=\$\()/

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

// 조각에 든 명령 치환 `$( )` 의 안쪽 글. 큰따옴표 안도 돌고 작은따옴표 안은 돌지 않는다. 닫히지 않은 것은 조각 끝까지다
function substitutions(segment: string): string[] {
  const found: string[] = []
  let quoted = false
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i]
    if (char === "\\") i++
    else if (char === '"') quoted = !quoted
    else if (char === "'" && !quoted) {
      const end = segment.indexOf("'", i + 1)
      if (end < 0) break
      i = end
    } else if (char === "$" && segment[i + 1] === "(") {
      const inner = segment.slice(i + 2)
      const { at } = closing(inner)
      found.push(inner.slice(0, at))
      i += 2 + at
    } else if (char === "`" && quoted) {
      // 따옴표 밖의 백틱은 splitSegments 가 `$( )` 로 바꿨다
      const end = segment.indexOf("`", i + 1)
      if (end < 0) break
      found.push(segment.slice(i + 1, end))
      i = end
    }
  }
  return found.filter((inner) => inner.includes("worktree"))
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
  // 상태와 폴더마다 git 을 다시 부르지 않는다
  const roots = new Map<string, string | null>()
  const rootOf = (directory: string) => {
    const root = roots.has(directory) ? (roots.get(directory) ?? null) : mainRepoRoot(directory)
    roots.set(directory, root)
    return root
  }
  return walk(stripHeredocs(command, ""), [{ vars: new Map(), bases: [cwd], scopes: [], blocks: [] }], rootOf, env, 0)
}

// command 는 heredoc 본문을 지운 글이고, nested 는 명령 치환을 몇 겹 들어왔는가다
function walk(command: string, start: State[], rootOf: (directory: string) => string | null, env: NodeJS.ProcessEnv, nested: number): string | null {
  let states = start
  let carried = ""
  // case 의 갈래 무늬가 올 자리인가
  let branching = false
  // 함수 이름만 읽고 묶음을 아직 읽지 않았는가
  let named = false
  // null 은 괄호가 닫힌 자리다
  const rest: (Segment | null)[] = splitSegments(command).toReversed()
  while (rest.length > 0) {
    const next = rest.pop() ?? null
    if (next === null) {
      for (const state of states) {
        // 괄호 안의 cd 와 exit 는 하위 셸의 것이다. 바깥 셸은 원래 폴더에서 이어진다
        state.bases = state.scopes.pop() ?? state.bases
      }
      continue
    }
    let segment = next.text
    // `&&` 뒤에서 줄을 바꾸면 빈 조각이 끼므로 그 앞 구분자를 이어받는다
    const join = carried || next.join
    carried = segment.trim() === "" && ["&&", "||", "|"].includes(join) ? join : ""
    const piped = next.piped || join === "|"
    const maybe = piped || join === "&&" || join === "||"
    let certain = !piped
    let led = false
    // 괄호와 묶음의 짜임은 상태마다 같다
    const inCase = () => states[0].blocks.at(-1)?.depth === states[0].scopes.length
    if (join === ";;") branching = true
    // `(a)` 로 쓴 갈래의 여는 괄호는 하위 셸이 아니다
    if (branching && inCase()) segment = segment.replace(/^\s*\(/, "")
    for (let lead = LEAD.exec(segment); lead; lead = LEAD.exec(segment)) {
      const word = lead[0].trim()
      for (const state of states) {
        if (lead[1]) state.vars.set(lead[1], /\$\(\S*/.exec(segment)?.[0] ?? "")
        if (word.endsWith("(")) state.scopes.push(state.bases)
        else if (word === "{") openBlock(state, "{", maybe || named)
        else if (word === "if" || word === "while" || word === "until") openBlock(state, "", maybe)
        else if (word === "else" || word === "elif") nextBranch(state, word === "else")
        else if (word === "then") {
          const block = state.blocks.at(-1)
          if (block) block.tested = merge(block.tested, state.bases)
        }
      }
      // 함수 이름 뒤의 묶음은 부르기 전에는 돌지 않는다. 묶음이 다음 줄에 와도 같다
      named = /\)$|^function\s/.test(word)
      // `! cd X` 는 실패했을 때 다음으로 간다
      if (word === "!") certain = false
      if (!word.endsWith("(")) led = true
      segment = segment.slice(lead[0].length)
    }
    if (segment.trim() !== "") named = false
    if (/^\s*case\s/.test(segment)) {
      for (const state of states) openBlock(state, "case", maybe)
      branching = true
      segment = segment.replace(/(\sin\s+)\(/, "$1")
    }
    const { at, opened } = closing(segment)
    if (at < segment.length) {
      // 괄호를 닫은 뒤의 글(`X=$(pwd) git ...` 의 git)은 바깥 폴더에서 도는 다음 명령이다
      const after = { text: segment.slice(at + 1).replace(/^[^\s)]+/, ""), piped: next.piped, join: "" }
      if (branching && inCase()) {
        // 갈래의 `)` 다. `|` 로 나눈 무늬는 파이프가 아니다
        branching = false
        const last = /(?:^|[\s(])\*$/.test(segment.slice(0, at).trimEnd())
        for (const state of states) nextBranch(state, last)
        rest.push({ ...after, piped: endsPiped(rest) })
        continue
      }
      rest.push(after, null)
      segment = segment.slice(0, at)
    }
    if (nested < MAX_NESTED) {
      for (const inner of substitutions(segment)) {
        const copies = states.map((state) => ({ vars: new Map(state.vars), bases: state.bases, scopes: [], blocks: [] }))
        const reason = walk(inner, copies, rootOf, env, nested + 1)
        if (reason) return reason
      }
    }
    for (let i = 0; i < opened; i++) for (const state of states) state.scopes.push(state.bases)
    let tokens: string[]
    try {
      tokens = shSplit(segment)
    } catch {
      continue
    }
    while (tokens.length > 0 && ASSIGNMENT.test(tokens[0])) {
      const raw = tokens.shift() ?? ""
      const eq = raw.indexOf("=")
      for (const { vars } of states) {
        const { text, missing } = expand(raw.slice(eq + 1), vars)
        vars.set(raw.slice(0, eq), missing.some((name) => vars.get(name) === null) ? null : text)
      }
    }
    if (tokens.length === 0) continue
    if (tokens[0] === "esac") branching = false
    if (tokens[0] === "for" || tokens[0] === "select") {
      for (const state of states) openBlock(state, "", maybe)
      states = loopStates(tokens, states)
    }
    for (const state of states) {
      const { vars } = state
      // read 가 넣는 값은 모른다. 옵션의 값이 이름처럼 보여도 모르는 쪽으로 둔다
      if (tokens[0] === "read") for (const name of tokens.slice(1)) vars.set(name, null)
      if (tokens[0] === "fi" || tokens[0] === "done" || tokens[0] === "esac" || tokens[0] === "}") closeBlock(state, piped || tokens.includes("&"))
      // 갈래 안에서 조건 없이 끝내면 그 뒤의 명령은 이 갈래에서 오지 않는다
      if ((tokens[0] === "exit" || tokens[0] === "return") && tokens.length <= 2 && !maybe && state.blocks.length > 0) state.bases = []
      const { bases } = state
      const parts = tokens.map((token) => expand(token, vars))
      const words = parts.map((part) => part.text)
      if (words[0] === "cd" && words.length > 1) {
        const target = words.slice(1).find((word) => !/^-[LPe@-]+$/.test(word)) ?? "~"
        const moved = bases.map((base) => resolvePath(base, target))
        // `do cd $d` 처럼 제어문에 붙은 cd 는 그 폴더가 있는지 모르면 옮기지 못한 경우도 본다
        const after = certain && (!led || moved.every(isDirectory)) ? merge(moved) : merge(bases, moved)
        // 인자의 `$( )` 가 이 조각에서 닫히지 않았으면 그 안은 아직 옮기기 전이다
        if (opened > 0) state.scopes[state.scopes.length - opened] = after
        else state.bases = after
        continue
      }
      const reason = targetReason(words, new Set(parts.flatMap((part) => part.missing)), bases, rootOf, env)
      if (reason) return reason
    }
  }
  return null
}
