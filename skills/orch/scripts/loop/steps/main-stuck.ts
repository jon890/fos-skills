// 빠른 틱의 메인 멈춤 알림. 메인 세션이 실행 허락 화면이나 질문 화면에서 LIMIT_MS 넘게 멈춰 있으면 화면 밖으로 한 번 알린다.
// 설계와 재현 기록의 요약: docs/features/orch/main-stuck-alert/design.md
//
// 신호: `orca worktree ps --json` 의 agents[] 에서 programStatus 가 state blocked 이고 kind 가 permission(허락) 이나 question(질문)인 것이다.
//     시작 시각은 stateStartedAt 이다. `terminal show` 의 agentWait 는 쓰지 않는다. 허락과 질문을 구분하지 않고, 하위 에이전트가 돌면
//     since 가 계속 밀리고, 질문 화면을 Esc 로 닫아도 남는다. programStatus 를 내지 않는 에이전트는 판정하지 않는다.
// 화면 확인: programStatus 는 일하는 세션에서도 blocked 로 남은 적이 있다(원인은 모른다). 그래서 보내기 전에 화면을 읽어 고르는 창(core/screen.ts 의 choicePrompt 와 grokPermission)을 찾는다.
//     창이 있으면(seen) 멈췄다고 알린다. 화면을 읽지 못하면(unseen) 확인하지 못했다고 적어 알린다. 진짜 멈춤을 놓치지 않으려는 것이다.
//     창이 없으면 알리지 않고 로그만 남긴다. 마지막 출력도 QUIET_MS 넘게 없으면(quiet) 급하지 않은 알림을 한 번 보낸다.
//     상태가 이어지는 동안 틱마다 화면을 다시 읽는다. 창이 없는 것을 본 뒤에는 시작 시각이 같아도 새 멈춤으로 보고, 창을 처음 본 때부터 LIMIT_MS 를 다시 센다(startOf).
//     unseen 은 상태 하나에 한 번만 보낸다. 일하는 세션에서 조회가 길게 실패할 때마다 되풀이하지 않으려는 것이다.
// 대상: 이 저장소의 메인 터미널(lib/coordinator/main-coordinator.ts 의 findMain) 하나다. 다른 저장소의 메인은 그 저장소의 루프가 본다.
// 받는 곳: 이 컴퓨터의 알림(macOS 이고 사람 없는 인스턴스가 아닐 때)과, 저장소 경계 설정에 등록한 상대 컴퓨터의 코디네이터다.
//     메인 Run 메일함에는 보내지 않는다. 멈춘 세션은 읽지 못한다.
// 한 번만: 머신 폴더의 main-stuck.json(형식은 main-stuck.schema.ts)에 터미널, 시작 시각, 알린 곳을 적는다. 여러 저장소의 루프가 한 메인을 맡아도 한 번만 간다.
//     잠금 안에서 보낼 곳을 먼저 적고, 보내기는 잠금 밖에서 한다. 느린 전송이 잠금을 오래 잡아 다른 루프가 넘겨받는 일을 막는다.
//     보내지 못한 곳(거절, 두 맥 경계의 거부, orca 없음)에는 간격(retryMs)을 늘려 가며 계속 다시 보낸다. 갔는지 알 수 없으면(시간 초과 등) UNSURE_MAX 번까지만 보낸다.
//     멈춤이 풀리면 줄을 지운다. 시작 시각이 다르면 새 멈춤이다.
// 허락을 기다리는 명령의 내용은 비밀값이 있을 수 있어 알림과 로그에 넣지 않는다. 화면 글도 같다. 목록 조회의 실패 이유에는 Orca 출력이 섞여 종료 코드만 남긴다(failReason). 화면에 대신 답하지 않는다.
//
// 로그: MAIN-STUCK-SENT <터미널> <받는 곳>, MAIN-STUCK-FAIL <받는 곳> <이유>, MAIN-STUCK-UNSURE <받는 곳> <이유>, MAIN-STUCK-UNSAVED <터미널> <이유>, MAIN-STUCK-NOWHERE <터미널>, MAIN-STUCK-UNSEEN <터미널> <화면을 읽지 못한 이유>, MAIN-STUCK-SKIP <이유>
//     조용하다는 알림은 <받는 곳> 이 `quiet:<받는 곳>` 이다. 창이 없어 건너뛴 SKIP 에는 상태의 종류와 시작, observedAt, 마지막 출력 뒤의 시간을 적는다. 잘못된 blocked 의 원인을 찾는 데 쓴다.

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

// 화면 조회 실패가 이어진다고 보는 간격(ms). 루프가 이보다 오래 쉬었으면 다시 센다. 기본 틱(300초)이 한두 번 빠져도 이어진 것으로 보게 세 배로 둔다
const UNSEEN_GAP_MS = 15 * 60_000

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

// observedAt 은 Orca 가 이 상태를 마지막으로 본 시각이다. 없으면 null 이다
export type Wait = { kind: WaitKind; since: number; observedAt: number | null; repo: string | null }
// 알림의 종류. seen 은 화면에서 창을 봤고, unseen 은 화면을 읽지 못했고, quiet 는 창이 없는데 출력도 없다
export type Notice = "seen" | "unseen" | "quiet"
// 화면에 고르는 창이 있는가. 읽지 못하면 이유다
export type Look = { choice: boolean } | { error: string }
// unsure 는 상대가 받았는지 알 수 없는 실패다
export type Sent = { ok: true } | { ok: false; error: string; unsure: boolean }
export type Target = { id: string; send: (wait: Wait, repo: string, notice: Notice) => Sent }

// 보내기로 정한 알림. since 는 상태의 시작 시각, wait.since 는 알림에 적을 시각, at 은 보내기 시작한 시각이다
type Claimed = { since: number; wait: Wait; notice: Notice; at: number; due: Target[] }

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
      const observedAt = [program.observedAt, agent.observedAt].find((at) => typeof at === "number") ?? null
      waits.set(agent.address, { kind: program.kind, since: agent.stateStartedAt, observedAt, repo: typeof worktree.repo === "string" ? worktree.repo : null })
    }
  }
  return waits
}

export function stuckText(wait: Wait, repo: string, notice: Notice): string {
  const at = new Date(wait.since).toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })
  const [screen, waiting, press] = wait.kind === "permission" ? ["실행 허락 화면", "실행 허락을 기다리는", "허락(Yes)이나 거절(No)을 누른다"] : ["질문 화면", "질문의 답을 기다리는", "답을 고른다"]
  const main = `${repo} 저장소의 메인 세션이`
  if (notice === "unseen") return `${main} ${at}(KST)부터 ${waiting} 것으로 보이지만 화면을 확인하지 못했다. Orca 에서 그 세션을 열고, 창이 떠 있으면 ${press}.`
  if (notice === "quiet")
    return `${main} ${QUIET_MS / 60_000}분 넘게 조용하다. ${at}(KST)부터 ${waiting} 상태로 나오지만 화면에는 고르는 창이 없어 멈췄는지 확인하지 못했다. 급하지 않으니 깨어 있을 때 Orca 에서 그 세션을 열어 본다.`
  return `${main} ${at}(KST)부터 ${screen}에서 멈춰 있다. Orca 에서 그 세션을 열고 ${press}.`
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

export function lookAt(terminal: string): Look {
  const got = orcaJson<unknown>(["terminal", "read", "--terminal", terminal, "--screen"], { timeoutMs: LOCAL_TIMEOUT_MS })
  if (!got.ok) return { error: failReason("화면을 읽지 못했다", got.timedOut ? TIMED_OUT : got.error) }
  // Orca 는 화면을 그리지 못해도 성공으로 답한다. 창이 없는 화면으로 읽으면 진짜 멈춤을 놓친다
  if (!isObject(got.data) || !screenRendered(got.data)) return { error: "Orca 가 화면을 그리지 못했다" }
  const lines = screenLines(got.data)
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
  const earlier = deps.read().stuck
  const recorded = Object.keys(earlier).length > 0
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
  const lookedAt = deps.nowMs()
  const view = terminal !== null && mine && targets.length > 0 ? viewOf(deps, terminal, waiting) : null
  if (view === null && !recorded) return

  const claimed = deps.lock(() => {
    // 잠금을 기다리는 사이 다른 루프가 새 멈춤을 알렸을 수 있다. 앞에서 읽은 목록으로 그 기록을 지우지 않게 다시 읽는다
    const now = deps.readWaits()
    if (typeof now === "string") {
      deps.log(`MAIN-STUCK-SKIP ${oneLine(now)}`)
      return null
    }
    const stored = deps.read()
    const was = JSON.stringify(stored)
    const record: MainStuck = { stuck: Object.fromEntries(Object.entries(stored.stuck).filter(([key, row]) => now.get(key)?.since === row.since)) }
    const wait = terminal === null ? undefined : now.get(terminal)
    let claimed: Claimed | null = null
    // 시작 시각이 다르면 화면을 본 뒤 새로 멈춘 것이다. 다음 틱에 화면을 다시 보고 알린다
    if (terminal !== null && view !== null && overdue(wait) && wait.since === waiting?.since) {
      const row = (record.stuck[terminal] ??= { since: wait.since, told: [], tried: {} })
      const before = earlier[terminal]?.since === wait.since ? earlier[terminal] : undefined
      if (view === "none" || view === "quiet") noteNoWindow(row, targets, before)
      // 알림에 적는 시각도 세기 시작한 때다
      const shown = view === "seen" || view === "unseen" ? { ...wait, since: startOf(row, view, lookedAt) } : wait
      const at = deps.nowMs()
      if (view !== "none" && overdue(shown)) claimed = { since: wait.since, wait: shown, notice: view, at, due: claim(row, view, targets, at) }
    }
    if (JSON.stringify(record) !== was) deps.write(record)
    return claimed && claimed.due.length > 0 ? claimed : null
  }, CLAIM_WAIT_MS)
  if (terminal === null || claimed === null) return
  const results = claimed.due.map((target) => {
    const key = keyOf(target.id, claimed.notice)
    const sent = target.send(claimed.wait, claimed.wait.repo ?? basename(deps.repo), claimed.notice)
    if (sent.ok) deps.log(`MAIN-STUCK-SENT ${terminal} ${key}`)
    else deps.log(`${sent.unsure ? "MAIN-STUCK-UNSURE" : "MAIN-STUCK-FAIL"} ${key} ${oneLine(sent.error)}`)
    return { id: target.id, sent }
  })
  // 모두 보낸 뒤 한 번만 적는다. 적지 못해도 나머지 곳에는 이미 보냈고, 틱이 잠금을 기다리는 시간도 받는 곳 수만큼 늘지 않는다.
  // 적지 못한 곳은 보내기 시작한 기록만 남아 retryMs 뒤 한 번 더 간다
  try {
    deps.lock(() => settle(deps, terminal, claimed, results), SETTLE_WAIT_MS)
  } catch (error) {
    deps.log(`MAIN-STUCK-UNSAVED ${terminal} ${oneLine(error)}`)
  }
}

function mainTerminal(deps: MainStuckDeps): string | null {
  const main = deps.findMain()
  if (main.kind === "unknown") deps.log(`MAIN-STUCK-SKIP ${failReason("메인 세션을 찾지 못했다", main.error)}`)
  return main.kind === "main" ? main.terminal : null
}

// 화면을 읽어 보낼 알림을 고른다. 창이 없고 조용하지도 않으면 none 이다
function viewOf(deps: MainStuckDeps, terminal: string, wait: Wait): Notice | "none" {
  const look = deps.look(terminal)
  if ("error" in look) {
    deps.log(`MAIN-STUCK-UNSEEN ${terminal} ${oneLine(look.error)}`)
    return "unseen"
  }
  if (look.choice) return "seen"
  const output = deps.lastOutputAt(terminal)
  const now = deps.nowMs()
  const after = (at: number | null) => (at === null ? "모름" : `${Math.floor((now - at) / 1000)}초`)
  deps.log(`MAIN-STUCK-SKIP 화면에 고르는 창이 없다: 종류 ${wait.kind}, 시작 뒤 ${after(wait.since)}, observedAt 뒤 ${after(wait.observedAt)}, 마지막 출력 뒤 ${after(output)}`)
  return output !== null && now - output >= QUIET_MS ? "quiet" : "none"
}

// 기록에 적는 받는 곳의 이름. 알림의 종류마다 따로 적는다. 뜻은 main-stuck.schema.ts 의 told 에 있다
const keyOf = (id: string, notice: Notice) => (notice === "seen" ? id : `${notice}:${id}`)

// 창이 없는 것을 봤다고 적고, 멈췄다고 알린 기록을 조용하다고 알린 것으로 바꾼다. 새 창은 다시 알리고 조용하다고는 또 알리지 않는다.
// earlier 는 화면을 보기 전의 기록이다. 그 뒤에 다른 루프가 새 창을 알렸으면 그 기록은 풀지 않는다
function noteNoWindow(row: StuckNotice, targets: Target[], earlier: StuckNotice | undefined): void {
  for (const { id } of targets) {
    if (earlier?.told.includes(id) && row.told.includes(id)) row.told = [...new Set(row.told.map((key) => (key === id ? keyOf(id, "quiet") : key)))]
    // 새 창은 앞 창의 다시 보내는 간격을 기다리지 않는다. 확인하지 못했다는 알림의 횟수는 상태 하나에 이어서 센다
    const [seen, unseen] = [keyOf(id, "seen"), keyOf(id, "unseen")]
    if (row.tried[seen]?.at === earlier?.tried[seen]?.at) delete row.tried[seen]
    if (row.tried[unseen] && row.tried[unseen].at === earlier?.tried[unseen]?.at) row.tried[unseen].at = 0
  }
  row.cleared = {}
}

// 기다린 시간을 세는 시작 시각. 창이 없는 것을 본 뒤에는 창을 처음 본 때나 조회 실패가 이어지기 시작한 때부터 센다
function startOf(row: StuckNotice, notice: "seen" | "unseen", lookedAt: number): number {
  const cleared = row.cleared
  if (!cleared) return row.since
  if (notice === "seen") return (cleared.seenFrom ??= lookedAt)
  if (cleared.unseenAt === undefined || lookedAt - cleared.unseenAt > UNSEEN_GAP_MS) cleared.unseenFrom = lookedAt
  cleared.unseenAt = lookedAt
  return (cleared.unseenFrom ??= lookedAt)
}

// 지금 보낼 곳을 고르고 보내기 시작했다고 row 에 적는다. 다른 루프는 이 기록을 보고 같은 곳에 보내지 않는다
function claim(row: StuckNotice, notice: Notice, targets: Target[], now: number): Target[] {
  // 창을 봤든 못 봤든 같은 멈춤이라, 어느 쪽으로 보냈든 간격을 지킨다
  const waits: Notice[] = notice === "quiet" ? ["quiet"] : ["seen", "unseen"]
  const due = targets.filter(({ id }) => {
    if (row.told.includes(keyOf(id, notice)) || (notice === "unseen" && row.told.includes(id))) return false
    return waits.every((kind) => {
      const tried = row.tried[keyOf(id, kind)]
      return !tried || now - tried.at >= retryMs(tried.count)
    })
  })
  for (const key of due.map(({ id }) => keyOf(id, notice))) row.tried[key] = { at: now, count: (row.tried[key]?.count ?? 0) + 1, unsure: row.tried[key]?.unsure ?? 0 }
  return due
}

// 보낸 결과를 적는다. 그사이 멈춤이 풀려 줄이 없어졌으면 적지 않는다
function settle(deps: MainStuckDeps, terminal: string, { since, notice, at }: Claimed, results: { id: string; sent: Sent }[]): void {
  const record = deps.read()
  const row = record.stuck[terminal]
  if (!row || row.since !== since) return
  for (const { id, sent } of results) {
    const key = keyOf(id, notice)
    const tried = row.tried[key]
    // 보내기 시작한 시각이 다르면 보내는 사이 다른 루프가 창이 없는 것을 보고 풀었다
    const released = tried?.at !== at
    if (!sent.ok) {
      if (!tried || (released && notice !== "unseen")) continue
      if (sent.unsure) tried.unsure += 1
      if (tried.unsure < UNSURE_MAX) continue
    }
    if (!released || notice === "unseen") delete row.tried[key]
    const stopped = notice === "quiet" || released ? keyOf(id, "quiet") : id
    row.told = [...new Set([...row.told, stopped, ...(notice === "unseen" ? [key] : [])])]
  }
  deps.write(record)
}

const TITLES: Record<Notice, string> = { seen: "멈췄다", unseen: "멈춘 것으로 보인다", quiet: "조용하다" }

function sendLocal(wait: Wait, repo: string, notice: Notice): Sent {
  // 글은 스크립트에 끼우지 않고 인자로 넘긴다
  const script = ["on run argv", 'display notification (item 1 of argv) with title (item 2 of argv) sound name "Ping"', "end run"]
  const done = run(["osascript", ...script.flatMap((line) => ["-e", line]), stuckText(wait, repo, notice), `orch: ${repo} 메인 세션이 ${TITLES[notice]}`], { timeoutMs: LOCAL_TIMEOUT_MS })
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
  const file = join(machineDir(), "main-stuck.json")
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
