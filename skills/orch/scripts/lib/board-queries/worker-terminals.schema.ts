// 머신 폴더 worker-terminals/<해시>.json 의 형식. 읽고 쓰는 곳은 lib/board-queries/board-worker-terminal.ts 이고, 목록을 얼마나 쓰고 언제 다시 만드는지도 그 파일에 있다.
// 파일 이름은 Orca 실행 파일 경로의 SHA-256 앞 16자다. 다시 만들 때 rename 으로 바꾼다
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/worker-terminals/<해시>.json",
  summary: "이 맥의 모든 worker 터미널 handle 이고, 보드 창들이 자기가 worker 인지 다시 볼 때 함께 쓴다.",
  cleanup: "지우지 않고 다시 만들 때 덮어쓴다.",
}

export type Snapshot = {
  // 목록을 만든 시각(ms). 만든 적이 없으면 0 이다
  at: number
  // worker 터미널의 handle
  handles: string[]
  // at 뒤에 다시 만들지 못한 시각(ms). 만드는 데 성공하면 0 이다
  failedAt: number
  // 만들지 못한 까닭이 Orca 조회 시간 초과인지
  timeout: boolean
}

// 두 시각이 수가 아니거나 handles 가 목록이 아니면 null 이다. 문자열이 아닌 handle 은 뺀다
export function parseSnapshot(value: unknown): Snapshot | null {
  const { at, handles, failedAt, timeout } = objectOr(value)
  if (typeof at !== "number" || typeof failedAt !== "number" || !Array.isArray(handles)) return null
  return { at, handles: handles.filter((h): h is string => typeof h === "string"), failedAt, timeout: timeout === true }
}
