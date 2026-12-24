// 도는 머지 큐에 넘긴 PR(넘김) 한 벌이다. merge-with-finish.ts --join(상주 루프)과 잠금을 기다리는 직접 건 큐(steps/handover.ts)가 쓰고,
// 도는 머지 큐(merge_queue.ts)가 읽고 결과를 적는다.
//
// 자리: <orch 루트>/state/queue-join/<merge-with-finish pid>/<PR>.json. merge-with-finish 가 자식 머지 큐를 띄울 때
//   ORCH_QUEUE_JOIN_DIR 로 그 폴더를 넘기고, 큐가 끝나면 폴더를 지운다. 이 값이 없는 큐(직접 부른 큐, 머지 전 검사)는 넘김을 보지 않는다.
// 값: { pr, item, head, run, last, pid, at, status, reason, reply, ran, retry, conflict, notifyFailed }
//   item    머지 큐 인자(`PR[:머지 전 명령]`). last 는 업무의 마지막 PR 표시(`!`)다
//   head    넘길 때의 HEAD(상주 루프는 판정한 HEAD). 큐는 지금 HEAD 가 이것과 다르면 머지하지 않는다
//   run     넘긴 PR 지시서의 Run. 큐의 정리 인자 --run 과 다르면 받지 않는다
//   pid     넘긴 프로세스. merge-with-finish --join 이나 직접 건 큐다. 죽었으면 받지 않는다
//   status  pending(기다린다), merged, declined(앞지르기 조건에 못 미쳤거나 받지 않았다), held(머지 확인에서 멈췄다).
//           직접 건 큐가 넘긴 PR 은 머지 전 명령을 낸 뒤에 멈춘 것만 held 이고, 나머지는 그 큐가 제 차례에 다시 판정하도록 declined 다(steps/gate.ts 의 judgedAgain)
//   reply   결과를 한 번 더 적을 파일. 직접 건 큐가 준다. 이 폴더는 받은 큐가 끝나면 지워져 결과를 못 읽을 수 있기 때문이다
//   아래는 큐가 결과와 함께 적는다. 직접 건 큐가 종료 코드와 다음 처리를 정하는 데 쓴다
//   ran     머지 전 명령을 끝까지 마친 HEAD 와 base. 넘긴 쪽이 이어 처리하거나 다른 큐에 다시 넘길 때 같은 HEAD 에 다시 내지 않는다. 다시 넘길 때는 넘기는 쪽이 적는다
//   retry   held 가운데 큐가 정리 전에 한 번 다시 판정하는 보류(steps/select.ts 의 retryItems)다
//   conflict      held 의 이유가 충돌이다
//   notifyFailed  머지했지만 after-merge 가 실패했다(종료 코드 3)
// 쓰기는 옆 파일에 쓰고 rename 한다.
//
// 큐가 넘김을 보는 때(머리 주석의 「넘김」, merge_queue.ts): 차례 PR 의 체크를 기다리는 동안(checks.ts 의 waitChecks)만 본다.
//   기다리지 않는 큐에 PR 을 덧붙이면 큐 순서와 묶음을 다시 맞춰야 한다(docs/features/merge/merge-readiness/flow.md 의 「도는 큐에 PR 을 넘기는 이유」).

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { handOverStatePath } from "../../lib/state-layout.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { isObject } from "../../core/json.ts"
import { alive } from "../../lib/process.ts"
import type { StepState } from "./model.ts"
import { runArg } from "./options.ts"

export type JoinStatus = "pending" | "merged" | "declined" | "held"

export type JoinEntry = {
  pr: number
  item: string
  head: string
  run: string
  last: boolean
  pid: number
  at: string
  status: JoinStatus
  reason?: string
  reply?: string
} & JoinOutcome

// 결과에 붙는 값(머리 주석의 ran, retry, conflict, notifyFailed)
export type JoinOutcome = { ran?: { head: string; base: string }; retry?: true; conflict?: true; notifyFailed?: true }

export const JOIN_DIR_ENV = "ORCH_QUEUE_JOIN_DIR"

const STATUSES: readonly JoinStatus[] = ["pending", "merged", "declined", "held"]

// 자식 큐에 환경 변수로 넘기는 폴더라 경로를 그대로 쓴다. 넘기는 쪽이 PR 실행권을 쥔 동안에는 상태를 옮기지 않는다
export function joinDir(repo: string, wrapperPid: number): string {
  return handOverStatePath(repo, "queue-join", String(wrapperPid))
}

export function joinFile(dir: string, pr: number | string): string {
  return join(dir, `${pr}.json`)
}

function parseEntry(value: unknown): JoinEntry | null {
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

// 없거나 깨졌으면 null 이다
export function readJoin(file: string): JoinEntry | null {
  try {
    return parseEntry(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return null
  }
}

export function writeJoin(file: string, entry: JoinEntry): void {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileAtomic(file, `${JSON.stringify(entry)}\n`)
}

// 큐가 넘김을 받는 설정인가. 앞지르기가 차례 PR 의 CI 를 쓸모없게 만들지 않는 큐만 받는다.
// --stop-on-hold 는 앞지르지 않고, --up-to-date-when always 는 앞질러 머지하면 차례 PR 이 다시 뒤처져 update-branch 와 CI 를 한 번 더 한다
export function joinable(state: StepState): boolean {
  const o = state.o
  return state.joinDir !== "" && o.continueOnHold && (!o.upToDate || o.upToDateWhen === "overlap") && !state.rechecking
}

// 이 큐의 Run(정리 인자의 --run 또는 --run=). 없으면 빈 문자열이다
export function queueRun(state: StepState): string {
  return runArg(state.o.sweepArgs) ?? ""
}

// 상주 루프의 넘김은 PR 마다 한 번만 본다. 직접 건 큐의 넘김은 사람이 고친 뒤 다시 걸 수 있어 호출마다 한 번 본다
function seenKey(entry: JoinEntry): string {
  return entry.reply === undefined ? String(entry.pr) : `${entry.pr} ${entry.pid} ${entry.at}`
}

// 아직 보지 않은 기다리는 넘김. 번호 순서다
export function pendingJoins(state: StepState): JoinEntry[] {
  if (!state.joinDir || !existsSync(state.joinDir)) return []
  let names: string[]
  try {
    names = readdirSync(state.joinDir)
  } catch {
    return []
  }
  const found: JoinEntry[] = []
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    const entry = readJoin(join(state.joinDir, name))
    if (entry && entry.status === "pending" && !state.joinSeen.has(seenKey(entry))) found.push(entry)
  }
  return found.sort((a, b) => a.pr - b.pr)
}

// 받지 않을 이유. 받으면 null 이다. 큐가 이미 든 PR 이나 다른 Run 의 PR, 실행권을 쥔 쪽이 죽은 PR 은 받지 않는다
export function refuseJoin(state: StepState, entry: JoinEntry): string | null {
  if (state.o.items.some((item) => item.split(":")[0] === String(entry.pr))) return "이미 이 큐에 든 PR 이다"
  const run = queueRun(state)
  if (!run || run !== entry.run) return `큐의 Run(${run || "없음"}) 과 넘긴 PR 의 Run(${entry.run}) 이 다르다`
  if (!alive(entry.pid)) return `넘긴 프로세스(pid ${entry.pid}) 가 끝났다`
  return null
}

// 결과를 적는다. 쓰지 못하면 경고를 내고 넘긴 쪽은 큐가 끝날 때 끝난다
export function settleJoin(state: StepState, entry: JoinEntry, status: Exclude<JoinStatus, "pending">, reason?: string, outcome: JoinOutcome = {}): void {
  state.joinSeen.add(seenKey(entry))
  const settled: JoinEntry = { ...entry, status, ...(reason ? { reason } : {}), ...outcome }
  try {
    // 넘긴 쪽이 기다리는 자리를 먼저 쓴다. 넘긴 쪽이 끝나 폴더가 없으면 만들지 않는다
    if (entry.reply && existsSync(dirname(entry.reply))) writeFileAtomic(entry.reply, `${JSON.stringify(settled)}\n`)
    writeJoin(joinFile(state.joinDir, entry.pr), settled)
  } catch (e) {
    process.stderr.write(`경고: 넘긴 PR ${entry.pr} 의 결과를 쓰지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
  }
}

// 큐가 끝날 때 아직 기다리는 넘김을 받지 않은 것으로 적는다. 상주 루프는 다음 틱에 다시 판정해 새 큐로 걸고, 직접 건 큐는 잠금을 잡아 스스로 처리한다
export function closeJoins(state: StepState, reason: string): void {
  if (!state.joinDir) return
  state.joinSeen.clear()
  for (const entry of pendingJoins(state)) settleJoin(state, entry, "declined", reason)
}
