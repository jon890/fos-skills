// queue/launch-wait.json 항목의 waitBoard 칸의 형식. 대기 항목이 기다리는 동안과 시작하면서 보드에 한 일을 적는다. 세션 없이 끝나거나 시작하지 않고 빠지면 이 칸을 보고 그 일만 되돌린다.
// 만들고 고치는 곳은 board.ts, 대기 목록을 읽고 쓰는 곳은 lib/launch/launch-queue.ts 다. 클라우드에서 시작한 작업은 cloud-sessions.json 의 row 사본에 이 칸을 담는다.
// 항목의 나머지 칸은 lib/launch/launch-wait-row.ts 의 LaunchWait 가 정의한다.
import type { Item } from "../../../../../modules/work-board/ops.ts"
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "queue/launch-wait.json#waitBoard",
  summary: "대기 목록의 항목이 보드에 올린 작업과 바꾼 칸을 적어, 시작하지 않고 끝나면 그 일만 되돌리게 한다.",
  cleanup: "대기 항목이 목록에서 빠질 때 함께 없어진다. 시작하지 않고 빠진 항목은 보드를 되돌린 뒤에 없앤다. 기다리는 사이 지시서의 board 를 고쳤으면 이 칸만 지우고 다시 올린다.",
}

export type WaitBoard = {
  // 보드 항목의 id
  item: string
  // 올릴 때의 항목 상태
  status: string
  // 있던 항목에 이번에 적은 브랜치
  branch?: string
  // 이번에 만든 항목의 만든 직후 모습. 있던 항목이면 없다
  copy?: Item
  saved?: SavedIssue
  // 올릴 때 지시서의 board 지정(JSON 글). 기다리는 사이 고쳤는지 본다
  asked?: string
  // 시작하면서 항목을 바꿨다는 표시. 세션 없이 끝나 되돌리면 지운다. steps 는 기본 단계도 넣었는지이고, 구현 단계의 시작이면 바꾼 칸을 stage 에 적는다
  begun?: { steps: boolean; stage?: StageStart }
}

// 구현 단계의 시작이 바꾼 것
export type StageStart = {
  // 배정을 담은 worker 줄의 이름
  row: string
  // 바뀐 칸의 앞 값과 뒤 값. to 가 없으면 쓰기 전이거나 쓰다 끊긴 것이다
  from: Record<string, unknown>
  to?: Record<string, unknown>
  // 시작할 때 이미 있던 worker 줄의 이름과 pr 칸. 되돌릴 때 그 뒤에 붙은 것과 구분한다. 옛 기록에는 없다
  had?: { rows: string[]; pr: string }
}

// 만든 항목에 연결한, 띄우기가 준비한 이슈. 대기 항목의 cloud 칸은 맥의 차례로 넘어가면 지워져 따로 둔다
export type SavedIssue = { key: string | null; issue: string | null }

const validHad = (value: unknown): boolean => isObject(value) && Array.isArray(value.rows) && value.rows.every((one) => typeof one === "string") && typeof value.pr === "string"

const validStage = (value: unknown): boolean =>
  value === undefined ||
  (isObject(value) && typeof value.row === "string" && isObject(value.from) && (value.to === undefined || isObject(value.to)) && (value.had === undefined || validHad(value.had)))

// 칸이 없는 옛 항목도 맞는 형식이다. 거짓이면 대기 목록을 읽는 쪽이 목록 전체를 읽지 못한 것으로 본다. 모르는 칸은 보지 않는다
export const validWaitBoard = (value: unknown): boolean =>
  value === undefined ||
  (isObject(value) &&
    typeof value.item === "string" &&
    typeof value.status === "string" &&
    [value.branch, value.asked].every((one) => one === undefined || typeof one === "string") &&
    (value.begun === undefined || (isObject(value.begun) && typeof value.begun.steps === "boolean" && validStage(value.begun.stage))) &&
    (value.copy === undefined || (isObject(value.copy) && typeof value.copy.id === "string")) &&
    (value.saved === undefined || (isObject(value.saved) && [value.saved.key, value.saved.issue].every((one) => one === null || typeof one === "string"))))
