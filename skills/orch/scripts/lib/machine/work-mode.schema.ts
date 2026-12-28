// 머신 폴더의 work-mode.json 의 형식. 읽고 쓰는 곳은 lib/machine/work-mode.ts 다.
// 파일이 없거나 깨졌거나 꺼질 시각이 지났으면 꺼진 것이다. 모든 저장소의 루프와 띄우기가 이 파일 하나를 읽는다. 옆의 잠금(work-mode.json.lock)을 잡고 고치고, 옆 파일에 쓴 뒤 rename 한다. 읽을 때는 잠그지 않는다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/work-mode.json",
  summary: "출근 모드를 켠 시각, 꺼질 시각, 켠 저장소를 적고 모든 저장소의 루프와 띄우기가 읽는다.",
  cleanup: "`orch work off` 가 지운다. 꺼질 시각이 지나면 상주 루프 하나가 메인 세션에 알리고 지운다. 지워도 출근 모드가 꺼질 뿐이다.",
}

const DAY_MS = 24 * 60 * 60 * 1000

export type WorkMode = {
  // 켠 시각(ms). 켜진 구간을 가리는 표시로도 쓴다(대기 항목의 workAt). 꺼질 시각만 바꾸면 그대로 둔다
  at: number
  // 꺼질 시각(ms). 켠 날 안의 시각이다
  until: number
  // 켠 저장소의 주 checkout. 저장소 밖에서 켰으면 그 폴더다
  repo: string
  // 저절로 꺼진 것을 아직 알리지 못한 저장소와 처음 실패한 시각(ms). 꺼질 시각이 지난 파일에만 있고, 상주 루프가 다음 틱에 그 저장소에만 다시 알린다
  left?: { repos: string[]; since: number }
}

// 형식이 다르거나 하루보다 긴 구간이면 null 이다. 깨진 시각 때문에 며칠씩 켜져 있지 않게 한다
export function parseWorkMode(value: unknown): WorkMode | null {
  if (!isObject(value)) return null
  const { at, until, repo } = value
  if (typeof at !== "number" || typeof until !== "number" || !Number.isFinite(at) || !Number.isFinite(until) || typeof repo !== "string") return null
  if (until <= at || until - at > DAY_MS) return null
  const left = isObject(value.left) && Array.isArray(value.left.repos) && Number.isFinite(value.left.since) ? value.left : null
  const repos = (left?.repos as unknown[] | undefined)?.filter((path) => typeof path === "string") ?? []
  return { at, until, repo, ...(left ? { left: { repos, since: left.since as number } } : {}) }
}
