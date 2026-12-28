// `orch cleanup keep` 이 워크트리의 git 폴더에 적는 관리 기록의 형식. 읽고 쓰는 곳은 lib/cleanup/keep-records.ts 다.
import { isObject } from "../../core/json.ts"
import { waitTimeMs } from "../../core/step-ready.ts"

export const STORED = {
  path: "<공용 git 폴더>/worktrees/<이름>/orch-keep-until.json",
  summary: "`orch cleanup keep` 으로 건 남김 표시의 풀리는 조건이나 끝이 없다는 것과, 그것이 어느 잠금 파일의 것인지 적는다.",
  cleanup: "워크트리를 지우면 git 이 폴더째 지운다. 표시를 풀거나 다시 걸면 잠금 파일이 달라져 옛 기록은 쓰이지 않고, 조건을 주어 다시 표시하면 덮어쓴다.",
}

// 풀리는 조건. PR 은 표시할 때 상태를 답한 GitHub 의 호스트와 `주인/이름` 을 함께 적는다. at 은 `YYYY-MM-DD HH:MM`(이 컴퓨터 시각)이다.
// forever 는 끝이 없는 자리라 풀지도 알리지도 않는다. 이 칸을 모르는 옛 버전은 기록이 없는 것으로 읽어 표시를 풀지 않고 남긴다
export type KeepUntil = { pr: number; host: string; slug: string } | { at: string } | { forever: true }

export type KeepRecord = {
  // 워크트리의 실경로
  path: string
  // 사람이 준 이유. lock 의 이유 글에서 조건 꼬리표를 뺀 것이다
  reason: string
  until: KeepUntil
  // git 이 만든 잠금 파일(locked)의 inode 와 바뀐 시각(ns). 큰 수라 글로 적는다. 풀고 다시 걸면 바뀐다
  ino: string
  mtime_ns: string
}

const text = (value: unknown): value is string => typeof value === "string" && value !== ""

function parseUntil(value: unknown): KeepUntil | null {
  if (!isObject(value)) return null
  const { pr, host, slug, at, forever } = value
  if (forever !== undefined) return forever === true && pr === undefined && at === undefined ? { forever } : null
  if (at !== undefined) return pr === undefined && text(at) && waitTimeMs(at) !== null ? { at } : null
  return typeof pr === "number" && Number.isSafeInteger(pr) && pr > 0 && text(host) && text(slug) ? { pr, host, slug } : null
}

// 꼴이 다르면 null 이다. 읽는 쪽은 기록이 없는 것으로 보아 표시를 풀지 않는다
export function parseKeepRecord(value: unknown): KeepRecord | null {
  if (!isObject(value)) return null
  const { path, reason, ino, mtime_ns } = value
  const until = parseUntil(value.until)
  return until && text(path) && text(reason) && text(ino) && text(mtime_ns) ? { path, reason, until, ino, mtime_ns } : null
}
