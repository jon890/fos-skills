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
//     보내지 못한 곳에는 다음 틱이 다시 보낸다. 멈춤이 풀리면 줄을 지운다. 시작 시각이 다르면 새 멈춤이다.
// 허락을 기다리는 명령의 내용은 비밀값이 있을 수 있어 알림과 로그에 넣지 않는다. 화면에 대신 답하지 않는다.
//
// 로그: MAIN-STUCK-SENT <터미널> <받는 곳>, MAIN-STUCK-FAIL <받는 곳> <이유>, MAIN-STUCK-NOWHERE <터미널>, MAIN-STUCK-SKIP <이유>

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
import { run } from "../../lib/proc.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { parseMainStuck, type MainStuck } from "./main-stuck.schema.ts"
import { log, oneLine } from "./shared.ts"

export type WaitKind = "permission" | "question"

// 화면 종류마다 알리기까지의 시간(ms). null 이면 그 화면은 알리지 않는다
export const LIMIT_MS: Record<WaitKind, number | null> = { permission: 5 * 60_000, question: null }

// 이 컴퓨터 안의 호출과 다른 컴퓨터로 보내는 호출의 시간 제한. 잠금을 잡은 채 부르므로 LOCK.staleMs 보다 짧게 둔다
const LOCAL_TIMEOUT_MS = 10_000
const PEER_TIMEOUT_MS = 30_000
const LOCK = { waitMs: 2_000, staleMs: 120_000 }

export type Wait = { kind: WaitKind; since: number; repo: string | null }
export type Sent = { ok: true } | { ok: false; error: string }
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
  lock: (work: () => void) => void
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

export function watchMainStuck(deps: MainStuckDeps): void {
  const overdue = (wait: Wait | undefined): wait is Wait => {
    const limit = wait ? deps.limits[wait.kind] : null
    return wait !== undefined && limit !== null && deps.nowMs() - wait.since >= limit
  }
  const waits = deps.readWaits()
  if (typeof waits === "string") return deps.log(`MAIN-STUCK-SKIP ${oneLine(waits)}`)
  // 보통 틱은 멈춘 세션도 지울 기록도 없어 여기서 끝난다
  if (![...waits.values()].some(overdue) && Object.keys(deps.read().stuck).length === 0) return
  deps.lock(() => {
    // 잠금을 기다리는 사이 다른 루프가 새 멈춤을 알렸을 수 있다. 앞에서 읽은 목록으로 그 기록을 지우지 않게 다시 읽는다
    const now = deps.readWaits()
    if (typeof now === "string") return deps.log(`MAIN-STUCK-SKIP ${oneLine(now)}`)
    const before = deps.read()
    const record: MainStuck = { stuck: Object.fromEntries(Object.entries(before.stuck).filter(([terminal, row]) => now.get(terminal)?.since === row.since)) }
    if (Object.keys(record.stuck).length !== Object.keys(before.stuck).length) deps.write(record)
    if (![...now.values()].some(overdue)) return
    const main = deps.findMain()
    if (main.kind === "unknown") return deps.log(`MAIN-STUCK-SKIP ${oneLine(main.error)}`)
    if (main.kind !== "main") return
    const wait = now.get(main.terminal)
    if (!overdue(wait)) return
    const targets = deps.targets()
    if (targets.length === 0) return deps.log(`MAIN-STUCK-NOWHERE ${main.terminal}`)
    for (const target of targets) {
      const told = record.stuck[main.terminal]?.told ?? []
      if (told.includes(target.id)) continue
      const sent = target.send(wait, wait.repo ?? basename(deps.repo))
      if (!sent.ok) {
        deps.log(`MAIN-STUCK-FAIL ${target.id} ${oneLine(sent.error)}`)
        continue
      }
      // 보낼 때마다 적는다. 다음 곳에 보내다 끊겨도 이미 알린 곳에 다시 보내지 않는다
      record.stuck[main.terminal] = { since: wait.since, told: [...told, target.id] }
      deps.write(record)
      deps.log(`MAIN-STUCK-SENT ${main.terminal} ${target.id}`)
    }
  })
}

function sendLocal(wait: Wait, repo: string): Sent {
  // 글은 스크립트에 끼우지 않고 인자로 넘긴다
  const script = ["on run argv", 'display notification (item 1 of argv) with title (item 2 of argv) sound name "Ping"', "end run"]
  const done = run(["osascript", ...script.flatMap((line) => ["-e", line]), stuckText(wait, repo), `orch: ${repo} 메인 세션이 멈췄다`], { timeoutMs: LOCAL_TIMEOUT_MS })
  return done.code === 0 ? { ok: true } : { ok: false, error: done.stderr || `종료 코드 ${done.code}` }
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
  const self = policy.value.self.id
  for (const peer of config.value.peers) {
    targets.push({
      id: peer.id,
      send: (wait, name) => {
        const body = noticeBody("MAIN-STUCK", `${self} 컴퓨터의 ${stuckText(wait, name)}`)
        return orcaJson(["orchestration", "send", "--on", peer.environment, "--to", peer.coordinator, "--subject", `MAIN-STUCK ${self} ${name}`, "--body", body], { timeoutMs: PEER_TIMEOUT_MS })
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
      readWaits: () => {
        const got = orcaJson<unknown>(["worktree", "ps", "--limit", "10000"], { timeoutMs: LOCAL_TIMEOUT_MS })
        return got.ok ? waitsOf(got.data) : got.error
      },
      findMain: () => findMain(ctx.repo),
      targets: () => notifyTargets(ctx.repo),
      read: () => {
        try {
          return parseMainStuck(JSON.parse(readFileSync(file, "utf8")))
        } catch {
          return { stuck: {} }
        }
      },
      write: (next) => writeFileAtomic(file, JSON.stringify(next)),
      lock: (work) => withFileLock(file, work, LOCK),
      log,
    })
  } catch (error) {
    // 잠금을 못 잡거나 파일을 못 쓰면 이 틱의 알림만 건너뛴다. 뒤 단계는 계속한다
    log(`MAIN-STUCK-SKIP ${oneLine(error)}`)
  }
  return {}
}
