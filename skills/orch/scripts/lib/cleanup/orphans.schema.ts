// store/notices/orphans.json 의 형식. 읽고 쓰는 곳은 lib/cleanup/orphan-record.ts 다.
import { isObject } from "../../core/json.ts"
import type { KeptCause, KeptWhy, Verdict } from "./orphan-judge.ts"

export const STORED = {
  path: "store/notices/orphans.json",
  summary: "주인 없이 남은 워크트리와 브랜치, 임시 워크트리마다 판정과, 처음 본 시각, 알린 시각, 지울 예정 시각을 적고, 남김 표시마다 표시한 때와 알린 시각을 적는다.",
  cleanup: "주인이나 남김 표시가 확인되거나 대상이 사라지면 그 항목을 지운다. 남김 표시가 풀리면 그 표시의 기록도 지운다.",
}

// 알림과 이력에 쓸 대상의 사실
export type OrphanInfo = {
  // 워크트리의 실경로. 폴더가 지워졌어도 등록이 남았으면 그 경로다. 워크트리 없이 브랜치만 남았으면 null
  path: string | null
  // 임시 워크트리면 빈 글이다
  branch: string
  // 브랜치 끝 커밋의 해시. 임시 워크트리면 HEAD 다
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

// 임시 워크트리에만 있는 사실
export type TempInfo = {
  // 생성 기록에 적힌, 만든 Run 과 용도. 기록이 없으면 null
  run: string | null
  reason: string | null
  // 원격에 없는 커밋의 해시. 최근 것부터 10개까지다
  left: string[]
  // 원격에 있는지 확인하지 못했거나 10개를 넘어 확인하지 않은 커밋 수
  rest: number
  // 남긴 까닭의 갈래. 지울 대상이면 null
  why: KeptWhy | null
}

// 임시 워크트리의 시각(ISO 8601 UTC)
export type TempTimes = {
  // 주인 없이 처음 본 때. 쓰거나 내용이 바뀌어도 두고, 하루가 지나면 알림에 넣는다
  unowned_since: string
  // 마지막으로 쓴 때. 처음부터 주인을 확인하지 못했으면 없다. 하루의 유예를 여기서부터 센다.
  // first_seen 에 적지 않는 것은 옛 버전의 루프가 그 칸을 보고 ORPHAN-KEPT 로 알리기 때문이다
  used_at?: string
  // 생성 기록의 PR 이나 dispatch 가 끝난 것을 확인했으면 true. 뒤에 끝나지 않은 것이 되면 그 사이 이어 띄운 것이라 하루를 다시 센다
  ended?: true
  // 끊겼거나, 실패나 포기로 닫혔거나, Orca 목록에 없는, 그 워크트리의 dispatch. 새것을 처음 보면 하루를 다시 센다. 이 가운데 하나라도 있으면 ended 여도 하루를 기다린다
  cut?: string[]
}

// 대상 하나. 처음부터 주인을 확인하지 못한 대상은 branch, path, verdict, reasons 만 있다
export type Entry = Partial<OrphanInfo> & {
  // 마지막 판정. owned 와 marked 는 항목을 지우므로 적히지 않는다
  verdict: Verdict["kind"]
  // 그렇게 판정한 이유. 사람이 읽는 글이다
  reasons: string[]
  // 임시 워크트리에만 있다. 아래에서 checked_at, resumed_at, fingerprint, would_delete_at 만 함께 쓴다
  temp?: TempInfo & TempTimes
  // 기다려도 풀리지 않는 모름의 이유. 깨진 기록 파일의 경로가 든다. 없으면 없다
  stuck?: string[]
  // 남긴 까닭의 갈래. 하루 셈을 이것으로 묶는다. 지울 대상이면 없다
  cause?: KeptCause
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
  // 지울 예정으로 적은 시각. auto_since 가 없으면 지우지 않던 버전이 적은 것이라 쓰지 않는다
  would_delete_at?: string
  // 스스로 지우는 버전이 모름이 아닌 판정으로 처음 본 시각. 유예는 이때보다 일찍 시작하지 않는다.
  // 지우지 않던 버전은 이 칸을 모르고 항목을 새로 써서 떨어뜨린다. 그러면 유예를 다시 센다
  auto_since?: string
  // 기준에 없는 커밋을 보관하고 지울 대상으로 처음 본 시각. 유예는 이때보다 일찍 시작하지 않는다. 남은 작업이 되면 지우고, 사용 중인 동안에는 둔다
  save_since?: string
  // 마지막으로 지우려 한 시각. 오래 막힌 것이 다른 것의 차례를 막지 않게 순서를 정할 때 쓴다
  tried_at?: string
  // 지우려다 막힌 이유(저장소 핸들러의 거부, 삭제 실패). 다음 시도가 막히지 않으면 이 칸을 지운다
  blocked?: string
}

// 열쇠는 워크트리의 실경로나 `branch:<이름>`
export type Entries = Record<string, Entry>

export type Orphans = {
  entries: Entries
  // TEMP-WORKTREE-KEPT 를 마지막으로 보낸 시각(ISO 8601 UTC). 저장소에서 하루에 한 번만 보낸다
  temp_notified_at?: string
  // 읽지 못한 주인 기록(owner-records.ts) 때문에 지우지 않는다고 마지막으로 알린 시각(ISO 8601 UTC). 하루에 한 번만 보낸다
  records_notified_at?: string
  // 하루 셈을 마지막으로 낸 시각(ISO 8601 UTC)과 그때 남아 있던 수. 낼 것이 없던 날에도 새로 적어 다음 날과 견준다
  daily?: { at: string; kept: number }
  // 마지막 하루 셈 뒤에 스스로 지운 것
  removed?: RemovedCount
  // 지금 있는 남김 표시. 열쇠는 워크트리의 실경로다. 없으면 칸이 없다
  marks?: Marks
  // 표시의 이유에 적힌 PR 의 상태를 마지막으로 물은 시각(ISO 8601 UTC). 실패했어도 적어, 저장소에서 하루에 한 번만 묻는다
  mark_prs_at?: string
  // 마지막 TEMP-WORKTREE-KEPT 뒤에 조건이 차서 루프가 푼 표시
  unmarked?: Unmarked[]
  // 조건이 차서 루프가 표시를 푼 워크트리의 실경로와 그 시각(ISO 8601 UTC). 하루 동안 유예 없이 지우는 길을 막는다. 하루가 지나거나, 워크트리가 사라지거나, 다시 표시하면 지운다
  released?: Record<string, string>
}

// 남김 표시(git worktree lock) 하나. 조건을 읽고 판정하는 곳은 lib/cleanup/keep-until.ts 다
export type KeptMark = {
  // lock 의 이유 글 전체. 바뀌었으면 다른 표시다
  lock: string
  // 표시한 때(ISO 8601 UTC). git 이 적은 lock 파일의 시각이고, 읽지 못했으면 정리가 처음 본 때다
  since: string
  // 저절로 풀리지 않는 까닭. 풀릴 조건을 기다리거나 상태를 읽지 못했으면 없다
  stuck?: string
  // 조건 없는 표시의 이유에 적힌 이 저장소의 PR 이 모두 머지되거나 닫혔으면 그 PR 과 상태. 읽지 못했거나 열린 것이 있으면 없다
  ended?: string
  // 알린 시각. 있으면 오래 남았다고 다시 알리지 않는다
  notified_at?: string
  // ended 를 알린 시각. 있으면 이 표시를 다시 알리지 않고 PR 도 다시 묻지 않는다
  ended_notified_at?: string
}
export type Marks = Record<string, KeptMark>
// until 은 찬 조건이다
export type Unmarked = { path: string; reason: string; until: string; at: string }

// 스스로 지운 수를 까닭마다 센 것과, 보관한 커밋을 되살리는 명령.
// base 는 커밋이 기준 브랜치에 있던 것, remote 는 원격에 있던 것, local 은 이 컴퓨터에만 있어 보관한 것이다
export type RemovedCause = "base" | "remote" | "local"
export type RemovedCount = Record<RemovedCause, number> & { restore: string[] }

// 형식이 다르면 던진다. 빈 기록으로 보고 덮으면 이미 알린 것을 다시 알린다
export function parseOrphans(value: unknown): Orphans {
  if (!isObject(value) || !isObject(value.entries)) throw new Error("주인 없는 대상 기록(orphans.json)의 형식이 다르다")
  return value as Orphans
}
