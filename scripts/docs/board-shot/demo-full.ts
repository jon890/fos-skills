// full 장면의 예시 데이터. 화면을 고치기 전후를 같은 데이터로 비교할 때 쓴다. 가게 주문 서비스를 지어냈고 실제 저장소, 사람, 업무 제목을 넣지 않는다.

import { newCloudRecord } from "../../../skills/orch/scripts/lib/cloud/records.ts"
import type { CloudRecord } from "../../../skills/orch/scripts/lib/cloud/records.ts"
import { checks, feature, line, pr, worker } from "./demo.ts"

type Ago = (minutes: number) => string

const failed = (name: string) => ({ name, conclusion: "FAILURE" })
const cancelled = (name: string) => ({ name, conclusion: "CANCELLED" })
const HEAD = "0".repeat(40)

// 같은 PR 을 기다리는 대기 항목
const waiting = (id: string, title: string, done: string, next: string) => ({
  id,
  status: "wait",
  title,
  details: [line(`1. ${done}`, true), line("2. [wait: #431 머지]"), line(`3. ${next}`)],
})

export function fullItems(ago: Ago) {
  return [
    feature(
      {
        id: "order-partial-cancel",
        title: "주문 부분 취소를 화면과 알림, 정산까지 나눠서 배포하고 고객센터 안내문도 함께 바꾼다",
        names: ["취소 금액 계산", "취소 API", "취소 화면", "취소 알림", "정산 반영"],
        merged: [412, 418],
        open: 423,
        openStatus: "CI 대기",
        trees: ["cancel-screen", "cancel-message"],
      },
      ago,
    ),
    {
      id: "req-shop-api-12",
      status: "doing",
      title: "주문 목록과 상세 화면에 배송 예정일을 보여 주고 날짜가 없는 주문은 안내 글로 바꾼다",
      "request-from": "shop-web",
      stepAt: ago(6),
      pr: 427,
      stages: "pr=2,merge=3",
      details: [line("1. 구현", true), line("2. PR", true), line("3. 배송 예정일 표시와 날짜가 없는 주문의 처리 확인 (#427 merge)"), line("4. dev 배포 확인")],
    },
    {
      id: "coupon-expire",
      status: "doing",
      title: "쿠폰 만료 전날 알림",
      stepAt: ago(200),
      worktree: "coupon-expire",
      branch: "coupon-expire",
      details: [line("1. 만료 대상 조회", true), line("2. 알림 발송 작업과 다시 보내기 구현"), line("3. PR"), line("4. 머지")],
      workers: [{ role: "impl", worktree: "coupon-expire", branch: "coupon-expire", dispatch: "d9", status: "lost", at: ago(200) }],
    },
    waiting("settle-cancel", "정산 화면에 부분 취소 금액을 따로 보여 주고 월별 합계에서 빼는 계산을 맞춘다", "정산 합계 조회", "정산 화면 반영"),
    waiting("stock-return", "취소한 상품의 재고를 되돌리기", "재고 수량 확인", "재고 되돌리기 구현"),
    waiting("cancel-report", "취소 사유별 월간 보고서에 부분 취소를 더하고 엑셀 내려받기에도 같은 열을 넣는다", "보고서 열 정하기", "보고서 반영"),
    {
      id: "req-shop-api-15",
      status: "wait",
      title: "결제 대행사가 보내는 환불 결과를 주문 상태에 반영한다",
      "request-from": "shop-payment",
      details: [line("1. 환불 결과 형식 정리", true), line("2. [wait: 결제 대행사 테스트 계정 회신]"), line("3. 환불 결과 반영 구현")],
    },
    { id: "order-search", status: "done", title: "주문 검색에 받는 사람 이름 추가", pr: 409, details: [line("1. 구현", true), line("2. PR", true)] },
    { id: "delivery-memo", status: "done", title: "배송 메모 글자 수 제한", pr: 405, details: [line("1. 구현", true), line("2. PR", true)] },
  ]
}

export const fullPrs = () => [
  pr(421, "feat(order): 주문 취소 사유를 고르는 목록을 만든다", "cancel-reason", "CLEAN", checks(6)),
  pr(423, "feat(order): 주문 부분 취소 화면을 만든다", "cancel-screen", "BLOCKED", checks(5, 1)),
  pr(427, "feat(order): 주문 목록에 배송 예정일을 보여 준다", "delivery-date", "BLOCKED", [...checks(5), failed("unit-test")]),
  pr(429, "fix(pay): 결제가 두 번 눌리면 주문이 두 개 생기는 문제를 막고 실패 안내를 고친다", "pay-double-click", "BLOCKED", [...checks(4), failed("integration-test")]),
  { ...pr(431, "feat(settle): 부분 취소 금액을 정산 데이터에 따로 저장한다", "settle-cancel-amount", "BLOCKED", checks(6)), reviewDecision: "REVIEW_REQUIRED" },
  pr(433, "refactor(stock): 재고 조회를 한 번으로 줄인다", "stock-query", "BLOCKED", [...checks(3), cancelled("unit-test")]),
]

export const fullWorkers = () => [worker("d1", "cancel-screen", "working"), worker("d2", "cancel-message", "needs-input")]

// 고치는 중인 작업은 실패한 PR 427 을, 멈춘 작업은 검사가 취소된 PR 433 을 연 것이다
export function fullClouds(repo: string, now: Date): CloudRecord[] {
  const minute = 60_000
  const record = (id: string, title: string, item: string | null, ago: number, rest: Partial<CloudRecord>): CloudRecord => {
    const startedAt = now.getTime() - ago * minute
    const spec = { path: `${id}.md`, title, branch: id, model: "demo", effort: null }
    const launch = { id, command: "launch" as const, spec: spec.path, args: [], cwd: repo, ...(item ? { item } : {}), registeredAt: startedAt, notifiedAt: null }
    return { ...newCloudRecord(launch, spec, startedAt), url: `https://example.com/session/${id}`, ...rest }
  }
  const sent = { at: now.getTime() - 5 * minute, outcome: "sent" as const, result: "보냄", head: HEAD, count: 1 }
  return [
    record("stock-query", "재고 조회를 한 번으로 줄이기", null, 95, { state: "pr-open", pr: 433 }),
    record("delivery-date", "배송 예정일 표시", "req-shop-api-12", 70, { state: "pr-open", pr: 427, problems: { ci: sent } }),
    record("order-list-cache", "주문 목록 캐시 시간 조정", null, 12, { state: "running" }),
  ]
}
