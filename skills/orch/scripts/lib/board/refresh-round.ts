import { readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { parseRound, type RefreshRound } from "./refresh-round.schema.ts"
import type { State } from "./refresh-state.schema.ts"

type Store = { dir: string }
const file = (store: Store) => join(store.dir, "round.json")

// 화면은 회차 잠금을 기다리지 않는다. 시한이 지난 진행 기록은 중단으로 보이고 재시도도 반드시 잠금 안에서 시작한다.
export function readRefreshRound(store: Store): RefreshRound | null {
  try {
    const round = parseRound(JSON.parse(readFileSync(file(store), "utf8")))
    if (round && round.phase !== "finished" && Date.now() >= round.deadline) return { ...round, phase: "interrupted" }
    return round
  } catch (e) {
    if (e instanceof SyntaxError || (e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}

export function saveRefreshRound(store: Store, round: Omit<RefreshRound, "missed">, state: State | null) {
  const missed: RefreshRound["missed"] = []
  for (const [key, r] of Object.entries({ ...state?.results, ...state?.tasks })) {
    if (r?.status === "failed" || r?.status === "deferred") missed.push({ key, status: r.status, ...(r.reason !== undefined ? { reason: r.reason } : {}), ...(r.at !== undefined ? { at: r.at } : {}) })
  }
  const snapshot = { ...round, missed }
  writeFileAtomic(file(store), JSON.stringify(snapshot), { mode: 0o600 })
  return snapshot
}
