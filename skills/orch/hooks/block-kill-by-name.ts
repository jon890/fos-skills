// PreToolUse(Bash) hook: 이름으로 프로세스를 찾아 끄는 `pkill`, `killall` 을 거부하고 `kill <PID>` 를 안내한다.
//
// 이 맥에는 다른 worker 와 코디네이터의 프로세스가 함께 돈다. 이름으로 끄면 그것까지 꺼진다.
// `pkill -f <패턴> -n` 처럼 옵션을 패턴 뒤에 두면 macOS 는 `-n` 도 패턴으로 읽어, 명령줄에 `-n` 이 든 모든 프로세스를 끈다.
// 그렇게 worker 세션 7개와 백그라운드 작업 약 27개를 잃은 적이 있다. worker 워크트리의 권한 설정(scripts/worker/worktree-deny.ts)은
// 코디네이터와 그 하위 에이전트에 닿지 않아 훅으로 막는다.
//
// 판정: 명령을 단순 명령으로 나눠(block-unqueued-heavy.ts 의 Lexer) 실제로 실행되는 첫 낱말의 파일 이름이 `pkill` 이나 `killall` 이면 막는다.
//     앞의 대입, 제어문, sudo, nohup, timeout 같은 실행 도구는 벗기고 본다. `sh -c '글'`, `trap '글'`, `$( )` 안은 명령으로 다시 본다.
//     따옴표 안의 글, 주석, heredoc 본문, 다른 명령의 인자(`rg pkill`), `case` 의 패턴은 실행되지 않으므로 막지 않는다. 목록만 보는 `pgrep` 도 막지 않는다.
//
// 판정하지 못하는 것: 스크립트 파일 안의 호출, xargs, find -exec, eval, 변수에 든 명령, 셸에 넘기는 heredoc 본문,
//     `((` 로 시작하는 겹친 괄호 안, `${x:-$( )}` 안, 값을 따로 받는 sudo 옵션(`-u`, `-g` 제외) 뒤의 명령,
//     다른 실행 도구가 감싼 setsid. `case` 의 `(pkill)` 과 따옴표 친 패턴은 실행되지 않아도 막는다.
// 무심코 부르는 것을 막는 장치이고 보안 경계가 아니다.

import { basename } from "node:path"
import { executed, layers, Lexer } from "./block-unqueued-heavy.ts"
import { directRun, hookCommand } from "./shell-text.ts"

const KILLERS = new Set(["pkill", "killall"])

type Words = (typeof Lexer.prototype.commands)[number]["words"]

// 낱말로 나눈 명령 하나가 부르는 pkill, killall. 없으면 null 이다
function killerOf(all: Words): string | null {
  const { words } = executed(all)
  const first = words[0]?.text
  const past = (from: number) => words.findIndex((word, i) => i >= from && !word.text.startsWith("-"))
  // `function 이름 { 명령` 은 본문의 첫 명령까지 한 묶음이다
  if (first === "function") return killerOf(words.slice(2))
  if (first === "setsid") return past(1) < 0 ? null : killerOf(words.slice(past(1)))
  if (first === "trap") return past(1) < 0 ? null : killerIn(words[past(1)].text)
  const { layers: inner, script } = layers(words)
  return inner.map((layer) => basename(layer[0].text)).find((name) => KILLERS.has(name)) ?? (script === null ? null : killerIn(script))
}

// `case` 의 패턴 `pkill)`, `pkill | killall)` 은 실행되지 않는다. 괄호 밖(scope 0)에서 짝 없이 닫는 괄호는 이 자리뿐이다
const CASE_PATTERN = /[\w./-]+[ \t]*(?:\|[ \t]*[\w./-]+[ \t]*)*\)/y

function casePattern(command: string, words: Words, scope: number): boolean {
  if (scope !== 0 || words.length !== 1) return false
  CASE_PATTERN.lastIndex = words[0].start
  return CASE_PATTERN.test(command)
}

// 실행되는 명령 가운데 처음 나온 pkill, killall. 없거나 셸도 돌리지 못할 글이면 null 이다
function killerIn(command: string): string | null {
  for (const { words, scope } of Lexer.read(command)?.commands ?? []) {
    const found = casePattern(command, words, scope) ? null : killerOf(words)
    if (found) return found
  }
  return null
}

const reasonOf = (name: string) =>
  `orch: \`${name}\` 은 이름이 맞는 프로세스를 모두 꺼서 다른 worker 와 코디네이터의 세션까지 끈다. ` +
  "자기가 띄운 프로세스만 `kill <PID>` 로 끈다. PID 는 띄울 때 `$!` 로 적어 두고, 모르면 `pgrep -fl <패턴>` 으로 목록만 보고 자기 것인지 확인한다."

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput?: () => string): number {
  const command = hookCommand(readInput?.())
  const found = command === null ? null : killerIn(command)
  if (found === null) return 0
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reasonOf(found) }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  return 0
}

if (directRun(import.meta)) main()
