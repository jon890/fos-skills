// 머신 폴더의 orphan-repos.json 의 형식. 읽고 쓰는 곳은 lib/cleanup/orphan-repos.ts 이고, 적는 단계는 loop/steps/orphan-repos.ts 다.
// 판정과 알린 시각은 여기 두지 않는다. 그 저장소의 orphans.json(lib/cleanup/orphans.schema.ts)에 있다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/orphan-repos.json",
  summary: "루프가 꺼진 다른 저장소의 주인 없는 것을 대신 볼 때 저장소마다 마지막으로 본 시각을 적어 오래 못 본 순서로 보게 한다.",
  cleanup: "Orca 의 저장소 목록에서 빠진 저장소의 항목을 다음 차례에 지운다. 지워도 된다. 지우면 한 번 일찍 다시 본다.",
}

export type RepoTurn = {
  // 판정을 시작한 ISO 시각. 자식을 띄우기 전에 적어, 늘 실패하는 저장소가 다른 저장소를 막지 않게 한다
  checked_at: string
  // 그때 건너뛴 이유. 건너뛰지 않았으면 없다
  skipped?: string
  // 삭제가 기한에 걸려 다음 틱에 30분을 기다리지 않고 먼저 볼 것이면 true. 그렇게 본 차례에는 다시 적지 않는다
  deferred?: true
}

// 열쇠는 주 checkout 의 실제 경로다
export type RepoTurns = Record<string, RepoTurn>

export type OrphanRepos = { repos: RepoTurns }

// 꼴이 다르면 본 적이 없는 것으로 읽고, 시각이 없는 항목은 뺀다
export function parseTurns(value: unknown): RepoTurns {
  if (!isObject(value) || !isObject(value.repos)) return {}
  return Object.fromEntries(Object.entries(value.repos).filter(([, turn]) => isObject(turn) && typeof turn.checked_at === "string")) as RepoTurns
}
