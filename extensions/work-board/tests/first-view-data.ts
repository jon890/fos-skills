export const title = "주문 정산을 마친 뒤 긴 제목과 경로를 확인해요 (" + "예시/주문/상세".repeat(10) + ")"
export const items = [
  { id: "work", status: "doing", title: "주문 검토", details: ["1. 확인", "2. 처리"] },
  { id: "rest", status: "wait", title: "배포 승인 대기", details: ["1. [wait: 승인] 배포"] },
  { id: "choice", status: "decide", title: "배송일 선택", details: ["배송일을 고릅니다"] },
  {
    id: "finished",
    status: "done",
    title,
    details: ["✓ 1. 완료", "참고: 옛 기록"],
    workers: [
      { role: "follow", worktree: "previous", status: "done", at: "2026-11-16T01:00:00Z", pr: 2 },
      { role: "follow", worktree: "last", status: "done", at: "2026-11-17T01:00:00Z", pr: 2 },
    ],
  },
]
