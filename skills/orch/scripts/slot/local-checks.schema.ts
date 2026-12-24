// store/records/local-checks.jsonl 의 형식. 쓰는 곳은 slot/heavy-slot.ts 의 recordLocalCheck, 읽는 곳은 lib/usage/dashboard-data.ts 다.
export const STORED = {
  path: "store/records/local-checks.jsonl",
  summary: "무거운 검사 대기열(`orch slot heavy`)이 이 머신에서 돌린 실행을 한 줄씩 덧붙인다.",
  cleanup: "지우지 않는다(model-measurement 스펙 DECISION7).",
}

// 원격 실행과 대기열 안에서 다시 부른 실행(`HEAVY_SLOT_HELD`)은 남기지 않아 두 번 세지 않는다. orch 를 쓰지 않아 상태 폴더가 없는 저장소에도 남기지 않는다.
// 로컬 대시보드의 토큰 절약 진단이 branch 로 작업에 맞춰 읽는다
export type LocalCheck = {
  // 끝난 시각(ISO 8601 UTC)
  at: string
  worktree: string
  // 돌린 워크트리의 브랜치. detached 면 null
  branch: string | null
  // 명령이 돈 시간과 대기열에서 기다린 시간(초)
  ran_sec: number
  waited_sec: number
  // 명령의 종료 코드
  code: number
  // 선 줄(slot-entry.schema.ts 의 Lane). 이 머신의 공용 대기열에서만 남는다
  lane?: "short" | "long"
}

// 빈 줄과 JSON 이 깨진 줄은 알리지 않고 건너뛴다. JSON 인 줄의 모양은 확인하지 않는다
export function parseLocalChecks(text: string): LocalCheck[] {
  return text.split("\n").flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line) as LocalCheck] : []
    } catch {
      return []
    }
  })
}
