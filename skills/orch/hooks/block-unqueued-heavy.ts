// PreToolUse(Bash) hook: 저장소가 정한 무거운 명령을 `orch slot heavy --` 없이 부르면 거부하고 감싼 명령을 안내한다.
//
// 같은 워크트리에서 무거운 검사 둘이 함께 돌면 서로의 산출물을 지우고, 그 실패가 테스트 실패처럼 보인다(2026-12-23).
// 어떤 명령이 무거운지는 저장소 설정이 정한다. 이 파일에는 도구 이름을 적지 않는다.
//
// 설정: <orch 루트>/config.json 의 heavy 절
//     require_slot  감싸야 하는 명령의 JS 정규식 목록. 없거나 비었으면 아무것도 막지 않는다
//     light         그 가운데 감싸지 않아도 되는 가벼운 호출
//     설정이 없거나 읽지 못하거나 값이 틀리면 막지 않는다. 값이 틀리면 `orch slot heavy` 도 2 로 끝나 안내대로 부를 수 없다.
//     orch 루트는 주 checkout 의 `.orch` 이고 워크트리도 그것을 쓴다. ORCH_DIR 은 그 저장소 안을 가리킬 때만 따른다.
//
// 판정:
//     명령을 단순 명령으로 나눠 하나씩 본다. `cd x && 무거운 명령` 의 cd 가 light 여도 뒤 명령은 따로 본다.
//     앞의 대입, 제어문(if, do, ! 등), env, time, exec, command 를 뺀 낱말을 공백 하나로 이은 글에 정규식을 댄다.
//     nohup, timeout 같은 실행 도구와 `sh 파일` 은 안쪽 명령으로도 대 본다. 하나라도 light 에 맞으면 통과한다.
//     `sh -c '글'` 은 글을 명령으로 다시 본다.
//     주석과 heredoc 본문은 보지 않는다. 공백이 든 따옴표 글은 `_` 로 바꿔, 커밋 메시지나 검색어로 막지 않는다.
//     따옴표 안의 `$( )` 는 셸이 실행하므로 본다.
//     설정은 앞선 `cd` 를 따라간 폴더의 저장소에서 읽는다. 값에 변수가 있거나 그 폴더가 없으면 세션 폴더로 본다. 괄호 안의 cd 는 바깥을 바꾸지 않는다.
//
// 안내: 걸린 명령의 첫 낱말 앞에 `orch slot heavy -- ` 만 끼운다. 나머지 글자를 그대로 두어 cd, 대입, 따옴표, 리다이렉션의 뜻이 바뀌지 않는다.
//     orch 를 찾지 못하게 되는 자리(PATH 를 통째로 바꾸는 대입의 뒤, 옵션이 붙은 command 와 exec)면 고친 명령 대신 감싸는 형식을 안내한다.
//
// 판정하지 못하는 것: 스크립트 파일 안의 호출, xargs, find -exec, eval, 변수에 든 명령, 셸에 넘기는 heredoc 본문.
//     중괄호나 반복문 전체를 `|` 나 `&` 에 물린 것 안의 cd. 바깥 폴더를 바꾼 것으로 읽는다.
// 무심코 부르는 것을 막는 장치이고 보안 경계가 아니다.
//
// 명령을 읽는 부분(Lexer, executed, layers)은 block-kill-by-name.ts 도 쓴다.
//
// 사전 확인(lib/bash-rules.ts)이 unqueuedHeavy 를 훅 프로세스에서 바로 부른다. 그래서 여기서는 git 을 띄우지 않고 파일만 읽고, 무거운 import 는 main 안에서 한다.

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { repoIdOf } from "../scripts/lib/multi-mac/session-repo.ts"
import { shellCall } from "../scripts/core/shell-args.ts"
import { closesInside, directRun, hookInvocation } from "./shell-text.ts"

// text 는 따옴표를 푼 낱말, shown 은 정규식에 댈 글, start 는 원문의 자리다
type Word = { start: number; text: string; shown: string }
// scope 는 괄호나 명령 치환 하나다. cd 는 그 안에서만 이어진다
// detached 는 파이프에 물렸거나 `&` 로 띄운 명령이다. 서브셸에서 돌아 cd 가 뒤 명령에 남지 않는다
type Command = { words: Word[]; scope: number; detached: boolean }
type Heredoc = { end: string; tabs: boolean }

const BLANK = /[ \t\r]/
const REDIRECT = /(?:&>>?|<<<|<<-?|<>|<&|>&|>>|>\||<|>)/y

class Unclosed extends Error {}

// 셸 글을 단순 명령으로 나눈다. 따옴표가 닫히지 않아 셸도 돌리지 못할 글이면 null 이다
export class Lexer {
  private at = 0
  private inBacktick = false
  private readonly heredocs: Heredoc[] = []
  readonly commands: Command[] = []
  readonly parents = new Map<number, number | null>()
  private readonly src: string

  constructor(src: string) {
    this.src = src
  }

  static read(src: string): Lexer | null {
    const lexer = new Lexer(src)
    try {
      lexer.list(null, 0, null)
      return lexer
    } catch (error) {
      if (error instanceof Unclosed) return null
      throw error
    }
  }

  // close 를 만날 때까지 명령을 모은다
  private list(close: ")" | "`" | null, scope: number, parent: number | null): void {
    this.parents.set(scope, parent)
    let words: Word[] = []
    // 다음 낱말이 리다이렉션의 대상이면 그 연산자다
    let redirect: string | null = null
    let piped = false
    // `&&` 와 `||` 로 이어진 묶음의 첫 명령. 묶음 끝의 `&` 는 묶음 전체를 서브셸에서 돌린다
    let first = this.commands.length
    let joined = false
    const end = (operator = "") => {
      const pipe = operator === "|" || operator === "|&"
      if (words.length > 0) {
        this.commands.push({ words, scope, detached: piped || pipe || operator === "&" })
        piped = false
      }
      if (operator === "&") for (const command of this.commands.slice(first)) if (command.scope === scope) command.detached = true
      if (operator !== "") piped = pipe
      if (words.length > 0 || operator !== "") joined = pipe || operator === "&&" || operator === "||"
      if (!joined) first = this.commands.length
      words = []
      redirect = null
    }
    while (this.at < this.src.length) {
      const char = this.src[this.at]
      if (char === close) {
        end()
        this.at++
        return
      }
      if (BLANK.test(char)) this.at++
      else if (this.src.startsWith("\\\n", this.at)) this.at += 2
      else if (char === "\n") {
        end()
        this.at++
        this.skipHeredocs(close)
      } else if (char === "#") this.skipTo("\n")
      else if (char === "(" && (this.src[this.at + 1] === "(" || this.src[this.at - 1] === "=")) this.balanced("(", ")", scope)
      else if (words.length > 0 && this.src.startsWith("()", this.at)) {
        // 함수 정의다. 이름을 버리고 본문을 명령으로 읽는다
        words = []
        this.at += 2
      } else if (char === "(") {
        this.at++
        this.list(")", this.parents.size, scope)
      } else if (this.operator()) redirect = this.takeOperator()
      else if (/[;&|)]/.test(char)) {
        const operator = /^(?:&&|\|\||\|&|.)/.exec(this.src.slice(this.at, this.at + 2))?.[0] ?? char
        end(operator)
        this.at += operator.length
      } else {
        const word = this.word(scope)
        // 바로 뒤에 리다이렉션이 붙은 숫자는 인자가 아니라 파일 기술자 번호다
        const descriptor = /^\d+$/.test(word.text) && /[<>]/.test(this.src[this.at] ?? "")
        if (redirect === "<<" || redirect === "<<-") this.heredocs.push({ end: word.text, tabs: redirect === "<<-" })
        else if (redirect === null && !descriptor) words.push(word)
        redirect = null
      }
    }
    if (close !== null) throw new Unclosed()
    end()
  }

  // 지금 자리의 리다이렉션 연산자. `<( )` 는 값이라 아니다
  private operator(): string | null {
    REDIRECT.lastIndex = this.at
    const found = REDIRECT.exec(this.src)?.[0] ?? null
    return found !== null && /^[<>]$/.test(found) && this.src[this.at + 1] === "(" ? null : found
  }

  private takeOperator(): string | null {
    const found = this.operator()
    this.at += found?.length ?? 0
    return found
  }

  private word(scope: number): Word {
    const start = this.at
    let text = ""
    let shown = ""
    const add = (part: string, seen = part) => {
      text += part
      shown += seen
    }
    while (this.at < this.src.length) {
      const char = this.src[this.at]
      const next = this.src[this.at + 1]
      if (char === "\\") {
        if (next !== "\n") add(next ?? "")
        this.at += 2
      } else if (char === "'" || (char === "$" && next === "'")) {
        const part = this.single(char === "$")
        add(part, prose(part))
      } else if (char === '"' || (char === "$" && next === '"')) {
        this.at += char === "$" ? 2 : 1
        const part = this.double(scope)
        add(part, prose(part))
      } else if (this.substitution(scope, add)) continue
      else if (/[\s;&|()<>]/.test(char) || (char === "`" && this.at > start)) {
        // 여는 백틱은 substitution 이 읽었다. 여기 남은 것은 바깥을 닫는 백틱이다
        break
      } else {
        add(char)
        this.at++
      }
    }
    return { start, text, shown }
  }

  private single(ansi: boolean): string {
    const from = this.at + (ansi ? 2 : 1)
    let to = from
    while (this.src[to] !== "'") {
      if (to >= this.src.length) throw new Unclosed()
      to += ansi && this.src[to] === "\\" ? 2 : 1
    }
    this.at = to + 1
    return this.src.slice(from, to)
  }

  private double(scope: number): string {
    let text = ""
    while (this.src[this.at] !== '"') {
      if (this.at >= this.src.length) throw new Unclosed()
      if (this.src[this.at] === "\\") {
        const next = this.src[this.at + 1] ?? ""
        text += next === "\n" ? "" : /["\\$`]/.test(next) ? next : `\\${next}`
        this.at += 2
      } else if (!this.substitution(scope, (part) => (text += part), true)) text += this.src[this.at++]
    }
    this.at++
    return text
  }

  // `$( )`, 백틱, `<( )` 안의 명령도 모은다. 그 자리의 값은 알 수 없어 원문을 두고, 정규식에는 `_` 로 보인다
  private substitution(scope: number, add: (part: string, seen: string) => void, quoted = false): boolean {
    const start = this.at
    const rest = this.src.slice(start, start + 3)
    if (rest === "$((") {
      // `$((1<<2))` 의 `<<` 는 heredoc 이 아니다
      this.at++
      this.balanced("(", ")", scope, quoted)
    } else if (rest.startsWith("${")) {
      this.at++
      this.balanced("{", "}", scope, quoted)
    } else if (/^[$<>]\(/.test(rest)) {
      this.at += 2
      this.list(")", this.parents.size, scope)
    } else if (rest[0] === "`" && !this.inBacktick) {
      this.at++
      this.inBacktick = true
      this.list("`", this.parents.size, scope)
      this.inBacktick = false
    } else return false
    add(this.src.slice(start, this.at), rest.startsWith("${") ? this.src.slice(start, this.at) : "_")
    return true
  }

  // 따옴표와 배열의 주석에 든 괄호는 세지 않는다. 큰따옴표 안(quoted)에서는 작은따옴표가 글자다
  private balanced(open: string, close: string, scope: number, quoted = false): void {
    let depth = 0
    do {
      const char = this.src[this.at]
      if (char === undefined) throw new Unclosed()
      if (char === "\\") this.at += 2
      else if (char === '"') {
        this.at++
        this.double(scope)
      } else if (!quoted && (char === "'" || this.src.startsWith("$'", this.at))) this.single(char === "$")
      else if (!quoted && open === "(" && char === "#" && /[\s(]/.test(this.src[this.at - 1] ?? "")) this.skipTo("\n")
      else {
        if (char === open) depth++
        else if (char === close) depth--
        this.at++
      }
    } while (depth > 0)
  }

  private skipTo(mark: string): void {
    const found = this.src.indexOf(mark, this.at)
    this.at = found < 0 ? this.src.length : found
  }

  private skipHeredocs(close: string | null): void {
    for (const { end, tabs } of this.heredocs.splice(0)) {
      while (this.at < this.src.length) {
        const from = this.at
        this.skipTo("\n")
        const raw = this.src.slice(from, this.at)
        const line = tabs ? raw.replace(/^\t+/, "") : raw
        if (close !== null && closesInside(line, end, [close])) {
          this.at = from + raw.length - line.length + end.length
          break
        }
        this.at++
        if (line === end) break
      }
    }
  }
}

const prose = (text: string) => (/\s/.test(text) ? "_" : text)

const CONTROL = new Set(["{", "}", "if", "then", "elif", "else", "while", "until", "do", "!"])
// 다른 명령을 띄우는 도구. 옵션과 시간 값 뒤가 안쪽 명령이다
const RUNNERS = new Set(["nohup", "nice", "timeout", "gtimeout", "caffeinate", "time", "sudo", "env"])
const RUNNER_VALUE_FLAGS: Record<string, readonly string[]> = {
  env: ["-u", "--unset", "-C", "--chdir"],
  timeout: ["-s", "--signal"],
  gtimeout: ["-s", "--signal"],
  sudo: ["-u", "--user", "-g", "--group"],
}
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/

const replacesPath = ({ text }: Word) => text.startsWith("PATH=") && !/\$(?:PATH\b|\{PATH\})/.test(text)

type Executed = { words: Word[]; safe: boolean }

// 앞의 대입과 셸 키워드를 뺀다. 남은 첫 낱말 앞이 `orch slot heavy --` 를 끼울 자리이고, safe 는 그 자리에서 orch 를 찾을 수 있는가다
export function executed(all: Word[]): Executed {
  let words = all
  let safe = true
  while (words.length > 0) {
    const { text } = words[0]
    if (ASSIGNMENT.test(text)) {
      if (replacesPath(words[0])) safe = false
      words = words.slice(1)
    } else if (CONTROL.has(text)) words = words.slice(1)
    else if (text === "time" || text === "command" || text === "exec") {
      const options = words.slice(1).findIndex((word) => !word.text.startsWith("-"))
      if (options < 0) return { words: [], safe }
      if (options > 0 && text !== "time") {
        // command -v 는 명령을 돌리지 않는다. exec -a 는 다음 낱말이 값이다
        if (text === "command" && /[vV]/.test(words[1].text)) return { words: [], safe }
        safe = false
        words = words.slice(1 + options + (words[options].text === "-a" ? 1 : 0))
      } else words = words.slice(1 + options)
    } else break
  }
  return { words, safe }
}

// 실행 도구를 한 겹씩 벗긴 명령들. 첫 칸이 적힌 그대로다. script 는 `sh -c` 의 글이다
export function layers(words: Word[]): { layers: Word[][]; script: string | null } {
  const out: Word[][] = []
  let rest = words
  while (rest.length > 0) {
    out.push(rest)
    const program = basename(rest[0].text)
    const shell = shellCall(rest.map((word) => word.text))
    if (shell?.inline) return { layers: out, script: rest[shell.at]?.text ?? null }
    if (shell) {
      rest = rest.slice(shell.at)
    } else if (RUNNERS.has(program)) {
      const valued = RUNNER_VALUE_FLAGS[program] ?? []
      let i = 1
      while (rest[i] && (/^(?:-|\d+(?:\.\d+)?[smhd]?$)/.test(rest[i].text) || (program === "env" && ASSIGNMENT.test(rest[i].text)))) i += valued.includes(rest[i].text) ? 2 : 1
      rest = rest.slice(i)
    } else break
  }
  return { layers: out, script: null }
}

// `orch slot heavy ...`. 실행 파일은 `node .../orch.ts` 나 변수로도 부른다
function inSlot(words: Word[]): boolean {
  const at = words.findIndex((word) => word.text === "slot")
  return at > 0 && at <= 2 && words[at + 1]?.text === "heavy" && /(?:^|\/)orch(?:\.ts)?$|^\$/.test(words[at - 1].text)
}

type Rules = { required: RegExp[]; light: RegExp[] }

function rulesFrom(value: unknown): RegExp[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new TypeError("목록이 아니다")
  return value.map((source) => {
    if (typeof source !== "string") throw new TypeError("문자열이 아니다")
    return new RegExp(source)
  })
}

const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path)

// dir 가 속한 저장소의 주 checkout 과 설정 파일. 저장소가 아니면 null 이다
function configOf(dir: string): { root: string; file: string } | null {
  const common = repoIdOf(dir)
  if (common === null || basename(common) !== ".git") return null
  const root = dirname(common)
  const configured = process.env.ORCH_DIR
  const orch = configured ? resolve(root, expandHome(configured)) : join(root, ".orch")
  const rel = relative(root, orch)
  // 다른 저장소를 맡은 worker 의 ORCH_DIR 이 이 저장소의 설정을 바꾸지 않게 한다
  const inside = rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)
  return { root, file: join(inside ? orch : join(root, ".orch"), "config.json") }
}

function rulesOf(dir: string): Rules | null {
  try {
    const found = configOf(dir)
    if (!found) return null
    const heavy = JSON.parse(readFileSync(found.file, "utf8")).heavy
    const required = rulesFrom(heavy?.require_slot)
    return required.length > 0 ? { required, light: rulesFrom(heavy.light) } : null
  } catch {
    return null
  }
}

// 걸린 명령. dir 는 설정을 읽은 폴더, wrapped 는 감싼 명령 전체이고 안전하게 감쌀 수 없으면 null 이다
export type Unqueued = { dir: string; wrapped: string | null }

type Hit = { at: number; safe: boolean; dir: string }

function hitsIn(command: string, cwd: string, rulesAt: (dir: string) => Rules | null): Hit[] {
  const lexer = Lexer.read(command)
  if (!lexer) return []
  const dirs = new Map<number, string>()
  const dirOf = (scope: number): string => {
    const known = dirs.get(scope)
    if (known !== undefined) return known
    const parent = lexer.parents.get(scope)
    const dir = parent === null || parent === undefined ? cwd : dirOf(parent)
    dirs.set(scope, dir)
    return dir
  }
  const hits: Hit[] = []
  // 앞선 명령이 PATH 를 통째로 바꿨다. 그 뒤에서는 orch 를 찾을 수 있다고 볼 수 없다
  let lostPath = false
  for (const { words: all, scope, detached } of lexer.commands) {
    const dir = dirOf(scope)
    const { words, safe } = executed(all)
    if (words.length === 0 ? !safe : /^(?:export|declare|typeset)$/.test(words[0].text) && words.some(replacesPath)) lostPath = true
    if (words.length === 0) continue
    if (words[0].text === "cd" || words[0].text === "pushd") {
      if (detached) continue
      const target = words.slice(1).find((word) => !/^-[LPe@-]+$/.test(word.text))?.text ?? "~"
      const moved = resolve(dir, expandHome(target))
      dirs.set(scope, target === "-" || /[$`]/.test(target) || !existsSync(moved) ? cwd : moved)
      continue
    }
    const { layers: inner, script } = layers(words)
    if (inner.some(inSlot)) continue
    const rules = rulesAt(dir)
    if (!rules) continue
    const texts = inner.map((layer) => layer.map((word) => word.shown).join(" "))
    const matches = (patterns: RegExp[]) => texts.some((text) => patterns.some((pattern) => pattern.test(text)))
    const found = (matches(rules.required) && !matches(rules.light)) || (script !== null && hitsIn(script, dir, rulesAt).length > 0)
    if (found) hits.push({ at: words[0].start, safe: safe && !lostPath, dir })
  }
  return hits
}

const WRAP = "orch slot heavy -- "

export function unqueuedHeavy(command: string, cwd: string): Unqueued | null {
  // 설정이 없는 저장소에서는 명령을 읽지 않는다. cd 로 옮겨 가는 명령만 다른 저장소의 설정을 볼 수 있다
  const known = new Map<string, Rules | null>()
  const rulesAt = (dir: string) => {
    if (!known.has(dir)) known.set(dir, rulesOf(dir))
    return known.get(dir) ?? null
  }
  if (!rulesAt(cwd) && !/cd|pushd/.test(command)) return null
  const hits = hitsIn(command, cwd, rulesAt)
  if (hits.length === 0) return null
  let wrapped: string | null = null
  if (hits.every((hit) => hit.safe)) {
    wrapped = command
    for (const { at } of hits.toSorted((a, b) => b.at - a.at)) wrapped = wrapped.slice(0, at) + WRAP + wrapped.slice(at)
    if (hitsIn(wrapped, cwd, rulesAt).length > 0) wrapped = null
  }
  return { dir: hits[0].dir, wrapped }
}

const WHY = "orch: 이 저장소는 이 명령을 대기열로 감싸서만 돌린다(설정 heavy.require_slot). 감싸지 않으면 같은 워크트리의 다른 검사와 겹쳐 서로의 산출물을 지운다. "
const LATER = "차례를 기다리느라 오래 걸릴 수 있으니 Bash 도구의 run_in_background 로 띄운다."

function reasonOf({ wrapped }: Unqueued): string {
  if (wrapped !== null) return `${WHY}${LATER} 아래 명령을 그대로 다시 부른다.\n\n${wrapped}`
  return (
    `${WHY}이 명령은 자동으로 고쳐 줄 수 없는 꼴이다. ${LATER}\n` +
    "명령 하나면 `orch slot heavy -- <명령>`, 환경 변수나 여러 명령이 함께 있으면 `orch slot heavy -- bash -c '<명령 전체>'` 꼴로 감싼다."
  )
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput?: () => string): Promise<number> {
  const invocation = hookInvocation(readInput?.())
  const found = invocation && unqueuedHeavy(invocation.command, invocation.cwd)
  if (!found) return 0
  const config = configOf(found.dir)
  if (!config) return 0
  try {
    // 안내한 `orch slot heavy` 가 이 설정으로 돌 수 있을 때만 막는다. file 을 주면 git 을 띄우지 않는다
    const { loadConfig } = await import("../scripts/lib/config.ts")
    const { compileHeavy } = await import("../scripts/core/heavy.ts")
    compileHeavy(loadConfig(config.root, { file: config.file }).heavy)
  } catch {
    return 0
  }
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reasonOf(found) }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  return 0
}

// 사전 확인이 이 파일을 require 로 읽으므로 최상위 await 를 쓰지 않는다
if (directRun(import.meta)) void main()
