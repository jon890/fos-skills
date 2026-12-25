// PreToolUse(Bash) hook: 보드 창 전용 스크립트 `approvals.ts press` 를 Bash 도구로 부르는 호출을 거부한다.
//
// 승인 기록은 사람이 보드 창에서 누른 버튼만 쓴다(docs/features/board/board-approval/spec.md REQ4).
// 이 hook 이 없으면 코디네이터가 한 줄로 스스로 승인할 수 있다. 창의 $.process.run 은 Bash 도구를 거치지 않아 막히지 않는다.
//
// 판정: 명령 조각(`;`, `&&`, `|` 로 나눈 한 줄) 안에 인터프리터(node, tsx, bun, deno) 뒤로 `approvals.ts` 가 있고, 그 뒤에 동작 낱말 `press` 가 있으면 거부한다.
//     옵션이 사이에 끼어도(`approvals.ts --repo x press`), 경로를 따옴표로 감싸도(`node "$ROOT/bin/approvals.ts" press`),
//     `press` 만 따옴표로 감싸도(`'press'`, `"press"`) 잡는다. 다른 글 속의 따옴표 안 press(`--note="press it"`)는 동작이 아니라 건너뛰고 뒤를 계속 본다.
//     따옴표 안, heredoc 본문, 주석에 든 같은 글은 통과한다. `grep press lib/board/approvals.ts`(인터프리터 없음), 커밋 메시지의 같은 글, `approvals.ts where` 도 통과한다.
// 막지 못하는 것: 스크립트 파일 안에서 부르는 것, 다른 이름의 사본, 변수로 조립한 호출. 설계의 「막지 못함」 이다.
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.

import { directRun, hookCommand, mask, pieces, stripHeredocs } from "./shell-text.ts"

const RUNTIME = /\b(?:node|tsx|bun|deno)\b/
const SCRIPT = "approvals.ts"
// press 낱말 하나. 따옴표 하나로 감싼 것도 낱말이다(`'press'`). 앞뒤 따옴표는 같아야 한다
const VERB = /(?<![\w.-])(["']?)(press)\1(?![\w-])/g

const REASON =
  "orch: 보드 창 전용 스크립트 `approvals.ts press` 를 Bash 도구로 부르지 않는다. " +
  "승인과 고쳐 달라 기록은 사람이 보드 창에서 누른 버튼만 쓴다. " +
  "승인이 필요하면 `orch board approval add` 로 올리고 사용자가 보드에서 누르게 한다."

function callsPress(command: string): boolean {
  const text = stripHeredocs(command)
  const masked = mask(text)
  for (const { start, end } of pieces(masked)) {
    const piece = text.slice(start, end)
    // 둘을 정규식 하나로 찾으면 스크립트가 없을 때 실행 파일 이름마다 조각 끝까지 다시 읽는다
    const runtime = RUNTIME.exec(piece)
    const script = runtime ? piece.indexOf(SCRIPT, runtime.index + runtime[0].length) : -1
    if (script < 0) continue
    const from = script + SCRIPT.length
    for (const m of piece.slice(from).matchAll(VERB)) {
      const at = start + from + m.index + m[1].length
      // 따옴표 없는 press 는 가린 글에서도 press 다. 따옴표 하나로만 감싼 press 는 가린 글에서 따옴표 안쪽이 지워져 있다
      if (masked.slice(at, at + 5) === "press" || (m[1] !== "" && /^_{5}$/.test(masked.slice(at, at + 5)) && masked[at - 1] === m[1] && masked[at + 5] === m[1])) return true
    }
  }
  return false
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput?: () => string): number {
  const command = hookCommand(readInput?.())
  if (command !== null && callsPress(command)) {
    const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: REASON }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  }
  return 0
}

if (directRun(import.meta)) main()
