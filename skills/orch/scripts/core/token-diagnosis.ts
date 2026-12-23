// 토큰 절약 진단(model-measurement 스펙 REQ9, DECISION19, 설계 DECISION2). 네 패턴과 고정 기준값으로 작업을 고르고 더 든 비용을 추정한다.
//     cache-read     캐시 읽기가 PR 하나에 6천만 토큰 초과. 더 든 비용 = 넘은 토큰 x 그 모델 캐시 읽기 단가
//     local-tests    로컬 테스트 시간 합계 30분 초과. 더 든 비용 = 작업 비용 x (넘은 시간 / 전체 시간)
//     reviews        리뷰 4회 초과(모든 출처 합). 더 든 비용 = 작업 비용 x (넘은 회차 / 전체 회차)
//     limit-handoff  한도로 멈춰 다른 모델로 이어 받음. 더 든 비용 = 바뀌기 전 worker 의 비용
// 비용을 모르는 작업도 패턴에는 들고, 추정 합계에서 빼고 뺀 수(unknown)를 함께 낸다. 모두 모르면 합계는 0 이 아니라 null 이다.
export const CACHE_READ_LIMIT = 60_000_000
export const LOCAL_TEST_LIMIT_SEC = 30 * 60
export const REVIEW_LIMIT = 4

export type DiagTask = {
  key: string
  cache_read: number | null
  // 1M 토큰당 캐시 읽기 단가. 모르면 null
  cache_read_rate: number | null
  cost: number | null
  local_test_sec: number | null
  review_rounds: number | null
  // 한도로 멈춘 뒤 다른 모델로 이어 받았으면 바뀌기 전 worker 의 비용(모르면 null), 아니면 undefined
  handoff_cost?: number | null
}
export type Pattern = {
  id: "cache-read" | "local-tests" | "reviews" | "limit-handoff"
  title: string
  threshold: string
  method: string
  fix: string
  tasks: Array<{ key: string; extra: number | null }>
  extra_total: number | null
  unknown: number
}

const DEFS: Array<Omit<Pattern, "tasks" | "extra_total" | "unknown"> & { pick: (t: DiagTask) => number | null | undefined }> = [
  {
    id: "cache-read",
    title: "캐시 읽기가 많은 PR",
    threshold: "PR 하나에 캐시 읽기 6천만 토큰 초과",
    method: "넘은 캐시 읽기 토큰 x 그 모델 캐시 읽기 단가",
    fix: "긴 세션을 이어 쓰지 말고 작업 단위로 새 세션을 연다. 큰 파일과 긴 출력을 통째로 읽지 않는다",
    pick: (t) => (t.cache_read !== null && t.cache_read > CACHE_READ_LIMIT ? (t.cache_read_rate === null ? null : ((t.cache_read - CACHE_READ_LIMIT) * t.cache_read_rate) / 1_000_000) : undefined),
  },
  {
    id: "local-tests",
    title: "로컬 테스트를 오래 돌린 작업",
    threshold: "로컬 테스트 합계 30분 초과",
    method: "작업 비용 x (넘은 시간 / 전체 테스트 시간)",
    fix: "고친 곳의 테스트만 돌리고 전체 테스트는 CI 에 맡긴다",
    pick: (t) =>
      t.local_test_sec !== null && t.local_test_sec > LOCAL_TEST_LIMIT_SEC ? (t.cost === null ? null : (t.cost * (t.local_test_sec - LOCAL_TEST_LIMIT_SEC)) / t.local_test_sec) : undefined,
  },
  {
    id: "reviews",
    title: "리뷰를 여러 번 받은 PR",
    threshold: "리뷰 4회 초과",
    method: "작업 비용 x (넘은 회차 / 전체 회차)",
    fix: "리뷰 전 자체 점검을 하고, 낮은 등급 지적은 재리뷰 없이 반영한다",
    pick: (t) => (t.review_rounds !== null && t.review_rounds > REVIEW_LIMIT ? (t.cost === null ? null : (t.cost * (t.review_rounds - REVIEW_LIMIT)) / t.review_rounds) : undefined),
  },
  {
    id: "limit-handoff",
    title: "한도로 멈춰 이어 받은 작업",
    threshold: "한도로 멈춘 뒤 다른 모델로 이어 받음",
    method: "바뀌기 전 worker 의 비용",
    fix: "띄우기 전 한도가 넉넉한 후보를 고른다",
    pick: (t) => (t.handoff_cost === undefined ? undefined : t.handoff_cost),
  },
]

export function diagnose(tasks: DiagTask[]): Pattern[] {
  return DEFS.map(({ pick, ...def }) => {
    const hits = tasks.flatMap((t) => {
      const extra = pick(t)
      return extra === undefined ? [] : [{ key: t.key, extra }]
    })
    const unknown = hits.filter((h) => h.extra === null).length
    return { ...def, tasks: hits, extra_total: unknown && unknown === hits.length ? null : hits.reduce((a, h) => a + (h.extra ?? 0), 0), unknown }
  })
}
