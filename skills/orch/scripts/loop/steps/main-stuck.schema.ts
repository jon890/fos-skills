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

// 창이 없는 것을 본 뒤의 관찰(ms). 새 창의 기다린 시간을 센다
export type Cleared = {
  // 창을 처음 본 시각
  seenFrom?: number
  // 이어진 조회 실패의 첫 시각과 마지막 시각
  unseenFrom?: number
  unseenAt?: number
}

export type StuckNotice = {
  // 멈추기 시작한 시각(ms). Orca 의 stateStartedAt 이다. 이 값이 다르면 다른 멈춤이다
  since: number
  // 알림이 간 곳. `local` 은 이 컴퓨터의 알림이고 나머지는 상대 컴퓨터의 id 다.
  // 조용하다는 알림은 `quiet:local`, 화면을 확인하지 못했다는 알림은 `unseen:local` 로 따로 적는다. tried 의 키도 같다.
  // 확인하지 못했다고 알리면 `local` 도 함께 적는다. 뒤에 창을 봐도 같은 멈춤이라 다시 알리지 않는다.
  // 창이 없는 것을 보면 `local` 을 `quiet:local` 로 바꾼다. 새 창은 다시 알리고 조용하다고는 또 알리지 않는다. `unseen:local` 은 남아 이 상태에서 다시 보내지 않는다
  told: string[]
  // 보내는 중이거나 보내지 못한 곳. 간격이 지나면 그곳에만 다시 보낸다
  tried: Record<string, Tried>
  // 상태는 그대로인데 화면에 창이 없는 것을 본 적이 있으면 있다. 창이 없는 것을 볼 때마다 빈 값으로 되돌린다
  cleared?: Cleared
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

function parseCleared(value: Record<string, unknown>): Cleared {
  const cleared: Cleared = {}
  for (const key of ["seenFrom", "unseenFrom", "unseenAt"] as const) {
    const at = value[key]
    if (typeof at === "number") cleared[key] = at
  }
  return cleared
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
      ...(isObject(row.cleared) ? { cleared: parseCleared(row.cleared) } : {}),
    }
  }
  return { stuck }
}
