// PreToolUse(Bash) hook: PR 이나 CI 의 상태를 `gh` 로 120초보다 짧은 간격으로 되풀이해 묻는 명령을 거부하고 `orch queue gate <PR> --wait` 를 안내한다.
//
// GitHub 의 REST 조회 한도는 사용자 하나에 시간당 5,000건이고 모든 저장소와 원격 인스턴스의 세션이 함께 쓴다.
// 세션과 worker 가 직접 쓴 반복 조회로 하룻밤에 두 번 다 차서, 그동안 어느 저장소에서도 머지 점검이 되지 않았다(2026-12-25).
// 말로 부탁해도 새 worker 가 다시 써서 명령 단계에서 막는다.
//
// 판정: 명령을 단순 명령으로 나눠(block-unqueued-heavy.ts 의 Lexer) 아래 둘 가운데 하나면 막는다.
//     1. for, while, until 안에서 상태를 묻고, 같은 반복문의 sleep 이 한 바퀴에 가장 길어도 120초보다 짧다.
//        이어서 도는 sleep 은 더하고, if 와 case 는 가장 오래 자는 갈래로 본다. continue, break, exit 로 끝나는 갈래는 그 뒤의 sleep 과 더하지 않는다.
//        상태를 묻는 명령은 `gh pr checks|view|status`, `gh run list|view`, `gh api` 의 GET 가운데 경로에
//        check-runs, check-suites, commits/*/status, actions/runs, pulls/<번호> 가 든 것이다. pulls/<번호>/reviews 처럼 그 아래 경로도 본다.
//        while 과 until 의 조건은 바퀴마다 돌아 안으로 보고, for 의 목록은 한 번만 돌아 보지 않는다.
//        안쪽 반복문에서 물어도 바깥 반복문이 되풀이하는 것으로 본다.
//        물은 갈래가 반드시 break, exit, return 으로 끝나면 한 번만 묻는 것이라 세지 않는다. 기다렸다가 끝에 한 번 묻는 반복이다.
//        갈래마다 끝나면 `else` 가 있는 if, `*)` 가 있는 case, `A && exit 0 || exit 1` 도 반드시 끝나는 것으로 본다. `break 2` 와 `continue 2` 의 숫자도 읽는다.
//        조회가 if 와 case 의 조건에 있거나, 물은 뒤 continue 로 다음 바퀴에 갈 수 있으면 되풀이로 본다.
//     2. `gh pr checks --watch` 나 `gh run watch` 의 간격이 120초보다 짧다. 간격을 적지 않으면 gh 의 기본값(10초, 3초)으로 본다.
//        반복문 안에 있어도 이 간격으로만 본다. 간격이 120초 이상인 watch 를 다시 띄우는 반복은 막지 않는다.
//     `$( )` 와 `sh -c '글'` 안도 명령으로 본다. 따옴표 안의 글, 주석, heredoc 본문은 보지 않는다.
//     걸리는 조회가 있을 때만 그 조회가 도는 폴더의 저장소가 orch 저장소인지 본다(lib/worktree-path.ts 의 repoUsesOrch). 아니면 통과시킨다.
//     실행 폴더는 앞선 cd 를 따라간다. 괄호 안이나 `&` 로 띄운 묶음, 파이프에 물린 cd 는 바깥 폴더를 바꾸지 않고, 옮길 폴더가 없거나 값에 변수가 있으면 세션 폴더로 본다.
//     한도는 저장소와 상관없이 함께 쓰므로 `-R` 로 다른 저장소를 물어도 막는다.
//
// 간격을 알 수 없으면 통과시킨다: sleep 이나 간격의 값이 변수일 때, 묻는 반복문의 sleep 이 그 안의 다른 반복문에 있을 때.
//
// 판정하지 못하는 것: 스크립트 파일 안의 반복, 셸 함수로 감싼 조회, 변수에 든 명령, eval, xargs, 셸에 넘기는 heredoc 본문, `watch` 명령, `( )` 와 `$( )` 안의 case(Lexer 가 이름표의 `)` 를 괄호의 끝으로 읽는다), zsh 의 repeat,
//     sleep 없이 되풀이하는 조회, run_in_background 로 한 번씩 다시 띄우는 조회.
//     끝나지 않는데 끝난다고 보고 놓치는 것: 파이프에 물리거나 `&` 로 띄운 exit 나 `break 2`(그 서브셸만 끝난다), 반복문 안에서 정의한 함수의 return,
//     안쪽 반복문을 끝낼 수 있는 break 나 while 조건 뒤의 exit 나 `break 2`, 안쪽 반복문의 `continue 2` 뒤에 적힌 조회, `&&` 와 break 사이의 주석.
// 무심코 부르는 것을 막는 장치이고 보안 경계가 아니다.
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.
// 진입점 bash-gate.ts 가 이 파일을 node 로 띄운다. 사전 확인(lib/bash-rules.ts)이 shortPolls 를 훅 프로세스에서 바로 부르므로
// shortPolls 는 자식을 띄우지 않고, 이 파일은 최상위 await 를 쓰지 않는다. 보는 명령을 더하면 사전 확인의 낱말도 함께 넓힌다.

import { existsSync } from "node:fs"
import { basename } from "node:path"
import { executed, layers, Lexer } from "./block-unqueued-heavy.ts"
import { createRoot, repoUsesOrch, resolvePath } from "./lib/worktree-path.ts"
import { directRun, hookInvocation } from "./shell-text.ts"

const MIN_SECONDS = 120
// `gh pr checks --help` 와 `gh run watch --help` 의 --interval 기본값(gh 2.89.0)
const CHECKS_INTERVAL = 10
const RUN_INTERVAL = 3

const STATUS_COMMANDS = new Set(["pr checks", "pr view", "pr status", "run list", "run ls", "run view"])
const STATUS_PATH = /(?:^|\/)(?:check-runs|check-suites|commits\/.+\/status|actions\/runs|pulls\/[\d$`])/
// 다음 낱말을 값으로 받는 gh api 의 옵션
const API_VALUE_FLAG = /^(?:--(?:cache|field|header|hostname|input|jq|method|preview|raw-field|template)|-[FHXfpqt])$/
// 메서드를 적지 않아도 POST 로 보내게 하는 옵션
const API_BODY_FLAG = /^(?:--(?:field|raw-field|input)(?:=|$)|-[Ff])/

// 옵션의 마지막 값. `--interval 5`, `--interval=5`, `-i 5`, `-i5`, `-i=5` 를 읽는다
function optionValue(args: string[], long: string, short: string): string | undefined {
  let value: string | undefined
  for (const [i, arg] of args.entries()) {
    if (arg === `--${long}` || arg === `-${short}`) value = args[i + 1]
    else if (arg.startsWith(`--${long}=`)) value = arg.slice(long.length + 3)
    else if (arg.startsWith(`-${short}`)) value = arg.slice(2).replace(/^=/, "")
  }
  return value
}

// 앞의 낱말에서 옵션을 뺀 count 개. takesValue 에 맞는 옵션은 다음 낱말도 뺀다
function positionals(args: string[], count: number, takesValue: RegExp): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length && out.length < count; i++) {
    if (takesValue.test(args[i])) i++
    else if (!args[i].startsWith("-")) out.push(args[i])
  }
  return out
}

function readsStatusApi(args: string[]): boolean {
  const [, path = ""] = positionals(args, 2, API_VALUE_FLAG)
  const method = optionValue(args, "method", "X") ?? (args.some((arg) => API_BODY_FLAG.test(arg)) ? "POST" : "GET")
  return method.toUpperCase() === "GET" && STATUS_PATH.test(path)
}

type Asked = { name: string; watch: number | null }

// gh 뒤의 낱말이 상태를 묻는 호출이면 그 이름과, gh 가 스스로 되풀이할 때의 간격(초). 간격을 알 수 없으면 NaN 이다
function askedBy(args: string[]): Asked | null {
  if (args.includes("--help") || args.includes("-h")) return null
  const name = positionals(args, 2, /^(?:--repo|-R)$/).join(" ")
  const every = (fallback: number) => {
    const value = optionValue(args, "interval", "i")
    return value === undefined ? fallback : /^\d+$/.test(value) ? Number(value) : NaN
  }
  if (name === "run watch") return { name: `gh ${name}`, watch: every(RUN_INTERVAL) }
  if (name === "pr checks" && args.some((arg) => arg === "--watch" || arg === "--watch=true")) return { name: `gh ${name} --watch`, watch: every(CHECKS_INTERVAL) }
  if (STATUS_COMMANDS.has(name)) return { name: `gh ${name}`, watch: null }
  return readsStatusApi(args) && name.startsWith("api") ? { name: "gh api", watch: null } : null
}

const UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3_600, d: 86_400 }

// `sleep 1m 30s` 처럼 값이 여럿이면 더한다. 변수나 치환이 있으면 NaN 이다
function sleepSeconds(args: string[]): number {
  if (args.length === 0) return NaN
  const total = args.reduce((sum, arg) => {
    const found = /^(\d+\.?\d*|\.\d+)([smhd]?)$/.exec(arg)
    return sum + (found ? Number(found[1]) * UNIT[found[2]] : NaN)
  }, 0)
  // 0 이면 sleep 이 없는 반복과 구분하지 못한다
  return Math.max(1, total)
}

type Words = (typeof Lexer.prototype.commands)[number]["words"]

// 실행 도구를 벗긴 안쪽 명령과 `sh -c` 의 글. layers 가 모르는 setsid, stdbuf 와 `timeout "$T"` 의 시간 값도 벗긴다
function innermost(words: Words): { words: Words; script: string | null } {
  const { layers: inner, script } = layers(words)
  const last = inner.at(-1) ?? []
  if (script !== null || last.length === 0) return { words: last, script }
  const wrapper = /^(?:setsid|stdbuf)$/.test(basename(last[0].text))
  const duration = last[0].text.startsWith("$") && /^g?timeout$/.test(basename(inner.at(-2)?.[0].text ?? ""))
  if (!wrapper && !duration) return { words: last, script }
  // `stdbuf -o L` 은 옵션의 값을 띄어 쓴다
  const next = last.findIndex((word, i) => i > 0 && !word.text.startsWith("-") && !/^-[ioe]$/.test(last[i - 1].text))
  return next < 0 ? { words: [], script } : innermost(last.slice(next))
}

type Poll = { name: string; seconds: number; dir: string }

type Ask = { name: string; dir: string }

// 갈래의 끝. 끝나는 반복문의 수다. 0 은 이어진다, continue 와 break 는 1, `break 2` 는 2, exit 와 return 은 Infinity 다
type End = number

// 갈래나 묶음 하나
type Block = {
  kind: "if" | "case" | "{"
  scope: number
  // 이 묶음의 끝을 감싼 갈래의 끝으로 볼 수 있는 한도. 반드시 돌면 Infinity, `&&` 나 `||` 뒤라 돌지 않을 수 있으면 0 이다
  // `A && break || {` 는 돌지 않아도 앞에서 끝나므로 앞의 끝이다
  sure: End
  // 갈래의 몸통인가. if 의 조건과 case 가 견주는 값에서는 거짓이다
  body: boolean
  // else 나 `*)` 가 있어 어느 갈래든 하나는 도는가
  hasElse: boolean
  // 어느 갈래로 가든 도는 if 조건에서 잔 시간, 지금 갈래에서 잔 시간, 끝난 갈래 가운데 가장 긴 것
  start: number
  now: number
  longest: number
  // 지금 갈래의 끝과, 끝난 갈래 모두에 맞는 끝
  end: End
  every: End
  // 지금 갈래에서 물은 것과, 끝났지만 빠져나가지 않은 갈래에서 물은 것
  asks: Ask[]
  kept: Ask[]
}

// 반복문 하나. 한 바퀴에 자는 시간을 가장 오래 자는 갈래로 센다. 알 수 없으면 NaN 이고, Math.max 와 덧셈이 그대로 옮긴다
class Loop {
  // 바퀴마다 도는 자리에 들어왔는가. for 는 do 부터다
  running: boolean
  readonly outer: Loop | null
  // 같은 괄호 안에서 이 반복문을 감싼 반복문. exit 는 이것까지 끝낸다
  private readonly enclosing: Loop | null
  private now = 0
  private longest = 0
  private readonly blocks: Block[] = []
  // 갈래 밖에서 물은 것과, continue 로 다음 바퀴에도 묻는 것이 확실한 것
  asks: Ask[] = []
  private readonly repeated: Ask[] = []

  constructor(outer: Loop | null, enclosing: Loop | null, running: boolean) {
    this.outer = outer
    this.enclosing = enclosing
    this.running = running
  }

  get seconds(): number {
    return Math.max(this.longest, this.now)
  }

  get block(): Block | undefined {
    return this.blocks.at(-1)
  }

  // 되풀이해 묻는 것. 반복문을 다 읽은 뒤에 본다
  get asked(): Ask[] {
    return [...this.repeated, ...this.asks, ...this.blocks.flatMap(({ asks, kept }) => [...asks, ...kept])]
  }

  add(seconds: number): void {
    if (this.block) this.block.now += seconds
    else this.now += seconds
  }

  // 조건에서 물은 것은 그 갈래로 가지 않아도 묻는다. 조건을 감싼 갈래의 것으로 둔다
  ask(one: Ask): void {
    const holder = this.blocks.findLast(({ body }) => body) ?? this
    holder.asks.push(one)
  }

  unknown(): void {
    this.longest = NaN
  }

  open(kind: Block["kind"], scope: number, sure: End): void {
    this.blocks.push({ kind, scope, sure, body: kind === "{", hasElse: false, start: 0, now: 0, longest: 0, end: 0, every: Infinity, asks: [], kept: [] })
  }

  // if 의 조건이 끝났다
  then(): void {
    if (this.block?.kind !== "if") return
    this.block.start = this.block.now
    this.block.body = true
  }

  // 다음 갈래로 넘어간다. body 는 조건 없이 바로 몸통인가다
  branch(kind: Block["kind"], body: boolean): void {
    const { block } = this
    if (block?.kind !== kind) return
    block.longest = Math.max(block.longest, block.end ? 0 : block.now)
    block.every = Math.min(block.every, block.end)
    block.kept.push(...block.asks)
    block.asks = []
    block.now = block.start
    block.end = 0
    block.body = body
    if (kind === "if" && body) block.hasElse = true
  }

  close(kind: Block["kind"]): void {
    const { block } = this
    if (block?.kind !== kind) return
    const { hasElse } = block
    this.branch(kind, true)
    this.blocks.pop()
    this.add(Math.max(block.longest, block.start))
    for (const one of block.kept) this.ask(one)
    // 어느 갈래로 가든 빠져나가면 감싼 갈래도 여기서 끝난다
    if (kind === "{" || hasElse) this.finish(Math.min(block.every, block.sure))
  }

  // count 는 `continue 2` 의 숫자다. 안쪽에서 잔 시간은 안쪽에만 있어 지나는 반복문 모두에 적는다
  again(count: number): void {
    this.longest = Math.max(
      this.longest,
      this.blocks.reduce((sum, { now }) => sum + now, this.now),
    )
    for (const holder of [this, ...this.blocks]) this.repeated.push(...holder.asks.splice(0))
    if (count > 1) this.enclosing?.again(count - 1)
  }

  // 지금 갈래가 반드시 end 로 끝난다. 여기서 물은 것은 끝나는 반복문들이 다시 묻지 않는다
  finish(end: End): void {
    if (end === 0) return
    const dropped = (this.block ?? this).asks.splice(0)
    if (this.block) this.block.end = end
    for (let up = this.enclosing, left = end - 1; up && left > 0; up = up.enclosing, left--) up.forget(dropped)
  }

  private forget(dropped: Ask[]): void {
    for (const holder of [this, ...this.blocks]) holder.asks = holder.asks.filter((one) => !dropped.includes(one))
  }
}

const LOOPS = new Set(["for", "select", "while", "until"])
const LEADING = new Set(["!", "time"])
const LEAVING = new Set(["continue", "break", "exit", "return"])
// `case` 의 이름표 `a)`, `a | "b")`. 갈래마다 받는 첫 글자가 달라 되짚지 않는다. 겹치면 따옴표가 많은 명령에서 훅이 멈춘다
const LABEL = /(?:"[^"]*"|'[^']*'|[^\s;&|()"'])+[ \t]*(?:\|[ \t]*(?:"[^"]*"|'[^']*'|[^\s;&|()"'])+[ \t]*)*\)/y

function isLabel(command: string, at: number): boolean {
  LABEL.lastIndex = at
  return LABEL.test(command)
}

// 명령 바로 앞의 연결자를 볼 글
const textBefore = (command: string, start: number) =>
  command
    .slice(Math.max(0, start - 100), start)
    .replaceAll("\\\n", " ")
    .trimEnd()

// 괄호나 명령 치환(scope) 하나의 상태. loops 의 첫 칸은 그 괄호를 감싼 반복문이고 나머지는 안에서 열린 반복문이다
// back 은 `&` 로 띄운 묶음 안에서 cd 했을 때 묶음이 끝나면 돌아갈 폴더, chained 는 `&&` 와 `||` 로 이은 묶음에서 앞서 잔 시간이다
type Scope = { loops: (Loop | null)[]; dir: string; back: string | null; chained: number }

// command 의 되풀이하는 조회를 polls 에 모은다. outer 는 이 글을 돌리는 바깥 반복문, session 은 세션 폴더다
function collect(command: string, outer: Loop | null, cwd: string, session: string, polls: Poll[]): void {
  const lexer = Lexer.read(command)
  if (!lexer) return
  const found: Loop[] = []
  const scopes = new Map<number, Scope>()
  const at = (scope: number): Scope => {
    let state = scopes.get(scope)
    if (!state) {
      const parent = lexer.parents.get(scope)
      const top = parent === null || parent === undefined
      state = { loops: [top ? outer : current(parent)], dir: top ? cwd : at(parent).dir, back: null, chained: 0 }
      scopes.set(scope, state)
    }
    return state
  }
  const current = (scope: number): Loop | null => at(scope).loops.findLast((loop) => loop === null || loop.running) ?? null

  // 명령 치환 안의 명령이 그것을 감싼 명령보다 먼저 담긴다. 적힌 순서로 봐야 `until [ "$(gh ...)" ]` 의 조회가 반복문 안에 든다
  const commands = lexer.commands.toSorted((a, b) => a.words[0].start - b.words[0].start)
  // 바로 앞 명령이 `&& exit` 처럼 끝내는 명령일 때 그 끝
  let left: End = 0
  for (const [index, { words: all, scope, detached }] of commands.entries()) {
    const state = at(scope)
    const { loops } = state
    const before = textBefore(command, all[0].start)
    if (!/(?:&&|\||\|&)$/.test(before)) {
      state.chained = 0
      state.dir = state.back ?? state.dir
      state.back = null
    }
    let words = all
    const block = current(scope)?.block
    if (block?.kind === "case" && block.scope === scope) {
      if (words.length === 1 && isLabel(command, words[0].start)) {
        // `in` 다음 줄의 첫 이름표 앞에는 끝낼 갈래가 없다
        if (!/\sin$/.test(before)) current(scope)?.branch("case", true)
        block.body = true
        if (/^\*[ \t]*\)/.test(command.slice(words[0].start))) block.hasElse = true
        continue
      }
      // 첫 이름표는 `case 값 in a)` 로 case 와 한 묶음이라 뒤 명령부터 몸통이다
      block.body = true
    }
    // 이 명령의 끝을 갈래의 끝으로 볼 수 있는 한도(Block 의 sure). 앞의 제어문 뒤에 있으면 그 갈래 안에서 반드시 돈다
    // Lexer 는 `(( ))` 를 명령으로 담지 않는다. `&& exit 0; (( n < 9 )) || exit 1` 을 이어진 것으로 보지 않게 사이의 글도 본다
    const joined = () => command.slice(commands[index - 1].words[0].start, all[0].start).replaceAll("\\\n", " ")
    const either = left && !detached && /^[^;&|\n(]*\|\|\s*$/.test(joined()) ? left : 0
    left = 0
    const sure = (): End => (words !== all || !/(?:&&|\|)$/.test(before) ? Infinity : either)
    for (;;) {
      const first = words[0]
      // 따옴표를 친 낱말은 예약어가 아니다
      const word = first && command.startsWith(first.text, first.start) ? first.text : ""
      const loop = current(scope)
      if (LOOPS.has(word)) {
        const conditional = word === "while" || word === "until"
        const opened = new Loop(loop, loops.length > 1 ? loop : null, conditional)
        loops.push(opened)
        // select 는 사람의 입력을 기다린다
        if (word !== "select") found.push(opened)
        words = conditional ? words.slice(1) : []
        continue
      }
      if (word === "do") {
        const opened = loops.length > 1 ? loops.at(-1) : null
        if (opened) opened.running = true
      } else if (word === "done") {
        if (loops.length > 1) loops.pop()
        words = []
      } else if (word === "then") loop?.then()
      else if (word === "if" || word === "{") loop?.open(word, scope, sure())
      else if (word === "elif" || word === "else") loop?.branch("if", word === "else")
      else if (word === "fi") loop?.close("if")
      else if (word === "}") loop?.close("{")
      else if (word === "esac") loop?.close("case")
      else if (word === "case") {
        loop?.open("case", scope, sure())
        words = []
      } else if (word === "function") {
        // `function 이름 { 명령` 은 본문의 첫 명령까지 한 묶음이다
        words = words.slice(1)
      } else if (!LEADING.has(word)) break
      words = words.slice(1)
    }

    const loop = current(scope)
    const { words: inner, script } = innermost(executed(words).words)
    if (script !== null) collect(script, loop, state.dir, session, polls)
    const [program = "", ...args] = inner.map((word) => word.text)
    if (program === "cd") {
      const next = commands[index + 1]?.words[0].start ?? command.length
      const joined = /(?:&&|\|\|)$/.test(textBefore(command, next)) && !/(?:^|[^|])\|&?$/.test(before)
      // 파이프에 물린 cd 는 뒤 명령의 폴더를 바꾸지 않는다. `&` 로 띄운 묶음의 cd 는 그 묶음 안에서만 이어진다
      if (detached && !joined) continue
      if (detached) state.back ??= state.dir
      const target = args.find((arg) => !/^-[LPe@-]+$/.test(arg)) ?? "~"
      const moved = resolvePath(state.dir, target)
      state.dir = target === "-" || /[$`]/.test(target) || !existsSync(moved) ? session : moved
    } else if (LEAVING.has(program)) {
      // 괄호 안에서는 그 괄호만 끝난다
      if (loops.length === 1) continue
      const count = /^[1-9]\d*$/.test(args[0]) ? Number(args[0]) : 1
      if (program === "continue") loop?.again(count)
      const end = program === "continue" ? 1 : program === "break" ? count : Infinity
      loop?.finish(Math.min(end, sure()))
      if (before.endsWith("&&")) left = end
    } else if (basename(program) === "sleep") {
      const seconds = sleepSeconds(args)
      // `a && sleep 60 || sleep 90` 은 하나만 돈다
      loop?.add(before.endsWith("||") ? Math.max(0, seconds - state.chained) : seconds)
      state.chained = Math.max(state.chained, seconds)
      // 안쪽 반복문이 몇 바퀴 도는지 몰라 바깥 반복문의 간격은 알 수 없다
      for (let up = loop?.outer; up; up = up.outer) up.unknown()
    } else if (/(?:^|\/)gh$/.test(program)) {
      const asked = askedBy(args)
      if (!asked) continue
      if (asked.watch !== null) polls.push({ name: asked.name, seconds: asked.watch, dir: state.dir })
      else {
        const one = { name: asked.name, dir: state.dir }
        for (let up = loop; up; up = up.outer) up.ask(one)
      }
    }
  }
  // 자지 않는 반복은 여러 PR 을 한 번씩 도는 것일 수 있어 뺀다
  for (const { asked, seconds } of found) if (seconds > 0) polls.push(...asked.map((one) => ({ ...one, seconds })))
}

// 120초보다 짧은 간격으로 되풀이하는 조회들. 저장소는 보지 않는다
export function shortPolls(command: string, cwd: string): Poll[] {
  const polls: Poll[] = []
  collect(command, null, cwd, cwd, polls)
  // 알 수 없는 간격(NaN)은 어떤 비교에서도 거짓이라 걸리지 않는다
  return polls.filter(({ seconds }) => seconds < MIN_SECONDS)
}

function inOrchRepo({ dir }: Poll): boolean {
  const root = createRoot(dir)
  return root !== null && repoUsesOrch(root)
}

const reasonOf = ({ name, seconds }: Poll) =>
  `orch: \`${name}\` 로 PR 이나 CI 의 상태를 ${seconds}초마다 되풀이해 묻는다. ` +
  "GitHub 조회 한도(시간당 5,000건)는 모든 저장소와 원격 인스턴스의 세션이 함께 써서, 다 차면 어느 저장소에서도 머지 점검이 되지 않는다. " +
  "CI 결과는 상주 루프가 알리니 기다리지 않아도 된다. 직접 기다려야 하면 `orch queue gate <PR> --wait` 를 쓴다. " +
  `꼭 직접 물어야 하면 간격을 ${MIN_SECONDS}초 이상으로 둔다(\`sleep ${MIN_SECONDS}\`, \`--interval ${MIN_SECONDS}\`).`

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput?: () => string): number {
  const invocation = hookInvocation(readInput?.())
  const poll = invocation && shortPolls(invocation.command, invocation.cwd).find(inOrchRepo)
  if (!poll) return 0
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reasonOf(poll) }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  return 0
}

if (directRun(import.meta)) main()
