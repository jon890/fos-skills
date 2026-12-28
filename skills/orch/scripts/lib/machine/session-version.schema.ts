// 머신 폴더 session-versions/<세션이나 상주 루프의 pid>.json 의 형식. 읽고 쓰는 곳은 lib/machine/session-version.ts 이고, 쓰는 때와 pid 를 다시 쓴 세션을 가리는 법도 그 파일에 있다.
// 상태 파일을 새 자리로 옮겨도 되는지 보는 lib/layout/move-check.ts 와 작업 폴더의 이름을 바꿔도 되는지 보는 lib/layout/folder-check.ts 가 읽는다. 표시가 없으면 옛 버전으로 볼 뿐이다
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/session-versions/<pid>.json",
  summary: "도는 세션과 상주 루프가 쓰는 플러그인 버전과, 작업 폴더의 이동을 아는지다.",
  cleanup: "그 프로세스가 끝난 뒤 다른 표시를 쓸 때 지운다.",
}

export type SessionMark = {
  // 표시를 쓴 ISO 시각. 프로세스의 시작 시각이 이보다 늦으면 pid 를 다시 쓴 다른 세션이다
  marked_at: string
  // 표시를 쓴 훅의 플러그인 버전
  hook: string
  // 그 환경에서 `orch` 명령이 고르는 번들의 버전. 고르지 못하면 null 이다
  orch: string | null
  // 작업 폴더의 이동을 아는지(lib/layout/folder-move.ts 가 있는 번들인지). self 는 표시를 쓴 코드만, all 은 `orch` 명령이 고르는 번들도 안다.
  // 이 칸을 모르는 버전이 쓴 표시에는 없다. 버전 번호로 비교하지 않는 것은 저장소 checkout 에서 도는 코드의 번호가 설치본과 다르기 때문이다
  folder?: "self" | "all"
}

// marked_at 이나 hook 이 문자열이 아니면 null 이다. 문자열이 아닌 orch 는 null 로 읽는다
export function parseSessionMark(value: unknown): SessionMark | null {
  const mark = objectOr(value)
  if (typeof mark.marked_at !== "string" || typeof mark.hook !== "string") return null
  return { marked_at: mark.marked_at, hook: mark.hook, orch: typeof mark.orch === "string" ? mark.orch : null, ...(mark.folder === "self" || mark.folder === "all" ? { folder: mark.folder } : {}) }
}
