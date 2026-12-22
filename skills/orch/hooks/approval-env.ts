// SessionStart hook: content-preview 의 외부 승인 확인이 보드 승인 카드로 오도록 AI_SDT_APPROVAL_CMD 를 orch 감싸기로 정한다.
//
// Claude Code 는 SessionStart hook 이 CLAUDE_ENV_FILE 에 적은 export 줄을 이후 Bash 명령마다 먼저 읽는다.
// 세션을 시작할 때는 Run 에 아직 묶이지 않았을 수 있어 모든 세션에 적는다. Run 에 묶이지 않은 터미널과 worker 터미널은
// 감싸기(scripts/lib/approval-cmd/approval)의 add 가 0 이 아닌 코드로 끝나, 스킬이 채팅 확인으로 돌아간다.
// 사용자가 다른 승인 도구로 정한 값은 그대로 둔다. 비었거나 어느 버전의 orch 감싸기를 가리킬 때만 지금 버전으로 바꾼다.
// 플러그인을 다시 읽어 이 훅이 돌지 않아도, 캐시의 감싸기는 실행할 때 현재 설치 기록을 확인한다.
// 이 hook 은 무엇이 실패해도 세션 시작을 막지 않는다.

import { appendFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const APPROVAL_CMD = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "lib", "approval-cmd", "approval")
// 플러그인 버전마다 설치 경로가 달라 이 꼴로 옛 버전의 감싸기를 알아본다
export const APPROVAL_CMD_SUFFIX = "/skills/orch/scripts/lib/approval-cmd/approval"

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

export function approvalEnvLines(file = APPROVAL_CMD): string {
  return `case "\${AI_SDT_APPROVAL_CMD:-}" in ''|*${APPROVAL_CMD_SUFFIX}) export AI_SDT_APPROVAL_CMD=${quote(file)} ;; esac\n`
}

// 세션 환경 파일(CLAUDE_ENV_FILE)에 export 줄을 적는다. 파일이 없거나 적지 못해도 예외를 내지 않는다
export function writeApprovalEnv(target = process.env.CLAUDE_ENV_FILE): void {
  try {
    if (target) appendFileSync(target, approvalEnvLines())
  } catch {
    // 적지 못하면 content-preview 가 채팅으로 확인받는다
  }
}

if (import.meta.main) writeApprovalEnv()
