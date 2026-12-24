// PreToolUse(Bash) 훅. orch 저장소에서 `git worktree add` 와 `move` 가 Orca 자리 밖이면 거부한다.
//
// 자리는 <주 checkout>/worktrees/<저장소 이름>/<이름> 이다.
// 그 밖에 만들면 Orca 화면과 정리 도구가 워크트리를 놓치고, 끝난 뒤에도 남는다(2026-10-01).
// 플러그인은 Orca 를 쓰지 않는 저장소에서도 켜지므로, 주 checkout 이 orch 저장소일 때만 거부한다.
// orch 저장소 판별은 hooks/lib/worktree-path.ts 가 소유한다.
//
// 판정:
//     하위 명령은 add 와 move 만 본다. remove, list, prune 은 통과한다.
//     add 의 대상은 경로가 아닌 옵션(-b, -B, --reason)을 뺀 첫 위치 인자다. move 는 둘째 위치 인자다.
//     실행되는 명령이 git 일 때만 본다. sudo, env, command 와 그 옵션만 벗긴다.
//     echo 처럼 인자로만 git 이 있으면 통과한다. command -v 와 command -V 는 명령을 실행하지 않으므로 통과한다.
//     git 전역 옵션은 -C 의 다음 값만 작업 디렉터리로 쓰고, -c 의 다음 값은 건너뛴다.
//     그 밖 `-` 로 시작하는 토큰은 값까지 읽지 않고 하나만 건너뛴다. `--git-dir <값>` 의 값은 쓰이지 않는다.
//     명령은 따옴표 밖의 `;`, 줄바꿈, `&&`, `||`, `|` 에서만 나눈다. `&` 는 나누지 않는다.
//     `<<` 로 연 here-document 본문은 명령으로 나누지 않는다. 본문 다음 명령은 본다.
//     따옴표 밖과 큰따옴표 안의 `\` 와 바로 다음 줄바꿈은 지운 뒤 경로를 본다.
//     따옴표 밖에서 낱말 처음의 `#` 부터 그 줄 끝은 주석이라 명령으로 보지 않는다.
//     같은 명령에서 `D=경로; git worktree add $D/이름` 처럼 대입한 변수와 환경 변수, `for n in a b` 처럼 글자 그대로 적은 반복 값만 푼다. 반복 값은 하나라도 자리 밖이면 거부한다.
//     대입값 안의 못 푼 변수는 이유에 넣지 않고, 그 글자가 대상에 남으면 경로 비교로 본다.
//     대상에 못 푼 `$변수` 가 남고 그 세그먼트의 저장소가 orch 이면 거부하고 뒤 명령은 보지 않는다.
//     `cd` 뒤의 명령은 cd 가 끝난 디렉터리의 주 checkout 으로 orch 여부와 자리를 본다.
//     자리 폴더 자체와 그 아래는 통과한다. 끝 구분자로 `.../repo` 와 `.../repofoo` 를 구분한다.
//
// block-git-after-cd.ts 와 명령이 겹치지 않는다. 그 훅의 git 쓰기는 merge, commit, push, reset, rebase 뿐이라
// `cd X; git worktree add` 는 여기서만 거부한다. `cd X; git commit` 은 거기서만 거부한다.
//
// 입력은 stdin 의 hook JSON 이다. 거부할 때만 deny JSON 을 stdout 으로 낸다. 읽지 못한 입력, 다른 도구, 다른 이벤트는 통과한다.
// tool_name 과 hook_event_name 이 없으면 Bash, PreToolUse 로 본다. 키가 있고 값이 null 이면 통과한다.
// tool_name 은 Bash, exec_command, shell_command 만 본다. command 가 빈 문자열이면 cmd 를 본다.
// 진입점 bash-gate.ts 가 이 파일을 node 로 띄운다. 판정 범위를 넓히면 lib/bash-rules.ts 의 사전 확인도 함께 넓힌다.

import { readFileSync } from "node:fs"
import { judge } from "./lib/worktree-path.ts"
import { directRun } from "./shell-text.ts"

const SHELL_TOOLS = new Set(["Bash", "exec_command", "shell_command"])

type Shell = { command: string; cwd: string }

function shellCommand(text: string): Shell | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null
  const payload = data as Record<string, unknown>
  const event = Object.hasOwn(payload, "hook_event_name") ? payload.hook_event_name : "PreToolUse"
  if (event !== "PreToolUse") return null
  const tool = Object.hasOwn(payload, "tool_name") ? payload.tool_name : "Bash"
  if (typeof tool !== "string" || !SHELL_TOOLS.has(tool)) return null
  let toolInput = payload.tool_input
  if (typeof toolInput === "string") {
    try {
      toolInput = JSON.parse(toolInput) as unknown
    } catch {
      toolInput = { command: toolInput }
    }
  }
  if (typeof toolInput !== "object" || toolInput === null || Array.isArray(toolInput)) return null
  const input = toolInput as Record<string, unknown>
  const command = input.command || input.cmd || ""
  if (typeof command !== "string" || !command.includes("worktree")) return null
  let cwd = payload.cwd
  if (cwd == null || cwd === "") cwd = process.cwd()
  if (typeof cwd !== "string") return null
  return { command, cwd }
}

// 훅 입력을 읽어 막을 때만 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다.
export function main(readInput?: () => string): number {
  let text = ""
  try {
    text = readInput ? readInput() : readFileSync(0, "utf8")
  } catch {
    return 0
  }
  const shell = shellCommand(text)
  if (!shell) return 0
  const reason = judge(shell.command, shell.cwd)
  if (!reason) return 0
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: decision })}\n`)
  return 0
}

if (directRun(import.meta)) main()
