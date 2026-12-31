import type { ReplyReceipt } from "../../../../../modules/work-board/selection.ts"

export const STORED = {
  path: "store/notices/decision-pending/panel-replies/<질문 해시>.json",
  summary: "작업보드에서 원래 반장에게 보낸 답변의 발송 번호와 수신 여부를 질문별로 적는다.",
  cleanup: "재시작 후에도 중복 발송을 막기 위해 자동으로 지우지 않는다.",
}

export type PanelReply = ReplyReceipt & {
  run: string // 수신 기록을 대조할 원래 실행
  digest: string // 본문을 저장하지 않고 같은 글인지 비교한다
}

export function validNumber(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value)
}

export function parsePanelReply(value: unknown): PanelReply {
  const row = value as PanelReply
  const card = row?.card
  if (
    typeof row?.run !== "string" ||
    !row.run ||
    !validNumber(row.id) ||
    !validNumber(row.attempt) ||
    card?.kind !== "question" ||
    typeof card.id !== "string" ||
    !card.id ||
    typeof card.origin !== "string" ||
    !Number.isSafeInteger(card.version) ||
    !["failed", "checking", "delivered"].includes(row.state) ||
    typeof row.digest !== "string" ||
    !/^[\da-f]{64}$/.test(row.digest) ||
    (row.reason !== undefined && typeof row.reason !== "string")
  )
    throw new Error("답변 기록이 잘못되었습니다")
  return {
    run: row.run,
    id: row.id,
    attempt: row.attempt,
    card: { kind: "question", origin: card.origin, id: card.id, version: card.version },
    state: row.state,
    digest: row.digest,
    reason: row.reason,
  }
}
