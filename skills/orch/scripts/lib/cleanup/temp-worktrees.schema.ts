// store/workers/temp-worktrees/<이름>.json 의 형식. 읽고 쓰는 곳은 lib/cleanup/temp-records.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/workers/temp-worktrees/<이름>.json",
  summary: "`orch worktree temp-add` 로 만든 임시 워크트리를 누가 무엇에 쓰려고 어느 커밋으로 만들었고 언제 끝나는지 적는다.",
  cleanup: "워크트리가 사라지면 정리가 지운다. `orch cleanup discard` 로 버릴 때도 함께 지운다. 깨진 기록은 같은 이름으로 다시 만들 때 덮어쓴다.",
}

// 끝나는 조건. 이 저장소의 PR 하나나 worker 에게 맡긴 dispatch 하나다
export type TempUntil = { pr: number } | { dispatch: string }

export type TempRecord = {
  // 만들 때 준 이름에서 앞의 `temp-` 하나를 뺀 것. 파일 이름이 되므로 [A-Za-z0-9._-] 로만 쓰고 `.` 으로 시작하지 않는다
  name: string
  // 만들 때의 워크트리 실경로. `<주 checkout>/worktrees/<주 checkout 폴더 이름>/temp-<이름>` 이다. 저장소를 옮기면 정리가 새 경로로 고치기 전까지 옛 경로가 남으므로 기록은 이름과 marker 로 찾는다
  path: string
  // 처음 꺼낸 커밋의 해시
  sha: string
  // 만들 때 그 커밋이 원격에 있었는지. 확인하지 못했으면 false 다
  on_remote: boolean
  // 만든 시각(ISO 8601 UTC)
  at: string
  // 만든 쪽 세션. CLAUDE_CODE_SESSION_ID, ORCA_TERMINAL_HANDLE 가운데 먼저 있는 값이고 없으면 null
  session: string | null
  // 만든 쪽 코디네이터 Run. 없거나 읽지 못했으면 null 이다. 알림에 보이기만 한다
  run: string | null
  // 무엇에 쓰는지. 한 줄이다
  reason: string
  until: TempUntil
  // 만들 때 정한 임의의 값. 워크트리의 git 폴더에 있는 orch-temp-worktree 파일의 값과 같아야 이 기록이 그 워크트리의 것이다
  marker: string
}

function parseUntil(value: unknown): TempUntil | null {
  if (!isObject(value)) return null
  const { pr, dispatch } = value
  if (typeof pr === "number" && Number.isSafeInteger(pr) && pr > 0 && dispatch === undefined) return { pr }
  if (typeof dispatch === "string" && dispatch && pr === undefined) return { dispatch }
  return null
}

// session 과 run 을 뺀 칸이 하나라도 없거나 꼴이 다르면 null 이다. 읽는 쪽은 기록이 없는 것과 나눠 깨진 기록으로 본다
export function parseTempRecord(value: unknown): TempRecord | null {
  if (!isObject(value)) return null
  const { name, path, sha, on_remote, at, session, run, reason, marker } = value
  const until = parseUntil(value.until)
  if (typeof name !== "string" || typeof path !== "string" || typeof sha !== "string" || typeof on_remote !== "boolean" || typeof at !== "string") return null
  if (typeof reason !== "string" || typeof marker !== "string" || !marker || !until) return null
  return { name, path, sha, on_remote, at, session: typeof session === "string" ? session : null, run: typeof run === "string" ? run : null, reason, until, marker }
}
