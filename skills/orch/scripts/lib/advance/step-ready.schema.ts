// 머신 폴더의 step-ready.json 의 형식. 읽고 쓰는 곳은 lib/advance/step-ready.ts 의 withBoardNotices 이고, 부르는 곳은 루프의 틱 자식이다.
// 보드마다 기록이 하나라 finish.board 로 같은 보드를 보는 여러 저장소의 루프가 같은 단계를 한 번만 알린다. 저장소마다 기록을 둘 때는 알림이 루프 수만큼 갔다.
// 파일 옆 잠금 안에서 읽고, 보내고, 옆 파일에 쓴 뒤 rename 한다.
// 보드의 기록이 없으면 그 저장소의 옛 기록(옛 배치의 state/step-ready.json)을 이어받는다. 옛 기록은 boards 없이 notices 하나만 두었다.
import { isObject } from "../../core/json.ts"
import type { ReadyNotice } from "../../core/step-ready.ts"

export const STORED = {
  path: "~/.cache/orch/step-ready.json",
  summary: "다음 단계라고 이미 알린 보드 단계를 보드마다 적어 같은 단계를 한 번만 알리게 한다.",
  cleanup: "같은 단계의 기록은 worker 가 떠도 남기고, 단계 글이 바뀌거나 항목이 끝나면 지운다. 보드 파일이 없어진 기록은 쓸 때 지운다.",
}

// 열쇠는 항목 id 다. PR 줄의 알림은 줄마다 따로라 `<항목 id>#<줄 id>` 같은 열쇠를 쓴다(core/step-ready.ts 의 ReadyStep.key).
// 값의 필드는 core/step-ready.ts 의 ReadyNotice 다
export type Notices = Record<string, ReadyNotice>

export type StepReadyRecords = {
  // 보드 파일의 실제 경로마다 하나다
  boards: Record<string, { notices: Notices }>
}

function parseNotices(raw: Record<string, unknown>): Notices {
  const notices: Notices = {}
  for (const [id, value] of Object.entries(raw)) {
    if (
      !isObject(value) ||
      typeof value.step !== "string" ||
      !["auto", "ask"].includes(String(value.mark)) ||
      typeof value.at !== "number" ||
      !Number.isFinite(value.at) ||
      (value.again !== null && (typeof value.again !== "number" || !Number.isFinite(value.again)))
    ) {
      throw new Error(`다음 단계 알림 기록을 읽지 못했다: ${id}`)
    }
    notices[id] = value as ReadyNotice
  }
  return notices
}

// 보드의 실제 경로에서 그 보드의 알림으로. 꼴이 다르면 던진다. 빈 기록으로 읽으면 이미 알린 단계를 모두 다시 보낸다
export function parseBoardNotices(value: unknown): Record<string, Notices> {
  if (!isObject(value) || !isObject(value.boards)) throw new Error("다음 단계 알림 기록이 객체가 아니다")
  const boards: Record<string, Notices> = {}
  for (const [key, board] of Object.entries(value.boards)) {
    if (!isObject(board) || !isObject(board.notices)) throw new Error(`다음 단계 알림 기록을 읽지 못했다: ${key}`)
    boards[key] = parseNotices(board.notices)
  }
  return boards
}

// 저장소의 옛 기록. 꼴이 다르면 던진다
export function parseLegacyNotices(value: unknown): Notices {
  if (!isObject(value) || !isObject(value.notices)) throw new Error("다음 단계 알림 기록이 객체가 아니다")
  return parseNotices(value.notices)
}
