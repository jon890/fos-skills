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

import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { git } from "../../scripts/lib/git.ts"
import { workFolderName } from "../../scripts/lib/work-folder.ts"
import { shSplit } from "../../scripts/lib/py.ts"
import { folderMover, MAX_PATH, outward, stripHeredocs } from "../shell-text.ts"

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

export const enterFolder = folderMover(resolvePath)

// git 이 저장소를 찾을 때 보는 환경 변수. 값이 있으면 같은 저장소 안에서도 폴더마다 답이 다를 수 있다
const DISCOVERY_ENV = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES"]

// git 이 들어갈 수 있는 폴더면 심볼릭 링크를 푼 자리. 없거나, 폴더가 아니거나, 권한이 없으면 null 이다
function enterable(directory: string): string | null {
  try {
    const folder = realpathSync(directory || ".")
    accessSync(folder, constants.X_OK)
    return isDirectory(folder) ? folder : null
  } catch {
    return null
  }
}

// 가리키는 곳이 없는 링크도 있는 것으로 본다. git 은 그런 HEAD 도 저장소의 것으로 읽는다
function isThere(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function sameDevice(one: string, other: string): boolean {
  try {
    return statSync(one).dev === statSync(other).dev
  } catch {
    return false
  }
}

// 폴더마다 ask 로 저장소를 묻되, git 이 같은 저장소를 찾는 폴더면 앞의 답을 쓴다. ask 는 git 을 띄우므로 cd 가 많은 명령에서 부를 때마다 묻지 않는다.
// 답이 다를 수 있는 폴더끼리 답을 나눠 쓰면 막을 명령이 통과한다. 그래서 git 처럼 링크를 푼 자리에서 위로 찾고, 파일시스템이 바뀌면 멈춘다.
// git 이 들어갈 수 없는 폴더는 저장소가 아니다
export function rootFinder(ask: (directory: string) => string | null): (directory: string) => string | null {
  const answers = new Map<string, string | null>()
  const holders = new Map<string, string | null>()
  const known = new Map<string, string | null>()
  const alone = DISCOVERY_ENV.some((name) => process.env[name])
  // `.git` 이나 HEAD 를 가진 가장 가까운 폴더. 없으면 null 이다
  const holderOf = (folder: string): string | null => {
    const passed: string[] = []
    let at = folder
    let holder: string | null | undefined
    while (holder === undefined) {
      passed.push(at)
      const up = dirname(at)
      if (holders.has(at)) holder = holders.get(at) ?? null
      else if (isThere(join(at, ".git")) || isThere(join(at, "HEAD"))) holder = at
      else if (up === at || !sameDevice(at, up)) holder = null
      at = up
    }
    for (const one of passed) holders.set(one, holder)
    return holder
  }
  const find = (directory: string): string | null => {
    const folder = enterable(directory)
    if (folder === null) return null
    const key = (alone ? null : holderOf(folder)) ?? folder
    if (!known.has(key)) known.set(key, ask(directory))
    return known.get(key) ?? null
  }
  return (directory) => {
    let answer = answers.get(directory)
    if (answer === undefined) {
      answer = find(directory)
      answers.set(directory, answer)
    }
    return answer
  }
}

// 같은 명령에서 정한 변수. null 은 정했지만 값을 모르는 것이라 환경 변수로 풀지 않는다
type Value = string | null

// 여러 상태에서 값이 같은 변수. 명령 치환 안에서는 바깥의 것을 보되 바꾸지 않는다
class Shared {
  private readonly own = new Map<string, Value>()
  readonly outer: Shared | null

  constructor(outer: Shared | null = null) {
    this.outer = outer
  }

  get(name: string): Value | undefined {
    for (const at of outward<Shared>(this)) {
      const value = at.own.get(name)
      if (value !== undefined) return value
    }
    return undefined
  }

  set(name: string, value: Value): void {
    this.own.set(name, value)
  }
}

// 변수를 푼 글. 경로보다 길어지는 값은 모르는 값으로 둔다. `x=$x$x` 를 되풀이하면 값의 길이가 매번 두 배가 된다
function expand(text: string, valueOf: (name: string) => Value | undefined): { text: string; missing: string[] } {
  if (!text.includes("$")) return { text, missing: [] }
  const missing: string[] = []
  let length = 0
  const expanded = text.replace(VARIABLE, (full, braced: string | undefined, plain: string | undefined) => {
    const name = braced || plain || ""
    const assigned = valueOf(name)
    const value = assigned === undefined && Object.hasOwn(process.env, name) ? (process.env[name] ?? "") : assigned
    if (value !== undefined && value !== null && length + value.length <= MAX_PATH) {
      length += value.length
      return value
    }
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
function loopValues(words: string[], valueOf: (name: string) => Value | undefined): string[] | null {
  if (words[2] !== "in" || words.length < 4) return null
  const values: string[] = []
  for (const word of words.slice(3)) {
    const { text, missing } = expand(word, valueOf)
    // 변수에서 온 중괄호는 셸이 펼치지 않는다
    const range = text === word ? rangeValues(word) : null
    if (range && !/[$`*?[]/.test(word)) {
      values.push(...range)
      continue
    }
    if (missing.length > 0 || /[$`*?[{]/.test(text) || (text !== word && /\s/.test(text))) return null
    values.push(text)
  }
  return [...new Set(values)]
}

// 남은 조각의 맨 앞이 `|` 로 이어지는가
const endsPiped = (rest: (Segment | null)[]) => rest.at(-1)?.join === "|"

// 쌓은 것. 상태를 복사할 때마다 통째로 옮겨 적지 않게 바꾸지 않고 새로 얹는다. id 는 내용이 같으면 같은 번호다
type Stack<T> = { value: T; under: Stack<T> | null; size: number; id: number }

const push = <T>(under: Stack<T> | null, value: T): Stack<T> => ({ value, under, size: (under?.size ?? 0) + 1, id: 0 })
const sizeOf = (stack: Stack<unknown> | null) => stack?.size ?? 0

// 쌓은 것의 내용마다 번호를 준다. 내용을 통째로 견주지 않으려는 것이다
function idOf(stack: Stack<unknown> | null, ids: Map<string, number>): number {
  const fresh: Stack<unknown>[] = []
  let at = stack
  for (; at && at.id === 0; at = at.under) fresh.push(at)
  let id = at?.id ?? 0
  for (const one of fresh.reverse()) {
    const key = JSON.stringify([id, one.value])
    id = ids.get(key) ?? ids.size + 1
    ids.set(key, id)
    one.id = id
  }
  return id
}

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
  // 상태마다 값이 다른 변수. 모두 같은 것은 Shared 에 있다
  vars: Map<string, Value>
  // 앞선 cd 를 따라간 폴더. 파이프 안의 cd 처럼 바깥을 바꾸지 않을 수 있으면 옮기기 전 폴더도 함께 둔다
  bases: string[]
  // 열린 괄호마다 닫힌 뒤에 돌아갈 폴더. `cd X $(...)` 의 괄호는 X 로 옮긴 폴더다
  scopes: Stack<string[]> | null
  // 열린 if, while, for, case, `{`
  blocks: Stack<Block> | null
}

// 갈래가 exit 로 끝나면 그 뒤로 이어지는 폴더가 없어 bases 가 빈다
const merge = (...lists: string[][]) => [...new Set(lists.flat())].slice(0, MAX_BASES)

function openBlock(state: State, kind: "{" | "case" | "", maybe: boolean): void {
  const { bases, blocks, scopes } = state
  state.blocks = push(blocks, { before: bases, tested: [], ends: kind === "case" ? null : [], always: kind === "{", maybe, depth: kind === "case" ? sizeOf(scopes) : null })
}

// 다음 갈래로 간다. 앞 갈래에서 옮긴 폴더는 묶음을 닫을 때 쓴다
function nextBranch(state: State, last: boolean): void {
  if (!state.blocks) return
  const { value: block, under } = state.blocks
  state.blocks = push(under, { ...block, ends: block.ends === null ? [] : merge(block.ends, state.bases), always: block.always || last })
  state.bases = merge(block.before, block.tested)
}

function closeBlock(state: State, piped: boolean): void {
  if (!state.blocks) return
  const { value: block, under } = state.blocks
  state.blocks = under
  const skipped = block.always && !block.maybe && !piped ? [] : merge(block.before, block.tested)
  state.bases = merge(skipped, block.ends ?? [], state.bases)
}

// 명령 하나를 읽는 동안의 상태들과 변수
class Walk {
  states: State[]
  readonly shared: Shared
  private readonly ids = new Map<string, number>()

  constructor(states: State[], shared: Shared) {
    this.states = states
    this.shared = shared
  }

  lookup({ vars }: State): (name: string) => Value | undefined {
    return (name) => (vars.has(name) ? vars.get(name) : this.shared.get(name))
  }

  // 상태마다 정한 값을 넣는다. 모두 같으면 한 번만 적는다
  assign(name: string, values: Value[]): void {
    const same = values.every((value) => value === values[0])
    if (same && values.length > 0) this.shared.set(name, values[0])
    for (const [i, { vars }] of this.states.entries()) {
      if (same) vars.delete(name)
      else vars.set(name, values[i])
    }
  }

  // for 의 값마다 상태를 하나씩 둔다
  loop(words: string[]): void {
    const name = words[1]
    if (!/^[A-Za-z_]\w*$/.test(name ?? "")) return
    const fixed = words.some((word) => word.includes("$")) ? undefined : loopValues(words, () => undefined)
    const out = new Map<string, { state: State; value: Value }>()
    for (const state of this.states) {
      const values: Value[] = (fixed === undefined ? loopValues(words, this.lookup(state)) : fixed) ?? [null]
      // 상태 하나에 값 하나면 견줄 것이 없다
      const alone = this.states.length === 1 && values.length === 1
      for (const value of values) {
        const others = alone ? [] : [...state.vars].filter(([other]) => other !== name).sort(([a], [b]) => (a < b ? -1 : 1))
        const key = alone ? "" : JSON.stringify([value, others, state.bases, idOf(state.scopes, this.ids), idOf(state.blocks, this.ids)])
        if (!out.has(key)) out.set(key, { state: { ...state, vars: new Map(others) }, value })
        if (out.size > MAX_STATES) return this.assign(name, [null])
      }
    }
    const next = [...out.values()]
    this.states = next.map(({ state }) => state)
    this.assign(
      name,
      next.map(({ value }) => value),
    )
  }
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
  if (isDirectory(join(root, workFolderName()))) return true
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
function skipWrapperArgs(wrapper: string, tokens: string[], from: number): number {
  let index = from
  while (index < tokens.length) {
    const token = tokens[index]
    if (token === "--") return index + 1
    if ((wrapper === "sudo" || wrapper === "env") && ASSIGNMENT.test(token)) {
      index += 1
      continue
    }
    if (!token.startsWith("-")) return index
    if (wrapper === "command" && /[vV]/.test(token)) return tokens.length
    const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token
    index += optionTakesValue(wrapper, name) && !token.includes("=") ? 2 : 1
  }
  return index
}

function worktreeTarget(tokens: string[]): { sub: string; gitDir: string | null; target: string } | null {
  let at = 0
  while (at < tokens.length && WRAPPERS.has(tokens[at])) at = skipWrapperArgs(tokens[at], tokens, at + 1)
  const program = tokens[at] ?? ""
  if (program.length > MAX_PATH || basename(program) !== "git") return null
  at += 1
  let gitDir: string | null = null
  while (at < tokens.length && tokens[at].startsWith("-")) {
    const valued = (tokens[at] === "-C" || tokens[at] === "-c") && at + 1 < tokens.length
    if (valued && tokens[at] === "-C") gitDir = tokens[at + 1]
    at += valued ? 2 : 1
  }
  const rest = tokens.slice(at)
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
  // 경로가 될 수 없을 만큼 긴 곳은 없는 폴더다. 거기까지는 묻지 않고 올라간다
  let at = path.length > MAX_PATH ? path.slice(0, Math.max(1, path.lastIndexOf("/", MAX_PATH))) : path
  for (;;) {
    try {
      return join(realpathSync(at), path.slice(at.length))
    } catch {
      if (dirname(at) === at) return path
      at = dirname(at)
    }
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
function targetReason(tokens: string[], unresolved: Set<string>, bases: string[], { rootOf, env }: Place): string | null {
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
  // 상태와 폴더마다 git 이나 파일을 다시 보지 않는다
  const folders = new Map<string, boolean>()
  const place: Place = {
    rootOf: rootFinder(mainRepoRoot),
    isFolder: (path) => {
      const known = folders.get(path) ?? isDirectory(path)
      folders.set(path, known)
      return known
    },
    env,
  }
  return walk(stripHeredocs(command, ""), new Walk([{ vars: new Map(), bases: [cwd], scopes: null, blocks: null }], new Shared()), place, 0)
}

type Place = { rootOf: (directory: string) => string | null; isFolder: (path: string) => boolean; env: NodeJS.ProcessEnv }

// 상태의 변수에 따라 cd 나 `git worktree` 가 될 수 있는 명령인가. 아니면 상태마다 보지 않는다
const followed = (tokens: string[]) => tokens[0] === "cd" || tokens.includes("worktree") || tokens.some((token) => token.includes("$"))

// command 는 heredoc 본문을 지운 글이고, nested 는 명령 치환을 몇 겹 들어왔는가다
function walk(command: string, at: Walk, place: Place, nested: number): string | null {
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
      for (const state of at.states) {
        // 괄호 안의 cd 와 exit 는 하위 셸의 것이다. 바깥 셸은 원래 폴더에서 이어진다
        state.bases = state.scopes?.value ?? state.bases
        state.scopes = state.scopes?.under ?? null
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
    const inCase = () => at.states[0].blocks?.value.depth === sizeOf(at.states[0].scopes)
    if (join === ";;") branching = true
    // `(a)` 로 쓴 갈래의 여는 괄호는 하위 셸이 아니다
    if (branching && inCase()) segment = segment.replace(/^\s*\(/, "")
    for (let lead = LEAD.exec(segment); lead; lead = LEAD.exec(segment)) {
      const word = lead[0].trim()
      if (lead[1])
        at.assign(
          lead[1],
          at.states.map(() => /\$\(\S*/.exec(segment.slice(0, MAX_PATH))?.[0] ?? ""),
        )
      for (const state of at.states) {
        if (word.endsWith("(")) state.scopes = push(state.scopes, state.bases)
        else if (word === "{") openBlock(state, "{", maybe || named)
        else if (word === "if" || word === "while" || word === "until") openBlock(state, "", maybe)
        else if (word === "else" || word === "elif") nextBranch(state, word === "else")
        else if (word === "then") {
          const { value: block, under } = state.blocks ?? { value: null, under: null }
          if (block) state.blocks = push(under, { ...block, tested: merge(block.tested, state.bases) })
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
      for (const state of at.states) openBlock(state, "case", maybe)
      branching = true
      segment = segment.replace(/(\sin\s+)\(/, "$1")
    }
    const { at: closed, opened } = closing(segment)
    if (closed < segment.length) {
      // 괄호를 닫은 뒤의 글(`X=$(pwd) git ...` 의 git)은 바깥 폴더에서 도는 다음 명령이다
      const after = { text: segment.slice(closed + 1).replace(/^[^\s)]+/, ""), piped: next.piped, join: "" }
      if (branching && inCase()) {
        // 갈래의 `)` 다. `|` 로 나눈 무늬는 파이프가 아니다
        branching = false
        const last = /(?:^|[\s(])\*$/.test(segment.slice(0, closed).trimEnd())
        for (const state of at.states) nextBranch(state, last)
        rest.push({ ...after, piped: endsPiped(rest) })
        continue
      }
      rest.push(after, null)
      segment = segment.slice(0, closed)
    }
    if (nested < MAX_NESTED) {
      for (const inner of substitutions(segment)) {
        const copies = at.states.map((state) => ({ vars: new Map(state.vars), bases: state.bases, scopes: null, blocks: null }))
        const reason = walk(inner, new Walk(copies, new Shared(at.shared)), place, nested + 1)
        if (reason) return reason
      }
    }
    for (let i = 0; i < opened; i++) for (const state of at.states) state.scopes = push(state.scopes, state.bases)
    let tokens: string[]
    try {
      tokens = shSplit(segment)
    } catch {
      continue
    }
    let assigned = 0
    for (; assigned < tokens.length && ASSIGNMENT.test(tokens[assigned]); assigned++) {
      const raw = tokens[assigned]
      const eq = raw.indexOf("=")
      const right = raw.slice(eq + 1)
      at.assign(
        raw.slice(0, eq),
        at.states.map((state) => {
          const valueOf = at.lookup(state)
          const { text, missing } = expand(right, valueOf)
          return missing.some((name) => valueOf(name) !== undefined) ? null : text
        }),
      )
    }
    tokens = tokens.slice(assigned)
    if (tokens.length === 0) continue
    if (tokens[0] === "esac") branching = false
    if (tokens[0] === "for" || tokens[0] === "select") {
      for (const state of at.states) openBlock(state, "", maybe)
      at.loop(tokens)
    }
    // read 가 넣는 값은 모른다. 옵션의 값이 이름처럼 보여도 모르는 쪽으로 둔다
    if (tokens[0] === "read") for (const name of tokens.slice(1)) at.assign(name, [null])
    const closes = tokens[0] === "fi" || tokens[0] === "done" || tokens[0] === "esac" || tokens[0] === "}"
    // 갈래 안에서 조건 없이 끝내면 그 뒤의 명령은 이 갈래에서 오지 않는다
    const leaves = (tokens[0] === "exit" || tokens[0] === "return") && tokens.length <= 2 && !maybe
    if (!closes && !leaves && !followed(tokens)) continue
    const waits = closes && tokens.includes("&")
    for (const state of at.states) {
      if (closes) closeBlock(state, piped || waits)
      if (leaves && state.blocks) state.bases = []
      if (!followed(tokens)) continue
      const { bases } = state
      const valueOf = at.lookup(state)
      const parts = tokens.map((token) => expand(token, valueOf))
      const words = parts.map((part) => part.text)
      if (words[0] === "cd" && words.length > 1) {
        const target = words.slice(1).find((word) => !/^-[LPe@-]+$/.test(word)) ?? "~"
        const moved = bases.map((base) => enterFolder(base, target))
        // `do cd $d` 처럼 제어문에 붙은 cd 는 그 폴더가 있는지 모르면 옮기지 못한 경우도 본다
        const after = certain && (!led || moved.every(place.isFolder)) ? merge(moved) : merge(bases, moved)
        // 인자의 `$( )` 가 이 조각에서 닫히지 않았으면 그 안은 아직 옮기기 전이다. 이 조각에서 연 괄호의 맨 바깥을 옮긴 폴더로 바꾼다
        if (opened > 0) {
          for (let i = 0; i < opened; i++) state.scopes = state.scopes?.under ?? null
          for (let i = 0; i < opened; i++) state.scopes = push(state.scopes, i === 0 ? after : bases)
        } else state.bases = after
        continue
      }
      const reason = targetReason(words, new Set(parts.flatMap((part) => part.missing)), bases, place)
      if (reason) return reason
    }
  }
  return null
}
