// store/merge/queue-join/<merge-with-finish pid>/<PR>.json 의 형식. 읽고 쓰는 곳은 queue/steps/join.ts 고, 직접 건 큐는 queue/steps/handover.ts 가 쓴다.
// 폴더 이름의 pid 는 PR 을 받는 큐를 띄운 merge-with-finish 다. 같은 폴더의 reply.json 도 이 모양이다(queue-join-reply.schema.ts)
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/merge/queue-join/<merge-with-finish pid>/<PR>.json",
  summary: "도는 머지 큐에 넘긴 PR 하나와 그 큐가 적은 결과다.",
  cleanup: "큐를 띄운 `merge-with-finish` 가 큐가 끝나면 폴더째 지운다.",
}

//   pending   큐가 받기를 기다린다
//   merged    머지했다
//   declined  앞지르기 조건에 못 미쳤거나 받지 않았다
//   held      머지 확인에서 멈췄다. 직접 건 큐가 넘긴 PR 은 머지 전 명령을 낸 뒤에 멈춘 것만 held 이고,
//             나머지는 그 큐가 제 차례에 다시 판정하도록 declined 다(queue/steps/gate.ts 의 judgedAgain)
export type JoinStatus = "pending" | "merged" | "declined" | "held"

const STATUSES: readonly JoinStatus[] = ["pending", "merged", "declined", "held"]

// 큐가 결과와 함께 적는 칸. 직접 건 큐가 종료 코드와 다음 처리를 정하는 데 쓴다. 없어도 읽는다
export type JoinOutcome = {
  // 머지 전 명령을 끝까지 마친 HEAD 와 base. 넘긴 쪽이 이어 처리하거나 다른 큐에 다시 넘길 때 같은 HEAD 에 다시 내지 않는다.
  // 다시 넘길 때는 넘기는 쪽이 적는다
  ran?: { head: string; base: string }
  // held 가운데 큐가 정리 전에 한 번 다시 판정하는 보류(queue/steps/select.ts 의 retryItems)다
  retry?: true
  // held 의 이유가 충돌이다
  conflict?: true
  // 머지했지만 after-merge 가 실패했다(종료 코드 3)
  notifyFailed?: true
}

export type JoinEntry = {
  // 넘긴 PR 번호
  pr: number
  // 머지 큐 인자(`PR[:머지 전 명령]`)
  item: string
  // 넘길 때의 HEAD(상주 루프는 판정한 HEAD). 큐는 지금 HEAD 가 이것과 다르면 머지하지 않는다
  head: string
  // 넘긴 PR 지시서의 Run. 큐의 정리 인자 --run 과 다르면 받지 않는다
  run: string
  // 업무의 마지막 PR 표시(`!`)가 붙었다
  last: boolean
  // 넘긴 프로세스. merge-with-finish --join 이나 직접 건 큐다. 죽었으면 받지 않는다
  pid: number
  // 넘긴 시각(ISO 8601 UTC)
  at: string
  status: JoinStatus
  // 받지 않았거나 멈춘 이유
  reason?: string
  // 결과를 한 번 더 적을 파일의 절대경로. 직접 건 큐가 준다. 이 폴더는 받은 큐가 끝나면 지워져 결과를 못 읽을 수 있기 때문이다
  reply?: string
} & JoinOutcome

// 필수 칸이 하나라도 틀리면 null 이고, 선택 칸은 값이 다르면 없는 것으로 읽는다
export function parseJoinEntry(value: unknown): JoinEntry | null {
  if (!isObject(value)) return null
  const { pr, item, head, run, last, pid, at, status, reason, reply, ran } = value
  if (!Number.isInteger(pr) || !Number.isInteger(pid) || typeof item !== "string" || typeof head !== "string") return null
  if (typeof run !== "string" || typeof at !== "string" || typeof last !== "boolean") return null
  if (!STATUSES.includes(status as JoinStatus)) return null
  return {
    pr: pr as number,
    item,
    head,
    run,
    last,
    pid: pid as number,
    at,
    status: status as JoinStatus,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof reply === "string" ? { reply } : {}),
    ...(isObject(ran) && typeof ran.head === "string" && typeof ran.base === "string" ? { ran: { head: ran.head, base: ran.base } } : {}),
    ...(value.retry === true ? { retry: true as const } : {}),
    ...(value.conflict === true ? { conflict: true as const } : {}),
    ...(value.notifyFailed === true ? { notifyFailed: true as const } : {}),
  }
}
