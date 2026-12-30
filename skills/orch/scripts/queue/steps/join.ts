// 도는 머지 큐에 넘긴 PR(넘김) 한 벌이다. merge-with-finish.ts --join(상주 루프)과 잠금을 기다리는 직접 건 큐(steps/handover.ts)가 쓰고,
// 도는 머지 큐(merge_queue.ts)가 읽고 결과를 적는다.
//
// 자리: <orch 루트>/state/queue-join/<merge-with-finish pid>/<PR>.json. merge-with-finish 가 자식 머지 큐를 띄울 때
//   ORCH_QUEUE_JOIN_DIR 로 그 폴더를 넘기고, 큐가 끝나면 폴더를 지운다. 이 값이 없는 큐(직접 부른 큐, 머지 전 검사)는 넘김을 보지 않는다.
// 형식은 queue-join.schema.ts, 넘긴 쪽이 읽는 결과의 형식은 queue-join-reply.schema.ts 가 정의한다.
// 쓰기는 옆 파일에 쓰고 rename 한다.
//
// 큐가 넘김을 보는 때(머리 주석의 「넘김」, merge_queue.ts): 차례 PR 의 체크를 기다리는 동안(checks.ts 의 waitChecks)만 본다.
//   기다리지 않는 큐에 PR 을 덧붙이면 큐 순서와 묶음을 다시 맞춰야 한다(docs/features/merge/merge-readiness/flow.md 의 「도는 큐에 PR 을 넘기는 이유」).

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { handOverStatePath } from "../../lib/state-layout.ts"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { alive } from "../../lib/process.ts"
import type { StepState } from "./model.ts"
import { runArg } from "./options.ts"
import { parseJoinEntry, type JoinEntry, type JoinOutcome, type JoinStatus } from "./queue-join.schema.ts"
import { livePathOr } from "../../lib/folder-paths.ts"

export const JOIN_DIR_ENV = "ORCH_QUEUE_JOIN_DIR"

// 자식 큐에 환경 변수로 넘기는 폴더라 경로를 그대로 쓴다. 넘기는 쪽이 PR 실행권을 쥔 동안에는 상태를 옮기지 않는다
export function joinDir(repo: string, wrapperPid: number): string {
  return handOverStatePath(repo, "queue-join", String(wrapperPid))
}

export function joinFile(dir: string, pr: number | string): string {
  return join(dir, `${pr}.json`)
}

const closedFile = (dir: string) => join(dir, "closed")

export function joinsClosed(dir: string): boolean {
  return existsSync(closedFile(dir))
}

// 없거나 깨졌으면 null 이다
export function readJoin(file: string): JoinEntry | null {
  try {
    return parseJoinEntry(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return null
  }
}

export function writeJoin(file: string, entry: JoinEntry): void {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileAtomic(file, `${JSON.stringify(entry)}\n`)
}

// 큐가 넘김을 받는 설정인가. 앞지르기가 차례 PR 의 CI 를 쓸모없게 만들지 않는 큐만 받는다.
// --stop-on-hold 는 앞지르지 않고, --up-to-date-when always 와 risky 는 앞질러 머지하면 차례 PR 이 다시 뒤처져 update-branch 와 CI 를 한 번 더 한다.
// 묶음(--batch)도 여러 PR 의 CI 하나를 기다리는 중이라 받지 않는다
export function joinable(state: StepState): boolean {
  const o = state.o
  return state.joinDir !== "" && !o.batch && o.continueOnHold && (!o.upToDate || o.upToDateWhen === "overlap") && !state.rechecking
}

// 이 큐의 Run(정리 인자의 --run 또는 --run=). 없으면 빈 문자열이다
export function queueRun(state: StepState): string {
  return runArg(state.o.sweepArgs) ?? ""
}

// 상주 루프의 넘김은 PR 마다 한 번만 본다. 직접 건 큐의 넘김은 사람이 고친 뒤 다시 걸 수 있어 호출마다 한 번 본다
export function seenKey(entry: JoinEntry): string {
  return entry.reply === undefined ? String(entry.pr) : `${entry.pr} ${entry.pid} ${entry.at}`
}

// 지금 볼 기다리는 넘김. 번호 순서다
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
    if (!entry || entry.status !== "pending") continue
    const key = seenKey(entry)
    if (!state.joinSeen.has(key) && (state.joinLater.get(key) ?? 0) <= performance.now()) found.push(entry)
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
    const reply = livePathOr(entry.reply)
    if (reply && existsSync(dirname(reply))) writeFileAtomic(reply, `${JSON.stringify(settled)}\n`)
    writeJoin(joinFile(state.joinDir, entry.pr), settled)
  } catch (e) {
    process.stderr.write(`경고: 넘긴 PR ${entry.pr} 의 결과를 쓰지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
  }
}

// 큐가 끝날 때 아직 기다리는 넘김을 받지 않은 것으로 적는다. 상주 루프는 다음 틱에 다시 판정해 새 큐로 걸고, 직접 건 큐는 잠금을 잡아 스스로 처리한다
export function closeJoins(state: StepState, reason: string): void {
  if (!state.joinDir) return
  // 래퍼는 저장소 정리 중에도 살아 있다. 이 뒤에 도착한 넘김도 큐가 끝난 것을 알 수 있게 먼저 표시한다
  if (existsSync(state.joinDir)) {
    try {
      writeFileAtomic(closedFile(state.joinDir), "")
    } catch (e) {
      process.stderr.write(`경고: 머지 큐의 넘김 종료를 표시하지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
    }
  }
  state.joinSeen.clear()
  state.joinLater.clear()
  for (const entry of pendingJoins(state)) {
    // 다시 보려고 남겨 둔 넘김은 이 큐가 머지 전 명령을 냈을 수 있다. 알리지 않으면 넘긴 쪽이 같은 HEAD 에 다시 낸다
    const ran = state.commandsDone.get(String(entry.pr))
    settleJoin(state, entry, "declined", reason, ran ? { ran } : {})
  }
}
