// store/merge/gate-activity/<pid>.json 의 형식. 읽고 쓰는 곳은 lib/queue/gate-activity.ts 다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/gate-activity/<pid>.json",
  summary: "머지 전 검사(`orch queue gate --wait`)가 지금 CI 나 리뷰를 기다리는 터미널을 적어 보드가 그 worker 를 작업 중이 아니라 대기로 보이게 한다.",
  cleanup: "기다림 한 번이 끝날 때마다 그 프로세스가 지운다. 지우지 못하고 끝난 프로세스의 파일은 남고, 읽는 쪽이 프로세스 지문을 확인해 뺀다.",
}

export type GateActivity = {
  // 기다리는 프로세스. 파일 이름의 pid 와 같아야 읽는다
  pid: number
  // 그 프로세스의 시작 시각과 명령줄(lib/process.ts 의 identity)의 SHA-256. 지금 값과 다르면 pid 를 다시 받은 다른 프로세스다
  identity: string
  // 검사를 부른 터미널 핸들(`term_...`)
  terminal: string
  // 검사하는 PR 번호
  pr: string
}

// pid, terminal, pr 의 꼴이 다르면 null 이다. identity 는 읽는 쪽이 지금 프로세스와 비교하며 확인한다
export function parseGateActivity(value: unknown): GateActivity | null {
  if (!isObject(value)) return null
  const row = value as GateActivity
  if (!Number.isSafeInteger(row.pid) || row.pid < 1 || !/^term_[a-z0-9_-]+$/i.test(row.terminal) || !/^[1-9]\d*$/.test(row.pr)) return null
  return row
}
