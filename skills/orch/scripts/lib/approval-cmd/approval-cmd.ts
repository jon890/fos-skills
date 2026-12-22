// 외부 승인 도구 계약(content-preview 의 references/external-approval.md)의 add, check, cancel 을 orch 보드 승인 카드 명령으로 넘긴다.
// 실행 파일은 같은 폴더의 `approval` 이다. SessionStart 훅(hooks/approval-env.ts)이 AI_SDT_APPROVAL_CMD 를 그 파일로 정한다.
//
//     approval add <ID> --kind <spec|post> --title <제목> --preview <파일> [--then <글>]  → orch board approval add ...
//     approval check <ID> --version <판>                                                 → orch board approval check ...
//     approval cancel <ID> --reason chat                                                 → orch board approval cancel ...
//
// 인자는 그대로 넘긴다. Run 은 orch 실행기가 이 터미널의 run-current 로 채운다.
// PATH 의 orch 대신 같은 번들의 skills/orch/bin/orch.ts 를 부른다. 번들 고르기는 그 진입점이 PATH 의 orch 와 같은 규칙으로 한다.
// 계약은 결과를 이 세션에 전할 길이 없으면 add 를 0 이 아닌 코드로 끝내라고 한다. 그러면 스킬이 채팅 확인으로 돌아간다.
//     Orca 터미널이 아니면(ORCA_TERMINAL_HANDLE 없음) 여기서 1 로 끝낸다. 신호가 Run 의 다른 세션으로 갈 수 있다.
//     Run 에 묶이지 않은 터미널과 worker 터미널은 orch board approval add 가 1 로 거절한다.
// check 와 cancel 은 조건 없이 넘긴다. check 의 APPROVAL-OK, APPROVAL-REJECT 줄이 계약의 결과 신호와 같다.
//
// 종료 코드: orch 의 종료 코드를 그대로 낸다. 1 은 Orca 터미널이 아닌 add, 2 는 사용법 오류, 126 은 orch 를 띄우지 못했을 때다.

import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const ORCH_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "bin", "orch.ts")
const VERBS = ["add", "check", "cancel"]
const USAGE = "사용법: approval add <ID> --kind <spec|post> --title <제목> --preview <파일> [--then <글>] | check <ID> --version <판> | cancel <ID> --reason chat"

export function orchArgs(argv: string[], env: NodeJS.ProcessEnv): { args: string[] } | { code: number; message: string } {
  const [verb, id] = argv
  if (!verb || !VERBS.includes(verb) || !id || id.startsWith("-")) return { code: 2, message: USAGE }
  if (verb === "add" && !env.ORCA_TERMINAL_HANDLE) return { code: 1, message: "Orca 터미널이 아니라 보드 승인 결과를 이 세션에 보낼 수 없다. 채팅으로 확인받는다" }
  return { args: ["board", "approval", ...argv] }
}

// orch 를 args 로 부르고 그 종료 코드를 낸다. 테스트는 진입점의 main 을 같은 프로세스에서 부르는 것으로 바꾼다
export type OrchStart = (args: string[], env: NodeJS.ProcessEnv) => number | Promise<number>

// 같은 번들의 진입점을 자식 프로세스로 띄우고 출력은 그대로 물려준다. 띄우지 못하면 126 이다
function spawnOrch(args: string[], env: NodeJS.ProcessEnv): number {
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", ORCH_ENTRY, ...args], { stdio: "inherit", env })
  if (result.error) {
    process.stderr.write(`orch 를 띄우지 못했다: ${result.error.message}\n`)
    return 126
  }
  return result.status ?? 1
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env, start: OrchStart = spawnOrch): Promise<number> {
  const planned = orchArgs(argv, env)
  if ("code" in planned) {
    process.stderr.write(planned.message + "\n")
    return planned.code
  }
  return start(planned.args, env)
}
