// 머신 폴더의 disk-notice.json 의 형식. 읽고 쓰는 곳은 loop/steps/disk-notice.ts 다.
// 지워져도 알림이 한 번 더 갈 뿐이라 머신 폴더에 둔다. 파일 옆 잠금(disk-notice.json.lock)을 잡은 루프만 읽고 옆 파일에 쓴 뒤 rename 한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/disk-notice.json",
  summary: "디스크 여유가 기준 아래라고 마지막으로 알린 시각을 적어 24시간 안에 다시 알리지 않게 한다.",
  cleanup: "지우지 않는다. 지워지면 다음 기준 미달에서 한 번 더 보낸다. 여유가 기준 위로 올라도 시각은 남긴다.",
}

export type DiskNotice = {
  // `DISK-LOW` 를 보낸 시각(ms). 전송에 성공한 뒤에만 적는다. 보낸 뒤 적지 못하면 다음 틱이 다시 보낸다
  sent_at?: number
}

// 객체가 아니거나 시각이 유한한 수가 아니면 보낸 적이 없는 것(null)이다
export function parseDiskNotice(value: unknown): DiskNotice | null {
  if (!isObject(value)) return null
  const sent = value.sent_at
  return typeof sent === "number" && Number.isFinite(sent) ? { sent_at: sent } : null
}
