// look 장면 셋의 예시 데이터. 「지금 볼 것」 을 고치기 전후를 같은 데이터로 비교할 때 쓴다. 가게 주문 서비스를 지어냈고 실제 저장소, 사람, 업무 제목을 넣지 않는다.
//   look-ask    승인 대기, 결정 질문, 직접 할 일이 있고 방금 실패한 PR 이 있다
//   look-none   사용자가 할 일이 없다. 실패와 충돌은 방금 난 것이라 코디네이터가 챙긴다
//   look-stuck  사용자가 할 일은 없지만 한 시간 넘게 손대지 못한 PR 과 클라우드 작업이 있다
// 세 장면 모두 독립 검증을 기다리는 PR(431), 통과한 PR(421), 일을 마친 리뷰 worker(d3), 정말 멈춘 worker(d4)가 있다. 자동 머지는 켜지 않았다.

import { newCloudRecord } from "../../../skills/orch/scripts/lib/cloud/records.ts"
import type { CloudRecord } from "../../../skills/orch/scripts/lib/cloud/records.ts"
import type { VerificationEvent } from "../../../skills/orch/scripts/core/verifications.schema.ts"
import { checks, line, pr, worker } from "./demo.ts"

export type LookScene = "look-ask" | "look-none" | "look-stuck"
export const LOOK_SCENES: readonly LookScene[] = ["look-ask", "look-none", "look-stuck"]

type Ago = (minutes: number) => string

const HEAD = "0".repeat(40)
const row = (role: string, worktree: string, dispatch: string, status: string, at: string, number: number) => ({ role, worktree, branch: worktree, dispatch, status, at, pr: number })

export function lookItems(scene: LookScene, ago: Ago) {
  return [
    {
      id: "order-partial-cancel",
      status: "doing",
      title: "주문 부분 취소",
      stepAt: ago(20),
      pr: 431,
      worktree: "cancel-screen",
      branch: "cancel-screen",
      details: [line("1. 구현", true), line("2. 리뷰", true), line("3. 독립 검증 뒤 머지 (PR #431)"), line("4. dev 배포 확인")],
      workers: [
        row("impl", "cancel-screen", "d1", "working", ago(90), 431),
        row("review", "review-cancel", "d3", "done", ago(300), 431),
        ...(scene === "look-ask" ? [row("follow", "cancel-message", "d2", "working", ago(30), 0)] : []),
      ],
    },
    {
      id: "coupon-expire",
      status: "doing",
      title: "쿠폰 만료 전날 알림",
      stepAt: ago(200),
      worktree: "coupon-expire",
      branch: "coupon-expire",
      details: [line("1. 만료 대상 조회", true), line("2. 알림 발송 작업과 다시 보내기 구현"), line("3. PR"), line("4. 머지")],
      workers: [row("impl", "coupon-expire", "d4", "working", ago(200), 0)],
    },
    ...(scene === "look-ask"
      ? [
          {
            id: "pay-console",
            status: "doing",
            title: "결제 대행사 테스트 계정 만들기",
            stepAt: ago(15),
            details: [line("1. 신청 화면 열기", true), line("2. [ask] 아이디와 비밀번호를 넣고 로그인한다"), line("3. 테스트 결제")],
          },
        ]
      : []),
  ]
}

const failed = (name: string, at: string) => ({ name, conclusion: "FAILURE", completedAt: at })

export function lookPrs(scene: LookScene, ago: Ago) {
  const old = scene === "look-stuck"
  const at = (number: number, minutes: number, rest: ReturnType<typeof pr>) => ({ ...rest, number, headRefOid: HEAD, updatedAt: ago(minutes) })
  const broken = (number: number, title: string, branch: string, name: string, minutes: number) => at(number, minutes, pr(number, title, branch, "BLOCKED", [...checks(5), failed(name, ago(minutes))]))
  return [
    at(421, 30, pr(421, "feat(order): 주문 취소 사유를 고르는 목록을 만든다", "cancel-reason", "CLEAN", checks(6))),
    at(431, 40, pr(431, "feat(order): 주문 부분 취소 화면을 만든다", "cancel-screen", "CLEAN", checks(6))),
    broken(427, "feat(order): 주문 목록에 배송 예정일을 보여 준다", "delivery-date", "unit-test", old ? 312 : 12),
    broken(429, "fix(pay): 결제가 두 번 눌리면 주문이 두 개 생기는 문제를 막는다", "pay-double-click", "integration-test", old ? 95 : 8),
    at(433, old ? 130 : 20, pr(433, "refactor(stock): 재고 조회를 한 번으로 줄인다", "stock-query", "DIRTY", checks(6))),
    at(435, 5, pr(435, "feat(settle): 부분 취소 금액을 정산 데이터에 따로 저장한다", "settle-cancel", "BLOCKED", checks(4, 2))),
  ]
}

// 일을 마친 리뷰 worker 는 터미널이 닫혔고 dispatch 만 아직 열려 있다. 정말 멈춘 worker 는 보고 없이 터미널이 닫혔다
export function lookWorkers(scene: LookScene) {
  const closed = (id: string, tree: string) => {
    const base = worker(id, tree, "working")
    return { ...base, projection: { ...base.projection, evidence: { liveStatus: "stale" }, liveness: { verdict: "exited" } } }
  }
  return [worker("d1", "cancel-screen", "working"), ...(scene === "look-ask" ? [worker("d2", "cancel-message", "needs-input")] : []), closed("d3", "review-cancel"), closed("d4", "coupon-expire")]
}

export function lookClouds(scene: LookScene, repo: string, now: Date): CloudRecord[] {
  const minute = 60_000
  const record = (id: string, title: string, ago: number, rest: Partial<CloudRecord>): CloudRecord => {
    const startedAt = now.getTime() - ago * minute
    const spec = { path: `${id}.md`, title, branch: id, model: "demo", effort: null }
    return {
      ...newCloudRecord({ id, command: "launch", spec: spec.path, args: [], cwd: repo, registeredAt: startedAt, notifiedAt: null }, spec, startedAt),
      launchedAt: startedAt,
      url: `https://example.com/session/${id}`,
      ...rest,
    }
  }
  const sentAt = now.getTime() - (scene === "look-stuck" ? 95 : 8) * minute
  const told = { at: sentAt, outcome: "sent" as const, result: "보냄", head: HEAD, count: 2, told: true as const }
  return [
    record("pay-double-click", "결제 중복 방지", 200, { state: "pr-open", pr: 429, problems: { ci: told } }),
    record("order-export", "주문 내역 내려받기", scene === "look-stuck" ? 420 : 75, { state: "overdue" }),
    record("order-list-cache", "주문 목록 캐시 시간 조정", 12, { state: "running" }),
  ]
}

// 브랜치마다의 독립 검증 기록. 431 은 맡겼지만 아직 끝나지 않았고 421 은 지금 커밋으로 통과했다
export function lookVerifications(ago: Ago): Record<string, VerificationEvent[]> {
  const assignee = { kind: "worker" as const, dispatch: "d8", terminal: null }
  const asked = (number: number): VerificationEvent[] => {
    const common = { at: ago(35), pr: number, round: `round-${number}` }
    return [
      { ...common, id: `${number}-1`, type: "request", source: "worker", key: "d1", reason: "취소 금액 확인" },
      { ...common, id: `${number}-2`, type: "assign", assignee },
    ]
  }
  const passed: VerificationEvent = { at: ago(10), pr: 421, round: "round-421", id: "421-3", type: "result", commit: HEAD, verdict: "pass", required: "all", blocking: "none", evidence: "화면 확인" }
  return { "cancel-screen": asked(431), "cancel-reason": [...asked(421), passed] }
}
