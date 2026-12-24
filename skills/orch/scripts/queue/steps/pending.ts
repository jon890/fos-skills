// 머지했지만 아직 after-queue 를 돌리지 않은 PR 의 기록. 큐가 `orch queue stop` 을 받거나 죽어도 다음 큐가 이어 하게 한다.
//
// 파일: <orch 루트>/state/queue-turn/after-queue.json. 차례 기록과 같은 폴더지만 차례 기록을 읽는 쪽은 `<pid>.json` 만 본다.
//   값: { pr, base, kind, stage } 의 목록이다. after-queue 핸들러가 있을 때만 쓴다. 큐 잠금을 쥔 큐 하나만 읽고 쓴다.
//     asked    머지를 요청했다. 다음 큐가 PR 상태를 읽어 머지된 것만 이어 한다
//     merged   머지를 확인했다. 다음 큐가 이어 한다
//     started  핸들러를 부르기 시작했다. 어디까지 돌았는지 모르므로 다시 돌리지 않고 알리기만 한다
// 쓰지 못해도 머지는 이어 가고 경고만 낸다.
// 깨졌거나 모르는 값이 든 파일은 옆의 after-queue.json.broken-<시각> 으로 옮기고 빈 기록으로 시작한다. 옮긴 큐만 경고와 종료 코드 3 을 낸다.

import { renameSync, rmSync } from "node:fs"
import type { StateFile } from "../../lib/fs.ts"
import { savedText, saveText } from "../../lib/fs.ts"
import { stateFile } from "../../lib/state-layout.ts"
import type { StepContext, StepState } from "./model.ts"
import { field } from "./pr.ts"
import { log, out } from "./runtime.ts"

type Stage = "asked" | "merged" | "started"
type Pending = { pr: string; base: string; kind: "code" | "docs"; stage: Stage }

const pendingFile = (state: StepState): StateFile => stateFile(state.repoDir, "queue-turn", "after-queue.json")

function isPending(value: unknown): value is Pending {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.pr === "string" &&
    /^\d+$/.test(v.pr) &&
    typeof v.base === "string" &&
    v.base !== "" &&
    (v.kind === "code" || v.kind === "docs") &&
    ["asked", "merged", "started"].includes(v.stage as string)
  )
}

function parsePending(text: string): Pending[] {
  const raw: unknown = JSON.parse(text)
  if (!Array.isArray(raw) || !raw.every(isPending)) throw new Error("형식이 틀렸다")
  return raw
}

function readPending(state: StepState): Pending[] {
  const file = pendingFile(state)
  const text = savedText(file)
  if (text === null) return []
  try {
    return parsePending(text)
  } catch (error) {
    // 그대로 두면 뒤의 모든 큐가 같은 경고를 내고 새로 머지한 PR 도 적지 못한다
    const suffix = `.broken-${Date.now()}`
    file.write((path) => renameSync(path, path + suffix))
    out(
      `경고: 앞 큐가 남긴 after-queue 기록이 깨져 옮기고 빈 기록으로 시작한다. 머지한 PR 의 after-queue 가 빠졌는지 옮긴 파일을 보고 직접 확인한다(${file.beside(suffix)}): ${(error as Error).message}`,
    )
    state.afterFailed = true
    return []
  }
}

function change(state: StepState, edit: (entries: Pending[]) => Pending[]): void {
  if (!state.hooks.has("after-queue")) return
  try {
    const entries = edit(readPending(state))
    if (entries.length > 0) saveText(pendingFile(state), `${JSON.stringify(entries)}\n`)
    else pendingFile(state).write((path) => rmSync(path, { force: true }))
  } catch (error) {
    out(`경고: 남은 after-queue 기록을 고치지 못했다(${pendingFile(state)}): ${(error as Error).message}`)
  }
}

export function notePending(state: StepState, pr: string, base: string, kind: "code" | "docs", stage: "asked" | "merged"): void {
  change(state, (entries) => [...entries.filter((one) => one.pr !== pr), { pr, base, kind, stage }])
}

export function stagePending(state: StepState, prs: string[], stage: Stage): void {
  change(state, (entries) => entries.map((one) => (prs.includes(one.pr) ? { ...one, stage } : one)))
}

export function rebasePending(state: StepState, prs: string[], base: string): void {
  change(state, (entries) => entries.map((one) => (prs.includes(one.pr) ? { ...one, base } : one)))
}

export function dropPending(state: StepState, prs: string[]): void {
  change(state, (entries) => entries.filter((one) => !prs.includes(one.pr)))
}

const numbers = (entries: Pending[]) => entries.map((one) => one.pr).join(" ")
const unfinished = (entries: Pending[]) => `머지한 PR ${numbers(entries)} 의 after-queue 가 도는 중에 큐가 끝났다. 두 번 돌 수 있어 다시 돌리지 않는다. 어디까지 돌았는지 보고 남은 일을 직접 한다`

// 앞 큐가 남긴 after-queue 를 이 큐가 머지한 것과 함께 큐 끝에서 돌리게 한다. 큐 잠금을 잡은 뒤에 부른다
export async function resumePending(stepContext: StepContext, state: StepState): Promise<void> {
  if (!state.hooks.has("after-queue")) return
  let entries: Pending[]
  try {
    entries = readPending(state)
  } catch (error) {
    out(`경고: 앞 큐가 남긴 after-queue 기록을 읽지 못했다. 머지한 PR 의 after-queue 가 빠졌는지 직접 확인한다(${pendingFile(state)}): ${(error as Error).message}`)
    state.afterFailed = true
    return
  }
  const started = entries.filter((one) => one.stage === "started")
  if (started.length > 0) {
    out(`경고: ${unfinished(started)}`)
    state.afterFailed = true
    dropPending(
      state,
      started.map((one) => one.pr),
    )
  }
  const resumed: Pending[] = []
  for (const one of entries) {
    if (one.stage === "started") continue
    if (one.stage === "asked") {
      const now = await field(stepContext, state, one.pr, "state", ".state")
      if (!now) {
        out(`경고: ${one.pr} 앞 큐가 머지를 요청한 PR 의 상태를 읽지 못했다. 머지됐으면 after-queue 를 다음 큐가 이어 한다`)
        continue
      }
      if (now !== "MERGED") {
        dropPending(state, [one.pr])
        continue
      }
      stagePending(state, [one.pr], "merged")
    }
    resumed.push(one)
    state.merged.push([one.pr, one.kind])
    state.mergedBases.set(one.pr, one.base)
    // 앞 큐는 정리도 부르지 못했다
    state.sweepBases.add(one.base)
  }
  if (resumed.length > 0) log(`앞 큐가 머지하고 돌리지 못한 after-queue 를 이 큐 끝에서 이어 한다: ${numbers(resumed)}`)
}

// 신호로 끝나기 전에 무엇이 남았는지 알린다. 잠금을 쥔 큐의 기록만 읽는다.
// 큐 본문과 신호 처리기 가운데 먼저 끝나는 쪽이 잠금을 풀기 전에 부른다. 늦은 쪽은 잠금이 없어 다시 알리지 않는다
export function reportPending(state: StepState): void {
  if (!state.queueLock || !state.hooks.has("after-queue")) return
  try {
    const entries = readPending(state)
    const started = entries.filter((one) => one.stage === "started")
    const waiting = entries.filter((one) => one.stage !== "started")
    if (waiting.length > 0) out(`경고: 머지했거나 머지를 요청한 PR ${numbers(waiting)} 의 after-queue 를 돌리지 못하고 끝난다. 머지된 것은 다음 큐가 이어 한다`)
    if (started.length > 0) out(`경고: ${unfinished(started)}`)
  } catch (error) {
    out(`경고: 남은 after-queue 기록을 읽지 못했다(${pendingFile(state)}): ${(error as Error).message}`)
  }
}
