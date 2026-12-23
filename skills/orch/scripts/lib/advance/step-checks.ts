// 배포 뒤 확인(docs/features/board/board-follow/design.md 「배포 뒤 확인」)의 루프 실행. 상주 루프의 보통 틱이 다음 단계 알림 바로 앞에서 부른다(loop/steps/step-checks.ts).
// 명령 허용, 통과, 재시도 시간의 규칙은 core/step-check.ts 가 소유한다. 정의는 보드 항목의 checks 칸(board.ts 의 「배포 뒤 확인」)이다.
//
// 대상: 끝나지 않은 항목의 열린 단계에 붙은 정의. 끝난 항목은 할 일 끝내기 재시도만 하고 기록을 지키며 명령은 돌리지 않는다. 맡는 저장소는 사건 대기와 같다(lib/advance/wait-events.ts 의 itemOwners).
//   다른 저장소가 맡는 항목은 건너뛴다. 맡을 저장소가 없으면(홈 보드) 돌리지 않고 한 번 알린다.
// 판정 순서(정의마다):
//   1. 정의가 잘못됐거나(core/step-check.ts 의 checkDefProblem), 단계 글이 붙일 때와 다르거나, 루프가 돌리지 않을 명령(checkCommand)이면
//      돌리지 않고 STEP-CHECK-REFUSED <id> <번호>: <이유> 를 한 번 보낸다. 단계는 열어 둔다.
//   2. 기다릴 PR 의 머지를 gh pr view 로 읽는다. 배포 설정(lib/board/milestones.ts 의 boardSettings)이 있으면 그 머지 커밋의 배포 성공(lib/advance/followups.ts 의 deployedNow)을
//      처음 본 때가, 없으면 머지 시각이 deployedAt 이다. 그 전에는 돌리지 않는다. PR 이 머지되지 않고 닫혔으면 한 번 알리고 멈춘다.
//   3. 앞 실행에서 60초가 지났을 때만 돌린다. 정의들은 동시에 lib/proc.ts 의 runGroup 으로 셸 없이 주 checkout 에서 돌린다. 명령 하나에 60초, 출력은 WAIT_EVENT_MAX_OUTPUT 까지다.
//   4. 통과(종료 코드 0, stdout 에 기대 글)면 끝내기 직전에 단계가 열렸고 정의가 같은지 다시 읽고 `board.ts step <id> <번호> --auto check:<PR>` 로 끝낸다.
//      그 단계가 배포 뒤 할 일의 미러 줄(core/followups.ts 의 followupStepPr)이면 lib/advance/followups.ts 의 finishFollowup 으로 할 일도 끝낸다.
//      끝내기가 실패하면 기록의 followup 을 pending 으로 두고 다음 틱에 다시 부른다. 통과 알림은 따로 보내지 않는다(스펙 DECISION15).
//      반영 알림(BOARD-AUTO)은 루프 보드 단계가 되돌리기 기록에서 만든다(lib/board/board-auto-notice.ts).
//   5. 실패면 max(deployedAt, attachedAt) 에서 30분이 지났을 때 STEP-CHECK-FAIL <id> <번호> PR #<N>: <마지막 출력 끝 줄> 을 한 번 보내고 멈춘다.
//
// 실행 상태: <orch 루트>/state/board-checks.json 의 { checks: { "<보드 실경로>#<항목>#<attachedAt>": Record } }.
//   열쇠에 단계 번호를 넣지 않는다. clear-done 이 번호를 다시 매겨도 멈춘 확인이 다시 돌지 않게 하려는 것이다. 붙인 시각은 정의마다 다르다.
//   다시 붙이면 attachedAt 이 바뀌어 새 기록이 되고 처음부터 센다. 보드에 없는 정의의 기록은 쓸 때 지운다.
//   파일 옆 잠금 안에서 읽고 고쳐 rename 한다. 읽지 못하면 그 틱은 돌리지 않는다. 알림은 보낸 뒤에 기록한다(잃는 것보다 한 번 더 받는 쪽).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { checkCommand, checkDefProblem, checkPassed, checkWindow, stepBody, stepChecksOf, STEP_CHECK_TIMEOUT_MS } from "../../core/step-check.ts"
import type { StepCheckDef } from "../../core/step-check.ts"
import { followupStepPr } from "../../core/followups.ts"
import { isObject } from "../../core/json.ts"
import type { GroupOutcome } from "../../core/wait-events.ts"
import { boardSteps, readBoard } from "../board/board.ts"
import { writeBoard, boardPath } from "../board/board-file.ts"
import { find, stepsOf, type Item } from "../../../../../modules/work-board/ops.ts"
import { readKeys } from "../../core/config-zone.ts"
import { loadConfig } from "../config.ts"
import { deployedNow, finishFollowup, loadFollowups } from "./followups.ts"
import type { DeploySettings } from "./followups.ts"
import type { RunRow } from "../../core/deploy.ts"
import { github, jsonResult } from "../github/port.ts"
import { mainCheckout } from "../git.ts"
import { boardSettings } from "../board/milestones.ts"
import { pathOf } from "../paths.ts"
import { runGroup } from "../proc.ts"
import { boardKey } from "./step-ready.ts"
import { itemOwners, WAIT_EVENT_MAX_OUTPUT } from "./wait-events.ts"

// 설정 worker.readonly_tools. 확인 명령의 첫 낱말로 받는 등록 도구다(설계 DECISION32)
export function readonlyTools(repo: string): string[] {
  return readKeys(loadConfig(repo), "worker", ["readonly_tools"]).readonly_tools
}

export type CheckRecord = {
  deployedAt: string | null
  lastRunAt: string | null
  lastCode: number | null
  lastOutput: string
  // 한 번 알린 거절 이유. 같은 이유는 다시 알리지 않는다
  refused: string | null
  notified: string | null
  stopped: boolean
  passed: boolean
  // 통과한 미러 줄의 할 일 끝내기. pending 이면 다음 틱에 다시 부른다
  followup: "pending" | "done" | null
}

export type MergeInfo = { state: "MERGED" | "OPEN" | "CLOSED"; mergedAt: string | null; mergeCommit: string }
export type Executed = { outcome: GroupOutcome; stdout: string; stderr: string }

export type StepChecksDeps = {
  now?: () => number
  // 배포 설정. 주지 않으면 저장소 설정에서 읽는다. null 이면 머지를 배포로 본다
  deploy?: DeploySettings | null
  deployed?: (mergeCommit: string) => boolean
  merged?: (pr: string) => MergeInfo | null
  execute?: (argv: string[], cwd: string) => Promise<Executed>
  tools?: string[]
  // 그 보드 항목의 미러 줄이 가리키는 할 일을 끝낸다
  finishFollowup?: (pr: number, boardItem: string) => Promise<{ ok: boolean; lines: string[] }>
  // 알림 전송. 실패하면 던진다
  notify: (kind: "STEP-CHECK-FAIL" | "STEP-CHECK-REFUSED", text: string) => void
  log: (line: string) => void
}

export type StepChecksResult = { passed: string[]; failed: string[]; refused: string[]; errors: string[] }

const OUTPUT_KEEP = 2000
export const stepChecksFile = (repo: string): string => join(pathOf("state", repo), "board-checks.json")
const oneLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim()
const emptyRecord = (): CheckRecord => ({ deployedAt: null, lastRunAt: null, lastCode: null, lastOutput: "", refused: null, notified: null, stopped: false, passed: false, followup: null })

function readRecords(file: string): Record<string, CheckRecord> {
  let body: unknown
  try {
    body = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw error
  }
  if (!isObject(body) || !isObject(body.checks)) throw new Error("배포 뒤 확인 상태가 객체가 아니다")
  const records: Record<string, CheckRecord> = {}
  for (const [key, value] of Object.entries(body.checks)) if (isObject(value)) records[key] = { ...emptyRecord(), ...(value as Partial<CheckRecord>) }
  return records
}

function defaultMerged(repo: string): (pr: string) => MergeInfo | null {
  return (pr) => {
    const got = jsonResult<{ state?: unknown; mergedAt?: unknown; mergeCommit?: { oid?: unknown } | null }>(github().pulls.viewJson(pr, "state,mergedAt,mergeCommit", { cwd: repo }))
    if (!got.ok || !got.data) return null
    const state = got.data.state
    if (state !== "MERGED" && state !== "OPEN" && state !== "CLOSED") return null
    return { state, mergedAt: typeof got.data.mergedAt === "string" && got.data.mergedAt ? got.data.mergedAt : null, mergeCommit: String(got.data.mergeCommit?.oid ?? "") }
  }
}

type Target = { id: string; number: number; text: string; def: StepCheckDef; key: string; argv: string[] | null; refusal: string | null }

// 머리 주석의 「판정 순서」
export async function checkStepChecks(repo: string, deps: StepChecksDeps): Promise<StepChecksResult> {
  const result: StepChecksResult = { passed: [], failed: [], refused: [], errors: [] }
  const board = boardPath(repo)
  const file = stepChecksFile(repo)
  if (!existsSync(board)) return result
  // 끝난 항목도 읽는다. 마지막 단계의 통과로 항목이 done 이 되면(decide 항목) 할 일 끝내기 재시도와 기록이 남아야 한다. 명령은 돌리지 않는다
  const items = readBoard(board).filter((item) => stepChecksOf(item as Record<string, unknown>).length > 0)
  if (!items.length && !existsSync(file)) return result
  const nowMs = () => (deps.now ?? Date.now)()
  const iso = () => new Date(nowMs()).toISOString()
  const prefix = `${boardKey(board)}#`
  const tools = deps.tools ?? readonlyTools(repo)
  const ownerOf = items.length ? itemOwners(repo, board, items as Record<string, unknown>[]) : () => "other" as const
  const cwd = mainCheckout(repo)

  // 정의 모으기. 열린 단계의 정의와 할 일 끝내기를 기다리는 통과한 정의
  const live = new Set<string>()
  const targets: Target[] = []
  const pendingFollowups: { key: string; pr: number; id: string }[] = []
  let records: Record<string, CheckRecord>
  mkdirSync(dirname(file), { recursive: true })
  records = withFileLock(file, () => readRecords(file), { waitMs: 15_000, staleMs: 10 * 60_000 })
  const reset = new Set<string>()
  for (const item of items) {
    const id = String(item.id)
    // 다른 저장소가 맡은 항목의 기록도 보드에 정의가 남은 동안은 지우지 않는다. 그 저장소의 멈춤과 알림 기록을 지키려는 것이다
    for (const def of stepChecksOf(item as Record<string, unknown>)) live.add(`${prefix}${id}#${def.attachedAt}`)
    const owner = ownerOf(item as Record<string, unknown>)
    if (owner === "other") continue
    const steps = boardSteps(id, board)
    if (steps === null) {
      result.errors.push(`단계 목록을 읽지 못했다: ${id}`)
      continue
    }
    for (const def of stepChecksOf(item as Record<string, unknown>)) {
      const key = `${prefix}${id}#${def.attachedAt}`
      const step = steps.find((one) => one.number === def.step)
      if (!step) continue
      let record = records[key] ?? emptyRecord()
      if (step.done) {
        const pr = followupStepPr(step.text)
        if (record.passed && record.followup === "pending" && pr !== null) pendingFollowups.push({ key, pr, id })
        continue
      }
      if (item.status === "done") continue
      // 통과로 끝낸 단계를 사람이 다시 열었으면 처음부터 다시 센다. 그대로 두면 표시만 남고 아무도 돌리지 않는다
      if (record.passed) {
        record = records[key] = emptyRecord()
        reset.add(key)
      }
      if (record.stopped) continue
      let refusal = owner === "none" ? "확인할 저장소가 없다. 보드 파일이 저장소 밖에 있고 항목을 띄운 저장소도 없다" : checkDefProblem(def, nowMs())
      if (!refusal && def.body !== undefined && def.body !== stepBody(step.text)) refusal = `${def.step} 번 단계 글이 붙일 때와 다르다. 다시 붙인다: orch board check ${id} ${def.step} ...`
      let argv: string[] | null = null
      if (!refusal) {
        const verdict = checkCommand(def.run, tools)
        if (verdict.ok) argv = verdict.argv
        else refusal = verdict.reason
      }
      targets.push({ id, number: def.step, text: step.text, def, key, argv, refusal })
    }
  }

  const updates: Record<string, CheckRecord> = {}
  const record = (key: string) => (updates[key] ??= { ...(records[key] ?? emptyRecord()) })
  for (const key of reset) record(key)

  // 1. 거절
  for (const target of targets.filter((one) => one.refusal)) {
    const label = `${target.id} ${target.number}`
    const rec = record(target.key)
    if (rec.refused === target.refusal) continue
    try {
      deps.notify("STEP-CHECK-REFUSED", `${label}: ${target.refusal}`)
      rec.refused = target.refusal
      result.refused.push(label)
      deps.log(`STEP-CHECK-REFUSED ${label}: ${target.refusal}`)
    } catch (e) {
      result.errors.push(`STEP-CHECK-REFUSED ${label} 알림을 보내지 못했다: ${oneLine(e)}`)
    }
  }

  // 2. 배포 보기
  let deploy: DeploySettings | null
  if (deps.deploy !== undefined) deploy = deps.deploy
  else {
    // 배포 설정을 읽지 못하면 머지를 배포로 잘못 보지 않게 그 틱은 배포를 보지 않는다
    try {
      deploy = boardSettings(repo).deploy
    } catch (e) {
      result.errors.push(`배포 설정을 읽지 못해 이번 틱은 배포를 보지 않았다: ${oneLine(e)}`)
      targets.forEach((one) => {
        if (one.argv) one.argv = null
      })
      deploy = null
    }
  }
  const cache = { runs: null as RunRow[] | null }
  const deployed = deps.deployed ?? ((merge: string) => deploy !== null && deployedNow(repo, merge, deploy, cache))
  const merged = deps.merged ?? defaultMerged(repo)
  const mergeCache = new Map<string, MergeInfo | null>()
  const due: Target[] = []
  for (const target of targets.filter((one) => one.argv)) {
    const rec = record(target.key)
    rec.refused = null
    if (!rec.deployedAt) {
      if (!mergeCache.has(target.def.pr)) mergeCache.set(target.def.pr, merged(target.def.pr))
      const info = mergeCache.get(target.def.pr)
      if (!info) continue
      if (info.state === "CLOSED") {
        const label = `${target.id} ${target.number} PR #${target.def.pr}`
        try {
          deps.notify("STEP-CHECK-FAIL", `${label}: PR 이 머지되지 않고 닫혀 확인을 멈췄다. 다른 PR 로 다시 붙인다`)
          rec.stopped = true
          rec.notified = iso()
          result.failed.push(label)
        } catch (e) {
          result.errors.push(`STEP-CHECK-FAIL ${label} 알림을 보내지 못했다: ${oneLine(e)}`)
        }
        continue
      }
      if (info.state !== "MERGED") continue
      if (deploy === null && deps.deployed === undefined) rec.deployedAt = info.mergedAt ?? iso()
      else if (deployed(info.mergeCommit)) rec.deployedAt = iso()
      else continue
    }
    const window = checkWindow({ deployedAt: Date.parse(rec.deployedAt), attachedAt: Date.parse(target.def.attachedAt), lastRunAt: rec.lastRunAt ? Date.parse(rec.lastRunAt) : null, now: nowMs() })
    if (window.due) due.push(target)
  }

  // 3. 실행. 정의마다 동시에, 셸 없이
  const execute = deps.execute ?? ((argv: string[], dir: string) => runGroup(argv, { cwd: dir, timeoutMs: STEP_CHECK_TIMEOUT_MS, maxBuffer: WAIT_EVENT_MAX_OUTPUT }))
  const runs = await Promise.all(
    due.map(async (target) => ({ target, done: await execute(target.argv!, cwd).catch((e) => ({ outcome: { kind: "spawn" as const, reason: oneLine(e) }, stdout: "", stderr: "" })) })),
  )

  // 4, 5. 판정
  for (const { target, done } of runs) {
    const rec = record(target.key)
    const label = `${target.id} ${target.number} PR #${target.def.pr}`
    const code = done.outcome.kind === "exit" ? done.outcome.code : null
    const output = `${done.stdout}${done.stderr ? `${done.stdout ? "\n" : ""}${done.stderr}` : ""}`
    rec.lastRunAt = iso()
    rec.lastCode = code
    rec.lastOutput = output.slice(-OUTPUT_KEEP)
    if (checkPassed(code, done.stdout, target.def.expect)) {
      const step = writeBoard(board, (fresh) =>
        stillOpen(find(fresh, target.id), target)
          ? [{ kind: "step", id: target.id, number: String(target.number), exact: true, auto: { kind: "check", pr: target.def.pr, extend: false } }]
          : { refuse: { kind: "retry-later", message: `${label} 단계가 바뀌었다` } },
      )
      if (!step.result.ok && step.result.refusal.kind === "retry-later") continue
      if (step.code !== 0) {
        result.errors.push(`${label} 단계를 끝내지 못했다: ${step.stderr.trim() || `종료 코드 ${step.code}`}`)
        continue
      }
      rec.passed = true
      result.passed.push(label)
      deps.log(`STEP-CHECK-PASS ${label}`)
      const pr = followupStepPr(target.text)
      if (pr !== null) {
        rec.followup = "pending"
        pendingFollowups.push({ key: target.key, pr, id: target.id })
      }
      continue
    }
    const window = checkWindow({ deployedAt: Date.parse(rec.deployedAt!), attachedAt: Date.parse(target.def.attachedAt), lastRunAt: null, now: nowMs() })
    if (!window.expired) continue
    const reason = code === null ? ((done.outcome as { reason?: string }).reason ?? done.outcome.kind) : `종료 코드 ${code}`
    const tail = output.trim().split("\n").at(-1)?.trim().slice(0, 300) || "출력 없음"
    try {
      deps.notify("STEP-CHECK-FAIL", `${label}: 30분 동안 통과하지 못해 확인을 멈췄다(${reason}). 마지막 출력: ${tail}`)
      rec.stopped = true
      rec.notified = iso()
      result.failed.push(label)
      deps.log(`STEP-CHECK-FAIL ${label} ${reason}`)
    } catch (e) {
      result.errors.push(`STEP-CHECK-FAIL ${label} 알림을 보내지 못했다: ${oneLine(e)}`)
    }
  }

  // 통과한 미러 줄의 할 일 끝내기
  const finish =
    deps.finishFollowup ??
    (async (pr: number, boardItem: string) => {
      // 이 저장소 목록의 그 PR 이 이 보드 항목에 미러된 할 일일 때만 끝낸다. 같은 보드를 나눠 쓰는 다른 저장소의 같은 번호를 끝내지 않는다
      if (!loadFollowups(repo).some((one) => one.pr === pr && one.board_item === boardItem)) return { ok: true, lines: [`FOLLOWUP-SKIP #${pr} ${boardItem} 의 할 일이 이 저장소 목록에 없다`] }
      return finishFollowup(repo, pr)
    })
  for (const { key, pr, id } of pendingFollowups) {
    const rec = record(key)
    try {
      const got = await finish(pr, id)
      deps.log(got.lines.join(" "))
      // 목록이 이미 끝났어도(ALREADY) 마무리를 띄우지 못했으면 다음 틱에 다시 부른다. 목록에 없으면(MISSING) 끝낼 것이 없다
      if (got.ok || got.lines.some((line) => line.startsWith("FOLLOWUP-MISSING"))) rec.followup = "done"
      else result.errors.push(`PR #${pr} 배포 뒤 할 일을 끝내지 못했다: ${got.lines.join(" ")}`)
    } catch (e) {
      result.errors.push(`PR #${pr} 배포 뒤 할 일을 끝내지 못했다: ${oneLine(e)}`)
    }
  }

  // 기록 쓰기. 다른 루프가 그 사이 쓴 값 위에 이번 틱의 기록만 덮고, 이 보드에서 사라진 정의의 기록은 지운다
  withFileLock(
    file,
    () => {
      const current = readRecords(file)
      const next: Record<string, CheckRecord> = {}
      for (const [key, value] of Object.entries({ ...current, ...updates })) {
        if (key.startsWith(prefix) && !live.has(key)) continue
        next[key] = value
      }
      // 바뀐 것이 없으면 쓰지 않는다
      if (JSON.stringify(next) === JSON.stringify(current) && existsSync(file)) return
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ checks: next }) + "\n")
      renameSync(tmp, file)
    },
    { waitMs: 15_000, staleMs: 10 * 60_000 },
  )
  return result
}

// 끝내기 직전에 잠금 안의 보드에서 그 단계가 아직 열렸고 정의가 같은지 본다. 명령을 도는 동안 바뀐 단계를 옛 결과로 끝내지 않는다
function stillOpen(item: Item | undefined, target: Target): boolean {
  if (!item || !stepChecksOf(item as Record<string, unknown>).some((one) => one.step === target.number && one.attachedAt === target.def.attachedAt)) return false
  return stepsOf(item).steps.some((step) => step.number === target.number && !step.done && step.text === target.text)
}
