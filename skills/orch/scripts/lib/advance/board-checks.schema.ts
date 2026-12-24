// store/board/board-checks.json 의 형식. 읽고 쓰는 곳은 lib/advance/step-checks.ts 다. 파일 옆 잠금 안에서 읽고 고쳐 rename 한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/board/board-checks.json",
  summary: "보드 단계에 붙인 배포 뒤 확인마다 배포를 본 시각과 마지막 실행 결과, 알림과 통과 여부를 적는다.",
  cleanup: "보드에 없는 정의의 기록은 쓸 때 지운다.",
}

// 시각은 모두 ISO 8601 UTC 다
export type CheckRecord = {
  // 배포 성공을 처음 본 시각. 배포 설정이 없으면 머지 시각이다. 그 전에는 null 이고 명령을 돌리지 않는다
  deployedAt: string | null
  lastRunAt: string | null
  // 마지막 실행의 종료 코드. 돌리지 않았거나 종료 코드 없이 끝났으면 null
  lastCode: number | null
  // 마지막 실행의 출력. 끝 2000자만 남긴다
  lastOutput: string
  // 한 번 알린 거절 이유. 같은 이유는 다시 알리지 않는다
  refused: string | null
  // 실패나 닫힌 PR 을 알린 시각
  notified: string | null
  // 알린 뒤 멈췄다. 다시 붙일 때까지 돌리지 않는다
  stopped: boolean
  passed: boolean
  // 통과한 미러 줄의 할 일 끝내기. pending 이면 다음 틱에 다시 부른다. 미러 줄이 아니면 null
  followup: "pending" | "done" | null
}

export type BoardChecks = {
  // 열쇠는 `<보드 실경로>#<항목>#<attachedAt>` 이다. attachedAt 은 정의를 붙인 시각이고 정의마다 다르다. 다시 붙이면 새 기록이 되어 처음부터 센다.
  // 단계 번호는 열쇠에 넣지 않는다. clear-done 이 번호를 다시 매겨도 멈춘 확인이 다시 돌지 않게 하려는 것이다
  checks: Record<string, CheckRecord>
}

export const emptyRecord = (): CheckRecord => ({ deployedAt: null, lastRunAt: null, lastCode: null, lastOutput: "", refused: null, notified: null, stopped: false, passed: false, followup: null })

// checks 가 객체가 아니면 던진다. 객체가 아닌 기록은 빼고, 없는 칸은 빈 값으로 채운다
export function parseBoardChecks(value: unknown): BoardChecks {
  if (!isObject(value) || !isObject(value.checks)) throw new Error("배포 뒤 확인 상태가 객체가 아니다")
  const checks: BoardChecks["checks"] = {}
  for (const [key, record] of Object.entries(value.checks)) if (isObject(record)) checks[key] = { ...emptyRecord(), ...(record as Partial<CheckRecord>) }
  return { checks }
}
