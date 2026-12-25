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

import { closedChain, commandAt, layers, Lexer, programName, Scripts, type Word } from "./block-unqueued-heavy.ts"
import { directRun, hookCommand } from "./shell-text.ts"

const KILLERS = new Set(["pkill", "killall"])

// 한 명령을 읽는 동안 `sh -c` 의 글과 그 답을 기억한다
type Known = { scripts: Scripts; answers: Map<Lexer, string | null> }

// 낱말로 나눈 명령 하나가 부르는 pkill, killall. 없으면 null 이다
function killerOf(words: Word[], known: Known): string | null {
  let { at } = commandAt(words)
  const pastOptions = () => {
    at++
    while (words[at]?.text.startsWith("-")) at++
  }
  // `function 이름 { 명령` 은 본문의 첫 명령까지 한 묶음이다
  for (; words[at]?.text === "function" || words[at]?.text === "setsid"; at = commandAt(words, at).at) {
    if (words[at].text === "function") at += 2
    else pastOptions()
  }
  if (words[at]?.text === "trap") {
    pastOptions()
    return at < words.length ? killerIn(known.scripts.read(words[at]), known) : null
  }
  const { starts, script } = layers(words, at)
  return starts.map((start) => programName(words[start].text)).find((name) => KILLERS.has(name)) ?? (script === null ? null : killerIn(known.scripts.read(script), known))
}

// `case` 의 패턴 `pkill)`, `pkill | killall)` 은 실행되지 않는다. 괄호 밖(scope 0)에서 짝 없이 닫는 괄호는 이 자리뿐이다
const CASE_PATTERN = /[\w./-]+[ \t]*(?:\|[ \t]*[\w./-]+[ \t]*)*/y

// 실행되는 명령 가운데 처음 나온 pkill, killall. 없거나 셸도 돌리지 못할 글이면 null 이다.
// 바깥에서 이미 읽은 명령 치환(inner)은 words 가 비어 지나간다. 거기에 있었으면 바깥에서 먼저 나왔다
function killerIn(lexer: Lexer | null, known: Known = { scripts: new Scripts(), answers: new Map() }): string | null {
  if (!lexer) return null
  let answer = known.answers.get(lexer)
  if (answer === undefined) {
    answer = firstKiller(lexer, known)
    known.answers.set(lexer, answer)
  }
  return answer
}

function firstKiller(lexer: Lexer, known: Known): string | null {
  const closed = closedChain(lexer.src, CASE_PATTERN)
  for (const { words, scope } of lexer.commands) {
    const pattern = scope === 0 && words.length === 1 && closed(words[0].start)
    const found = pattern ? null : killerOf(words, known)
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
  const found = command === null ? null : killerIn(Lexer.read(command))
  if (found === null) return 0
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reasonOf(found) }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  return 0
}

if (directRun(import.meta)) main()
