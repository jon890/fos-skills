// 머신 폴더의 main-stuck.json 의 형식. 읽고 쓰는 곳은 loop/steps/main-stuck.ts 다.
// 지워져도 멈춰 있는 세션의 알림이 한 번 더 갈 뿐이라 머신 폴더에 둔다. 파일 옆 잠금(main-stuck.json.lock)을 잡은 루프만 고친다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/main-stuck.json",
  summary: "메인 세션이 허락 화면에서 멈췄다고 알린 곳을 적어 같은 멈춤을 다시 알리지 않게 한다.",
  cleanup: "멈춤이 풀리면 다음 빠른 틱이 그 터미널의 줄을 지운다. 파일이 지워지면 아직 멈춰 있는 세션을 한 번 더 알린다.",
}

export type StuckNotice = {
  // 멈추기 시작한 시각(ms). Orca 의 stateStartedAt 이다. 이 값이 다르면 다른 멈춤이다
  since: number
  // 알림이 간 곳. `local` 은 이 컴퓨터의 알림이고 나머지는 상대 컴퓨터의 id 다. 보내지 못한 곳은 적지 않아 다음 틱이 다시 보낸다
  told: string[]
}

// 키는 멈춘 세션의 터미널 핸들이다
export type MainStuck = { stuck: Record<string, StuckNotice> }

// 형식이 다른 줄은 알린 적이 없는 것으로 보고 버린다
export function parseMainStuck(value: unknown): MainStuck {
  const stuck: Record<string, StuckNotice> = {}
  if (!isObject(value) || !isObject(value.stuck)) return { stuck }
  for (const [terminal, row] of Object.entries(value.stuck)) {
    if (!isObject(row) || typeof row.since !== "number" || !Array.isArray(row.told)) continue
    stuck[terminal] = { since: row.since, told: row.told.filter((to): to is string => typeof to === "string") }
  }
  return { stuck }
}
