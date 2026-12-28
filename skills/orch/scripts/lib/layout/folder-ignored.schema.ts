// 머신 폴더의 folder-ignored-sessions.json 의 형식. 읽고 쓰는 곳은 lib/layout/folder-process.ts 다.
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/folder-ignored-sessions.json",
  summary: "작업 폴더를 옮길 때 옛 버전으로 세지 않기로 한 세션의 pid 와 시작 시각을 적는다.",
  cleanup: "끝난 세션의 줄은 다음에 쓸 때 지운다. 파일을 지워도 그 세션을 다시 셀 뿐이다.",
}

// 열쇠는 pid, 값은 프로세스의 시작 시각(epoch ms)이다
export type IgnoredSessions = Record<string, number>

export function parseIgnoredSessions(value: unknown): IgnoredSessions {
  return Object.fromEntries(Object.entries(objectOr(value)).filter((row): row is [string, number] => /^\d+$/.test(row[0]) && Number.isFinite(row[1])))
}
