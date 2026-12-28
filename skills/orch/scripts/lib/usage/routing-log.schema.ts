// store/records/routing-log.jsonl 의 형식. 읽고 쓰는 곳은 lib/usage/routing-log.ts 이고, 각 값을 세는 규칙도 그 파일에 있다.
// PR 이 끝날 때 남기는 관측 기록이다. PR 본문, 질문, 금액은 저장하지 않는다. 수집에 실패한 값은 그 칸만 null 이다.
import { isObject } from "../../core/json.ts"
import type { ReviewProvider } from "../../core/config-keys.ts"
import type { Tokens } from "../../core/task-cost.ts"
import type { InputSize, RoutingAllocation } from "../launch/work-assignments.schema.ts"
import type { ModelTokens } from "./session-tokens.ts"

export const STORED = {
  path: "store/records/routing-log.jsonl",
  summary: "worker 와 클라우드 세션이 만든 PR 이 머지되거나 닫힐 때 실행, 리뷰, 토큰, 대기 시간의 실측을 한 줄씩 적는다.",
  cleanup: "지우지 않는다(model-measurement 스펙 DECISION7). 닫힌 PR 이 다시 열려 머지되면 그 줄을 바꾼다.",
}

export type Outcome = "merged" | "closed"
// 토큰을 읽은 곳. null 토큰의 이유도 담는다. session 은 세션 기록, orca-usage 는 Orca 사용량 파일,
// stale 은 Orca 사용량 파일이 dispatch 시작보다 오래됨, unavailable 은 못 찾음이다
export type TokensSource = "session" | "orca-usage" | "stale" | "unavailable"
export type SizeBucket = "small" | "medium" | "large"
// 한도 초기화와 계정 바뀜에서 나눈 기간 하나와 그동안 쓴 토큰
export type Segment = { from: string; until: string; tokens: Tokens | null }
// 실제 PR 변경량. 바뀐 줄(additions+deletions), 파일 수, 건드린 최상위 모듈 수와 그 셋으로 정한 구간이다
export type PrSize = { lines: number; files: number; modules: number; bucket: SizeBucket }
// source 는 리뷰 출처의 계정, counts 는 등급마다의 지적 수다. 출처마다 척도가 달라 출처와 시각을 함께 남긴다
export type FirstReview = { source: string; at: string; counts: Record<string, number> }
// 리뷰 하나의 지적 수와, 리뷰한 제공자를 실제 작업 모델의 제공자와 비교한 결과. 제공자를 확인할 수 없으면 relation 이 unknown 이다
export type ReviewObservation = FirstReview & { provider: ReviewProvider | null; relation: "same" | "different" | "unknown" }
// 리뷰 한 번. commit 은 PR 리뷰의 commit_id, 댓글이면 null 이다
export type ReviewRound = { source: string; at: string; commit: string | null }
// 질문이나 escalation 을 보낸 시각과 첫 답의 시각. 답이 없으면 null 이다
export type QuestionEvent = { at: string; answered_at: string | null }
// 처리 로그. ready_at 은 준비 시각, ci 는 CI 실행 시각과 판정이다. 읽지 못한 묶음은 null 이다
export type RoutingEvents = { ready_at: string | null; questions: QuestionEvent[] | null; ci: Array<{ at: string; conclusion: string | null }> | null }

// 머지 뒤 14일 동안 그 PR 을 고치거나 되돌린 후속 PR 의 관측
export type FollowUp = {
  // 14일이 지나기 전에는 observing, 조회 범위가 부족하거나 조회에 실패하면 unavailable, 전체 기간을 확인하면 complete 다.
  // 끝나지 않은 기록은 한 시간 간격으로 다시 조회한다. 앞 조회가 observing 이면 그 뒤에 바뀐 PR 까지만 목록을 읽고, unavailable 이면 머지 시각부터 다시 읽는다.
  // observing 인 기록은 목록 조회, 한도, 연결 실패에는 고쳐 쓰지 않고 다음에 이어 읽는다
  state: "observing" | "unavailable" | "complete"
  // 마지막 조회 시각. 조회 전에는 null
  checked_at: string | null
  // 후속 PR 번호. complete 의 빈 배열은 후속 수정이 없다는 뜻이다
  prs: number[]
  // 있으면 다시 조회해도 알 수 없어 다시 조회하지 않는 기록이다. state 는 unavailable 그대로라 실적 집계에서 성공이나 실패로 세지 않는다.
  // listing_range: 관찰 기간이 끝났고 닫힌 PR 목록의 페이지 한도가 그 PR 의 머지 시각까지 이르지 못한다. 시간이 지날수록 더 멀어진다.
  // 한도, 네트워크, 권한 같은 조회 실패에는 이 칸을 쓰지 않는다
  final_reason?: "listing_range"
}

// 시각은 모두 ISO 8601 이고, 이름이 minutes_ 로 시작하는 칸은 분이다
export type RoutingRecord = {
  version: 1
  recorded_at: string
  pr: number
  // `<소유자>/<이름>`. pr 와 함께 줄을 찾는 열쇠다
  repo: string
  branch: string
  pr_title?: string | null
  merged_at: string | null
  // 머지 PR 에만 있다. 상주 수집기는 원 PR 의 저장소와 번호, 머지 SHA 와 조회 시각을 대조하고 routing-log.lock 안에서 merge_sha 와 follow_up 만 고친다
  merge_sha?: string
  follow_up?: FollowUp
  closed_at: string | null
  outcome: Outcome
  // origin, alternation, spec_todos, spec_files 는 옛 기록에 없다
  dispatches: Array<{
    dispatch: string
    at: string
    // 클라우드에서 시작한 실행에만 있다. dispatch 는 `cloud:<작업 id>`, at 은 세션을 연 시각이고 tokens 는 늘 null 이다(lib/usage/routing-cloud.ts)
    place?: "cloud"
    // 요청한 조합. 맥 실행은 실제 모델을 확인하지 못하면 model 이 null 이고, 클라우드 실행은 시작할 때 정한 모델이다
    agent: string | null
    model: string | null
    effort: string | null
    // 실제로 실행한 조합. 클라우드 실행은 세션이 PR 본문에 적었을 때만 있고, effort 를 적지 않았으면 그 칸이 없다
    effective: { agent: string | null; model: string | null; effort?: string | null } | null
    // 실행 조합이 바뀐 이유. 바뀌지 않았으면 없다
    selection_changes?: string[]
    experiment: string | null
    // 모델 선택 표의 행 id
    row: string | null
    retry_of: string | null
    // PR 의 모델과 품질을 붙일 dispatch 인지. 이어 맡긴 dispatch(origin 이 있는 것)가 PR 준비를 알려도 retry_of 를 거슬러 이어 맡기 전 dispatch 에 둔다
    opened_pr: boolean
    // 뜻은 lib/launch/launch-history.schema.ts 의 origin 과 같다
    origin?: "returned" | "stopped" | null
    // 옛 교대로 띄운 것인지
    alternation?: boolean
    spec_todos?: number | null
    spec_files?: number | null
    // 아래는 옛 기록에 없다. tokens 는 세션 판독일 때만 있고 아니면 null 이다
    tokens?: Tokens | null
    tokens_source?: TokensSource | null
    // 세션 기록에서 읽은 본 세션의 실제 모델 id 와, 하위 에이전트까지 모델별로 나눈 토큰. 옛 기록과 세션을 못 읽은 실행에 없다.
    // 비용은 model_tokens 가 있으면 모델마다 단가를 곱해 더한다. models 가 둘 이상인 PR 은 모델 비교 집계에서 뺀다.
    // 두 칸이 없는 옛 기록은 effective.model(없으면 model) 하나로 읽는다
    models?: string[]
    model_tokens?: ModelTokens | null
    // 띄울 때 고른 계정, 이어 띄우기로 바뀐 계정과 시각, 한도 초기화와 계정 바뀜에서 나눈 토큰 조각
    account?: string | null
    accounts?: Array<{ at: string; account: string }>
    segments?: Segment[] | null
    // 띄우기 이력에서 옮긴 후보를 고른 이유와 띄울 때 스냅샷의 첫 공동 1등. 이력에 없으면(옛 이력, 줄 형식 지시서, 1등 없음) null 이다. 옛 기록에 없다
    reason?: string | null
    recommended?: { agent: string | null; model: string | null; effort: string | null } | null
  }>
  // 여기부터 review_observations 까지는 옛 기록에 없을 수 있다.
  // 확인한 최초 배정의 id 와 그 배정에서 복사한 배정 결과. 추첨하지 않은 까닭(kind: default)도 들어간다(store/workers/work-assignments.json)
  work_id?: string
  allocation?: RoutingAllocation
  // 맡기기 전 크기. 순위에는 size 가 아니라 이 칸만 쓴다. 최초 배정에 크기가 없으면 PR 이 끝나 이 줄을 쓸 때 최초 dispatch 에 연결된
  // 문서 버전이나 같은 규칙의 초기 집계로 복원한다(lib/launch/work-assignment.ts 의 restoreFirstInput). 이 칸이 없는 옛 기록은 읽을 때 복원하지 않고 크기를 모르는 것으로 둔다
  input_size?: InputSize
  // 확인된 같은 작업의 시작이 두 번 이상이면 참. 계보가 불완전하면 null 이다
  redispatched?: boolean | null
  // 원 질문을 메시지 id 와 스레드로 중복 없이 센 수. 조회나 계보가 불완전하면 null 이다
  human_questions?: number | null
  review_observations?: ReviewObservation[] | null
  // PR 을 연 dispatch 의 모델 선택 표 행 id
  task_row: string | null
  // 리뷰 봇이 남긴 크기 등급. size 와 따로다
  size_grade: string | null
  // 가장 이른 출처의 첫 리뷰. 등급마다의 지적 수다
  first_review: Record<string, number> | null
  // 아래 넷은 옛 기록에 없다. first_review_source 가 없는 옛 first_review 는 출처를 모른다
  first_review_source?: string | null
  first_review_at?: string | null
  // 출처마다의 첫 리뷰
  first_reviews?: FirstReview[] | null
  size?: PrSize | null
  // 완료 보고를 되돌려 생긴 dispatch 수
  returned?: number | null
  // 이 PR 의 dispatch 가 보고 없이 멈춘(Orca 의 finished 멈춤 보고) 수
  stopped?: number | null
  // 리뷰 회차 수와 목록. 같은 커밋에 두 번 받아도 둘이다. 옛 기록에 없다. 출처 설정이 없거나 리뷰 조회에 실패하면 null 이다
  review_rounds?: number | null
  reviews?: ReviewRound[] | null
  // 첫 자동 리뷰 뒤의 커밋 수
  fix_commits_after_review: number | null
  // 완전히 조회한 CI 실패 시도 수. 조회나 계보가 불완전하면 null 이다
  ci_failures: number | null
  // worker 가 보낸 질문과 escalation 의 수
  questions: number | null
  escalations: number | null
  // 코디네이터가 worker 에게 보낸 메시지 수. 여러 worker 에 같이 보낸 공지는 넣지 않는다
  coordinator_messages: number | null
  // 첫 dispatch 부터 첫 준비 보고까지
  minutes_to_ready: number | null
  // 준비 보고 앞의 질문과 escalation 이 답을 기다린 시간. 겹친 구간은 한 번 센다. 준비 보고가 없거나 답 없는 질문이 있으면 null 이다
  minutes_waiting_user: number | null
  // 이 PR 의 dispatch 를 모두 더한 토큰. 하나라도 세션을 못 읽으면 Orca 사용량 파일에서 읽는다
  tokens: Tokens | null
  // tokens 를 어디서 읽었는지. tokens 가 null 이면 그 이유다
  tokens_source?: TokensSource
  // 판독 버전(lib/usage/session-tokens.ts 의 TOKENS_READER). 없는 옛 기록의 Codex 토큰은 읽을 때 보정한다(core/task-cost.ts)
  tokens_reader?: number
  // 처리 로그. 옛 기록에 없다
  events?: RoutingEvents | null
  // 첫 dispatch 부터 머지나 닫힘까지 질문과 escalation 이 답을 기다린 시간. 겹친 구간은 한 번 세고, 답 없는 질문이 있으면 null 이다. 옛 기록에 없다
  minutes_waiting_user_to_end?: number | null
}

// 줄 하나를 읽는다. 깨졌거나 pr 이 정수가 아니거나 outcome 이 둘 중 하나가 아니면 null 이다. 나머지 칸은 확인하지 않는다.
// 쓰는 쪽은 null 이면 던져 원본을 보존하고, 읽기만 하는 보고서는 그 줄만 건너뛴다
export function parseRoutingRecord(line: string): RoutingRecord | null {
  try {
    const row = JSON.parse(line)
    return isObject(row) && Number.isInteger(row.pr) && ["merged", "closed"].includes(row.outcome as string) ? (row as RoutingRecord) : null
  } catch {
    return null
  }
}
