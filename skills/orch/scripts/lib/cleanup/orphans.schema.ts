// store/notices/orphans.json 의 형식. 읽고 쓰는 곳은 lib/cleanup/orphan-record.ts 다.
import { isObject } from "../../core/json.ts"
import type { Verdict } from "./orphan-judge.ts"

export const STORED = {
  path: "store/notices/orphans.json",
  summary: "주인 없이 남은 워크트리와 브랜치마다 판정과, 처음 본 시각, 알린 시각, 지울 예정 시각을 적는다.",
  cleanup: "주인이나 남김 표시가 확인되거나 대상이 사라지면 그 항목을 지운다.",
}

// 알림과 이력에 쓸 대상의 사실
export type OrphanInfo = {
  // 워크트리의 실경로. 폴더가 지워졌어도 등록이 남았으면 그 경로다. 워크트리 없이 브랜치만 남았으면 null
  path: string | null
  branch: string
  // 브랜치 끝 커밋의 해시
  tip: string
  // 기준 브랜치보다 앞선 커밋 수. 읽지 못했으면 null
  ahead: number | null
  // 커밋 안 된 파일 수. 워크트리가 없거나 읽지 못했으면 null
  dirty: number | null
  // 마지막 커밋 시각(ISO 8601 UTC). 읽지 못했으면 null
  lastCommitAt: string | null
  // 지우면 잃어서 남길 무시 파일의 상대 경로
  kept: string[]
  // 끊긴 dispatch id. 이어 가는 명령에 쓴다
  lost: string[]
}

// 대상 하나. 처음부터 주인을 확인하지 못한 대상은 branch, path, verdict, reasons 만 있다
export type Entry = Partial<OrphanInfo> & {
  // 마지막 판정. owned 와 marked 는 항목을 지우므로 적히지 않는다
  verdict: Verdict["kind"]
  // 그렇게 판정한 이유. 사람이 읽는 글이다
  reasons: string[]
  // 처음 주인이 없어진 시각(ISO 8601 UTC, 아래 시각도 같다). 지문이 바뀌면 새로 잡는다. 유예를 여기서부터 센다
  first_seen?: string
  // 모름이 아닌 마지막 확인 시각
  checked_at?: string
  // 루프가 멈췄다가 다시 돈 시각. 여기서부터 한동안 지울 예정으로 적지 않는다
  resumed_at?: string
  // 대상의 내용이 바뀌었는지 보는 지문. 읽지 못한 확인은 앞 지문을 둔다
  fingerprint?: string
  // ORPHAN-KEPT 로 알린 시각. 있으면 다시 알리지 않는다
  notified_at?: string
  // 지울 예정으로 적은 시각
  would_delete_at?: string
}

// 열쇠는 워크트리의 실경로나 `branch:<이름>`
export type Entries = Record<string, Entry>

export type Orphans = { entries: Entries }

// 형식이 다르면 던진다. 빈 기록으로 보고 덮으면 이미 알린 것을 다시 알린다
export function parseOrphans(value: unknown): Orphans {
  if (!isObject(value) || !isObject(value.entries)) throw new Error("주인 없는 대상 기록(orphans.json)의 형식이 다르다")
  return value as Orphans
}
