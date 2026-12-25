// PreToolUse(Bash) hook: worker 나 Run 의 메인 코디네이터 터미널에서 `${(f)x}` 처럼 괄호 플래그가 든 zsh 매개변수 확장을 쓰면 거부하고 바꿔 쓰는 법을 안내한다.
//
// Claude Code 의 안전 검사는 이 확장을 해석하지 못해 권한 화면을 띄운다. worker 앞에는 답할 사람이 없어 일이 멈춘다(2026-12-25 하루 세 번).
// 메인의 하위 에이전트가 써도 권한 화면은 메인 터미널에 떠서, 메인에 가는 메시지가 모두 기다린다(2026-12-25). 하위 에이전트의 Bash 도 이 훅을 같은 터미널 변수로 거친다.
// orch 를 쓰지 않는 세션은 사람이 권한 화면에서 답할 수 있어 막지 않는다.
//
// 판정:
//     셸이 펼치는 자리의 `${(플래그)` 만 본다(shell-text.ts 의 liveExpansions). 큰따옴표, `$( )`, 구분자를 인용하지 않은 heredoc 본문 안도 본다.
//     작은따옴표 안의 글, 주석, 구분자를 인용한 heredoc 본문은 보지 않는다.
//     걸리는 확장이 있을 때만 이 터미널이 worker 나 메인인지 본다. 보는 순서와 시간 제한은 lib/unattended.ts 가 소유한다. 확인하지 못하면 통과시킨다.
//
// 판정하지 못하는 것: 산술식 `$(( ))` 안의 확장, Orca 터미널이 아닌 클라우드 세션의 worker.
//     큰따옴표 안 `${ }` 에 겹친 따옴표, `"$( )"` 안의 `case`, 끝 표지가 없고 구분자를 인용한 heredoc 의 뒤. 200자가 넘는 플래그.
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.
// 진입점 bash-gate.ts 가 이 파일을 node 로 띄운다. 판정 범위를 넓히면 lib/bash-rules.ts 의 사전 확인도 함께 넓힌다.

import { limitStateWait } from "../scripts/lib/state-layout.ts"
import { isUnattended } from "./lib/unattended.ts"
import { directRun, hookInvocation, liveExpansions } from "./shell-text.ts"

// 상한이 없으면 닫히지 않은 `${(` 가 많을 때 시간이 길이의 제곱으로 는다
const FLAGGED = /^\$\{\([^)\n]{1,200}\)/

const reasonOf = (found: string) =>
  `orch: \`${found}…}\` 같은 zsh 괄호 플래그 확장은 Claude Code 가 해석하지 못해 권한 화면을 띄운다. worker 와 메인 코디네이터는 누가 답할 때까지 멈추고, 하위 에이전트가 써도 같다. ` +
  "`git ls-files | while IFS= read -r f; do ...; done` 처럼 한 줄씩 읽거나, 파일마다 명령을 따로 부른다."

function flaggedExpansion(command: string): string | null {
  for (const text of liveExpansions(command)) {
    const found = FLAGGED.exec(text)
    if (found) return found[0]
  }
  return null
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput?: () => string): Promise<number> {
  const call = hookInvocation(readInput?.())
  const found = call === null ? null : flaggedExpansion(call.command)
  if (call === null || found === null || !(await isUnattended(call.cwd))) return 0
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reasonOf(found) }
  await new Promise<void>((resolve) => process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n", () => resolve()))
  return 0
}

if (directRun(import.meta)) {
  limitStateWait()
  await main()
  // 시간을 넘긴 orca 조회가 훅을 붙잡지 않게 바로 끝낸다
  process.exit(0)
}
