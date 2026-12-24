// queue/open-pr-starts.json 의 형식. 읽고 쓰는 곳은 lib/launch/launch-queue.ts 다. 대기 목록 잠금 안에서만 쓴다.
// 열린 PR 상한(설정 pipeline.max_open_prs)을 켠 저장소에서만 생긴다. 상한이 세는 것 전체는 core/open-pr-limit.ts 머리 주석이 정한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "queue/open-pr-starts.json",
  summary: "열린 PR 상한에서 자리를 받았지만 아직 띄운 기록을 남기지 않은 새 작업을 적는다.",
  cleanup: "프로세스가 끝난 줄은 세지 않고, 다음 띄우기가 쓸 때 뺀다.",
}

export type Start = {
  // 지시서의 브랜치. 정하지 못했으면 지시서 경로, 지시서도 없으면 pid 다
  branch: string
  // 띄우기 프로세스
  pid: number
  // 그 프로세스의 시작 시각과 명령줄(lib/process.ts 의 identity). 같은 pid 를 물려받은 다른 프로세스를 구분한다
  identity: string
}

// 목록이 아니면 빈 목록이고, 형식이 다른 줄은 뺀다. 프로세스가 살아 있는지는 읽는 쪽이 본다
export function parseStarts(value: unknown): Start[] {
  const valid = (row: unknown): row is Start => isObject(row) && typeof row.branch === "string" && typeof row.pid === "number" && typeof row.identity === "string"
  return Array.isArray(value) ? value.filter(valid) : []
}
