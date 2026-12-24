// 움직임으로 멈춘 worker 와 worker 없이 멈춘 보드 단계를 찾는 한 벌이다.
// 사용처: stalled-workers.ts(코디네이터가 부르는 조회), loop/steps/movement.ts(틱의 「움직임 확인」), extensions/work-board/bin/worker-marks.ts(보드 worker 줄의 멈춤 표시).
// 판정 함수는 조회하지 않는다.
// 화면 상태로 보는 멈춤(core/screen.ts, loop/steps/stalls.ts 의 「멈춤 확인」)과 따로 돈다. Orca 의 structured worker 는 화면이 대화 기록 꼴이라
// 입력란을 찾지 못해 화면 상태가 늘 unknown 이다. 그래서 상태가 아니라 무엇이 바뀌었는지로 본다.
//
// 움직임(movedAt): 열린 dispatch 의 워크트리에서 아래 가운데 가장 늦은 시각(ms)이다.
//   - 워크트리 파일의 마지막 수정 시각(latestMtime). SKIP_DIRS 의 폴더는 들어가지 않고, 파일을 MTIME_BUDGET 개까지만 본다
//   - 브랜치의 마지막 커밋 시각(lastCommitMs. git log -1 --format=%ct)
//   - 터미널 화면 끝 줄(core/screen.ts 의 screenTail)이 마지막으로 바뀐 시각(screen.changedAt). 화면 hash 를 틱마다 적어 두는
//     orch-loop 만 이 값을 안다. stalled-workers 는 루프가 적은 값(movement.json 의 screens)을 읽기만 한다.
//     같은 기록의 background 는 그 틱 화면의 백그라운드 작업 표시(core/screen.ts 의 backgroundWork)다. 없으면 빠진다
// 멈춤 판정(judgeWorker. 위에서부터 처음 걸린 것):
//   1. Orca 의 liveness(projection.liveness.verdict)가 exited 이고 settings.exited 가 true 면 exited. 프로세스가 끝났는데 dispatch 가 열려 있다
//   2. 부르는 쪽이 기다리는 이유(waiting)를 주면 멈춤이 아니다. 루프는 그 Run 의 질문을 읽지 못한 것, 그 dispatch 가 보낸 미답변 질문,
//      그 워크트리 저장소의 열린 PR 이 CI 를 통과했거나(Draft 도 같다), Ready PR 이 루프에서 최신화한 뒤 CI 를 기다리는 것을 준다.
//      이유가 없어도 화면 기록(screen.background)에 백그라운드 작업 표시가 있으면 `백그라운드 작업을 기다린다(<표시>)` 로 멈춤이 아니다.
//      백그라운드 셸이나 모니터가 끝나면 하네스가 worker 의 턴을 깨운다(core/screen.ts 의 「백그라운드 작업」). 2026-11-04 에 멈춤 16건 가운데
//      13건이 이런 worker 였다
//   3. settings.idleMin 이 0 이면 보지 않는다. 멈춘 단계도 보지 않는다
// 역할과 상관없이 작업 중 worker 줄이 살아 있으면 알리지 않는다.
//   4. 움직임을 하나도 모르면(워크트리가 없고 화면 기록도 없다) 멈춤이 아니다. 모르는 것을 멈춤으로 알리지 않는다
//   5. 움직임에서 idleMin 분이 지났으면 idle
// 멈춘 단계(stalledStages): 표시 없는 줄은 아래 규칙을 따른다. 단계는 details 에서 done 이 아닌 첫 줄이다.
//   - 이 저장소가 띄운 worker 의 항목을 본다. 보드가 있는 저장소는 dispatch 기록이 없는 옛 항목도 본다.
//   - status 가 doing 이다. todo, wait, done, decide 는 보지 않는다(wait 는 일부러 기다리는 항목이다)
//   - 끝나지 않은 단계가 있다
//   - worktree 나 branch 칸이 있다. 둘 다 없는 항목은 worker 를 띄운 적이 없는, 코디네이터나 사용자가 맡은 일이다
//   - 그 worktree(이름이나 경로의 끝 이름)나 branch 의 워크트리에 살아 있는 dispatch 가 없다
//   - 그 워크트리 폴더가 있으면 그 파일이 idleMin 분 안에 바뀌지 않았다. 맡은 Run 밖의 worker 가 일하는 중일 수 있다
//   - 표시를 읽은 줄은 기능을 꺼도 첫 미완료 번호 단계 글을 알린다.
//   - [wait] 는 항상 건너뛴다. 자동 진행이 켜졌으면 [ask] 와 띄운 기록 없는 [auto] 도 건너뛴다.
//   - 띄운 [auto] 는 doing/wait 와 빈 worktree·branch 도 본다. 그 단계의 dispatch·브랜치와 항목 필드로 worker·PR 을 찾는다.
//     열린 PR 목록을 모르면 보류한다. 표시의 첫 미완료 단계는 board.ts steps 로 읽고, 띄운 기록은 사건 꼬리표를 뗀 글로 맞춘다.
// worker 를 기다리는 doing 항목(IDLE-ITEM): 같은 보드 범위에서 첫 미완료 단계가 [ask] 나 [wait] 가 아니고,
//   살아 있는 worker 와 띄우기 대기 요청이 없으면 본다. idleItems 는 항목 id 에 첫 관측 시각(since)과 발송 여부(fired)를 저장한다.
// 알림 기록(idleNotices, stageNotices): 같은 멈춤을 틱마다 다시 알리지 않으려는 것이다.
//   idle 은 처음 보는 멈춤에서 nudge 만 내고 nudged 를 둔다. 같은 멈춤이 다음에도 그대로면 fire 로 한 번 알리고 fired 를 둔다.
//   재촉 때 Git HEAD 와 변경 파일 상태(worktreeState)를 기록한다. 화면만 바뀌었다 다시 멈춰도 같은 상태면 한 번만 fire 한다.
//   상태를 읽을 수 없거나 없는 옛 기록은 움직임 시각으로 비교한다.
//   exited 는 nudge 없이 바로 fire 다. 프로세스가 끝나 이어 하라는 말을 받을 수 없다.
//   단계는 처음 본 시각(since)과 단계 글을 둔다. 같은 단계가 idleMin 분 넘게 이어지면 한 번 알리고, 단계 글이 바뀌면 새로 센다.
//   워크트리 상태가 있는 재촉 기록은 열린 dispatch 가 다시 멈출 때까지 둔다.
// 조회(collectWorkers, collectStages)는 worker 목록, 워크트리 파일, git, 보드를 읽어 판정 함수에 넘긴다. 쓰지 않는다.

import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { worktreeOf, judgeWorker, openRows, pendingStep, stalledStages, idleNotices as compareIdle, readRecords as readMovement } from "../../core/movement.ts"
import type { IdleRecord as CoreIdleRecord, Json, MovementSettings, ScreenMark, WorkerVerdict, StageVerdict } from "../../core/movement.ts"
import { absorbedIds } from "../../core/board-details.ts"
import { boardWorkerRows } from "../../core/board-workers.ts"
import { objectOr } from "../../core/json.ts"
import { firstPendingStep, mayHaveStepMark } from "./auto-advance.ts"
import { autoAdvanceOf } from "../../core/auto-advance.ts"
import { stepLaunches } from "./step-launches.ts"
import type { StageOptions } from "../../core/movement.ts"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { boardOwnership, itemSteps, readBoard } from "../board/board.ts"
import { hideEventTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../../extensions/work-board/hooks/step-marks.js"
import { liveWorkerOn } from "../../core/workers.ts"
import { unfinishedClouds } from "../cloud/records.ts"
import { launchWaits, type LaunchWait } from "../launch/launch-queue.ts"
import { loadConfig } from "../config.ts"
import { readKeys } from "../../core/config-zone.ts"
import { inside } from "../fs.ts"
import { git, gitMayFind, mainCheckout } from "../git.ts"
import { machineDir } from "../machine/machine.ts"
import { boardPath } from "../board/board-file.ts"
import { boardRepo } from "../coordinator/main-guard.ts"
import { readState } from "../state-layout.ts"
import { worktreePaths } from "../worker/workers.ts"
import type { workerRows } from "../worker/workers.ts"

export const SKIP_DIRS: ReadonlySet<string> = new Set([".git", "node_modules", "build", "dist", "out", ".gradle", ".omc", ".orch", ".venv", "__pycache__", "target"])
// 큰 워크트리에서 틱이 길어지지 않게 보는 파일 수의 상한이다. 넘으면 그때까지 본 가장 늦은 시각을 쓴다
export const MTIME_BUDGET = 4000

// config.json 의 pipeline.idle_min(0 이상의 수, 기본 30. 0 이면 idle 을 보지 않는다)과 pipeline.idle_exited(참거짓, 기본 true).
// 값이 틀리면 ConfigError 다
export function movementSettings(repo: string): MovementSettings {
  const { idle_min, idle_exited } = readKeys(loadConfig(repo), "pipeline", ["idle_min", "idle_exited"])
  return { idleMin: idle_min, exited: idle_exited }
}

// 워크트리 파일의 가장 늦은 수정 시각(ms). 폴더가 없거나 읽지 못하면 null
export function latestMtime(path: string, budget = MTIME_BUDGET): number | null {
  let newest: number | null = null
  let seen = 0
  const stack = [path]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      if (dir === path) return null
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(join(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      seen += 1
      if (seen > budget) return newest
      try {
        const ms = statSync(join(dir, entry.name)).mtimeMs
        if (newest === null || ms > newest) newest = ms
      } catch {
        // 지워진 파일은 건너뛴다
      }
    }
  }
  return newest
}

// 워크트리 브랜치의 마지막 커밋 시각(ms). 읽지 못하면 null
export function lastCommitMs(path: string): number | null {
  const done = git(path, ["log", "-1", "--format=%ct"])
  const sec = Number(done.stdout.trim())
  return done.code === 0 && Number.isFinite(sec) && sec > 0 ? sec * 1000 : null
}

// porcelain v2 에 HEAD 와 인덱스의 blob ID 가 있다. 작업 파일은 같은 경로에서 내용을 다시 고친 경우도 본다.
export function worktreeState(path: string | null): string | null {
  if (!path || !isAbsolute(path) || !existsSync(join(path, ".git"))) return null
  const status = git(path, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-renames", "--untracked-files=all", "-z"])
  if (status.code !== 0) return null
  return statusState(path, status.stdout)
}

// worktreeState 의 hash. stdout 은 그 워크트리의 `git status --porcelain=v2 --branch -z` 출력이다. branch.oid 로 시작하지 않으면 null 이다.
// branch.oid 밖의 머리 줄(upstream 같은 것)은 보지 않는다. 바뀐 파일과 추적하지 않는 파일은 작업 파일의 내용도 hash 에 넣는다
export function statusState(path: string, stdout: string): string | null {
  if (!stdout.startsWith("# branch.oid ")) return null
  const hash = createHash("sha256")
  for (const record of stdout.split("\0")) {
    if (record.startsWith("# ") && !record.startsWith("# branch.oid ")) continue
    hash.update(record).update("\0")
    const kind = record[0]
    const fields = kind === "1" ? 8 : kind === "u" ? 10 : kind === "?" ? 1 : 0
    if (!fields) continue
    const file = join(path, record.split(" ").slice(fields).join(" "))
    try {
      const stat = lstatSync(file)
      const content = stat.isFile() ? readFileSync(file) : stat.isSymbolicLink() ? readlinkSync(file) : null
      if (content !== null) hash.update(createHash("sha256").update(content).digest())
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null
      // 지운 파일은 status 에 이미 들어 있다.
    }
  }
  return hash.digest("hex")
}

export type IdleRecord = CoreIdleRecord & { worktreeState?: string }

export function readRecords(value: unknown) {
  const parsed = readMovement(value)
  const input = objectOr(objectOr(value).workers)
  const workers: Record<string, IdleRecord> = parsed.workers
  for (const [dispatch, record] of Object.entries(workers)) {
    const snapshot = objectOr(input[dispatch]).worktreeState
    if (record.reason === "idle" && typeof snapshot === "string") record.worktreeState = snapshot
  }
  const idleItems = new Map<string, IdleItemRecord>()
  for (const [id, raw] of Object.entries(objectOr(objectOr(value).idleItems))) {
    const { since, fired } = objectOr(raw)
    if (typeof since === "number" && Number.isFinite(since) && typeof fired === "boolean") idleItems.set(id, { since, fired })
  }
  return { ...parsed, workers, idleItems: Object.fromEntries(idleItems) }
}

type IdleItemRecord = { since: number; fired: boolean }
type IdleItem = { id: string; step: string }
const IDLE_ITEM_MS = 30 * 60_000

// 같은 항목에서 단계 글만 바뀌면 알림 이력을 이어 간다. 조건을 벗어난 항목의 기록은 버린다.
export function idleItemNotices(previous: Record<string, IdleItemRecord>, items: IdleItem[], now: number) {
  const records = new Map<string, IdleItemRecord>()
  const fire: IdleItem[] = []
  for (const item of items) {
    const before = Object.hasOwn(previous, item.id) ? previous[item.id] : undefined
    const record = before ? { ...before } : { since: now, fired: false }
    if (!record.fired && now - record.since >= IDLE_ITEM_MS) {
      fire.push(item)
      record.fired = true
    }
    records.set(item.id, record)
  }
  return { records: Object.fromEntries(records), fire }
}

export function idleNotices(previous: Record<string, IdleRecord>, verdicts: WorkerVerdict[], read: ReadonlySet<string>, snapshot: (path: string | null) => string | null = worktreeState) {
  const comparable = { ...previous }
  const states = new Map<string, string>()
  for (const v of verdicts) {
    if (v.reason !== "idle") continue
    const current = snapshot(v.worktree)
    if (current === null) continue
    states.set(v.dispatch, current)
    const before = comparable[v.dispatch]
    if (!before?.worktreeState) continue
    if (before.worktreeState === current) comparable[v.dispatch] = { ...before, movedAt: v.movedAt }
    else delete comparable[v.dispatch]
  }
  const idle = compareIdle(comparable, verdicts, read)
  const records: Record<string, IdleRecord> = idle.records
  for (const v of verdicts) {
    const before = previous[v.dispatch]
    if (v.reason === null && before?.worktreeState) records[v.dispatch] = before
    const current = states.get(v.dispatch)
    if (current !== undefined) records[v.dispatch].worktreeState = current
  }
  return { ...idle, records }
}

// 같은 머신의 다른 저장소에서 메시지를 보내도 루프와 같은 dispatch 기록을 쓴다.
function holdFile(dispatch: string): string {
  const key = createHash("sha256").update(dispatch).digest("hex")
  return join(machineDir(), "worker-holds", `${key}.json`)
}

export function workerHold(dispatch: string): string | null {
  try {
    const { condition } = objectOr(JSON.parse(readFileSync(holdFile(dispatch), "utf8")))
    return typeof condition === "string" && condition ? condition : null
  } catch {
    return null
  }
}

export function recordWorkerHold(dispatch: string, condition: string | undefined): void {
  const file = holdFile(dispatch)
  if (!condition) {
    rmSync(file, { force: true })
    return
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileAtomic(file, `${JSON.stringify({ condition })}\n`, { mode: 0o600 })
}

// Run 마다 열린 dispatch 를 판정한다. rowsOf 는 Run 의 worker 목록을 낸다(루프는 틱 안에서 한 번 읽은 값을 준다).
// screens 는 dispatch 마다의 화면 기록, waiting 은 그 dispatch 를 멈춤으로 보지 않을 이유다. live 는 열린 dispatch 의 워크트리 경로다
export function collectWorkers(input: {
  runs: string[]
  rowsOf: (run: string) => ReturnType<typeof workerRows>
  settings: MovementSettings
  now: number
  screens?: Readonly<Record<string, ScreenMark>>
  waiting?: (run: string, row: Json, worktree: string | null, wouldBeIdle: boolean) => string | null
}): { verdicts: WorkerVerdict[]; read: Set<string>; errors: Map<string, string>; live: Set<string> } {
  const verdicts: WorkerVerdict[] = []
  const read = new Set<string>()
  const errors = new Map<string, string>()
  const live = new Set<string>()
  for (const run of input.runs) {
    const rows = input.rowsOf(run)
    if (!rows.ok) {
      errors.set(run, rows.error)
      continue
    }
    read.add(run)
    for (const row of openRows(rows.rows)) {
      const path = worktreeOf(row)
      const exists = path !== null && existsSync(path)
      if (path && exists) live.add(path)
      const dispatch = String(row.dispatchId)
      verdicts.push(
        judgeWorker({
          run,
          row,
          now: input.now,
          settings: input.settings,
          mtime: exists ? latestMtime(path as string) : null,
          commit: exists ? lastCommitMs(path as string) : null,
          screen: input.screens?.[dispatch],
          waiting: (wouldBeIdle) => input.waiting?.(run, row, path, wouldBeIdle) ?? null,
        }),
      )
    }
  }
  return { verdicts, read, errors, live }
}

type BoardMovementContext = { openPrs?: StageOptions["openPrs"]; dispatches?: ReadonlySet<string>; branches?: Map<string, string> }

// 보드의 멈춘 단계. idleMin 이 0 이거나 보드 파일이 없으면 빈 목록이고, 읽지 못하면 Error 다
export function collectStages(repo: string, live: ReadonlySet<string>, settings: MovementSettings, now: number, context: BoardMovementContext = {}): StageVerdict[] {
  if (settings.idleMin === 0) return []
  return collectBoardMovement(repo, live, settings, now, context).stages
}

export function collectBoardMovement(
  repo: string,
  live: ReadonlySet<string>,
  settings: MovementSettings,
  now: number,
  context: BoardMovementContext & { idleLive?: { paths: ReadonlySet<string>; dispatches: ReadonlySet<string> } },
): { stages: StageVerdict[]; idleItems: IdleItem[] | null; idleError?: string } {
  const file = boardPath(repo)
  if (!existsSync(file)) return { stages: [], idleItems: [] }
  const rows = readBoard(file) as Json[]
  const { ownItems, foreignWorktrees } = boardOwnership(repo, rows)
  const root = mainCheckout(repo)
  const owner = boardRepo(repo, file)
  const localBoard = owner === root || (!gitMayFind(owner) && inside(owner, root))
  const items = rows.filter(
    (item) => ownItems.has(String(item.id)) || (localBoard && !boardWorkerRows(item).some((row) => row.dispatch) && !foreignWorktrees.has(basename(String(item.worktree ?? "")))),
  )
  const recent = (path: string) => {
    const ms = latestMtime(path)
    return ms !== null && now - ms < settings.idleMin * 60_000
  }
  const autoAdvance = autoAdvanceOf(loadConfig(repo))
  const branches = context.branches ?? worktreePaths(repo)
  const steps = new Map<string, { mark: "auto" | "ask" | "wait" | null; step: string; launches: ReturnType<typeof stepLaunches> }>()
  for (const item of items) {
    if (!["doing", "wait"].includes(String(item.status)) || !mayHaveStepMark(item)) continue
    const step = firstPendingStep(file, item)
    if (step) steps.set(String(item.id), { mark: step.mark, step: step.key, launches: step.mark === "auto" ? stepLaunches(repo, String(item.id), step.key) : [] })
  }
  const stages =
    settings.idleMin === 0
      ? []
      : stalledStages(items, live, branches, recent, {
          autoAdvance,
          steps,
          openPrs: context.openPrs ?? null,
          dispatches: context.dispatches ?? new Set(),
        })
  if (!context.idleLive) return { stages, idleItems: null }
  try {
    const queued = launchWaits(repo).filter((row) => !row.outcome)
    // 클라우드 작업에는 worker 줄이 없다. 기한 지남은 CLOUD-OVERDUE 가 따로 알린다
    const clouded = new Set(unfinishedClouds(repo).map((row) => row.item))
    const waiting = items.filter((item) => ![item.id as string, ...absorbedIds(item)].some((id) => clouded.has(id)))
    const idleItems = idleBoardItems(waiting, context.idleLive, branches, queued, (id, step) => steps.get(id)?.launches ?? stepLaunches(repo, id, step))
    return { stages, idleItems }
  } catch (e) {
    return { stages, idleItems: null, idleError: (e as Error).message }
  }
}

function idleBoardItems(
  items: Json[],
  live: { paths: ReadonlySet<string>; dispatches: ReadonlySet<string> },
  branches: ReadonlyMap<string, string>,
  queued: LaunchWait[],
  launchesOf: (id: string, step: string) => ReturnType<typeof stepLaunches>,
): IdleItem[] {
  const idle: IdleItem[] = []
  for (const item of items) {
    const { id } = item
    if (typeof id !== "string" || item.status !== "doing") continue
    const steps = itemSteps(item)
    const step = steps.length ? steps.find((row) => !row.done)?.text : pendingStep(item)
    if (!step) continue
    const mark = (parseStepMark(step) ?? parseStepMark(`1. ${step}`))?.mark
    if (mark === "wait" || mark === "ask") continue
    const worktree = typeof item.worktree === "string" ? item.worktree.trim() || null : null
    const branch = typeof item.branch === "string" ? item.branch.trim() || null : null
    if (liveWorkerOn({ worktree, branch }, live.paths, branches)) continue
    const workers = boardWorkerRows(item)
    if (workers.some((row) => (row.dispatch && live.dispatches.has(row.dispatch)) || (row.status === "working" && liveWorkerOn(row, live.paths, branches)))) continue
    const names = new Set([worktree, branch ? branches.get(branch) : null, ...workers.map((row) => row.worktree)].flatMap((path) => (path ? [basename(path)] : [])))
    if (queued.some((row) => row.item === id || (!row.item && row.worktree && names.has(basename(row.worktree))))) continue
    const key = hideEventTag(step)
    if (mark === "auto" && launchesOf(id, key).some((row) => live.dispatches.has(row.dispatch) || liveWorkerOn({ worktree: null, branch: row.branch }, live.paths, branches))) continue
    idle.push({ id, step: key })
  }
  return idle
}

// 화면 기록(<orch 루트>/state/movement.json 의 screens)을 읽는다. 상주 루프가 쓰고 stalled-workers, orch-status 는 읽기만 한다. 없거나 읽지 못하면 빈 기록이다
export function screenMarks(repo: string): ReturnType<typeof readRecords>["screens"] {
  return readRecords(readMovementFile(repo)).screens
}

// movement.json 의 내용. 없거나 깨졌으면 null 이다
export function readMovementFile(repo: string): unknown {
  return readState(repo, (state) => {
    try {
      return JSON.parse(readFileSync(state.at("movement.json"), "utf8"))
    } catch {
      return null
    }
  })
}

export { DEFAULT_IDLE_MIN, worktreeOf, livenessOf, tailHash, markScreen, judgeWorker, openRows, pendingStep, stalledStages, stageNotices, workerLine, stageLine } from "../../core/movement.ts"
export type { Json, MovementSettings, ScreenMark, WorkerVerdict, StageVerdict, StageRecord } from "../../core/movement.ts"
