// 머신 폴더의 routing-policy.json 의 형식. 쓰는 곳은 lib/usage/routing-policy.ts, 읽는 곳은 lib/usage/routing-snapshot.ts 다.
// 측정이 이 머신에 등록된 저장소 전체에서 나오므로 git 에 두지 않고 머신 폴더에 둔다.
// 파일 옆 잠금(routing-policy.json.lock)을 잡은 뒤 다시 읽고, 임시 파일에 쓴 다음 rename 한다.
import { outOfCandidates } from "../../core/model-names.ts"
import type { CohortCandidate, RoutingCohorts } from "../../core/routing-candidates.ts"
import type { RankedCohort } from "../../core/routing-score.ts"

export const STORED = {
  path: "~/.cache/orch/routing-policy.json",
  summary: "모델 표의 행마다 하루 한 번 다시 계산한 후보 순위, 배정 비율, 기본 후보와 그 변경 이력을 적는다.",
  cleanup: "지우지 않는다. 지우면 다음에 성공한 재계산이 새 파일을 만든다.",
}

// effort 가 없으면 null 이다
export type PolicyCandidate = { agent: string; model: string; effort: string | null }

// 기본 후보를 바꾼 기록 하나. at 은 바꾼 시각(ms)이다
export type DefaultChange = { from: PolicyCandidate; to: PolicyCandidate; at: number; reason: string }

export type StoredCandidate = {
  agent: string
  model: string
  effort: string | null
  // 배정 비율. 그 행의 비율을 만들지 않았거나 허용 후보가 아니면 null 이다
  ratio: number | null
  // 순위. 순위를 매기지 못했으면 null 이다
  rank: number | null
  // 순위를 매기지 않은 이유. 기준을 통과했거나 순위 입력에 없던 허용 후보면 null 이다
  verdict: string | null
  // 기준을 넘지 못했거나 측정이 모자란 항목
  issues: RankedCohort["issues"]
  // 크기 비중을 적용한 PR 당 비용. 순위를 매기지 못했으면 null 이다
  weighted_cost: number | null
  // 크기 구간마다의 실측
  by_size: CohortCandidate["by_size"]
  // 그 밖의 칸은 전체와 작업 구간의 실측(core/routing-score.ts 의 RankedCohort)을 그대로 둔 것이다. 옛 스냅샷에는 없을 수 있다
} & Partial<Omit<RankedCohort, keyof PolicyCandidate | "rank" | "verdict" | "issues" | "weighted_cost" | "by_size">>

export type StoredRow = {
  // 모델 표 행 id
  id: string
  // 그 행을 계산한 시각(ms). 순위를 읽지 못한 행은 이전 시각을 유지한다. 계산한 적이 없으면 null 이다
  calculated_at: number | null
  // 그 행의 순위를 읽지 못한 이유. 계산에 성공하면 null 이다
  held_reason: string | null
  // 순위 입력의 크기 비중
  size_weights: RoutingCohorts["size_weights"] | null
  // 크기 비중을 정한 작업 수와 그 가운데 할 일 수만으로 등급을 정한 수. 옛 스냅샷에 없다
  size_works?: RoutingCohorts["size_works"]
  // 순위 입력의 기간
  period: RoutingCohorts["period"] | null
  candidates: StoredCandidate[] | null
  // 비율을 만들지 않으면 withheld 이고 후보의 ratio 는 null 이다
  distribution: "ready" | "withheld"
  // 현재 기본 후보
  default_candidate: PolicyCandidate | null
  // 직전에 바꾼 기본 후보. 한 번도 바꾸지 않았으면 null 이다
  previous_default: PolicyCandidate | null
  // 기본 후보를 바꾼 시각(ms)과 이유
  changed_at: number | null
  change_reason: string | null
  // 기본 후보를 바꿀 때만 뒤에 더한다
  history: DefaultChange[] | null
  // 행 id, calculated_at, 후보 키와 비율과 순위, 기본 후보를 SHA-256 한 hex. 유지한 행은 이전 해시다
  policy_version: string | null
  // 모델이 섞여 비교에서 뺀 PR 수. 옛 스냅샷에 없다
  excluded_mixed?: number
}

export type Snapshot = {
  // 성공한 재계산 시각(ms). 목록이나 단가, 모델 표, 순위 스냅샷을 읽지 못하면 파일을 쓰지 않아 시각이 그대로다
  recalculated_at: number
  // 목록을 읽은 Codex 계정 id. 시스템 기본은 null 이다
  account_id: string | null
  // 허용 후보
  catalog: PolicyCandidate[]
  // 모델 표 행마다 하나다
  rows: StoredRow[]
}

export function isPolicyCandidate(value: unknown): value is PolicyCandidate {
  if (!value || typeof value !== "object") return false
  const row = value as PolicyCandidate
  return typeof row.agent === "string" && typeof row.model === "string" && (row.effort === null || typeof row.effort === "string")
}

// 후보에서 뺀 모델은 하루가 지나 다시 계산하기 전의 스냅샷에서도 기본 후보가 되지 않는다. 추첨과 공동 1위는 쓰는 쪽이 거른다
function withoutRetired(row: StoredRow): StoredRow {
  return isPolicyCandidate(row.default_candidate) && outOfCandidates(row.default_candidate) ? { ...row, default_candidate: null } : row
}

// 시각, catalog, rows 가운데 하나라도 꼴이 다르면 null 이다. 행 안의 값은 확인하지 않는다
export function parseSnapshot(value: unknown): Snapshot | null {
  const body = value as Snapshot | null
  if (!body || !Number.isFinite(body.recalculated_at) || !Array.isArray(body.catalog) || !Array.isArray(body.rows)) return null
  const catalog = body.catalog.filter((candidate) => isPolicyCandidate(candidate) && !outOfCandidates(candidate))
  return { ...body, catalog, rows: body.rows.filter((row) => row && typeof row.id === "string").map(withoutRetired) }
}
