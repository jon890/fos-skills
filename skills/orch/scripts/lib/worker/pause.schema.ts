// 머신 폴더 worker-pauses/<해시>.json 의 형식. 읽고 쓰는 곳은 lib/worker/pause.ts 이고, 루프가 하지 않는 일과 지우는 차례도 그 파일에 있다.
// 파일 이름은 dispatch id 의 SHA-256 이다
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/worker-pauses/<해시>.json",
  summary: "`orch worker pause` 로 멈춘 worker 의 표시라, 있는 동안 루프가 그 worker 를 다시 움직이지 않는다.",
  cleanup: "`orch worker unpause` 가 지운다. 그 dispatch 가 끝나거나 해제되면 `repo` 의 루프가 완료 보고를 확인하고 다음 틱에 지운다.",
}

export type Pause = {
  // 멈춘 dispatch id. 후속 지시나 다시 띄우기로 생긴 새 dispatch 는 물려받지 않는다
  dispatch: string
  // 그 dispatch 의 Run id. 모르면 빈 글이다
  run: string
  // 그 worker 를 띄운 기록이 있는 저장소. 부른 저장소에 기록이 없으면 worker 워크트리의 저장소이고, 모르면 빈 글이다
  repo: string
  // 멈춘 이유
  reason: string
  // 멈춘 ISO 시각
  at: string
  // dispatch 가 끝난 것을 루프가 처음 본 표시. 다음 틱에 파일을 지운다
  ended?: true
}

// dispatch 가 문자열이 아니거나 이유가 비었으면 null 이다. 나머지 칸은 없으면 빈 글로 읽는다
export function parsePause(value: unknown): Pause | null {
  const { dispatch, run, repo, reason, at, ended } = objectOr(value)
  if (typeof dispatch !== "string" || typeof reason !== "string" || !reason) return null
  return { dispatch, run: String(run ?? ""), repo: String(repo ?? ""), reason, at: String(at ?? ""), ...(ended === true ? { ended } : {}) }
}
