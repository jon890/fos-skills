// PreToolUse(Bash) hook: `worker-start --task` 직접 호출을 거부하고, `worker-start --spec` 값이 `spec-line` 이 만드는 한 줄 꼴이 아니면 거부한다.
//
// `--spec` 에 지시 본문을 직접 넣으면 길이 제한과 따옴표에서 잘리고, 지시서의 `허락:` 줄이 빠져
// Codex worker 가 push 와 PR 생성을 사용자의 허락으로 보지 않고 멈춘다.
// `spec-line` 은 `지시서 <경로> 를 끝까지 읽고 수행한다. <허락 문구> 못 읽으면 escalation 으로 알린다.` 를 낸다.
//
// 판정:
//     같은 명령 조각의 --task 는 거부한다. 재시도도 launch-worker 의 선택 검사와 이력을 거친다.
//     resume-worker 내부의 worker-start 는 Bash 도구 호출이 아니므로 그대로 실행한다.
//     명령에 `orchestration worker-start` 가 있고 `--spec` 값이 따옴표로 감싼 글자 그대로면,
//     그 값이 `지시서 /<경로>.md 를 끝까지 읽고 수행한다.` 로 시작하고 `못 읽으면 escalation 으로 알린다.` 로 끝나야 한다.
//
// 오탐을 피하는 기준:
//     - 따옴표 안, heredoc 본문, 주석에 든 `worker-start --spec` 문구는 명령이 아니라 보지 않는다(커밋 메시지, 문서 쓰기)
//     - `--spec` 은 `worker-start` 와 같은 명령 조각(`;`, `&&`, `|`, 줄바꿈으로 나눈 단위)에 있는 것만 본다
//     - 값에 `$` 가 들면(`"$LINE"`, `"$(node ... .../spec-line.ts ...)"`) 실행해야 알 수 있어 통과한다
//     - `launch-worker` 와 `send-to-worker` 는 스크립트 안에서 worker-start 를 부르므로 이 hook 을 거치지 않는다
//     - `worker-start` 가 아닌 명령의 `--spec` 은 보지 않는다
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny 결정을 stdout 으로 낸다. 읽지 못한 입력은 통과시킨다.
// 진입점 bash-gate.ts 가 이 파일을 node 로 띄운다. 판정 범위를 넓히면 lib/bash-rules.ts 의 사전 확인도 함께 넓힌다.

import { commandWords, directRun, hookCommand, mask, pieces, stripHeredocs } from "./shell-text.ts"

const WORKER_START = /\borchestration\s+worker-start\b/
const SPEC_FLAG = /--spec(?:\s+|=)/g
// sticky: 원문의 --spec 바로 뒤에서만 맞춘다
const SPEC_VALUE = /'([^']*)'|"((?:\\[^\n]|[^"\\])*)"|([^\s'"]+)/y
const SPEC_READ = ".md 를 끝까지 읽고 수행한다."
const SPEC_END = "못 읽으면 escalation 으로 알린다."

const REASON =
  "orch: `worker-start --spec` 에는 `spec-line` 이 만든 한 줄만 준다. " +
  "본문을 직접 넣으면 잘리거나 `허락:` 줄이 빠진다. " +
  '`orch worker launch` 로 띄우거나, `--spec "$(orch spec line "$SPEC" --require-permission)"` 로 넘긴다.'

// `지시서 /<경로>.md 를 끝까지 읽고 수행한다. ... 못 읽으면 escalation 으로 알린다.` 인가.
// 정규식 하나로 맞추면 가운데 글이 되풀이될 때마다 끝까지 다시 읽는다
function isSpecLine(value: string): boolean {
  if (!/^지시서 \/\S/.test(value) || !value.endsWith(SPEC_END)) return false
  const read = value.indexOf(SPEC_READ, "지시서 /".length + 1)
  return read >= 0 && read + SPEC_READ.length <= value.length - SPEC_END.length
}

type SpecValue = { single?: string; double?: string; bare?: string }

// worker-start 조각의 --spec 값. 가린 글에서 자리를 찾고 원문에서 값을 읽는다.
function specValues(command: string): SpecValue[] {
  const text = stripHeredocs(command)
  const masked = mask(text)
  const values: SpecValue[] = []
  for (const { start, end } of pieces(masked)) {
    const piece = masked.slice(start, end)
    if (!WORKER_START.test(piece)) continue
    for (const flag of piece.matchAll(SPEC_FLAG)) {
      SPEC_VALUE.lastIndex = start + flag.index + flag[0].length
      const m = SPEC_VALUE.exec(text)
      if (m) values.push({ single: m[1], double: m[2], bare: m[3] })
    }
  }
  return values
}

function rawRetry(command: string): boolean {
  const text = stripHeredocs(command)
  const masked = mask(text)
  return pieces(masked).some(({ start, end }) => {
    // 가린 글에서 주석은 공백이다. 조각 끝의 주석을 떼어 주석 속 --task 를 옵션으로 읽지 않는다
    const shape = masked.slice(start, end).trimEnd()
    if (!shape) return false
    const words = commandWords(text.slice(start, start + shape.length))
    const executable = words[0] ?? ""
    const orca = /(?:^|\/)orca(?:-dev|-ide)?$/.test(executable) || /^\$\{?ORCA(?:_CLI_COMMAND)?\}?$/.test(executable)
    if (!orca) return false
    let at = 1
    while (words[at]?.startsWith("-")) at++
    return words[at] === "orchestration" && words[at + 1] === "worker-start" && words.slice(at + 2).some((word) => word === "--task" || word.startsWith("--task="))
  })
}

function rawSpec(command: string): boolean {
  for (const { single, double, bare } of specValues(command)) {
    const value = single ?? double ?? bare ?? ""
    if (single === undefined && value.includes("$")) continue
    if (!isSpecLine(value.trim())) return true
  }
  return false
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export function main(readInput?: () => string): number {
  const command = hookCommand(readInput?.())
  if (command !== null && (rawSpec(command) || rawRetry(command))) {
    const decision = {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: rawRetry(command)
        ? "orch: 다시 띄우기는 선택 검사와 이력 기록을 거치는 `orch worker launch --spec FILE --repo DIR --task ID [--retry-of ID] -- ...` 를 쓴다. failed·blocked Task 만 --retry-of 를 주고 ready Task 는 생략한다."
        : REASON,
    }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n")
  }
  return 0
}

if (directRun(import.meta)) main()
