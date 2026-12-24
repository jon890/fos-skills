// 머신 폴더 worker-holds/<해시>.json 의 형식. 읽고 쓰는 곳은 lib/advance/movement.ts 의 workerHold, recordWorkerHold 이고, 쓰는 명령은 `orch worker send` 다.
// 파일 이름은 dispatch id 의 SHA-256 이다. 같은 머신의 다른 저장소에서 메시지를 보내도 그 worker 를 보는 루프가 같은 기록을 읽는다
import { objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/worker-holds/<해시>.json",
  summary: "`orch worker send` 가 전달한 대기 조건이라, 있는 동안 루프가 그 worker 에게 재촉을 보내지 않는다.",
  cleanup: "같은 dispatch 에 새 대기 조건 없이 메시지를 전달하면 지운다.",
}

export type WorkerHold = {
  // worker 가 기다리는 조건의 글
  condition: string
}

// 대기 조건이 비었거나 문자열이 아니면 null 이다
export function parseWorkerHold(value: unknown): WorkerHold | null {
  const { condition } = objectOr(value)
  return typeof condition === "string" && condition ? { condition } : null
}
