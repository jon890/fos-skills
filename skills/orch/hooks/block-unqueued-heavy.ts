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
//     setsid 로 띄우면 그 바로 안쪽에 끼운다. `setsid -f` 는 명령을 두고 먼저 끝나, 바깥에 끼우면 명령이 도는 동안 자리가 빈다.
//     setsid 앞에 timeout, env, sudo 같은 도구가 있으면 그 시간 제한이나 환경이 대기열에도 걸리므로 감싸는 형식을 안내한다.
//     orch 를 찾지 못하게 되는 자리(PATH 를 통째로 바꾸는 대입의 뒤, 옵션이 붙은 command 와 exec)면 고친 명령 대신 감싸는 형식을 안내한다.
//
// 판정하지 못하는 것: 스크립트 파일 안의 호출, xargs, find -exec, eval, 변수에 든 명령, 셸에 넘기는 heredoc 본문, `\time -f %e 명령` 처럼 경로 없이 부르고 값을 띄어 쓴 time.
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
import { directRun, heredocBody, hookInvocation, MAX_PATH, type Heredoc } from "./shell-text.ts"

// 명령 치환 하나. lexer.commands 의 first 부터 last 앞까지가 그 안의 명령이고 scope 가 그 괄호다. start 와 end 는 lexer.src 의 자리다.
// left 는 그 안에서 열렸지만 본문이 닫는 괄호 뒤에 오는 heredoc 이다
export type Inner = { lexer: Lexer; first: number; last: number; scope: number; start: number; end: number; left: readonly Heredoc[] }
// 글에서 명령 치환이 있는 자리
type Span = { from: number; to: number; inner: Inner }
// text 는 따옴표를 푼 낱말, shown 은 정규식에 댈 글, start 는 원문의 자리다. spans 는 text 에 그대로 든 명령 치환이다
export type Word = { start: number; text: string; shown: string; spans: readonly Span[] }
// scope 는 괄호나 명령 치환 하나다. cd 는 그 안에서만 이어진다
// detached 는 파이프에 물렸거나 `&` 로 띄운 명령이다. 서브셸에서 돌아 cd 가 뒤 명령에 남지 않는다
// known 이 있으면 명령이 아니라, 이 글을 낱말로 가진 바깥 명령을 읽을 때 이미 읽은 명령 치환이 있는 자리다. words 는 비어 있다
export type Command = { words: Word[]; scope: number; detached: boolean; known?: Span }

const BLANK = /[ \t\r]/
// 낱말이 끝나는 글자. `\s` 를 쓰지 않는다. 셸은 U+00A0 같은 특수 공백을 낱말의 일부로 읽고,
// BLANK 와 줄바꿈이 아닌 글자에서 멈추면 list 가 건너뛰지 못해 빈 낱말을 끝없이 쌓는다
const WORD_END = /[ \t\r\n;&|()<>]/
const REDIRECT = /(?:&>>?|<<<|<<-?|<>|<&|>&|>>|>\||<|>)/y

class Unclosed extends Error {}

// 겹친 만큼 깊어지는 일을 재귀 대신 차례로 한다. 재귀로 하면 괄호가 수천 겹인 명령에서 호출 스택이 넘친다.
// 단계는 안쪽 단계를 yield 하고, 그 값을 돌려받아 이어 간다
export type Step<T> = Generator<Step<unknown>, T, any>

export function run<T>(first: Step<T>): T {
  const steps: Step<unknown>[] = [first]
  let value: unknown
  for (;;) {
    const { done, value: next } = steps[steps.length - 1].next(value)
    if (!done) {
      steps.push(next)
      value = undefined
      continue
    }
    steps.pop()
    if (steps.length === 0) return next as T
    value = next
  }
}

const NO_SPANS: readonly Span[] = []

// 셸 글을 단순 명령으로 나눈다. 따옴표가 닫히지 않아 셸도 돌리지 못할 글이면 null 이다.
// 큰따옴표 글을 `sh -c` 의 글로 다시 읽을 때, 그 안의 명령 치환은 바깥에서 이미 읽었다. spans 로 받아 다시 읽지 않는다.
// 겹마다 다시 읽으면 `sh -c "$(sh -c "$(...)")"` 의 시간이 겹마다 두 배가 된다
export class Lexer {
  private at = 0
  private inBacktick = false
  private readonly heredocs: Heredoc[] = []
  readonly commands: Command[] = []
  readonly parents = new Map<number, number | null>()
  readonly src: string
  // 명령 치환마다 그 안의 명령이 놓인 차례
  private readonly ranges = new Map<number, { first: number; last: number }>()
  // 첫 명령의 차례마다, 다른 폴더나 변수로 다시 읽어 답을 아는 명령 치환
  private readonly reread = new Map<number, number[]>()
  private readonly known: Map<number, Span>
  // 지금 낱말에서 읽은 명령 치환과 src 의 자리
  private inners: Span[] = []
  // heredoc 본문을 건너뛴 횟수와, 백틱 안에서 글자로 읽은 백틱의 수. 명령 치환을 따로 떼어 읽어도 같은지 볼 때 쓴다
  private skipped = 0
  private ticks = 0
  // 자리마다 그 앞에 있는 공백의 수
  private blanks: Uint32Array | null = null

  constructor(src: string, spans: readonly Span[] = NO_SPANS) {
    this.src = src
    this.known = new Map(spans.map((span) => [span.from, span]))
  }

  // 규칙이 명령 치환 하나를 다시 읽었다고 적는다
  answered(scope: number): void {
    const { first } = this.ranges.get(scope) ?? {}
    if (first === undefined) return
    const scopes = this.reread.get(first)
    if (scopes) scopes.push(scope)
    else this.reread.set(first, [scope])
  }

  // index 에서 시작하고 아직 들어가지 않은 명령 치환 가운데 답을 아는 것. outer 는 그것을 감싼, 이미 들어간 괄호다.
  // 겹친 명령 치환을 다시 읽을 때 안쪽을 겹마다 또 읽지 않고 답을 쓰려는 것이다
  answeredAt(index: number, last: number, entered: (scope: number) => boolean): { scope: number; outer: number; last: number } | null {
    for (const scope of this.reread.get(index)?.slice(-8).reverse() ?? []) {
      const range = this.ranges.get(scope)
      if (!range || range.last > last || entered(scope)) continue
      let outer = this.parents.get(scope) ?? null
      while (outer !== null && !entered(outer)) outer = this.parents.get(outer) ?? null
      if (outer !== null) return { scope, outer, last: range.last }
    }
    return null
  }

  static read(src: string, spans?: readonly Span[]): Lexer | null {
    const lexer = new Lexer(src, spans)
    try {
      run(lexer.list(null, 0, null))
      return lexer
    } catch (error) {
      if (error instanceof Unclosed) return null
      throw error
    }
  }

  // close 를 만날 때까지 명령을 모은다
  private *list(close: ")" | "`" | null, scope: number, parent: number | null): Step<void> {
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
      else if (char === "(" && (this.src[this.at + 1] === "(" || this.src[this.at - 1] === "=")) yield this.balanced("(", ")", scope)
      else if (words.length > 0 && this.src.startsWith("()", this.at)) {
        // 함수 정의다. 이름을 버리고 본문을 명령으로 읽는다
        words = []
        this.at += 2
      } else if (char === "(") {
        this.at++
        yield this.list(")", this.parents.size, scope)
      } else if (this.operator()) redirect = this.takeOperator()
      else if (/[;&|)]/.test(char)) {
        const operator = /^(?:&&|\|\||\|&|.)/.exec(this.src.slice(this.at, this.at + 2))?.[0] ?? char
        end(operator)
        this.at += operator.length
      } else {
        const word: Word = yield this.word(scope)
        // 바로 뒤에 리다이렉션이 붙은 숫자는 인자가 아니라 파일 기술자 번호다
        const descriptor = /[<>]/.test(this.src[this.at] ?? "") && /^\d+$/.test(word.text)
        if (redirect === "<<" || redirect === "<<-") this.heredocs.push({ end: word.text, tabs: redirect === "<<-", live: !/['"\\]/.test(this.src.slice(word.start, this.at)) })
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

  private *word(scope: number): Step<Word> {
    const start = this.at
    const outer = this.inners
    this.inners = []
    const spans: Span[] = []
    let text = ""
    let shown = ""
    while (this.at < this.src.length) {
      const char = this.src[this.at]
      const next = this.src[this.at + 1]
      if (char === "\\") {
        if (next !== "\n") {
          text += next ?? ""
          shown += next ?? ""
        }
        this.at += 2
      } else if (char === "'" || (char === "$" && next === "'")) {
        const part = this.single(char === "$")
        text += part
        shown += prose(part)
      } else if (char === '"' || (char === "$" && next === '"')) {
        this.at += char === "$" ? 2 : 1
        const part: Part = yield this.double(scope)
        for (const span of part.spans) spans.push({ ...span, from: span.from + text.length, to: span.to + text.length })
        text += part.text
        shown += part.blank ? "_" : part.text
      } else {
        const part: Part | null = this.substitutes(char, next) ? yield this.substitution(scope) : null
        if (part) {
          for (const span of part.spans) spans.push({ ...span, from: span.from + text.length, to: span.to + text.length })
          text += part.text
          shown += part.shown
        } else if (WORD_END.test(char) || (char === "`" && this.at > start)) {
          // 여는 백틱은 substitution 이 읽었다. 여기 남은 것은 바깥을 닫는 백틱이다
          break
        } else {
          text += char
          shown += char
          this.at++
        }
      }
    }
    this.inners = outer
    return { start, text, shown, spans: spans.length > 0 ? spans : NO_SPANS }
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

  private *double(scope: number): Step<Part> {
    const spans: Span[] = []
    let text = ""
    let blank = false
    while (this.src[this.at] !== '"') {
      if (this.at >= this.src.length) throw new Unclosed()
      const char = this.src[this.at]
      const next = this.src[this.at + 1] ?? ""
      if (char === "\\") {
        const part = next === "\n" ? "" : /["\\$`]/.test(next) ? next : `\\${next}`
        blank ||= /\s/.test(part)
        text += part
        this.at += 2
        continue
      }
      const part: Part | null = this.substitutes(char, next) ? yield this.substitution(scope, true) : null
      if (part) {
        for (const span of part.spans) spans.push({ ...span, from: span.from + text.length, to: span.to + text.length })
        blank ||= part.blank
        text += part.text
      } else {
        blank ||= /\s/.test(char)
        text += char
        this.at++
      }
    }
    this.at++
    return { text, shown: "", blank, spans }
  }

  // substitution 이 읽을 수도 있는 자리인가. 글자마다 단계를 만들지 않게 먼저 본다
  private substitutes(char: string, next: string | undefined): boolean {
    return char === "`" || (char === "$" && (next === "(" || next === "{")) || ((char === "<" || char === ">") && next === "(")
  }

  // `$( )`, 백틱, `<( )` 안의 명령도 모은다. 그 자리의 값은 알 수 없어 원문을 두고, 정규식에는 `_` 로 보인다
  private *substitution(scope: number, quoted = false): Step<Part | null> {
    const start = this.at
    const rest = this.src.slice(start, start + 3)
    const read = this.inners.length
    if (rest === "$((") {
      // `$((1<<2))` 의 `<<` 는 heredoc 이 아니다
      this.at++
      yield this.balanced("(", ")", scope, quoted)
    } else if (rest.startsWith("${")) {
      this.at++
      yield this.balanced("{", "}", scope, quoted)
    } else {
      const tick = rest[0] === "`"
      if (tick && this.inBacktick) {
        this.ticks++
        return null
      }
      const known = this.known.get(start)
      if (known) {
        this.at = known.to
        this.commands.push({ words: [], scope, detached: false, known })
        this.inners.push({ from: start, to: this.at, inner: known.inner })
        this.heredocs.push(...known.inner.left)
      } else {
        const first = this.commands.length
        const inside = this.parents.size
        const { inners, skipped, ticks, inBacktick } = this
        const pending = this.heredocs.length
        this.inners = []
        this.at += tick ? 1 : 2
        if (tick) this.inBacktick = true
        yield this.list(tick ? "`" : ")", inside, scope)
        this.ranges.set(inside, { first, last: this.commands.length })
        this.inBacktick = inBacktick
        this.inners = inners
        // 바깥의 heredoc 이나 백틱에 따라 다르게 읽은 것은 떼어 읽은 것과 다를 수 있다
        const alone = (pending === 0 || this.skipped === skipped) && this.ticks === ticks
        if (alone) this.inners.push({ from: start, to: this.at, inner: { lexer: this, first, last: this.commands.length, scope: inside, start, end: this.at, left: this.heredocs.slice(pending) } })
      }
    }
    const part = this.raw(start, read)
    return { ...part, shown: rest.startsWith("${") ? part.text : "_" }
  }

  // start 부터 지금까지의 원문과 그 안의 명령 치환. 긴 명령 치환은 다시 읽을 일이 없어 줄여 적는다. 겹마다 원문을 두면 메모리와 시간이 제곱으로 는다
  private raw(start: number, read: number): Part {
    const spans: Span[] = []
    let text = ""
    let done = start
    let blank = this.hasBlank(start, this.at)
    for (const { from, to, inner } of this.inners.slice(read)) {
      text += this.src.slice(done, from)
      const at = text.length
      if (to - from <= MAX_PATH) text += this.src.slice(from, to)
      else {
        text += this.src[from] === "`" ? "` `" : `${this.src[from]}( )`
        blank = true
      }
      spans.push({ from: at, to: text.length, inner })
      done = to
    }
    text += this.src.slice(done, this.at)
    return { text, shown: "", blank, spans }
  }

  private hasBlank(from: number, to: number): boolean {
    if (!this.blanks) {
      this.blanks = new Uint32Array(this.src.length + 1)
      for (let i = 0; i < this.src.length; i++) this.blanks[i + 1] = this.blanks[i] + (/\s/.test(this.src[i]) ? 1 : 0)
    }
    return this.blanks[Math.min(to, this.src.length)] > this.blanks[from]
  }

  // 따옴표, 명령 치환, 배열의 주석에 든 괄호는 세지 않는다. 큰따옴표 안(quoted)에서는 작은따옴표가 글자다
  private *balanced(open: string, close: string, scope: number, quoted = false): Step<void> {
    let depth = 0
    do {
      const char = this.src[this.at]
      if (char === undefined) throw new Unclosed()
      if (char === "\\") this.at += 2
      else if (char === '"') {
        this.at++
        yield this.double(scope)
      } else if (!quoted && (char === "'" || this.src.startsWith("$'", this.at))) this.single(char === "$")
      else if (!quoted && open === "(" && char === "#" && /[\s(]/.test(this.src[this.at - 1] ?? "")) this.skipTo("\n")
      else if ((char === "$" || char === "`") && this.substitutes(char, this.src[this.at + 1]) && (yield this.substitution(scope, quoted))) continue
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
    if (this.heredocs.length > 0) this.skipped++
    for (const heredoc of this.heredocs.splice(0)) this.at = heredocBody(this.src, this.at, heredoc, close).next
  }
}

// 낱말의 한 부분. shown 은 정규식에 댈 글이고, blank 는 원문에 공백이 있는가다
type Part = { text: string; shown: string; blank: boolean; spans: readonly Span[] }

const prose = (text: string) => (/\s/.test(text) ? "_" : text)

const CONTROL = new Set(["{", "}", "if", "then", "elif", "else", "while", "until", "do", "!"])
// 다른 명령을 띄우는 도구. 옵션과 시간 값 뒤가 안쪽 명령이다
const RUNNERS = new Set(["nohup", "nice", "ionice", "timeout", "gtimeout", "caffeinate", "time", "sudo", "env", "setsid", "stdbuf"])
// 안의 명령에 시간 제한을 걸거나 환경을 바꾸지 않아, 그 안에서 대기열을 불러도 되는 도구
const HARMLESS = new Set(["nohup", "nice", "ionice", "stdbuf", "caffeinate", "setsid"])
// 다음 낱말을 값으로 받는 옵션. `timeout -vk 5`, `time -vo a.txt` 처럼 묶어 쓴 것도 본다
const RUNNER_VALUE_FLAGS: Record<string, RegExp> = {
  env: /^(?:-[uC]|--unset|--chdir)$/,
  nice: /^(?:-n|--adjustment)$/,
  timeout: /^(?:-[fpv]*[sk]|--signal|--kill-after)$/,
  gtimeout: /^(?:-[fpv]*[sk]|--signal|--kill-after)$/,
  sudo: /^(?:-[ug]|--user|--group)$/,
  time: /^(?:-[ahlpqv]*[fo]|--format|--output)$/,
  stdbuf: /^(?:-[ioe]|--input|--output|--error)$/,
  ionice: /^(?:-t?[cn]|--class|--classdata)$/,
}
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/

const replacesPath = ({ text }: Word) => text.startsWith("PATH=") && !/\$(?:PATH\b|\{PATH\})/.test(text)

// 앞의 대입과 셸 키워드를 뺀 첫 낱말의 자리. 명령이 없으면 끝이다. safe 는 그 자리에서 orch 를 찾을 수 있는가다
export function commandAt(all: Word[], from = 0): { at: number; safe: boolean } {
  let at = from
  let safe = true
  while (at < all.length) {
    const { text } = all[at]
    if (ASSIGNMENT.test(text)) {
      if (replacesPath(all[at])) safe = false
      at++
    } else if (CONTROL.has(text)) at++
    else if (text === "time" || text === "command" || text === "exec") {
      let next = at + 1
      while (next < all.length && all[next].text.startsWith("-")) next++
      if (next === all.length) return { at: next, safe }
      if (next > at + 1 && text !== "time") {
        // command -v 는 명령을 돌리지 않는다. exec -a 는 다음 낱말이 값이다
        if (text === "command" && /[vV]/.test(all[at + 1].text)) return { at: all.length, safe }
        safe = false
        at = next + (all[next - 1].text === "-a" ? 1 : 0)
      } else at = next
    } else break
  }
  return { at: Math.min(at, all.length), safe }
}

// commandAt 의 자리부터의 낱말. words 의 첫 낱말 앞이 `orch slot heavy --` 를 끼울 자리다
export function executed(all: Word[]): { words: Word[]; safe: boolean } {
  const { at, safe } = commandAt(all)
  return { words: at === 0 ? all : all.slice(at), safe }
}

// 실행 파일의 이름. 경로가 될 수 없는 긴 글은 그대로 둔다
export const programName = (text: string) => (text.length > MAX_PATH ? text : basename(text))

// 실행 도구를 한 겹씩 벗긴 명령마다 첫 낱말의 자리. 첫 칸이 적힌 그대로다. script 는 `sh -c` 의 글이다.
// 겹마다 낱말 목록을 만들지 않는다. `nohup nohup ...` 에서 메모리와 시간이 제곱으로 는다
export function layers(words: Word[], from = 0): { starts: number[]; script: Word | null } {
  const starts: number[] = []
  let at = from
  while (at < words.length) {
    starts.push(at)
    const program = programName(words[at].text)
    // 셸의 옵션과 그 값까지만 본다. 옵션이 아닌 낱말이 이어지면 그 뒤는 셸 호출을 읽는 데 쓰지 않는다
    let end = at + 1
    while (program.endsWith("sh") && end < words.length && (/^[-+]/.test(words[end].text) || /^[-+]/.test(words[end - 1].text))) end++
    const shell = words[at].text.length > MAX_PATH || !program.endsWith("sh") ? null : shellCall(words.slice(at, end + 1).map((word) => word.text))
    if (shell?.inline) return { starts, script: words[at + shell.at] ?? null }
    if (shell) at += shell.at
    else if (RUNNERS.has(program)) {
      // `timeout "$T" 명령` 의 `$T` 는 시간 값이다. 시간 값이 이미 있으면 변수에 든 명령이라 건너뛰지 않는다
      let timed = !/^g?timeout$/.test(program)
      for (at++; at < words.length; at++) {
        const { text } = words[at]
        if (RUNNER_VALUE_FLAGS[program]?.test(text)) at++
        else if (DURATION.test(text) || (!timed && text.startsWith("$"))) timed = true
        else if (!text.startsWith("-") && !(program === "env" && ASSIGNMENT.test(text))) break
      }
    } else break
  }
  return { starts, script: null }
}

// `a | b | c)` 처럼 `|` 로 이은 이름 끝에 `)` 가 있는가를 자리마다 답한다. chain 은 `)` 앞까지 맞추는 sticky 정규식이다.
// 이름마다 끝까지 다시 읽지 않게, 한 번 읽은 이름들의 답을 기억한다
export function closedChain(command: string, chain: RegExp): (at: number) => boolean {
  let from = 0
  let to = 0
  return (at) => {
    if (at < from || at >= to) {
      chain.lastIndex = at
      from = at
      to = chain.test(command) ? chain.lastIndex : at
    }
    return at < to && command[to] === ")"
  }
}

// `sh -c` 처럼 낱말의 글을 명령으로 다시 읽는다. 같은 글은 한 번만 읽는다. 겹마다 다시 읽으면 겹친 `sh -c` 의 시간이 겹마다 두 배가 된다
export class Scripts {
  private readonly words = new WeakMap<Word, Lexer | null>()
  private readonly texts = new Map<string, Lexer | null>()
  private readonly prepare: (text: string) => string

  // prepare 는 글을 읽기 전에 길이를 바꾸지 않고 고친다
  constructor(prepare: (text: string) => string = (text) => text) {
    this.prepare = prepare
  }

  read(word: Word): Lexer | null {
    const known = this.words.get(word)
    if (known !== undefined) return known
    // 줄여 적은 명령 치환이 있으면 글이 같아도 속은 다를 수 있다
    const whole = word.spans.every(({ from, to, inner }) => to - from === inner.end - inner.start)
    let lexer = whole ? this.texts.get(word.text) : undefined
    if (lexer === undefined) lexer = Lexer.read(this.prepare(word.text), word.spans)
    if (whole) this.texts.set(word.text, lexer)
    this.words.set(word, lexer)
    return lexer
  }
}

// 대기열을 끼울 낱말의 자리. 마지막 setsid 바로 안쪽이고, setsid 가 없으면 첫 낱말이다. 그 앞의 도구가 대기열을 방해하면 null 이다
function slotAt(words: Word[], starts: number[]): number | null {
  const names = starts.map((at) => programName(words[at].text))
  const outside = names.lastIndexOf("setsid") + 1
  return names.slice(0, outside).every((name) => HARMLESS.has(name)) ? (starts[outside] ?? 0) : null
}

// at 에서 시작하는 명령이 `orch slot heavy ...` 인가. 실행 파일은 `node .../orch.ts` 나 변수로도 부른다
function inSlot(words: Word[], at: number): boolean {
  const slot = [at, at + 1, at + 2].find((i) => words[i]?.text === "slot") ?? at
  return slot > at && words[slot + 1]?.text === "heavy" && /(?:^|\/)orch(?:\.ts)?$|^\$/.test(words[slot - 1].text)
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

type Hit = { index: number; at: number; safe: boolean; dir: string }

// Lexer 하나를 읽는 상태. dirs 는 괄호마다 지금 폴더, bases 는 그 괄호에 들어갈 때의 폴더다.
// start 는 cd 의 대상을 모를 때 돌아가는 폴더이고, returns 는 그렇게 돌아간 명령의 차례다
type Frame = { start: string; dirs: Map<number, string>; bases: Map<number, string>; hits: Hit[]; returns: number[] }

// 차례대로 적은 수 가운데 first 부터 last 앞까지에 드는 것이 있는가
function within<T>(list: T[], first: number, last: number, indexOf: (one: T) => number): boolean {
  for (let i = list.length - 1; i >= 0 && indexOf(list[i]) >= first; i--) if (indexOf(list[i]) < last) return true
  return false
}

// 명령 치환 하나를 다시 읽은 답. lostPath 와 returned 는 그 안에 PATH 를 바꾼 명령과 대상을 모르는 cd 가 있었는가다
type Answer = { hit: boolean; lostPath: boolean; returned: boolean }

class Judge {
  private readonly rulesAt: (dir: string) => Rules | null
  private readonly frames = new Map<Lexer, Frame>()
  // 다른 폴더에서 다시 본 명령 치환의 답
  private readonly known = new Map<string, Answer>()
  private readonly scripts = new Scripts()
  private readonly ids = new Map<Lexer, number>()

  constructor(rulesAt: (dir: string) => Rules | null) {
    this.rulesAt = rulesAt
  }

  hitsIn(lexer: Lexer | null, cwd: string): Hit[] {
    return lexer ? this.read(lexer, 0, lexer.commands.length, 0, cwd, cwd, true).hits : []
  }

  private hitsScript(script: Word, dir: string): boolean {
    const lexer = this.scripts.read(script)
    if (!lexer) return false
    const key = this.keyOf(lexer, 0, dir, dir)
    let answer = this.known.get(key)
    if (!answer) {
      const { hits, lostPath, returned } = this.read(lexer, 0, lexer.commands.length, 0, dir, dir)
      answer = { hit: hits.length > 0, lostPath, returned }
      this.known.set(key, answer)
    }
    return answer.hit
  }

  private keyOf(lexer: Lexer, scope: number, dir: string, start: string): string {
    const id = this.ids.get(lexer) ?? this.ids.size
    this.ids.set(lexer, id)
    return JSON.stringify([id, scope, dir, start])
  }

  // lexer 의 first 부터 last 앞까지를 본다. root 는 그것을 감싼 괄호이고 base 는 거기에 들어갈 때의 폴더다.
  // exact 면 걸린 명령마다 자리를 낸다. 아니면 명령 치환 하나에 걸린 것이 여럿이어도 하나로 낼 수 있다
  private read(lexer: Lexer, first: number, last: number, root: number, base: string, start: string, exact = false): { hits: Hit[]; lostPath: boolean; returned: boolean } {
    const frame: Frame = { start, dirs: new Map([[root, base]]), bases: new Map([[root, base]]), hits: [], returns: [] }
    const outer = this.frames.get(lexer)
    this.frames.set(lexer, frame)
    const { dirs, bases, hits } = frame
    const dirOf = (scope: number): string => {
      const entered: number[] = []
      let at = scope
      while (!dirs.has(at)) {
        entered.push(at)
        at = lexer.parents.get(at) ?? root
      }
      const dir = dirs.get(at) ?? base
      for (const one of entered) {
        dirs.set(one, dir)
        bases.set(one, dir)
      }
      return dir
    }
    // 앞선 명령이 PATH 를 통째로 바꿨다. 그 뒤에서는 orch 를 찾을 수 있다고 볼 수 없다
    let lostPath = false
    for (let index = first; index < last; index++) {
      const inner = lexer.answeredAt(index, last, (one) => dirs.has(one))
      const answer = inner && this.known.get(this.keyOf(lexer, inner.scope, dirs.get(inner.outer) ?? base, start))
      if (inner && answer && !(exact && answer.hit)) {
        if (answer.hit) hits.push({ index, at: 0, safe: false, dir: dirs.get(inner.outer) ?? base })
        if (answer.returned) frame.returns.push(index)
        lostPath ||= answer.lostPath
        index = inner.last - 1
        continue
      }
      const { words: all, scope, detached, known } = lexer.commands[index]
      const dir = dirOf(scope)
      if (known) {
        if (this.hitsInner(known.inner, dir, start)) hits.push({ index, at: 0, safe: false, dir })
        continue
      }
      const { words, safe } = executed(all)
      if (words.length === 0 ? !safe : /^(?:export|declare|typeset)$/.test(words[0].text) && words.some(replacesPath)) lostPath = true
      if (words.length === 0) continue
      if (words[0].text === "cd" || words[0].text === "pushd") {
        if (detached) continue
        const target = words.slice(1).find((word) => !/^-[LPe@-]+$/.test(word.text))?.text ?? "~"
        const moved = target === "-" || /[$`]/.test(target) || target.length > MAX_PATH ? null : resolve(dir, expandHome(target))
        const found = moved !== null && existsSync(moved)
        dirs.set(scope, found ? moved : start)
        if (!found) frame.returns.push(index)
        continue
      }
      const { starts, script } = layers(words)
      if (starts.some((at) => inSlot(words, at))) continue
      const rules = this.rulesAt(dir)
      if (!rules) continue
      const matches = matcher(words, starts)
      const found = (matches(rules.required) && !matches(rules.light)) || (script !== null && this.hitsScript(script, dir))
      if (!found) continue
      const front = slotAt(words, starts)
      hits.push({ index, at: words[front ?? 0].start, safe: safe && !lostPath && front !== null, dir })
    }
    if (outer) this.frames.set(lexer, outer)
    else this.frames.delete(lexer)
    return { hits, lostPath, returned: frame.returns.length > 0 }
  }

  // 바깥에서 이미 읽은 명령 치환에 걸리는 명령이 있는가. 같은 폴더에서 읽었으면 그 답을 쓴다
  private hitsInner({ lexer, first, last, scope }: Inner, dir: string, start: string): boolean {
    if (first === last) return false
    const frame = this.frames.get(lexer)
    if (frame?.bases.get(scope) === dir && (frame.start === start || !within(frame.returns, first, last, (index) => index))) return within(frame.hits, first, last, ({ index }) => index)
    const key = this.keyOf(lexer, scope, dir, start)
    let answer = this.known.get(key)
    if (!answer) {
      const { hits, lostPath, returned } = this.read(lexer, first, last, scope, dir, start)
      answer = { hit: hits.length > 0, lostPath, returned }
      this.known.set(key, answer)
      lexer.answered(scope)
    }
    return answer.hit
  }
}

// 벗긴 겹마다의 글 가운데 하나라도 정규식에 맞는지 본다. 겹의 글은 모두 첫 겹의 뒷부분이라, 첫 겹에서 찾고 나머지는 처음 자리에서만 맞춘다.
// `^` 는 글의 처음에서만 맞으므로 답이 같다. 앞을 되돌아보는 정규식은 겹마다 앞이 달라 따로 댄다
function matcher(words: Word[], starts: number[]): (patterns: RegExp[]) => boolean {
  const text = words.map((word) => word.shown).join(" ")
  const offsets: number[] = []
  let layer = 0
  let offset = 0
  for (let i = 0; layer < starts.length; i++) {
    if (i === starts[layer]) {
      offsets.push(offset)
      layer++
    }
    offset += words[i].shown.length + 1
  }
  return (patterns) =>
    patterns.some((pattern) => {
      if (pattern.test(text)) return true
      const rest = pattern.source.includes("(?<") ? pattern : new RegExp(pattern.source, "y")
      return offsets.slice(1).some((from) => {
        rest.lastIndex = 0
        return rest.test(text.slice(from))
      })
    })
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
  const hits = new Judge(rulesAt).hitsIn(Lexer.read(command), cwd)
  if (hits.length === 0) return null
  let wrapped: string | null = null
  if (hits.every((hit) => hit.safe)) {
    const parts: string[] = []
    let done = 0
    for (const { at } of hits.toSorted((a, b) => a.at - b.at)) {
      parts.push(command.slice(done, at), WRAP)
      done = at
    }
    wrapped = parts.join("") + command.slice(done)
    if (new Judge(rulesAt).hitsIn(Lexer.read(wrapped), cwd).length > 0) wrapped = null
  }
  return { dir: hits[0].dir, wrapped }
}

const WHY = "orch: 이 저장소는 이 명령을 대기열로 감싸서만 돌린다(설정 heavy.require_slot). 감싸지 않으면 같은 워크트리의 다른 검사와 겹쳐 서로의 산출물을 지운다. "
const LATER = "차례를 기다리느라 오래 걸릴 수 있으니 Bash 도구의 run_in_background 로 띄운다."

function reasonOf({ wrapped }: Unqueued): string {
  if (wrapped !== null) return `${WHY}${LATER} 아래 명령을 그대로 다시 부른다.\n\n${wrapped}`
  // 옵션 없는 setsid 는 셸의 작업 제어가 켜져 있으면 명령을 기다리지 않고 0 으로 끝난다. 맨 앞으로 옮길 때 -w 를 붙여야 실패가 보인다
  return (
    `${WHY}이 명령은 자동으로 고쳐 줄 수 없는 꼴이다. ${LATER}\n` +
    "명령 하나면 `orch slot heavy -- <명령>`, 환경 변수나 여러 명령이 함께 있으면 `orch slot heavy -- bash -c '<명령 전체>'` 꼴로 감싼다. " +
    "setsid 로 띄우는 명령이면 setsid 를 옵션 그대로 맨 앞에 두고 `setsid <옵션> orch slot heavy -- <나머지 명령>` 꼴로 감싼다. `-f` 도 `-w` 도 없으면 `-w` 를 더한다. `setsid -f` 를 바깥에서 감싸면 명령이 끝나기 전에 자리가 빈다."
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
