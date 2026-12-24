// 루프 설정을 읽고, 틱의 단계가 주고받는 값(StepContext, StepState, StepResult)을 정한다.
// 단계는 StepContext 와 StepState 를 받아 바꿀 값만 StepResult 로 돌려주고, orch-loop.ts 의 tick 이 차례로 합친다.
//
// 틱의 Run: 틱 자식은 등록을 다시 읽는다. 등록이 없으면 --run(또는 finish.run) 하나를, 그것도 없으면 Run 없는 한 칸을 맡는다.
//
// 설정: pipeline.tick_sec(양수, 기본 300), pipeline.slow_sec(양수, 없으면 null. orch-loop.ts 머리 주석의 「느린 단계」), pipeline.digest_sec(양수, 기본 1800), pipeline.request_ack_sec(양수, 기본 1800. requests.ts), pipeline.stall_ticks({"error": 0 이상의 정수, "idle": 0 이상의 정수}. stalls.ts 머리 주석의 「멈춤 확인」),
//     pipeline.stall_error_retries(0 이상의 정수, 기본 3. lib/worker/stall-retry.ts),
//     pipeline.idle_min, pipeline.idle_exited(movement.ts 머리 주석의 「움직임 확인」. lib/advance/movement.ts 의 movementSettings 가 읽는다), finish.run, finish.specs_dir, queue.required,
//     queue.auto_merge, queue.auto_review, queue.bot_prs(core/bot-prs.ts 의 botPrRules. bot-prs.ts 머리 주석의 「봇 PR」), pipeline.watch_authors(lib/github/gh.ts 의 watchAuthors. external-prs.ts 머리 주석), migrations.dirs, migrations.before, migrations.blocked_after_sec(lib/pr/auto-merge.ts 의 autoMergeConfig 가 읽는다.
//     auto-merge.ts 머리 주석의 「자동 머지」), queue.sweep_args(자동 머지가 큐에 --sweep-arg 로 넘긴다),
//     pipeline.fragment_prs(참거짓, 기본 false. fragment-pr.ts 머리 주석),
//     pipeline.refresh_slots, pipeline.refresh_worker_paths 와 머지 큐의 최신화 키(lib/queue/refresh.ts 의 refreshSettings 가 읽는다. refresh.ts 머리 주석의 「최신화」).
//     finish 절과 queue 절은 타입 구역(core/config-zone.ts 의 readKeys, rawSection)으로 읽는다.
//     pipeline.enabled 는 읽지 않는다. 이 루프가 하는 일은 모두 그 값과 무관하게 돈다.

import { autoAdvanceOf } from "../../core/auto-advance.ts"
import { isObject } from "../../core/json.ts"
import { autoMergeConfig } from "../../lib/pr/auto-merge.ts"
import { botPrRules } from "../../core/bot-prs.ts"
import { watchAuthors } from "../../lib/github/gh.ts"
import type { BotPrRule } from "../../core/bot-prs.ts"
import type { AutoMergeConfig } from "../../lib/pr/auto-merge.ts"
import { allowNoChecksOf } from "../../core/queue-settings.ts"
import { loadConfig } from "../../lib/config.ts"
import { rawSection, readKeys } from "../../core/config-zone.ts"
import type { Found } from "../../lib/pr/conflicts.ts"
import { readLoop, registeredRuns } from "../../lib/coordinator/loop.ts"
import type { CiEntry, LoopState, Stall, StallState } from "../../core/loop.schema.ts"
import { movementSettings } from "../../lib/advance/movement.ts"
import type { MovementSettings } from "../../lib/advance/movement.ts"
import { peerPrFilter } from "../pr-ownership.ts"
import { poll } from "../../lib/coordinator/questions.ts"
import { refreshSettings } from "../../lib/queue/refresh.ts"
import type { RefreshSettings } from "../../lib/queue/refresh.ts"
import type { Lookup, Prs, TickRun, Waiting } from "./shared.ts"

// 기본값은 키 정의 표(core/config-keys.ts)가 갖는다
export { DEFAULT_REQUEST_ACK_SEC } from "../../core/config-keys.ts"

export type Context = {
  repo: string
  run: string | null
  specsDir: string | null
  tickSec: number
  // pipeline.slow_sec. 느린 단계(보드 동기화, 정리)를 따로 도는 주기(초). null 이면 틱마다 함께 돈다(orch-loop.ts 머리 주석의 「느린 단계」)
  slowSec: number | null
  // pipeline.digest_sec. 모아 보내는 알림의 주기(초, lib/coordinator/notice-digest.ts)
  digestSec: number
  // pipeline.request_ack_sec. 받은 요청에 받음 답이 없을 때 보낸 쪽에 알리기까지의 시간(초, steps/requests.ts)
  requestAckSec: number
  stallTicks: Record<StallState, number>
  // pipeline.stall_error_retries. 저장소 핸들러가 없을 때 error 멈춤마다 다시 진행시키는 최대 횟수(lib/worker/stall-retry.ts)
  stallErrorRetries: number
  // pipeline.idle_min, pipeline.idle_exited(movement.ts 머리 주석의 「움직임 확인」)
  autoAdvance: boolean
  movement: MovementSettings
  autoMerge: AutoMergeConfig
  allowNoChecks: boolean
  // pipeline.refresh_slots 와 머지 큐의 최신화 기준(refresh.ts 머리 주석의 「최신화」, lib/queue/refresh.ts 의 refreshSettings)
  refresh: RefreshSettings
  // config 의 queue.sweep_args 그대로. 자동 머지가 lib/pr/auto-merge.ts 의 sweepArgs 로 큐의 Run 에 맞춘다
  sweepArgs: unknown
  // queue.bot_prs(core/bot-prs.ts 의 botPrRules). 비었으면 봇 PR 단계(bot-prs.ts)가 아무것도 하지 않는다
  botPrs: BotPrRule[]
  // pipeline.watch_authors(lib/github/gh.ts 의 watchAuthors). 비었으면 외부 PR 감시(external-prs.ts)가 아무것도 하지 않는다
  watchAuthors: string[]
  // pipeline.fragment_prs. false 면 공통 지침 조각의 갱신 PR 단계(fragment-pr.ts)가 아무것도 하지 않는다
  fragmentPrs: boolean
}

export type TickResult = {
  tick_at: string
  errors: Record<string, string | null>
  open_prs: number[] | null
  ci?: Record<string, CiEntry>
  stalls?: Record<string, Stall>
}

export function context(repo: string, run: string | undefined, specsDir: string | undefined): Context {
  const config = loadConfig(repo)
  // 값 꼴과 기본값은 키 정의 표가 정한다. 틀리면 타입 구역이 한 꼴의 ConfigError 를 던진다
  const pipeline = readKeys(config, "pipeline", ["tick_sec", "slow_sec", "stall_ticks", "stall_error_retries", "digest_sec", "request_ack_sec", "fragment_prs"])
  // 인자로 받은 값이 있으면 지금처럼 그 키의 설정 값을 보지 않는다. 빈 문자열은 없는 것이다
  const finishKeys: ("run" | "specs_dir")[] = []
  if (!run) finishKeys.push("run")
  if (!specsDir) finishKeys.push("specs_dir")
  const finish = readKeys(config, "finish", finishKeys)
  // sweep_args 는 원본 그대로 넘긴다. lib/pr/auto-merge.ts 의 sweepArgs 가 틀린 값을 null 로 보므로 설정 오류로 막지 않는다
  const queue = rawSection(config, "queue")
  return {
    repo,
    digestSec: pipeline.digest_sec,
    requestAckSec: pipeline.request_ack_sec,
    run: run || finish.run || null,
    specsDir: specsDir || finish.specs_dir || null,
    tickSec: pipeline.tick_sec,
    slowSec: pipeline.slow_sec ?? null,
    stallTicks: pipeline.stall_ticks,
    stallErrorRetries: pipeline.stall_error_retries,
    autoAdvance: autoAdvanceOf(config),
    movement: movementSettings(repo),
    autoMerge: autoMergeConfig(config),
    allowNoChecks: allowNoChecksOf(config),
    refresh: refreshSettings(config),
    sweepArgs: queue.sweep_args,
    botPrs: botPrRules(config),
    watchAuthors: watchAuthors(config),
    fragmentPrs: pipeline.fragment_prs,
  }
}

function tickRuns(ctx: Context): TickRun[] {
  const entries = registeredRuns(ctx.repo)
  if (entries.length === 0) return [{ run: ctx.run, specsDir: ctx.specsDir }]
  return entries.map((entry) => ({ run: entry.run, specsDir: entry.specs_dir }))
}

// 단계가 함께 읽는 값. 설정에 이번 틱의 번호와 맡은 Run, 앞 틱의 loop.json 을 더한다
export type StepContext = Context & {
  // 틱 번호. 1 부터다
  tick: number
  // 틱의 종류. all 은 모든 단계, fast 와 slow 는 orch-loop.ts 머리 주석의 「느린 단계」 다
  kind: "all" | "fast" | "slow"
  // 이번 틱이 맡는 Run. 앞이 주 Run 이다
  runs: TickRun[]
  primary: string | null
  // 앞 틱까지의 loop.json. 틱 자식은 읽기만 한다
  loaded: LoopState | null
  // 앞 틱의 errors. 같은 이유를 다시 알리지 않는 데 쓴다(errors.ts)
  previous: Record<string, unknown>
  // 틱 안에서 한 번만 읽는 워크트리 목록과 Run 마다의 worker 행. CI 감시부터 최신화까지 함께 쓴다
  lookup: Lookup
  skipPeerPr: ReturnType<typeof peerPrFilter>
  // 질문 확인과 완료 보고가 함께 쓰는 이번 틱의 worker_done 목록.
  completions: Map<string, Record<string, any>[]>
}

// Run 의 닫히지 않은 미답변 질문
export type Pending = ReturnType<typeof poll>["pending"]

// 단계가 다음 단계에 넘기는 값과 결과 줄에 담을 값
export type StepState = {
  // 출처마다의 오류 이유. 결과 줄의 errors 다(errors.ts)
  errors: Record<string, string | null>
  // 질문 확인이 낸다. Run 마다 미답변 질문을 보낸 worker 다. null 은 그 Run 의 질문을 읽지 못한 것이다
  waiting: Map<string, Waiting>
  // 질문 확인이 낸다. 질문을 읽지 못한 Run 은 없다
  pending: Map<string, Pending>
  acknowledged: Map<string, Set<string>>
  // 열린 PR 조회가 낸다
  prs: Prs
  // CI 감시가 낸다. 열린 PR 을 읽지 못했거나 감시가 실패한 틱은 없다. 그때는 부모가 이전 값을 둔다
  ci?: Record<string, CiEntry>
  // 클라우드 PR 찾기가 낸다. 첫 CI 결과를 아직 알리지 않은 클라우드 작업의 PR 이다. CI 감시는 이 PR 의 실패를 CI-FAILED 로 알리지 않는다
  cloudFirst: Set<number>
  // CI 감시가 규칙이나 담당 범위를 읽지 못해 이전 판정을 옮긴 PR
  ciStale: Set<number>
  // CI 감시가 이번 틱에 판정한 PR 마다 읽은 필수 체크 이름. 자동 머지가 그 틱의 롤업을 같은 이름으로 판단한다.
  // 열린 PR 을 읽지 못했거나 감시가 실패한 틱은 없다
  ciNames?: Map<number, string[]>
  // PR 줄의 자동 상태와 자동 머지가 이번 틱에 읽은 미해결 리뷰 스레드 수. 읽지 않은 PR 은 없다. 멈춘 PR 알림이 쓴다
  threads: ReadonlyMap<number, number>
  // 멈춤 확인이 읽은 기준 브랜치. tick 이벤트가 함께 쓴다
  base: string
  // 멈춤 확인이 낸다. 실패한 틱은 없다. 그때는 부모가 이전 값을 둔다
  stalls?: Record<string, Stall>
  // 멈춤 확인이 읽은 dispatch 마다의 화면 끝 줄. 움직임 확인이 쓴다
  tails: Map<string, string[]>
  // 멈춤 확인이 이번 틱에 사용 한도로 본 dispatch. 화면이 없는 구조화 worker 도 든다. 움직임 확인이 쓴다
  limited: Set<string>
  // 독립 검증 단계가 낸다. 검증을 등록하지 못한 브랜치에서 이유로 간다. 자동 머지가 그 PR 을 걸지 않는다.
  // null 이면 어느 PR 에 검증을 맡겼는지 모른다. 자동 머지가 그 틱을 건너뛴다
  verificationGaps: Map<string, string> | null
  // 충돌 처리가 낸다. 최신화가 쓴다. found 가 null 이면 충돌 찾기를 하지 않았거나 실패했다
  conflictBase: string
  found: Found | null
}

// 단계가 바꿀 값. errors 는 그 단계가 기록한 오류 이유다
export type StepResult = Partial<StepState>

export function stepContext(config: Context, n: number, kind: StepContext["kind"] = "all"): StepContext {
  const loaded = readLoop(config.repo)
  const before = loaded?.errors
  const previous = isObject(before) ? before : {}
  const runs = tickRuns(config)
  return { ...config, tick: n, kind, runs, primary: runs[0].run, loaded, previous, lookup: { runs, rows: new Map() }, skipPeerPr: peerPrFilter(config.repo), completions: new Map() }
}

export function initialState(): StepState {
  return {
    errors: {},
    waiting: new Map(),
    pending: new Map(),
    acknowledged: new Map(),
    prs: { ok: false, error: "열린 PR 을 아직 읽지 않았다" },
    cloudFirst: new Set(),
    ciStale: new Set(),
    threads: new Map(),
    base: "",
    tails: new Map(),
    limited: new Set(),
    verificationGaps: null,
    conflictBase: "",
    found: null,
  }
}
