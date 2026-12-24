// store/notices/stuck-prs.json 의 형식. 읽고 쓰는 곳은 loop/steps/stuck-prs.ts 다. 전송에 성공한 뒤에만 알린 것으로 적고, 실패하면 다음 틱이 다시 보낸다.
// core/stuck-prs.ts 의 판정이 이 타입과 이유를 쓰는데 core 는 core 밖을 import 하지 못해 여기에 둔다.
import { isObject } from "./json.ts"

export const STORED = {
  path: "store/notices/stuck-prs.json",
  summary: "상주 루프가 `STUCK-PRS` 로 이미 알린 멈춘 PR 을 적어 루프가 다시 떠도 같은 PR 을 같은 이유로 다시 알리지 않게 한다.",
  cleanup: "틱마다 다시 움직였거나 닫힌 PR 을 뺀다. 지워도 된다. 지우면 지금 멈춘 PR 을 한 번 더 알린다.",
}

// 저장하는 이유 키와 알림에 쓰는 이름. 순서가 고르는 순서이고 알림에 적는 순서다
export const REASONS = {
  conflict: "충돌",
  threads: "미해결 리뷰",
  verification: "검증 실패",
  draft: "Draft 인데 CI 통과",
  queue: "Ready 인데 머지 큐에 없음",
} as const
export type StuckReason = keyof typeof REASONS

// 파일에 저장되는 모양
export type StuckPrsFile = {
  // 마지막으로 보낸 시각(ISO 8601 UTC). 보낸 적이 없으면 null
  sent_at: string | null
  // PR 번호마다 마지막으로 알린 이유
  prs: Record<string, StuckReason>
}

// 판정이 쓰는 모양. sentAt 은 sent_at 을 ms 로 바꾼 값이다
export type StuckRecord = { sentAt: number | null; prs: Record<string, StuckReason> }

// 객체가 아니면 빈 기록이다. sent_at 이 시각이 아니면 null 이고, 모르는 이유는 뺀다
export function readStuckRecord(value: unknown): StuckRecord {
  const raw = isObject(value) ? value : {}
  const at = Date.parse(typeof raw.sent_at === "string" ? raw.sent_at : "")
  const prs = isObject(raw.prs) ? Object.entries(raw.prs).filter((entry): entry is [string, StuckReason] => typeof entry[1] === "string" && Object.hasOwn(REASONS, entry[1])) : []
  return { sentAt: Number.isFinite(at) ? at : null, prs: Object.fromEntries(prs) }
}

export function stuckRecordText(record: StuckRecord): string {
  const file: StuckPrsFile = { sent_at: record.sentAt === null ? null : new Date(record.sentAt).toISOString(), prs: record.prs }
  return `${JSON.stringify(file)}\n`
}
