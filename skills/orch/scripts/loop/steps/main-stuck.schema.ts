// 머신 폴더의 main-stuck.json 의 형식. 읽고 쓰는 곳은 loop/steps/main-stuck.ts 다.
// 지워져도 멈춰 있는 세션의 알림이 한 번 더 갈 뿐이라 머신 폴더에 둔다. 파일 옆 잠금(main-stuck.json.lock)을 잡은 루프만 고친다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/main-stuck.json",
  summary: "메인 세션이 허락 화면이나 질문 화면에서 멈췄다고 알린 곳을 적어 같은 멈춤을 다시 알리지 않게 한다.",
  cleanup: "멈춤이 풀리면 다음 빠른 틱이 그 터미널의 줄을 지운다. 파일이 지워지면 아직 멈춰 있는 세션을 한 번 더 알린다.",
}

export type Tried = {
  // 마지막으로 보내기 시작한 시각(ms). 보내기 전에 적는다
  at: number
  // 보낸 횟수. 다시 보내는 간격을 늘리는 데 쓴다
  count: number
  // 갔는지 알 수 없게 끝난 횟수. 한도에 이르면 간 것으로 보고 told 로 옮긴다
  unsure: number
}

export type StuckNotice = {
  // 멈추기 시작한 시각(ms). Orca 의 stateStartedAt 이다. 이 값이 다르면 다른 멈춤이다
  since: number
  // 알림이 간 곳. `local` 은 이 컴퓨터의 알림이고 나머지는 상대 컴퓨터의 id 다.
  // 조용하다는 알림은 앞에 `quiet:` 를 붙여 따로 적는다(`quiet:local`). tried 의 키도 같다.
  // 멈췄다고 알린 뒤 창이 사라진 것을 확인하면 `local` 을 `quiet:local` 로 바꾼다. 새 창은 다시 알리고, 조용하다고는 또 알리지 않으려는 것이다.
  // 화면을 확인하지 못했다는 알림은 `unseen:local` 도 함께 적는다. 창이 사라져도 남아, 이 상태에서 다시 보내지 않는다
  told: string[]
  // 보내는 중이거나 보내지 못한 곳. 간격이 지나면 그곳에만 다시 보낸다
  tried: Record<string, Tried>
  // 상태는 그대로인데 화면에 창이 없는 것을 봤으면 null 이다. 그 뒤 창이나 조회 실패를 처음 보면 그 시각(ms)이고, 기다린 시간을 여기서부터 센다.
  // 창이 없는 것을 본 적이 없으면 칸이 없고 since 부터 센다
  windowFrom?: number | null
}

// 키는 멈춘 세션의 터미널 핸들이다
export type MainStuck = { stuck: Record<string, StuckNotice> }

function parseTried(value: unknown): Record<string, Tried> {
  const tried: Record<string, Tried> = {}
  if (!isObject(value)) return tried
  for (const [id, row] of Object.entries(value)) {
    if (isObject(row) && typeof row.at === "number" && typeof row.count === "number" && typeof row.unsure === "number") tried[id] = { at: row.at, count: row.count, unsure: row.unsure }
  }
  return tried
}

// 형식이 다른 줄은 알린 적이 없는 것으로 보고 버린다
export function parseMainStuck(value: unknown): MainStuck {
  const stuck: Record<string, StuckNotice> = {}
  if (!isObject(value) || !isObject(value.stuck)) return { stuck }
  for (const [terminal, row] of Object.entries(value.stuck)) {
    if (!isObject(row) || typeof row.since !== "number" || !Array.isArray(row.told)) continue
    stuck[terminal] = {
      since: row.since,
      told: row.told.filter((to): to is string => typeof to === "string"),
      tried: parseTried(row.tried),
      ...(typeof row.windowFrom === "number" || row.windowFrom === null ? { windowFrom: row.windowFrom } : {}),
    }
  }
  return { stuck }
}
