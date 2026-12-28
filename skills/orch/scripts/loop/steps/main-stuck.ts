// 빠른 틱의 메인 멈춤 알림. 메인 세션이 실행 허락 화면이나 질문 화면에서 LIMIT_MS 넘게 멈춰 있으면 화면 밖으로 한 번 알린다.
// 설계와 재현 기록의 요약: docs/features/orch/main-stuck-alert/design.md
//
// 신호: `orca worktree ps --json` 의 agents[] 에서 programStatus 가 state blocked 이고 kind 가 permission(허락) 이나 question(질문)인 것이다.
//     창이 열린 시각은 programStatus.observedAt 이다. 하위 에이전트의 창이 열려 있고 메인이 다른 명령을 돌리면 에이전트 줄의 state 는 working 이고
//     stateStartedAt 은 계속 새로 잡힌다. observedAt 이 없을 때만 stateStartedAt 을 쓴다. 창을 닫으면 programStatus 가 바뀌어, 다음 창은 시각이 다르다.
//     `terminal show` 의 agentWait 는 쓰지 않는다. 허락과 질문을 구분하지 않고, 하위 에이전트가 돌면 since 가 계속 밀리고, 질문 화면을 Esc 로 닫아도 남는다.
//     programStatus 를 내지 않는 에이전트는 판정하지 않는다.
// 화면 확인: 보낼 곳이 있으면 보내기 전에 화면을 읽어 고르는 창(core/screen.ts 의 choicePrompt 와 grokPermission)을 찾는다.
//     창이 있으면(seen) 멈췄다고 알린다. 화면을 읽지 못하면(unseen) 확인하지 못했다고 적어 알린다. 진짜 멈춤을 놓치지 않으려는 것이다.
//     창이 없으면 알리지 않고 로그만 남긴다. 마지막 출력도 QUIET_MS 넘게 없으면(quiet) 급하지 않은 알림을 한 번 보낸다.
//     창이 없는 동안에는 틱마다 화면을 다시 읽는다. 뒤에 창이 뜨면 그때 알린다.
// 대상: 이 저장소의 메인 터미널(lib/coordinator/main-coordinator.ts 의 findMain) 하나다. 다른 저장소의 메인은 그 저장소의 루프가 본다.
// 받는 곳: 이 컴퓨터의 알림(macOS 이고 사람 없는 인스턴스가 아닐 때)과, 저장소 경계 설정에 등록한 상대 컴퓨터의 코디네이터다.
//     메인 Run 메일함에는 보내지 않는다. 멈춘 세션은 읽지 못한다.
// 한 번만: 머신 폴더의 main-window.json(형식은 main-stuck.schema.ts)에 터미널, 시작 시각, 알린 곳을 적는다. 여러 저장소의 루프가 한 메인을 맡아도 한 번만 간다.
//     잠금 안에서 보낼 곳을 먼저 적고, 보내기는 잠금 밖에서 한다. 느린 전송이 잠금을 오래 잡아 다른 루프가 넘겨받는 일을 막는다.
//     보내지 못한 곳(거절, 두 맥 경계의 거부, orca 없음)에는 간격(retryMs)을 늘려 가며 계속 다시 보낸다. 갔는지 알 수 없으면(시간 초과 등) UNSURE_MAX 번까지만 보낸다.
//     멈춤이 풀리면 줄을 지운다. 시작 시각이 다르면 새 멈춤이다.
// 허락을 기다리는 명령의 내용은 비밀값이 있을 수 있어 알림과 로그에 넣지 않는다. 화면 글도 같다. 목록 조회의 실패 이유에는 Orca 출력이 섞여 종료 코드만 남긴다(failReason). 화면에 대신 답하지 않는다.
//
// 로그: MAIN-STUCK-SENT <터미널> <받는 곳>, MAIN-STUCK-FAIL <받는 곳> <이유>, MAIN-STUCK-UNSURE <받는 곳> <이유>, MAIN-STUCK-UNSAVED <터미널> <이유>, MAIN-STUCK-NOWHERE <터미널>, MAIN-STUCK-UNSEEN <터미널> <화면을 읽지 못한 이유>, MAIN-STUCK-SKIP <이유>
//     조용하다는 알림은 <받는 곳> 이 `quiet:<받는 곳>` 이다. 창이 없어 건너뛴 SKIP 에는 상태의 종류와 시작, observedAt, 마지막 출력 뒤의 시간을 적는다. 상태와 화면이 어긋난 원인을 찾는 데 쓴다.

import { readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { isObject } from "../../core/json.ts"
import { choicePrompt, grokPermission, screenLines, screenRendered } from "../../core/screen.ts"
import { findMain } from "../../lib/coordinator/main-coordinator.ts"
import type { MainResult } from "../../lib/coordinator/main-coordinator.ts"
import { loadMachinePolicy, loadRepoConfig, repoConfigPath } from "../../lib/distribution/multi-mac-policy.ts"
import { noticeBody } from "../../lib/help/notices.ts"
import { unattended } from "../../lib/machine/machine-config.ts"
import { machineDir } from "../../lib/machine/machine.ts"
import { orcaJson } from "../../lib/orca.ts"
import { run, RunDeadline, runDeadlineLeft, withRunDeadline } from "../../lib/proc.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { parseMainStuck, type MainStuck, type StuckNotice } from "./main-stuck.schema.ts"
import { log, oneLine } from "./shared.ts"

export type WaitKind = "permission" | "question"

// 화면 종류마다 알리기까지의 시간(ms). 질문 화면도 허락 화면과 같다(사용자 결정 2026-12-25)
export const LIMIT_MS: Record<WaitKind, number> = { permission: 5 * 60_000, question: 5 * 60_000 }

// 창이 없는 세션을 조용하다고 알리기까지 출력이 없는 시간(ms). 근거는 설계의 「조용하다고 알리는 시간」 에 있다
export const QUIET_MS = 30 * 60_000

const LOCAL_TIMEOUT_MS = 10_000
const PEER_TIMEOUT_MS = 30_000
// 메인을 찾는 조회(run-list 의 모든 쪽과 terminal list)를 더한 한도. 조회마다의 기본 60초를 그대로 쓰면 Orca 가 느릴 때 뒤 단계가 오래 막힌다
const FIND_MAIN_MS = 10_000
// 잠금 안에서 부르는 것은 worktree ps 하나(LOCAL_TIMEOUT_MS)뿐이라 잠금의 낡음 기준(기본 30초)을 넘지 않는다.
// 보낼 곳을 적는 잠금은 못 잡으면 다음 틱에 다시 하면 되므로 짧게 기다린다.
// 결과를 적는 잠금은 못 잡으면 같은 알림이 또 가므로, 다른 루프가 잠금을 잡는 한도(LOCAL_TIMEOUT_MS)보다 길게 기다린다
export const CLAIM_WAIT_MS = 2_000
export const SETTLE_WAIT_MS = LOCAL_TIMEOUT_MS + 5_000

// 갔는지 알 수 없는 전송을 되풀이하는 한도
export const UNSURE_MAX = 3

// count 번 보내고 다시 보내기까지의 간격(ms). 10분에서 시작해 두 배씩, 한 시간까지 늘린다.
// 상대 컴퓨터가 꺼져 있는 동안 틱마다 전송 시간 제한만큼 뒤 단계가 늦어지지 않게 한다
export function retryMs(count: number): number {
  return Math.min(60, 10 * 2 ** (count - 1)) * 60_000
}

// since 는 창이 열린 시각이다. observedAt 이고, 없으면 startedAt(에이전트 줄의 stateStartedAt)이다.
// busy 는 창이 열려 있는데 메인이 일하는 중인가다. 하위 에이전트가 띄운 창이면 메인은 다른 명령을 돌릴 수 있다
export type Wait = { kind: WaitKind; since: number; startedAt: number; observedAt: number | null; busy: boolean; repo: string | null }
// 알림의 종류. seen 은 화면에서 창을 봤고, unseen 은 화면을 읽지 못했고, quiet 는 창이 없는데 출력도 없다
export type Notice = "seen" | "unseen" | "quiet"
// 화면에 고르는 창이 있는가. 읽지 못하면 이유다
export type Look = { choice: boolean } | { error: string }
// unsure 는 상대가 받았는지 알 수 없는 실패다
export type Sent = { ok: true } | { ok: false; error: string; unsure: boolean }
export type Target = { id: string; send: (wait: Wait, repo: string, notice: Notice) => Sent }

export type MainStuckDeps = {
  repo: string
  nowMs: () => number
  // 화면에서 답을 기다리는 터미널마다의 상태. 읽지 못하면 이유다
  readWaits: () => Map<string, Wait> | string
  findMain: () => MainResult
  targets: () => Target[]
  look: (terminal: string) => Look
  // 터미널의 마지막 출력 시각(ms). 모르면 null 이다
  lastOutputAt: (terminal: string) => number | null
  read: () => MainStuck
  write: (next: MainStuck) => void
  lock: <T>(work: () => T, waitMs: number) => T
  log: (line: string) => void
}

// `orca worktree ps --json` 의 result 에서 답을 기다리는 터미널을 뽑는다. 명령 내용이 든 칸(toolInput, programStatus.message)은 옮기지 않는다
export function waitsOf(data: unknown): Map<string, Wait> | string {
  if (!isObject(data) || !Array.isArray(data.worktrees) || data.truncated === true) return "worktree ps 의 목록이 잘렸거나 형식이 다르다"
  const waits = new Map<string, Wait>()
  for (const worktree of data.worktrees) {
    if (!isObject(worktree) || !Array.isArray(worktree.agents)) continue
    for (const agent of worktree.agents) {
      if (!isObject(agent) || typeof agent.address !== "string" || typeof agent.stateStartedAt !== "number") continue
      const program = agent.programStatus
      if (!isObject(program) || program.state !== "blocked") continue
      if (program.kind !== "permission" && program.kind !== "question") continue
      const startedAt = agent.stateStartedAt
      const observedAt = typeof program.observedAt === "number" ? program.observedAt : null
      waits.set(agent.address, {
        kind: program.kind,
        since: observedAt ?? startedAt,
        startedAt,
        observedAt,
        busy: agent.state === "working",
        repo: typeof worktree.repo === "string" ? worktree.repo : null,
      })
    }
  }
  return waits
}

export function stuckText(wait: Wait, repo: string, notice: Notice): string {
  const at = new Date(wait.since).toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })
  const [screen, waiting, press] = wait.kind === "permission" ? ["실행 허락 화면", "실행 허락을 기다리는", "허락(Yes)이나 거절(No)을 누른다"] : ["질문 화면", "질문의 답을 기다리는", "답을 고른다"]
  const main = `${repo} 저장소의 메인 세션`
  const busy = wait.busy ? " 메인은 다른 일을 하는 중일 수 있지만, 창을 닫지 않으면 새 메시지를 받지 못하게 될 수 있다." : ""
  if (notice === "unseen") return `${main}이 ${at}(KST)부터 ${waiting} 것으로 보이지만 화면을 확인하지 못했다.${busy} Orca 에서 그 세션을 열고, 창이 떠 있으면 ${press}.`
  if (notice === "quiet")
    return `${main}이 ${QUIET_MS / 60_000}분 넘게 조용하다. ${at}(KST)부터 ${waiting} 상태로 나오지만 화면에는 고르는 창이 없어 멈췄는지 확인하지 못했다. 급하지 않으니 깨어 있을 때 Orca 에서 그 세션을 열어 본다.`
  if (wait.busy) return `${main}에 ${at}(KST)부터 ${waiting} 창이 열려 있다.${busy} Orca 에서 그 세션을 열고 ${press}.`
  return `${main}이 ${at}(KST)부터 ${screen}에서 멈춰 있다. Orca 에서 그 세션을 열고 ${press}.`
}

const TIMED_OUT = "시간 초과"

// 로그에 남길 조회 실패 이유. orcaJson 의 error 에는 Orca 출력의 앞부분이 있고, 그 안에 허락을 기다리는 명령이나 화면 글이 있을 수 있다
export function failReason(what: string, error: string): string {
  if (error === TIMED_OUT) return `${what}(${TIMED_OUT})`
  const code = /종료 코드 (\d+) 로 끝났다/.exec(error)?.[1]
  return code ? `${what}(종료 코드 ${code})` : what
}

export function readWaits(): Map<string, Wait> | string {
  const got = orcaJson<unknown>(["worktree", "ps", "--limit", "10000"], { timeoutMs: LOCAL_TIMEOUT_MS })
  return got.ok ? waitsOf(got.data) : failReason("Orca 세션 목록을 읽지 못했다", got.error)
}

// 화면 끝에 붙는 Claude 의 에이전트 목록(「⏺ main」, 「◯ Explore」)을 뺀다. 창 아래에 있으면 choicePrompt 가 「⏺」 나 「●」 를 새 메시지로 읽어 창을 지나간 것으로 본다
const AGENT_ROW = /^\s*[⏺●◯]\s+\S/u
const MAIN_ROW = /^\s*[⏺●◯]\s+main(?:\s{2,}|\s*$)/u

function withoutAgentList(raw: string[]): string[] {
  const lines = raw.filter((line) => line.trim())
  const rows = lines.slice(lines.findLastIndex((line) => !AGENT_ROW.test(line)) + 1)
  const start = rows.findIndex((line) => MAIN_ROW.test(line))
  return start < 0 ? lines : lines.slice(0, lines.length - rows.length + start)
}

export function lookAt(terminal: string): Look {
  const got = orcaJson<unknown>(["terminal", "read", "--terminal", terminal, "--screen"], { timeoutMs: LOCAL_TIMEOUT_MS })
  if (!got.ok) return { error: failReason("화면을 읽지 못했다", got.timedOut ? TIMED_OUT : got.error) }
  // Orca 는 화면을 그리지 못해도 성공으로 답한다. 창이 없는 화면으로 읽으면 진짜 멈춤을 놓친다
  if (!isObject(got.data) || !screenRendered(got.data)) return { error: "Orca 가 화면을 그리지 못했다" }
  const lines = withoutAgentList(screenLines(got.data))
  return { choice: choicePrompt(lines) !== null || grokPermission(lines) }
}

export function readLastOutputAt(terminal: string): number | null {
  const got = orcaJson<unknown>(["terminal", "list", "--limit", "10000"], { timeoutMs: LOCAL_TIMEOUT_MS })
  if (!got.ok || !isObject(got.data) || !Array.isArray(got.data.terminals)) return null
  const at = got.data.terminals.filter(isObject).find((row) => row.handle === terminal)?.lastOutputAt
  return typeof at === "number" && at > 0 ? at : null
}

// 조회를 모두 더해 limitMs 안에 메인을 찾는다. 넘기면 unknown 이다
export function findMainWithin(find: () => MainResult, limitMs = FIND_MAIN_MS): MainResult {
  try {
    return withRunDeadline(performance.now() + Math.min(limitMs, runDeadlineLeft() ?? limitMs), find)
  } catch (error) {
    if (error instanceof RunDeadline) return { kind: "unknown", error: TIMED_OUT }
    throw error
  }
}

export function watchMainStuck(deps: MainStuckDeps): void {
  const overdue = (wait: Wait | undefined): wait is Wait => wait !== undefined && deps.nowMs() - wait.since >= LIMIT_MS[wait.kind]
  const seen = deps.readWaits()
  if (typeof seen === "string") return deps.log(`MAIN-STUCK-SKIP ${oneLine(seen)}`)
  const late = [...seen.values()].some(overdue)
  const recorded = Object.keys(deps.read().stuck).length > 0
  // 보통 틱은 멈춘 세션도 지울 기록도 없어 여기서 끝난다
  if (!late && !recorded) return
  const terminal = late ? mainTerminal(deps) : null
  const waiting = terminal === null ? undefined : seen.get(terminal)
  const mine = overdue(waiting)
  // 오래 기다리는 세션이 메인이 아니고 지울 기록도 없다
  if (!mine && !recorded) return
  const targets = mine ? deps.targets() : []
  if (mine && targets.length === 0) deps.log(`MAIN-STUCK-NOWHERE ${terminal}`)
  // 화면은 잠금 밖에서 읽는다. 잠금 안의 조회가 늘면 잠금의 낡음 기준을 넘을 수 있다
  const pick = terminal !== null && mine ? pickNotice(deps, terminal, waiting, targets) : null
  if (pick === null && !recorded) return

  const claimed = deps.lock(() => {
    // 잠금을 기다리는 사이 다른 루프가 새 멈춤을 알렸을 수 있다. 앞에서 읽은 목록으로 그 기록을 지우지 않게 다시 읽는다
    const now = deps.readWaits()
    if (typeof now === "string") {
      deps.log(`MAIN-STUCK-SKIP ${oneLine(now)}`)
      return null
    }
    const before = deps.read()
    const record: MainStuck = { stuck: Object.fromEntries(Object.entries(before.stuck).filter(([key, row]) => now.get(key)?.since === row.since)) }
    const wait = terminal === null ? undefined : now.get(terminal)
    // 시작 시각이 다르면 화면을 본 뒤 새로 멈춘 것이다. 다음 틱에 화면을 다시 보고 알린다
    const due = terminal !== null && pick !== null && overdue(wait) && wait.since === waiting?.since ? claim(record, terminal, wait, pick, deps.nowMs()) : []
    if (due.length > 0 || Object.keys(record.stuck).length !== Object.keys(before.stuck).length) deps.write(record)
    return wait && pick !== null && due.length > 0 ? { wait, notice: pick.notice, due } : null
  }, CLAIM_WAIT_MS)
  if (terminal === null || claimed === null) return
  const results = claimed.due.map((target) => {
    const key = keyOf(target, claimed.notice)
    const sent = target.send(claimed.wait, claimed.wait.repo ?? basename(deps.repo), claimed.notice)
    if (sent.ok) deps.log(`MAIN-STUCK-SENT ${terminal} ${key}`)
    else deps.log(`${sent.unsure ? "MAIN-STUCK-UNSURE" : "MAIN-STUCK-FAIL"} ${key} ${oneLine(sent.error)}`)
    return { key, sent }
  })
  // 모두 보낸 뒤 한 번만 적는다. 적지 못해도 나머지 곳에는 이미 보냈고, 틱이 잠금을 기다리는 시간도 받는 곳 수만큼 늘지 않는다.
  // 적지 못한 곳은 보내기 시작한 기록만 남아 retryMs 뒤 한 번 더 간다
  try {
    deps.lock(() => settle(deps, terminal, claimed.wait.since, results), SETTLE_WAIT_MS)
  } catch (error) {
    deps.log(`MAIN-STUCK-UNSAVED ${terminal} ${oneLine(error)}`)
  }
}

function mainTerminal(deps: MainStuckDeps): string | null {
  const main = deps.findMain()
  if (main.kind === "unknown") deps.log(`MAIN-STUCK-SKIP ${failReason("메인 세션을 찾지 못했다", main.error)}`)
  return main.kind === "main" ? main.terminal : null
}

const isQuiet = (output: number | null, now: number) => output !== null && now - output >= QUIET_MS

type Pick = { notice: Notice; targets: Target[] }

// 화면을 읽어 보낼 알림과 받는 곳을 고른다. 보내지 않을 것이면 null 이다
function pickNotice(deps: MainStuckDeps, terminal: string, wait: Wait, targets: Target[]): Pick | null {
  const stored = deps.read().stuck[terminal]
  const row = stored?.since === wait.since ? stored : undefined
  // 모두 알렸거나 다시 보낼 때가 아니면 화면을 읽지 않는다
  if (dueTargets(row, "seen", targets, deps.nowMs()).length === 0) return null
  const look = deps.look(terminal)
  if ("error" in look) {
    deps.log(`MAIN-STUCK-UNSEEN ${terminal} ${oneLine(look.error)}`)
    const due = dueTargets(row, "unseen", targets, deps.nowMs())
    const quieted = due.filter((target) => row?.tried[keyOf(target, "quiet")])
    if (due.length > quieted.length) return { notice: "unseen", targets: due.filter((target) => !quieted.includes(target)) }
    if (due.length === 0) return null
    // 조용하다는 알림이 아직 가지 않은 곳만 남았다. 여전히 조용하면 그것을 다시 보내고, 아니거나 모르면 화면을 확인하지 못했다고 알린다
    return { notice: isQuiet(deps.lastOutputAt(terminal), deps.nowMs()) ? "quiet" : "unseen", targets: due }
  }
  if (look.choice) return { notice: "seen", targets }
  const output = deps.lastOutputAt(terminal)
  const now = deps.nowMs()
  const after = (at: number | null) => (at === null ? "모름" : `${Math.floor((now - at) / 1000)}초`)
  deps.log(`MAIN-STUCK-SKIP 화면에 고르는 창이 없다: 종류 ${wait.kind}, 시작 뒤 ${after(wait.startedAt)}, observedAt 뒤 ${after(wait.observedAt)}, 마지막 출력 뒤 ${after(output)}`)
  return isQuiet(output, now) ? { notice: "quiet", targets } : null
}

// 기록에 적는 받는 곳의 이름. 조용하다고 알린 뒤에 창이 뜨면 멈췄다고 다시 알리게 따로 적는다
function keyOf(target: Target, notice: Notice): string {
  return notice === "quiet" ? `quiet:${target.id}` : target.id
}

// 이미 멈췄다고 알린 곳에는 조용하다고 또 알리지 않는다.
// 조용하다고 알린 곳에는 창을 봤을 때만 다시 알린다. 창이 없는 것을 확인한 뒤라, 화면을 한 번 읽지 못했다고 급한 알림을 보내지 않는다.
// 조용하다는 알림이 가지 않은 곳에는 그 알림의 다시 보내는 간격도 지킨다. 다른 루프가 보내는 중일 수 있다
function dueTargets(row: StuckNotice | undefined, notice: Notice, targets: Target[], now: number): Target[] {
  if (!row) return targets
  return targets.filter((target) => {
    const keys = notice === "unseen" ? [target.id, keyOf(target, "quiet")] : [keyOf(target, notice)]
    return ![target.id, ...keys].some((key) => row.told.includes(key)) && keys.every((key) => !row.tried[key] || now - row.tried[key].at >= retryMs(row.tried[key].count))
  })
}

// 지금 보낼 곳을 고르고 보내기 시작했다고 record 에 적는다. 다른 루프는 이 기록을 보고 같은 곳에 보내지 않는다
function claim(record: MainStuck, terminal: string, wait: Wait, { notice, targets }: Pick, now: number): Target[] {
  const row = record.stuck[terminal] ?? { since: wait.since, told: [], tried: {} }
  const due = dueTargets(row, notice, targets, now)
  if (due.length === 0) return due
  for (const key of due.map((target) => keyOf(target, notice))) row.tried[key] = { at: now, count: (row.tried[key]?.count ?? 0) + 1, unsure: row.tried[key]?.unsure ?? 0 }
  record.stuck[terminal] = row
  return due
}

// 보낸 결과를 적는다. 그사이 멈춤이 풀려 줄이 없어졌으면 적지 않는다
function settle(deps: MainStuckDeps, terminal: string, since: number, results: { key: string; sent: Sent }[]): void {
  const record = deps.read()
  const row = record.stuck[terminal]
  if (!row || row.since !== since) return
  for (const { key, sent } of results) {
    const tried = row.tried[key]
    if (!tried) continue
    if (!sent.ok && sent.unsure) tried.unsure += 1
    if (!sent.ok && tried.unsure < UNSURE_MAX) continue
    delete row.tried[key]
    row.told.push(key)
  }
  deps.write(record)
}

function titleOf(wait: Wait, repo: string, notice: Notice): string {
  const main = `orch: ${repo} 메인 세션`
  if (notice === "quiet") return `${main}이 조용하다`
  if (notice === "unseen") return `${main}이 답을 기다리는 것으로 보인다`
  return wait.busy ? `${main}에 답할 창이 열려 있다` : `${main}이 멈췄다`
}

function sendLocal(wait: Wait, repo: string, notice: Notice): Sent {
  // 글은 스크립트에 끼우지 않고 인자로 넘긴다
  // 급하지 않은 알림은 소리를 내지 않는다
  const sound = notice === "quiet" ? "" : ' sound name "Ping"'
  const script = ["on run argv", `display notification (item 1 of argv) with title (item 2 of argv)${sound}`, "end run"]
  const done = run(["osascript", ...script.flatMap((line) => ["-e", line]), stuckText(wait, repo, notice), titleOf(wait, repo, notice)], { timeoutMs: LOCAL_TIMEOUT_MS })
  return done.code === 0 ? { ok: true } : { ok: false, unsure: done.timedOut, error: done.stderr || `종료 코드 ${done.code}` }
}

export function notifyTargets(repo: string, platform: NodeJS.Platform = process.platform): Target[] {
  const targets: Target[] = platform === "darwin" && !unattended() ? [{ id: "local", send: sendLocal }] : []
  const config = loadRepoConfig(repoConfigPath(repo))
  // 등록한 상대가 없는 저장소다
  if (!config.ok && config.missing) return targets
  const policy = loadMachinePolicy()
  const problem = !config.ok ? config.error : !policy.ok ? policy.error : policy.value.self ? null : "머신 정책에 self 가 없다"
  if (problem !== null || !config.ok || !policy.ok || !policy.value.self) {
    log(`MAIN-STUCK-SKIP 상대 컴퓨터에 알리지 못한다: ${oneLine(problem)}`)
    return targets
  }
  // 받은 사람이 어느 컴퓨터의 Orca 를 열지 알 수 있게 id 가 아니라 이름을 쓴다
  const self = policy.value.self.name
  for (const peer of config.value.peers) {
    targets.push({
      id: peer.id,
      send: (wait, name, notice) => {
        // 받는 코디네이터의 할 일이 달라 조용하다는 알림은 이름을 나눈다
        const kind = notice === "quiet" ? "MAIN-QUIET" : "MAIN-STUCK"
        const body = noticeBody(kind, `${self} 컴퓨터의 ${stuckText(wait, name, notice)}`)
        const done = orcaJson(["orchestration", "send", "--on", peer.environment, "--to", peer.coordinator, "--subject", `${kind} ${self} ${name}`, "--body", body], { timeoutMs: PEER_TIMEOUT_MS })
        // 거절이라는 답을 받았거나 orca 를 실행하지 않은 것만 가지 않은 것으로 본다.
        // noticeOutcome(lib/coordinator/notice-transport.ts)은 notRun 도 모르는 것으로 둔다. 요청 기록은 모르는 것으로 남아야 루프가 다시 전달한다
        return done.ok ? { ok: true } : { ok: false, unsure: !done.notRun && (done.timedOut === true || !done.rejected), error: done.error }
      },
    })
  }
  return targets
}

export function notifyMainStuck(ctx: StepContext, _state: StepState): StepResult {
  // Run 이 없는 루프에는 메인이 없다
  if (!ctx.primary) return {}
  const file = join(machineDir(), "main-window.json")
  try {
    watchMainStuck({
      repo: ctx.repo,
      nowMs: () => Date.now(),
      readWaits,
      findMain: () => findMainWithin(() => findMain(ctx.repo)),
      targets: () => notifyTargets(ctx.repo),
      look: lookAt,
      lastOutputAt: readLastOutputAt,
      read: () => {
        try {
          return parseMainStuck(JSON.parse(readFileSync(file, "utf8")))
        } catch {
          return { stuck: {} }
        }
      },
      write: (next) => writeFileAtomic(file, JSON.stringify(next)),
      lock: (work, waitMs) => withFileLock(file, work, { waitMs }),
      log,
    })
  } catch (error) {
    // 잠금을 못 잡거나 파일을 못 쓰면 이 틱의 알림만 건너뛴다. 뒤 단계는 계속한다
    log(`MAIN-STUCK-SKIP ${oneLine(error)}`)
  }
  return {}
}
