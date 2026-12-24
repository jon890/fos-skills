// store/loop/movement.json 의 형식. 쓰는 곳은 loop/steps/movement.ts 의 「움직임 확인」 하나다. 틱 자식이 옆 파일에 쓴 뒤 이름을 바꾼다.
// 읽는 곳은 lib/advance/movement.ts 다. stalled-workers, orch-status 와 work-board 의 bin/worker-marks.ts 는 screens 만 읽는다.
// core/movement.ts 의 판정이 이 타입을 쓰는데 core 는 core 밖을 import 하지 못해 여기에 둔다.
// 판정하고 알리는 규칙은 lib/advance/movement.ts 머리 주석이 정한다.

import { objectOr } from "./json.ts"

export const STORED = {
  path: "store/loop/movement.json",
  summary: "상주 루프의 움직임 확인이 worker 화면이 마지막으로 바뀐 시각과 이미 알린 멈춤을 적는다.",
  cleanup: "파일은 지우지 않는다. 열린 dispatch 가 아닌 화면 기록과 지금 멈추지 않은 알림 기록은 그 틱에 뺀다. 워크트리 상태가 있는 재촉 기록은 dispatch 가 열려 있는 동안 둔다.",
}

export type Movement = {
  // dispatch 마다 화면 기록. worker 목록을 읽지 못한 Run 이 있는 틱은 아무것도 빼지 않는다
  screens: Record<string, ScreenMark>
  // dispatch 마다 알린 worker 멈춤. 목록을 읽지 못한 Run 의 기록은 그대로 둔다
  workers: Record<string, IdleRecord>
  // 보드 항목 id 마다 worker 없이 멈춘 단계
  stages: Record<string, StageRecord>
  // 보드 항목 id 마다 worker 를 기다리는 doing 항목. 비면 키를 쓰지 않는다
  idleItems?: Record<string, IdleItemRecord>
}

export type ScreenMark = {
  // 화면 끝 줄의 hash
  hash: string
  // 그 hash 를 처음 본 시각(ms)
  changedAt: number
  // 마지막으로 읽은 화면의 백그라운드 작업 표시(core/screen.ts 의 backgroundWork). 없으면 빠진다
  background?: string
}

export type IdleRecord = {
  run: string
  reason: "idle" | "exited"
  // 마지막으로 멈춤을 본 틱의 움직임 시각(ms). 모르면 null
  movedAt: number | null
  // 아래 셋은 idle 만 있다. 이 멈춤에서 worker 에게 이어 하라는 말을 보냈는지(선택 창이 떠 보내지 않고 넘긴 것도 참이다), 그 뒤 코디네이터에게 알렸는지.
  // 없으면 옛 기록이고 이미 알린 것으로 본다
  nudged?: boolean
  fired?: boolean
  // 재촉할 때의 Git HEAD 와 변경 파일 상태의 hash(lib/advance/movement.ts 의 worktreeState). 읽지 못했거나 옛 기록이면 없고, 그때는 움직임 시각으로 비교한다
  worktreeState?: string
}

export type StageRecord = {
  // 끝나지 않은 첫 단계의 글. 바뀌면 새로 센다
  step: string
  // 그 단계를 처음 본 시각(ms)
  since: number
  // 이미 알렸는지
  fired: boolean
}

export type IdleItemRecord = {
  // 처음 본 시각(ms). 단계 글만 바뀌면 이어 센다
  since: number
  // 이미 알렸는지
  fired: boolean
}

// 형식이 맞는 항목만 남긴다. 파일이 없거나 깨졌으면(null) 모든 칸이 빈 값이다
export function parseMovement(value: unknown): Required<Movement> {
  const body = objectOr(value)
  const screens: Record<string, ScreenMark> = {}
  for (const [k, v] of Object.entries(objectOr(body.screens))) {
    const e = objectOr(v)
    if (typeof e.hash !== "string" || typeof e.changedAt !== "number") continue
    screens[k] = typeof e.background === "string" && e.background ? { hash: e.hash, changedAt: e.changedAt, background: e.background } : { hash: e.hash, changedAt: e.changedAt }
  }
  const workers: Record<string, IdleRecord> = {}
  for (const [k, v] of Object.entries(objectOr(body.workers))) {
    const e = objectOr(v)
    if (typeof e.run !== "string" || (e.reason !== "idle" && e.reason !== "exited")) continue
    const movedAt = typeof e.movedAt === "number" ? e.movedAt : null
    workers[k] =
      e.reason === "idle"
        ? {
            run: e.run,
            reason: "idle",
            movedAt,
            nudged: typeof e.nudged === "boolean" ? e.nudged : true,
            fired: typeof e.fired === "boolean" ? e.fired : true,
            ...(typeof e.worktreeState === "string" ? { worktreeState: e.worktreeState } : {}),
          }
        : { run: e.run, reason: "exited", movedAt }
  }
  const stages: Record<string, StageRecord> = {}
  for (const [k, v] of Object.entries(objectOr(body.stages))) {
    const e = objectOr(v)
    if (typeof e.step === "string" && typeof e.since === "number" && typeof e.fired === "boolean") stages[k] = { step: e.step, since: e.since, fired: e.fired }
  }
  const idleItems = new Map<string, IdleItemRecord>()
  for (const [id, v] of Object.entries(objectOr(body.idleItems))) {
    const { since, fired } = objectOr(v)
    if (typeof since === "number" && Number.isFinite(since) && typeof fired === "boolean") idleItems.set(id, { since, fired })
  }
  return { screens, workers, stages, idleItems: Object.fromEntries(idleItems) }
}
