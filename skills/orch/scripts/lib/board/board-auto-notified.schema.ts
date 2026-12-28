// 머신 폴더의 board-auto-notified.json 의 형식. 읽고 쓰는 곳은 lib/board/board-auto-notice.ts 의 notifyAuto 다.
// 파일 옆 잠금 안에서 읽고, 보내고, 쓴다. 보낸 뒤에 적어, 알림을 잃는 것보다 한 번 더 받는 쪽을 택한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/board-auto-notified.json",
  summary: "보드 항목에 자동으로 반영한 일을 알린 기록을 적어 같은 반영을 한 번만 알리게 한다.",
  cleanup: "보드에 없는 항목의 값은 그 보드를 볼 때 지운다.",
}

// 열쇠는 `<보드 실경로>#<항목 id>`, 값은 항목의 `auto-undo` 에서 만든 `<종류>:<PR>@<at>` 이다. 적은 값과 다르면 새 반영이다.
// at 은 초 단위라 같은 초에 다른 PR 의 반영이 와도 종류와 PR 로 가린다.
// 자동으로 모든 단계가 끝났고 항목은 아직 열려 있으면 뒤에 :steps-done 을 붙인다. 항목이 닫히면 완료를 한 번 더 알린다.
export type AutoNotified = Record<string, string>

// 객체가 아니면 던지고, 문자열이 아닌 값은 뺀다
export function parseAutoNotified(value: unknown): AutoNotified {
  if (!isObject(value)) throw new Error("자동 반영 알림 기록이 객체가 아니다")
  return Object.fromEntries(Object.entries(value).filter(([, stamp]) => typeof stamp === "string")) as AutoNotified
}
