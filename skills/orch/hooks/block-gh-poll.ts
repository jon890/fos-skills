// PreToolUse(Bash) hook: PR 이나 CI 의 상태를 `gh` 로 120초보다 짧은 간격으로 되풀이해 묻는 명령을 거부하고 `orch queue gate <PR> --wait` 를 안내한다.
//
// GitHub 의 REST 조회 한도는 사용자 하나에 시간당 5,000건이고 모든 저장소와 원격 인스턴스의 세션이 함께 쓴다.
// 세션과 worker 가 직접 쓴 반복 조회로 하룻밤에 두 번 다 차서, 그동안 어느 저장소에서도 머지 점검이 되지 않았다(2026-12-25).
// 말로 부탁해도 새 worker 가 다시 써서 명령 단계에서 막는다.
//
// 판정: 명령을 단순 명령으로 나눠(block-unqueued-heavy.ts 의 Lexer) 아래 둘 가운데 하나면 막는다.
//     1. for, while, until 안에서 상태를 묻고, 같은 반복문의 sleep 을 더한 값이 120초보다 짧다.
//        상태를 묻는 명령은 `gh pr checks|view|status`, `gh run list|view`, `gh api` 의 GET 가운데 경로에
//        check-runs, check-suites, commits/*/status, actions/runs, pulls/<번호> 가 든 것이다. pulls/<번호>/reviews 처럼 그 아래 경로도 본다.
//        while 과 until 의 조건은 바퀴마다 돌아 안으로 보고, for 의 목록은 한 번만 돌아 보지 않는다.
//        안쪽 반복문에서 물어도 바깥 반복문이 되풀이하는 것으로 본다.
//     2. `gh pr checks --watch` 나 `gh run watch` 의 간격이 120초보다 짧다. 간격을 적지 않으면 gh 의 기본값(10초, 3초)으로 본다.
//     `$( )` 와 `sh -c '글'` 안도 명령으로 본다. 따옴표 안의 글, 주석, heredoc 본문은 보지 않는다.
//     걸리는 조회가 있을 때만 세션 폴더나 명령이 cd 로 간 폴더가 orch 저장소인지 본다(lib/worktree-path.ts 의 repoUsesOrch). 하나도 아니면
//     안내한 명령을 쓸 수 없어 통과시킨다. 한도는 저장소와 상관없이 함께 쓰므로 `-R` 로 다른 저장소를 물어도 막는다.
//
// 간격을 알 수 없으면 통과시킨다: sleep 이나 간격의 값이 변수일 때, 묻는 반복문의 sleep 이 그 안의 다른 반복문에 있을 때.
// 갈래(if, case)마다 다른 sleep 은 모두 더해, 실제보다 길게 볼 수 있다.
//
// 판정하지 못하는 것: 스크립트 파일 안의 반복, 셸 함수로 감싼 조회, 변수에 든 명령, eval, 셸에 넘기는 heredoc 본문, `watch` 명령, zsh 의 repeat,
//     sleep 없이 되풀이하는 조회, run_in_background 로 한 번씩 다시 띄우는 조회.
// 무심코 부르는 것을 막는 장치이고 보안 경계가 아니다.
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.
// 진입점 bash-gate.ts 가 이 파일을 node 로 띄운다. 판정 범위를 넓히면 lib/bash-rules.ts 의 사전 확인도 함께 넓힌다.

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
  return args.reduce((sum, arg) => {
    const found = /^(\d+\.?\d*|\.\d+)([smhd]?)$/.exec(arg)
    return sum + (found ? Number(found[1]) * UNIT[found[2]] : NaN)
  }, 0)
}

// running 은 바퀴마다 도는 자리에 들어왔는가다. for 는 do 부터다. sleep 은 이 반복문에 바로 든 sleep 의 합이고, 없으면 null, 알 수 없으면 NaN 이다
type Loop = { outer: Loop | null; running: boolean; asked: string | null; sleep: number | null }

type Poll = { name: string; seconds: number }
type Found = { polls: Poll[]; loops: Loop[]; dirs: string[] }

const LOOPS = new Set(["for", "select", "while", "until"])
const LEADING = new Set(["{", "}", "if", "then", "elif", "else", "!", "time"])

// command 의 반복문과 되풀이하는 조회를 found 에 모은다. outer 는 이 글을 돌리는 바깥 반복문이다
function collect(command: string, outer: Loop | null, found: Found): void {
  const lexer = Lexer.read(command)
  if (!lexer) return
  // 괄호나 명령 치환(scope)마다 열린 반복문. 첫 칸은 그 괄호를 감싼 반복문이다
  const open = new Map<number, (Loop | null)[]>()
  const stackOf = (scope: number): (Loop | null)[] => {
    let stack = open.get(scope)
    if (!stack) {
      const parent = lexer.parents.get(scope)
      stack = [parent === null || parent === undefined ? outer : current(parent)]
      open.set(scope, stack)
    }
    return stack
  }
  const current = (scope: number): Loop | null => stackOf(scope).findLast((loop) => loop === null || loop.running) ?? null

  // 명령 치환 안의 명령이 그것을 감싼 명령보다 먼저 담긴다. 적힌 순서로 봐야 `until [ "$(gh ...)" ]` 의 조회가 반복문 안에 든다
  for (const { words: all, scope } of lexer.commands.toSorted((a, b) => a.words[0].start - b.words[0].start)) {
    const stack = stackOf(scope)
    let words = all
    for (;;) {
      const word = words[0]?.text ?? ""
      if (LOOPS.has(word)) {
        const conditional = word === "while" || word === "until"
        const loop: Loop = { outer: current(scope), running: conditional, asked: null, sleep: null }
        stack.push(loop)
        // select 는 사람의 입력을 기다린다
        if (word !== "select") found.loops.push(loop)
        words = conditional ? words.slice(1) : []
      } else if (word === "do") {
        const loop = stack.length > 1 ? stack.at(-1) : null
        if (loop) loop.running = true
        words = words.slice(1)
      } else if (word === "done") {
        if (stack.length > 1) stack.pop()
        words = []
      } else if (LEADING.has(word)) words = words.slice(1)
      // `function 이름 { 명령` 은 본문의 첫 명령까지 한 묶음이다
      else if (word === "function") words = words.slice(2)
      else break
    }

    const loop = current(scope)
    const { layers: inner, script } = layers(executed(words).words)
    if (script !== null) collect(script, loop, found)
    const [program = "", ...args] = inner.at(-1)?.map((word) => word.text) ?? []
    if (program === "cd") {
      const target = args.find((arg) => !arg.startsWith("-"))
      if (target && !/[$`]/.test(target)) found.dirs.push(resolvePath(found.dirs[found.dirs.length - 1], target))
    } else if (basename(program) === "sleep") {
      if (loop) loop.sleep = (loop.sleep ?? 0) + sleepSeconds(args)
      // 안쪽 반복문이 몇 바퀴 도는지 몰라 바깥 반복문의 간격은 알 수 없다
      for (let up = loop?.outer; up; up = up.outer) up.sleep = NaN
    } else if (basename(program) === "gh") {
      const asked = askedBy(args)
      if (!asked) continue
      if (asked.watch !== null) found.polls.push({ name: asked.name, seconds: asked.watch })
      for (let up = loop; up; up = up.outer) up.asked ??= asked.name
    }
  }
}

// 120초보다 짧은 간격으로 되풀이하는 조회. 없거나 간격을 알 수 없거나 orch 를 쓰지 않는 저장소면 null 이다
export function shortPoll(command: string, cwd: string): Poll | null {
  const found: Found = { polls: [], loops: [], dirs: [cwd] }
  collect(command, null, found)
  for (const { asked, sleep } of found.loops) if (asked !== null && sleep !== null) found.polls.push({ name: asked, seconds: sleep })
  // NaN 은 어떤 비교에서도 거짓이라 걸리지 않는다
  const poll = found.polls.find(({ seconds }) => seconds < MIN_SECONDS)
  if (!poll) return null
  const usesOrch = found.dirs.some((dir) => {
    const root = createRoot(dir)
    return root !== null && repoUsesOrch(root)
  })
  return usesOrch ? poll : null
}

const reasonOf = ({ name, seconds }: Poll) =>
  `orch: \`${name}\` 로 PR 이나 CI 의 상태를 ${seconds}초마다 되풀이해 묻는다. ` +
  "GitHub 조회 한도(시간당 5,000건)는 모든 저장소와 원격 인스턴스의 세션이 함께 써서, 다 차면 어느 저장소에서도 머지 점검이 되지 않는다. " +
  "CI 결과는 상주 루프가 알리니 기다리지 않아도 된다. 직접 기다려야 하면 `orch queue gate <PR> --wait` 를 쓴다. " +
  `꼭 직접 물어야 하면 간격을 ${MIN_SECONDS}초 이상으로 둔다(\`sleep ${MIN_SECONDS}\`, \`--interval ${MIN_SECONDS}\`).`

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput?: () => string): number {
  const invocation = hookInvocation(readInput?.())
  const poll = invocation && shortPoll(invocation.command, invocation.cwd)
  if (!poll) return 0
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reasonOf(poll) }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  return 0
}

if (directRun(import.meta)) main()
