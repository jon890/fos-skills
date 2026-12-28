// PreToolUse(Bash) hook: Codex 주간 사용량이 머신 설정의 상한(limits.codex_weekly)에 이르렀으면 worker 가 셸에서 Codex 에게 일을 맡기는 호출을 거부한다.
//
// 띄우기와 메시지 보내기는 상한을 보지만, worker 가 자체 리뷰나 검증을 `codex exec` 로 직접 부르면 그 길을 지나지 않는다.
//
// 판정: 명령을 단순 명령으로 나눠(block-unqueued-heavy.ts 의 Lexer) 실제로 실행되는 첫 낱말의 파일 이름이 `codex` 인 것만 본다.
//     모델을 부르지 않는 하위 명령(HARMLESS)과 도움말, 버전 확인은 통과한다. 나머지는 하위 명령 없이 적은 프롬프트까지 모두 일을 맡기는 호출로 본다.
//     사용량은 lib/accounts/codex-cap.ts 가 답한다. 상한을 정하지 않았거나 사용량을 모르면 막지 않는다.
//     worker 터미널에서만 막는다. 사용자가 직접 연 Codex 창은 이 훅을 지나지 않고, 메인 세션은 사용자가 시킨 일일 수 있어 통과시킨다.
//     worker 인지 확인하지 못하면 통과시킨다(fail-open).
//
// 판정하지 못하는 것은 block-kill-by-name.ts 와 같다. `npx @openai/codex` 처럼 다른 이름으로 부르는 것도 보지 못한다. 무심코 부르는 것을 막는 장치이고 보안 경계가 아니다.

import { codexCapBlock } from "../scripts/lib/accounts/codex-cap.ts"
import { currentRunner, withRun, withRunDeadline } from "../scripts/lib/proc.ts"
import { limitStateWait } from "../scripts/lib/state-layout.ts"
import { activeWorkers } from "../scripts/lib/worker/worker-terminal.ts"
import { commandAt, layers, Lexer, programName, Scripts, type Word } from "./block-unqueued-heavy.ts"
import { directRun, hookCommand } from "./shell-text.ts"

// 사용량 읽기와 worker 확인을 합친 한도. 훅의 제한 시간(bash-gate.ts 의 RULE_LIMIT_MS)보다 짧아야 거절이 버려지지 않는다
const LOOKUP_MS = 8_000
const HARMLESS = new Set(["login", "logout", "completion", "debug", "features", "mcp", "plugin", "sandbox", "apply", "a", "update", "doctor", "app", "archive", "unarchive", "delete", "help"])
// 값을 따로 받는 전역 옵션. 그 값을 하위 명령으로 읽지 않는다
const VALUED = new Set([
  "-c",
  "--config",
  "-m",
  "--model",
  "-p",
  "--profile",
  "-C",
  "--cd",
  "-s",
  "--sandbox",
  "-a",
  "--ask-for-approval",
  "-i",
  "--image",
  "--enable",
  "--disable",
  "--add-dir",
  "--local-provider",
  "--remote",
  "--remote-auth-token-env",
  "--env",
])

function asksModel(args: string[]): boolean {
  if (args.some((arg) => arg === "--help" || arg === "-h" || arg === "--version" || arg === "-V")) return false
  let at = 0
  while (args[at]?.startsWith("-")) at += VALUED.has(args[at]) ? 2 : 1
  return !HARMLESS.has(args[at] ?? "")
}

// 실제로 실행되는 명령(감싼 셸과 `sh -c` 의 글 안까지) 가운데 test 가 참인 것이 있는가. program 은 파일 이름, args 는 그 뒤의 낱말이다
export function someCommand(lexer: Lexer | null, test: (program: string, args: string[]) => boolean, scripts = new Scripts(), seen = new Set<Lexer>()): boolean {
  if (!lexer || seen.has(lexer)) return false
  seen.add(lexer)
  return lexer.commands.some(({ words }) => {
    const { at } = commandAt(words)
    const { starts, script } = layers(words, at)
    const last = starts.at(-1)
    if (
      last !== undefined &&
      words[last] &&
      test(
        programName(words[last].text),
        words.slice(last + 1).map((word: Word) => word.text),
      )
    )
      return true
    return script !== null && someCommand(scripts.read(script), test, scripts, seen)
  })
}

const callsCodex = (lexer: Lexer | null): boolean => someCommand(lexer, (program, args) => program === "codex" && asksModel(args))

// 동기 조회를 훅의 제한 시간 안에서 부른다. 시간을 넘기거나 실패하면 null 이다. TERM 을 무시하는 프로그램이 훅을 붙잡지 않게 KILL 로 끊는다
export function withinHook(action: () => string | null): string | null {
  const runner = currentRunner()
  try {
    return withRunDeadline(performance.now() + LOOKUP_MS, () => withRun((argv, opts) => runner(argv, { ...opts, killSignal: "SIGKILL" }), action))
  } catch {
    return null
  }
}

// 상한을 먼저 본다. 루프가 적어 둔 값이면 파일만 읽는다. worker 확인은 orca 를 부른다
async function denial(): Promise<string | null> {
  const handle = process.env.ORCA_TERMINAL_HANDLE
  if (!handle) return null
  const deadline = Date.now() + LOOKUP_MS
  try {
    const capped = withinHook(codexCapBlock)
    if (!capped) return null
    const workers = await activeWorkers([handle], { deadline })
    if (!workers.ok || !workers.found.has(handle)) return null
    return `orch: ${capped}. worker 는 codex 를 부르지 않는다. 리뷰와 검증은 다른 제공자(claude, grok)나 하위 에이전트로 한다. 쓸 제공자가 없으면 \`orch worker ask\` 로 알린다.`
  } catch {
    return null
  }
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput?: () => string): Promise<number> {
  const command = hookCommand(readInput?.())
  if (command === null || !callsCodex(Lexer.read(command))) return 0
  const reason = await denial()
  if (reason === null) return 0
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
  await new Promise<void>((resolve) => process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n", () => resolve()))
  return 0
}

if (directRun(import.meta)) {
  limitStateWait()
  await main()
  // 시간을 넘긴 orca 조회가 훅을 붙잡지 않게 바로 끝낸다
  process.exit(0)
}
