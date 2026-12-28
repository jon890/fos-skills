// store/workers/work-assignments.json 의 형식. 읽고 쓰는 곳은 lib/launch/work-assignment.ts 다.
import type { Worker } from "../../core/routing-candidates.ts"
import type { PolicyCandidate } from "../usage/routing-policy.schema.ts"
import type { DocumentVersion, LaunchHistory } from "./launch-history.schema.ts"

export const STORED = {
  path: "store/workers/work-assignments.json",
  summary: "저장소 안의 작업마다 최초 배정과 당시 크기, 그 작업을 맡은 Orca Task 와 dispatch 를 배열로 보존한다.",
  cleanup: "명령이 지우지 않는다.",
}

// input_size 를 잰 규칙의 버전
export const INPUT_SIZE_VERSION = 1

export type SizeBucket = "small" | "medium" | "large"

// 처음 띄울 때 지시서와 계획에서 센 작업 크기. 수를 확인할 수 없는 항목은 null 이고, 0 은 빈 목록을 확인한 값이다
export type InputSize = {
  version: typeof INPUT_SIZE_VERSION
  // 지시서의 할 일 절의 목록 수
  todo_count: number | null
  // 지시서가 담당으로 적은 파일 수
  owned_file_count: number | null
  // 연결한 계획이 바꾼다고 적은 파일 수
  planned_file_count: number | null
  // 위 수로 정한 등급. 계획이 없으면 앞의 두 수로 정한다. 파일 수를 확인하지 못했으면 할 일 수만으로 정하고,
  // 할 일 수를 모르거나 0 이거나 reason 이 first_dispatch_unverified, plan_ambiguous 면 null 이다(core/routing-candidates.ts 의 sizedByTodos)
  bucket: SizeBucket | null
  // 등급을 할 일 수만으로 정했으면 todos. 파일 수까지 센 등급에는 없다
  bucket_basis?: "todos"
  // 근거로 읽은 문서. spec 은 지시서, plan 은 확인한 계획 파일들의 경로와 내용 해시다.
  // plan_linked 는 지시서가 계획을 가리키는지이며 계획이 없으면 false 다. initial_dispatch 는 문서 대신 띄울 때 센 수로 복원한 dispatch 다
  sources: { spec?: DocumentVersion; plan?: DocumentVersion[]; plan_linked?: boolean; initial_dispatch?: string }
  // 근거가 빠진 까닭. 파일 수까지 세어 등급을 정했으면 없고, 할 일 수만으로 정했으면 파일 수를 못 센 까닭이 남는다. 기록이 없거나 시작을 확인하지 못했으면 당시 크기를 확정하지 않고 first_dispatch_unverified 를 적는다
  reason?: string
}

// 기본 조합을 쓴 까닭
export type DefaultReason = "explicit_selection" | "remote_account" | "policy_unavailable" | "default_not_allowed" | "input_unverified"
// 비율로 고른 까닭
type DrawReason = "explore" | "ranked" | "unranked_default"
// 작업에 적용한 후보 하나와 그 비율
type Share = PolicyCandidate & { ratio: number }

// default 는 기본 조합, selected 는 최초 선택이다. 실제 실행 조합은 띄우기 기록의 effective 에 있다(launched-workers.schema.ts)
type AllocationBase = { default: Worker; selected: Worker }

// policy_version 은 배정에 쓴 스냅샷 행의 버전이다
export type RoutingAllocation =
  // 옛 기록. 숫자 policy_version 과 approval_version 을 그대로 읽는다
  | (AllocationBase & { kind: "default" | "challenger"; policy_version: number; approval_version: string; reason: string })
  // 기존 모델 선택을 썼다. 스냅샷 행의 버전이 없으면 policy_version 은 null 이다
  | (AllocationBase & { kind: "default"; policy_version: string | null; reason: DefaultReason })
  // 후보별 비율 shares 로 골랐다. 제약을 적용해 비율을 다시 계산했으면 reason 은 filtered 이고 계산 근거를 basis 에 둔다
  | (AllocationBase & { kind: "weighted"; policy_version: string; shares: Share[] } & ({ reason: DrawReason } | { reason: "filtered"; basis: DrawReason }))

// 작업 하나. branch, spec, board 가 같은 요청이 같은 작업이다
export type WorkAssignment = {
  // 작업의 UUID. 재시도와 이어 맡기기는 launch-history.jsonl 에 같은 값을 남긴다
  work_id: string
  // 처음 시작을 요청한 시각(ISO 8601 UTC, 아래 시각도 같다)
  first_requested_at: string
  // 시작을 확인했을 때만 있다. 확인하지 못했으면 비워 둔다
  first_started_at?: string
  first_dispatch?: string
  // 모델 선택 표의 행. 지시서에 없으면 null
  task_row: string | null
  branch: string
  // 저장소 기준으로 정규화한 지시서 경로
  spec: string
  // 보드 항목과 단계 또는 PR 행. 항목이 없으면 null
  board: { item: string; step: number | null; pr_row: number | null } | null
  input_size: InputSize
  // 처음 시작을 요청하기 전에 저장한 배정. 시작이 거절되거나 설정이 바뀌어도 보존한다. 더 오래된 기록에는 없을 수 있다
  allocation?: RoutingAllocation
  // 이 작업을 맡은 Orca Task 와 dispatch 의 id
  tasks: string[]
  dispatches: string[]
  // 시작하지 못하고 끝난 dispatch. dispatches 에도 있다. 나중에 돌고 있는 것을 찾으면 뺀다
  failed_dispatches?: string[]
  // 시작이나 실패의 결과를 마지막으로 적은 시각. 오래된 pending 을 결과 없이 풀 때는 적지 않는다
  last_settled_at?: string
  pending?: PendingStart
}

// 시작 소유권. 띄우기 직전에 배정과 함께 work-assignments.lock 안에서 확보하고 파일을 원자적으로 교체한다. Orca 를 부르는 동안에는 잠금을 푼다.
// 시작 여부가 불명확하면 남겨 동시 시작을 막는다. 대기열 복구가 같은 워크트리에서 새 실행을 확인하면 시작 기록을 이어 쓴다.
// 시작을 확인했거나, Orca 가 Task 생성 전에 시작을 거절했거나, 실행이 실패 또는 취소로 끝나거나 끊긴 것이 확인되면 지운다. 배정만 버려진 실행은 에이전트가 돌 수 있어 화면까지 확인하고, 화면을 알아보지 못하면 에이전트가 없는 셸일 때만 끝난 것으로 본다.
// 1시간이 지났고 owner 가 살아 있지 않고 그 시작의 dispatch 도 없다고 확인되면 같은 작업의 다음 띄우기가 푼다. receipt 가 있으면 그 dispatch 를 조회해 없거나 끝났거나 끊겼을 때만 푼다
export type PendingStart = {
  // 이 표시를 알아보는 UUID. 푸는 순간 같은 표시인지 본다
  token: string
  // 띄울 워크트리의 실경로
  worktree: string
  // 적은 시각
  at: string
  // 표시를 적기 전에 그 워크트리에 있던 dispatch. 새로 뜬 dispatch 를 가려낸다
  prior_dispatches: string[]
  // 이어 쓰는 Orca Task. 새 작업이면 null
  task: string | null
  // 첫 화면에서 기다리거나 시작 확인이 늦을 때 남기는 Orca 실행 영수증. 띄우기 이력의 한 줄과 형식이 같다.
  // 상주 루프는 대기열이 비어 있어도 이 Task 와 dispatch 가 실제로 일을 시작했는지 확인해 기록을 보강한다
  receipt?: LaunchHistory
  // receipt 의 실행을 확인하던 Orca 조회가 시간을 넘긴 시각. 다음 틱은 이 표시를 다른 표시 뒤에 확인하고, 시간 안에 확인하면 지운다
  lookup_timed_out_at?: string
  // 이 표시를 적은 띄우기 프로세스. identity 는 프로세스를 구분하는 값이고 읽지 못했으면 null 이다. 옛 표시에는 없다
  owner?: { pid: number; identity: string | null }
  // 원격에서 시작해 이 컴퓨터의 Orca 로는 확인하지 못하는 시작이다. 옛 표시에는 없다
  remote?: true
}

// 배열이 아니거나, work_id 가 문자열이 아니거나 tasks, dispatches 가 배열이 아닌 항목이 있으면 던진다. 빈 기록으로 보고 덮으면 최초 배정을 잃는다. 나머지 칸은 확인하지 않는다
export function parseWorkAssignments(value: unknown): WorkAssignment[] {
  if (!Array.isArray(value) || value.some((row) => !row || typeof row.work_id !== "string" || !Array.isArray(row.tasks) || !Array.isArray(row.dispatches))) throw new Error("최초 배정 기록 형식 오류")
  return value
}
