// store/records/launch-history.jsonl 의 형식. 읽고 쓰는 곳은 lib/launch/launch-history.ts 다.
import type { Launch } from "./launched-workers.schema.ts"

export const STORED = {
  path: "store/records/launch-history.jsonl",
  summary: "worker 를 띄울 때마다 한 줄씩 덧붙여 모델을 고른 근거와 실측 기록이 읽는다.",
  cleanup: "지우지 않는다. 정리가 지우는 띄운 기록(`launched-workers/`)과 별개다.",
}

// 보존 문서의 경로와 내용 해시
export type DocumentVersion = { path: string; sha256: string }
// 커밋 SHA 와 경로로 찾거나 내용 해시로 확인하는 문서
export type HistoricalDocument = { path: string; commit: string } | DocumentVersion
// 최초 배정이 없는 옛 이력에서 맡기기 전 크기를 복원할 근거(lib/launch/work-assignment.ts 의 restoreFirstInput).
// 같은 규칙으로 센 초기 집계(counts)이거나 최초 dispatch 에 연결된 문서의 버전(documents)이다
export type FirstInputEvidence = { dispatch: string; version: number; plan_linked: boolean } & (
  | { source: "counts"; owned_rule: "declared-files"; todo_count: number; owned_file_count: number; planned_file_count: number | null }
  | { source: "documents"; spec: HistoricalDocument; plan: HistoricalDocument[] }
)

// 띄운 기록(lib/launch/launched.ts 의 Launch)에 아래 칸을 더한 것이다. Launch 의 칸 가운데 이 이력에서 읽는 것은 이렇다.
//   work_id    최초 배정(store/workers/work-assignments.json)을 찾는 열쇠. 재시도와 이어 맡기기도 같은 값을 남긴다
//   effective  실제 실행 조합. requested 는 지시서와 대조한 요청 조합, candidateOverride 는 적용된 한도와 훅 대체로 from 이 출발 조합이다.
//              selection_changes 는 실행 조합이 바뀐 이유 목록이다. model_unverified 는 배정 기록은 있지만 실제 모델을 확인하지 못한 실행의
//              표시이고, 모델별 실측과 비용 계산에 요청 모델이 들어가는 것을 막는다
// `orch worker resume` 이 이어 띄운 dispatch 는 이 이력에 없다
export type LaunchHistory = Launch & {
  // 이력을 적은 시각(ISO 8601)
  at: string
  // 지시서의 `# ` 제목. 없거나 모르면 null
  title: string | null
  // 모델 선택 표의 행 id
  row: string | null
  // 다시 띄웠거나 이어 맡긴 앞 dispatch
  retry_of: string | null
  // 이어 맡기기(lib/worker/continue-worker.ts)로 생긴 후속 dispatch 의 까닭. returned 는 머지 전 완료 보고를 되돌린 것, stopped 는 멈춘 worker 이어 보내기다
  origin?: "returned" | "stopped" | null
  first_input?: FirstInputEvidence
  // 띄울 때 지시서의 할 일 수와 가리키는 파일 수(lib/launch/launch-history.ts 의 specCounts). 머지 뒤 지시서가 지워져 나중에 셀 수 없다.
  // 할 일 절이 없으면 spec_todos 가 null 이다. 옛 이력에는 없다
  spec_todos?: number | null
  spec_files?: number | null
  // 후보를 고른 이유(지시서의 worker.reason). 줄 형식의 옛 지시서는 null 이다. 옛 이력에는 없다
  reason?: string | null
  // 띄울 때 하루 스냅샷에서 읽은 그 행의 첫 공동 1등. 남은 한도는 보지 않는다. 모델을 고정했거나 순위가 없으면 null 이다. 옛 이력에는 없다
  recommended?: { agent: string | null; model: string | null; effort: string | null } | null
  // 띄우기 실행이 판정 줄 없이 끝났는데 대기열 루프가 살아 있는 dispatch 를 찾아 남긴 기록의 종료 정보(loop/steps/launch-queue.ts)
  interrupted?: { code: number; signal: string | null; timed_out: boolean }
}

// 줄 하나를 읽는다. 깨졌거나 dispatch, worktree 가 비지 않은 문자열이 아니거나 at 이 시각이 아니면 null 이다. 나머지 칸은 확인하지 않는다.
// 읽는 쪽은 null 인 줄을 LAUNCH-HISTORY-SKIP 으로 알리고 건너뛴다
export function parseLaunchHistory(line: string): LaunchHistory | null {
  try {
    const row = JSON.parse(line)
    if (!row || typeof row.dispatch !== "string" || !row.dispatch || typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at)) || typeof row.worktree !== "string" || !row.worktree)
      return null
    return row as LaunchHistory
  } catch {
    return null
  }
}
