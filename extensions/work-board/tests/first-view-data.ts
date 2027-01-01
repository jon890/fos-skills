export const title = "주문 정산을 마친 뒤 긴 제목과 경로를 확인해요 (" + "예시/주문/상세".repeat(10) + ")"
export const items = [
  { id: "work", status: "doing", title: "주문 검토", details: ["1. 확인", "2. 처리"] },
  { id: "rest", status: "wait", title: "배포 승인 대기", details: ["1. [wait: 승인] 배포"] },
  { id: "choice", status: "decide", title: "배송일 선택", details: ["배송일을 고릅니다"] },
  {
    id: "finished",
    status: "done",
    title,
    details: ["✓ 1. 완료", "참고: 옛 기록", "✓ 2. 결제 확인", "✓ 3. 배송 확인", "✓ 4. 반품 확인", "✓ 5. 할인 확인", "✓ 6. 금액 대조", "✓ 7. 내역 저장", "✓ 8. 합계 검토", "✓ 9. 정산 확정"],
    workers: [
      { role: "follow", worktree: "previous", status: "done", at: "2026-11-16T01:00:00Z", pr: 2 },
      { role: "follow", worktree: "last", status: "done", at: "2026-11-17T01:00:00Z", pr: 2 },
    ],
  },
]

export const cycle = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢", "·"]

export const waitingStep = { id: "waiting-step", title: "주문 배포", status: "doing", details: ["1. [wait: 사용자 검토] 배포", "2. [auto] 정리"] }

// 웹 작업보드의 검색 전 표본과 같은 상태와 대기 사유를 두 호스트에 넣는다.
export const countItems = [
  { id: "same", title: "주문 취소 기록 표시", status: "doing", details: ["1. [wait: 공통 사유] 취소 내역 확인"] },
  { id: "extra", title: "발송 준비", status: "진행 중" },
  { id: "decide", title: "취소 요금 결정", status: "decide" },
  { id: "wait", title: "정산 대기", status: "wait" },
  { id: "done", title: "주문 검색 완료", status: "done" },
]
