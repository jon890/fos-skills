// 머신 폴더 worker-lists/<해시>.json 의 형식. 읽고 쓰는 곳은 lib/worker/workers.ts 의 loadMemory, saveMemory 이고, 기억을 쓰는 조건과 끝까지 다시 읽는 조건은 worker-pages.ts 머리 주석이 갖는다.
// 파일 이름은 Orca 실행 파일과 Run id 의 SHA-256 이다. 옆 파일에 쓴 뒤 rename 한다. 보드 창은 같은 모양을 메모리에만 둔다(lib/board-queries/board-worker-list.ts).
// 보드 창은 플러그인 host 에서 돌아 이 파일의 타입만 가져간다
import { isObject, objectOr } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/worker-lists/<해시>.json",
  summary: "Run 하나의 worker 목록을 끝까지 읽은 기억이라, 상주 루프의 틱과 살아 있는 worker 만 보는 명령이 끝난 기록을 다시 읽지 않게 한다.",
  cleanup: "쓸 때 7일 동안 고치지 않은 파일을 지운다. 지우면 다음 조회가 끝까지 읽는다.",
}

export type WorkerMemory = {
  // `worker-list` 가 낸 행. 순서도 그대로다
  rows: Record<string, unknown>[]
  // 끝까지 읽은 시각(ms). 첫 쪽만 새로 읽어 고친 기억도 앞의 시각을 지킨다
  readAt: number
}

// rows 가 목록이 아니거나, 행 하나라도 객체가 아니거나 dispatchId 가 비었거나, readAt 이 수가 아니면 null 이다
export function parseWorkerMemory(value: unknown): WorkerMemory | null {
  const { rows, readAt } = objectOr(value)
  return Array.isArray(rows) && rows.every((row) => isObject(row) && !!row.dispatchId) && typeof readAt === "number" ? { rows, readAt } : null
}
