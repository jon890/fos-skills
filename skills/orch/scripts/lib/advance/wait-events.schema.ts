// 머신 폴더의 wait-events.json 의 형식. 읽고 쓰는 곳은 lib/advance/wait-events.ts 의 checkWaitEvents 이고, 부르는 곳은 루프의 틱 자식이다.
// 같은 보드를 여러 저장소의 루프가 봐도 기록이 하나이게 머신 폴더에 둔다. 파일 옆 잠금 안에서 읽고, 옆 파일에 쓴 뒤 rename 한다.
import { isObject } from "../../core/json.ts"
import type { WaitFailure } from "../../core/wait-events.ts"

export const STORED = {
  path: "~/.cache/orch/wait-events.json",
  summary: "사건 대기 줄의 확인이 실패했다고 이미 알린 것을 보드마다 적어 같은 줄의 같은 실패를 한 번만 알리게 한다.",
  cleanup: "줄이 끝났거나, 글이 바뀌었거나, 확인 명령이 「아직」 으로 답하면 그 줄의 기록을 지운다. 보드 파일이 없어진 기록은 쓸 때 지운다.",
}

export type WaitEventRecords = {
  // 보드 파일의 실제 경로마다 하나다. 안쪽 열쇠는 `<항목 id>#<줄 글>` 이고, 값은 마지막으로 알린 실패 종류다(뜻은 core/wait-events.ts).
  // 같은 줄에서 실패 종류가 바뀌면 다시 알린다
  boards: Record<string, Record<string, WaitFailure>>
}

// 꼴이 다르면 던진다. 빈 기록으로 읽으면 이미 알린 실패를 모두 다시 보낸다. 실패 종류는 글자인지만 본다
export function parseWaitEventRecords(value: unknown): WaitEventRecords["boards"] {
  if (!isObject(value) || !isObject(value.boards)) throw new Error("사건 대기 알림 기록이 객체가 아니다")
  const boards: WaitEventRecords["boards"] = {}
  for (const [key, records] of Object.entries(value.boards)) {
    if (!isObject(records) || Object.values(records).some((kind) => typeof kind !== "string")) throw new Error(`사건 대기 알림 기록을 읽지 못했다: ${key}`)
    boards[key] = records as Record<string, WaitFailure>
  }
  return boards
}
