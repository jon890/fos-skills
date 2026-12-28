// 날짜를 기다리는 단계에 적는 이유. 단계 줄 끝의 괄호 `(그때만: <이유>)` 나 `(알림 없음: <이유>)` 다(board-auto-advance 스펙 DECISION30).
// 보드 형식을 넓히지 않고 줄 글에 두어 화면과 `orch board show` 에 그대로 보이고, 옛 버전은 보통 글로 읽는다.
// 쓰는 곳은 board/board-edit.ts, 읽는 곳은 board/board-audit.ts 와 extensions/work-board/hooks 의 line-rules.js, wait-reasons.js 다.

import { waitEventOf } from "./step-ready.ts"

// only-then 지금은 할 수 없고 그 시각에 할 동작이 있다. no-alert 문제가 나도 알림이나 실패로 드러나지 않고 늦게 알면 되돌리기 어렵다
export const WAIT_BASIS_KINDS = ["only-then", "no-alert"] as const
export type WaitBasisKind = (typeof WAIT_BASIS_KINDS)[number]

export const WAIT_BASIS_LABEL: Record<WaitBasisKind, string> = { "only-then": "그때만", "no-alert": "알림 없음" }

export const MAX_WAIT_BASIS = 40

// 줄 규칙(line-rules.js)이 줄 끝 참조로 보는 꼴. 긴 괄호로 본문 80자를 피하지 못하게 이유 길이를 제한한다
export const WAIT_BASIS_REF = String.raw`\((?:${Object.values(WAIT_BASIS_LABEL).join("|")})\s*:\s*[^()]{1,${MAX_WAIT_BASIS}}\)`

const BASIS = new RegExp(String.raw`\s*\((?:${Object.values(WAIT_BASIS_LABEL).join("|")})\s*:\s*([^()]*)\)`, "g")
const EVENT_TAIL = /\s+\(#[1-9]\d* (?:pr|merge|deploy|release)\)\s*$/

// 날짜가 든 조건인가. 루프가 푸는 `YYYY-MM-DD HH:MM` 만 보면 날짜만 적어 지나갈 수 있어 날짜 꼴이 들었는지를 본다.
// 「내일」 같은 낱말은 보지 않는다. 사건 대기는 이름에 날짜가 있어도 날짜 대기가 아니다
export function isDateCondition(condition: string | null): boolean {
  return waitEventOf(condition) === null && /(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/.test(condition ?? "")
}

// 이유 글이 틀린 까닭. 맞으면 null 이다. 괄호는 줄 끝 참조를 깨고, PR 번호는 그 PR 의 머지가 단계를 끝낼 수 있다
export function waitBasisProblem(reason: string): string | null {
  const text = reason.trim()
  if (!text) return "날짜 대기의 이유가 비어 있다"
  if ([...text].length > MAX_WAIT_BASIS) return `날짜 대기의 이유는 ${MAX_WAIT_BASIS}자 안이다(지금 ${[...text].length}자): ${text}`
  if (/[()[\]\r\n]|#\d/.test(text)) return `날짜 대기의 이유에는 괄호, 대괄호, 줄바꿈, PR 번호(#N)를 넣지 않는다: ${text}`
  return null
}

// 줄에 적힌 이유들. 빈 것도 낸다
export function waitBases(text: string): string[] {
  return [...text.matchAll(BASIS)].map((found) => found[1].trim())
}

export function withoutWaitBasis(text: string): string {
  return text.replace(BASIS, "")
}

// 줄에 글을 더하되 이유 괄호는 뒤에 남긴다
export function appendBeforeBasis(text: string, added: string): string {
  const bases = [...text.matchAll(BASIS)].map((found) => found[0]).join("")
  return `${withoutWaitBasis(text).trimEnd()} ${added}${bases}`
}

// 두 줄이 꼴에 맞는 이유 하나만 다른가. 그렇게 고칠 때는 손대지 않은 본문의 줄 규칙을 다시 보지 않는다
export function onlyBasisChanged(before: string, after: string): boolean {
  const written = waitBases(after)
  return written.length === 1 && waitBasisProblem(written[0]) === null && withoutWaitBasis(before).trim() === withoutWaitBasis(after).trim()
}

// 앞의 이유를 지우고 새 이유를 적는다. 줄 끝 사건 꼬리표는 끝에 남아야 읽혀 그 앞에 넣는다
export function withWaitBasis(text: string, kind: WaitBasisKind, reason: string): string {
  const plain = withoutWaitBasis(text).trimEnd()
  const event = EVENT_TAIL.exec(plain)?.[0] ?? ""
  return `${plain.slice(0, plain.length - event.length).trimEnd()} (${WAIT_BASIS_LABEL[kind]}: ${reason.trim()})${event}`
}
