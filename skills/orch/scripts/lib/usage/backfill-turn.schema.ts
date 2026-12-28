// 머신 폴더 routing-backfill.json 의 형식. 읽고 쓰는 곳은 backfill-turn.ts 다. 여러 저장소의 루프가 함께 쓰므로 옆 잠금(routing-backfill.json.lock) 안에서 다시 읽고 바꾼다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/routing-backfill.json",
  summary: "지난 클라우드 PR 의 처리 기록을 채운 저장소와 시각을 적어, 이 컴퓨터의 여러 저장소가 같은 때 채우지 않고 차례로 채우게 한다.",
  cleanup: "새로 적을 때 하루가 지난 저장소를 뺀다. 지워도 된다.",
}

// filledAt 은 마지막으로 채우기 시작한 시각(ms)이고 없으면 0 이다. wantedAt 은 그 뒤 차례를 얻지 못한 마지막 시각(ms)이고, 채우면 0 이 된다
export type BackfillTurn = { filledAt: number; wantedAt: number }

// 열쇠는 저장소의 실제 경로다. 형식이 다른 항목은 뺀다
export function parseBackfillTurns(value: unknown): Record<string, BackfillTurn> {
  if (!isObject(value)) return {}
  return Object.fromEntries(
    Object.entries(value).flatMap(([repo, turn]) =>
      isObject(turn) && Number.isFinite(turn.filledAt) && Number.isFinite(turn.wantedAt) ? [[repo, { filledAt: Number(turn.filledAt), wantedAt: Number(turn.wantedAt) }]] : [],
    ),
  )
}
