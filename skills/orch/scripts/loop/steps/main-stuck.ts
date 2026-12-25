// 빠른 틱의 메인 멈춤 알림. 메인 세션이 실행 허락 화면에서 LIMIT_MS 넘게 멈춰 있으면 화면 밖으로 한 번 알린다.
// 설계와 재현 기록의 요약: docs/features/orch/main-stuck-alert/design.md
//
// 신호: `orca worktree ps --json` 의 agents[] 에서 programStatus 가 state blocked 이고 kind 가 permission(허락) 이나 question(질문)인 것이다.
//     시작 시각은 stateStartedAt 이다. `terminal show` 의 agentWait 는 쓰지 않는다. 허락과 질문을 구분하지 않고, 하위 에이전트가 돌면
//     since 가 계속 밀리고, 질문 화면을 Esc 로 닫아도 남는다. programStatus 를 내지 않는 에이전트는 판정하지 않는다.
// 대상: 이 저장소의 메인 터미널(lib/coordinator/main-coordinator.ts 의 findMain) 하나다. 다른 저장소의 메인은 그 저장소의 루프가 본다.
// 받는 곳: 이 컴퓨터의 알림(macOS 이고 사람 없는 인스턴스가 아닐 때)과, 저장소 경계 설정에 등록한 상대 컴퓨터의 코디네이터다.
//     메인 Run 메일함에는 보내지 않는다. 멈춘 세션은 읽지 못한다.
// 한 번만: 머신 폴더의 main-stuck.json(형식은 main-stuck.schema.ts)에 터미널, 시작 시각, 알린 곳을 적는다. 여러 저장소의 루프가 한 메인을 맡아도 한 번만 간다.
//     잠금 안에서 보낼 곳을 먼저 적고, 보내기는 잠금 밖에서 한다. 느린 전송이 잠금을 오래 잡아 다른 루프가 넘겨받는 일을 막는다.
//     보내지 못한 곳(거절, 두 맥 경계의 거부, orca 없음)에는 간격(retryMs)을 늘려 가며 계속 다시 보낸다. 갔는지 알 수 없으면(시간 초과 등) UNSURE_MAX 번까지만 보낸다.
//     멈춤이 풀리면 줄을 지운다. 시작 시각이 다르면 새 멈춤이다.
// 허락을 기다리는 명령의 내용은 비밀값이 있을 수 있어 알림과 로그에 넣지 않는다. 목록 조회의 실패 이유에는 Orca 출력이 섞여 종료 코드만 남긴다(failReason). 화면에 대신 답하지 않는다.
//
// 로그: MAIN-STUCK-SENT <터미널> <받는 곳>, MAIN-STUCK-FAIL <받는 곳> <이유>, MAIN-STUCK-UNSURE <받는 곳> <이유>, MAIN-STUCK-UNSAVED <터미널> <이유>, MAIN-STUCK-NOWHERE <터미널>, MAIN-STUCK-SKIP <이유>

import { readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { isObject } from "../../core/json.ts"
import { findMain } from "../../lib/coordinator/main-coordinator.ts"
import type { MainResult } from "../../lib/coordinator/main-coordinator.ts"
import { loadMachinePolicy, loadRepoConfig, repoConfigPath } from "../../lib/distribution/multi-mac-policy.ts"
import { noticeBody } from "../../lib/help/notices.ts"
import { unattended } from "../../lib/machine/machine-config.ts"
import { machineDir } from "../../lib/machine/machine.ts"
import { orcaJson } from "../../lib/orca.ts"
import { run, RunDeadline, runDeadlineLeft, withRunDeadline } from "../../lib/proc.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { parseMainStuck, type MainStuck } from "./main-stuck.schema.ts"
import { log, oneLine } from "./shared.ts"

export type WaitKind = "permission" | "question"

// 화면 종류마다 알리기까지의 시간(ms). null 이면 그 화면은 알리지 않는다
export const LIMIT_MS: Record<WaitKind, number | null> = { permission: 5 * 60_000, question: null }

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

export type Wait = { kind: WaitKind; since: number; repo: string | null }
// unsure 는 상대가 받았는지 알 수 없는 실패다
export type Sent = { ok: true } | { ok: false; error: string; unsure: boolean }
export type Target = { id: string; send: (wait: Wait, repo: string) => Sent }

export type MainStuckDeps = {
  repo: string
  nowMs: () => number
  limits: Record<WaitKind, number | null>
  // 화면에서 답을 기다리는 터미널마다의 상태. 읽지 못하면 이유다
  readWaits: () => Map<string, Wait> | string
  findMain: () => MainResult
  targets: () => Target[]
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
      waits.set(agent.address, { kind: program.kind, since: agent.stateStartedAt, repo: typeof worktree.repo === "string" ? worktree.repo : null })
    }
  }
  return waits
}

export function stuckText(wait: Wait, repo: string): string {
  const at = new Date(wait.since).toLocaleString("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })
  const [screen, press] = wait.kind === "permission" ? ["실행 허락 화면", "허락(Yes)이나 거절(No)을 누른다"] : ["질문 화면", "답을 고른다"]
  return `${repo} 저장소의 메인 세션이 ${at}(KST)부터 ${screen}에서 멈춰 있다. Orca 에서 그 세션을 열고 ${press}.`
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
  const overdue = (wait: Wait | undefined): wait is Wait => {
    const limit = wait ? deps.limits[wait.kind] : null
    return wait !== undefined && limit !== null && deps.nowMs() - wait.since >= limit
  }
  const seen = deps.readWaits()
  if (typeof seen === "string") return deps.log(`MAIN-STUCK-SKIP ${oneLine(seen)}`)
  const late = [...seen.values()].some(overdue)
  const recorded = Object.keys(deps.read().stuck).length > 0
  // 보통 틱은 멈춘 세션도 지울 기록도 없어 여기서 끝난다
  if (!late && !recorded) return
  const terminal = late ? mainTerminal(deps) : null
  const mine = terminal !== null && overdue(seen.get(terminal))
  // 오래 기다리는 세션이 메인이 아니고 지울 기록도 없다
  if (!mine && !recorded) return
  const targets = mine ? deps.targets() : []
  if (mine && targets.length === 0) deps.log(`MAIN-STUCK-NOWHERE ${terminal}`)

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
    const due = terminal !== null && overdue(wait) ? claim(record, terminal, wait, targets, deps.nowMs()) : []
    if (due.length > 0 || Object.keys(record.stuck).length !== Object.keys(before.stuck).length) deps.write(record)
    return wait && due.length > 0 ? { wait, due } : null
  }, CLAIM_WAIT_MS)
  if (terminal === null || claimed === null) return
  const results = claimed.due.map((target) => {
    const sent = target.send(claimed.wait, claimed.wait.repo ?? basename(deps.repo))
    if (sent.ok) deps.log(`MAIN-STUCK-SENT ${terminal} ${target.id}`)
    else deps.log(`${sent.unsure ? "MAIN-STUCK-UNSURE" : "MAIN-STUCK-FAIL"} ${target.id} ${oneLine(sent.error)}`)
    return { id: target.id, sent }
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

// 지금 보낼 곳을 고르고 보내기 시작했다고 record 에 적는다. 다른 루프는 이 기록을 보고 같은 곳에 보내지 않는다
function claim(record: MainStuck, terminal: string, wait: Wait, targets: Target[], now: number): Target[] {
  const row = record.stuck[terminal] ?? { since: wait.since, told: [], tried: {} }
  const due = targets.filter(({ id }) => {
    const tried = row.tried[id]
    return !row.told.includes(id) && (!tried || now - tried.at >= retryMs(tried.count))
  })
  if (due.length === 0) return due
  for (const { id } of due) row.tried[id] = { at: now, count: (row.tried[id]?.count ?? 0) + 1, unsure: row.tried[id]?.unsure ?? 0 }
  record.stuck[terminal] = row
  return due
}

// 보낸 결과를 적는다. 그사이 멈춤이 풀려 줄이 없어졌으면 적지 않는다
function settle(deps: MainStuckDeps, terminal: string, since: number, results: { id: string; sent: Sent }[]): void {
  const record = deps.read()
  const row = record.stuck[terminal]
  if (!row || row.since !== since) return
  for (const { id, sent } of results) {
    const tried = row.tried[id]
    if (!tried) continue
    if (!sent.ok && sent.unsure) tried.unsure += 1
    if (!sent.ok && tried.unsure < UNSURE_MAX) continue
    delete row.tried[id]
    row.told.push(id)
  }
  deps.write(record)
}

function sendLocal(wait: Wait, repo: string): Sent {
  // 글은 스크립트에 끼우지 않고 인자로 넘긴다
  const script = ["on run argv", 'display notification (item 1 of argv) with title (item 2 of argv) sound name "Ping"', "end run"]
  const done = run(["osascript", ...script.flatMap((line) => ["-e", line]), stuckText(wait, repo), `orch: ${repo} 메인 세션이 멈췄다`], { timeoutMs: LOCAL_TIMEOUT_MS })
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
      send: (wait, name) => {
        const body = noticeBody("MAIN-STUCK", `${self} 컴퓨터의 ${stuckText(wait, name)}`)
        const done = orcaJson(["orchestration", "send", "--on", peer.environment, "--to", peer.coordinator, "--subject", `MAIN-STUCK ${self} ${name}`, "--body", body], { timeoutMs: PEER_TIMEOUT_MS })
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
      limits: LIMIT_MS,
      readWaits,
      findMain: () => findMainWithin(() => findMain(ctx.repo)),
      targets: () => notifyTargets(ctx.repo),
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
