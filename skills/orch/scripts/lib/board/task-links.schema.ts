// store/board/task-links.json 의 형식. 읽고 쓰는 곳은 lib/board/task-links.ts 다.

export const STORED = {
  path: "store/board/task-links.json",
  summary: "업무 번호만 있는 보드 항목의 업무 주소를 채우지 못한 기록과 마지막으로 알린 설정 오류를 적는다.",
  cleanup: "주소를 채우거나, 항목이 보드에 없거나, 끝났거나, 업무 번호가 바뀌었거나, `task` 칸이 차면 그 항목을 지운다. `config` 는 설정을 바르게 읽으면 지운다.",
}

export type TaskLinkFailure = {
  // 채우지 못한 업무 번호. 보드의 `task-ref` 칸과 다르면 새 번호로 본다
  ref: string
  // 마지막으로 시도한 시각(ISO 8601 UTC). 30분이 지나야 다시 시도한다
  at: string
  // 첫 실패의 이유. 다시 실패해도 바꾸지 않아 로그와 기록에 최초 원인이 남는다
  reason: string
}

export type TaskLinks = {
  // 열쇠는 보드 항목 id
  items: Record<string, TaskLinkFailure>
  // 마지막으로 로그에 남긴 설정 오류. 이유가 바뀔 때만 다시 남긴다
  config?: string
}

// items 가 객체가 아니면 config 까지 빈 기록이다. 칸이 문자열이 아니거나 at 이 시각이 아닌 항목은 뺀다. 다음 쓰기가 깨진 파일을 고친다
export function parseTaskLinks(value: unknown): TaskLinks {
  const raw = value as { items?: unknown; config?: unknown } | null
  if (!raw || !raw.items || typeof raw.items !== "object" || Array.isArray(raw.items)) return { items: {} }
  const items = Object.fromEntries(
    Object.entries(raw.items).filter(([, v]) => {
      const row = v as TaskLinkFailure | null
      return row && typeof row.ref === "string" && typeof row.reason === "string" && typeof row.at === "string" && Number.isFinite(Date.parse(row.at))
    }),
  ) as TaskLinks["items"]
  return { items, ...(typeof raw.config === "string" ? { config: raw.config } : {}) }
}
