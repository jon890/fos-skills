// 자동 머지보다 먼저 독립 검증 기록을 맞춘다(설계 docs/features/merge/verify-before-merge/design.md 의 "루프 단계").
// 등록과 담당자 규칙은 lib/verification/register.ts 와 core/verification.ts 가 갖고, 여기서는 빠진 것을 찾아 부른다.
//
//     1. 보충. 열린 PR 의 지시서 칸 `merge.verification`, 살아 있는 검증 worker, 띄우기 대기 목록의 검증 지시서 가운데 등록되지 않은 것을 등록하고, 빠진 담당자를 적는다.
//        대상은 이번 틱에 읽은 열린 PR 뿐이다. PR 을 열기 전의 등록은 launch-worker 가 맡는다. 다른 맥에 넘긴 브랜치는 건드리지 않는다.
//        머지한 PR 에 등록했던 지시서는 같은 브랜치의 다음 PR 에 등록하지 않는다. 지시서가 남아 있을 뿐 새 일이 아니다. 닫힌 PR 이면 새 PR 에 등록한다.
//        등록하지 못한 브랜치는 verificationGaps 로 자동 머지에 넘겨 그 PR 만 뺀다. 지시서 폴더, 띄우기 기록, 대기 목록을 읽지 못해
//        대상을 모르면 verificationGaps 가 null 이고, 그 틱은 자동 머지를 하지 않는다. 형식이 틀린 지시서는 오류 이유로만 알린다.
//        그다음 이 맥이 띄운 클라우드 작업의 PR 에, 그 지시서의 `merge.verification` 이나 `merge.no_verification` 칸을 "필요", "필요 없음" 선택으로 적는다. 클라우드 세션은 스스로 고를 수 없다.
//        작업 표시나 세션 주소로 확인했고(surePr) 지시서의 브랜치에서 연 PR 만 본다.
//        "필요 없음" 은 그 작업의 첫 PR 에만 적는다. 다른 PR 이나 그 검증 기록이 있으면 적지 않고 선택 알림에 이유를 함께 적는다(otherPr).
//        "필요" 의 등록은 막는 쪽이라 더 넓게, 그 작업의 표시가 있는 열린 PR 모두에 한다(cloudNeeds). 이미 고른 PR 에는 적지 않는다(canChooseAhead). 적지 못한 PR 은 선택이 없어 자동 머지되지 않는다.
//     2. 중단. 진행 중인 검증의 담당자가 결과 없이 끝났으면 stopped 를 적는다. 살아 있는지 모르면 적지 않는다(endedReason).
//     3. 알림. 막힌 내 PR 마다 VERIFICATION-HOLD 를 주 Run 에 쓴다. PR, HEAD, 검증 번호, 이유 종류가 같으면 다시 보내지 않는다.
//        전송에 성공한 뒤에만 state/verification-notices.json 에 적으므로, 실패하면 다음 틱이 다시 보낸다.
//     4. 선택 알림. 자동 머지 대상인 내 PR 에 독립 검증이 필요한지의 선택(choice 사건)이 없고, 그 worker 가 끝났거나 멈췄거나 없거나, 선택 없이 준비됨을 이미 보냈으면
//        VERIFICATION-CHOICE-MISSING 을 주 Run 에 PR 마다 한 번 쓴다. 키는 `<PR>@choice` 라 커밋이 붙어도 다시 보내지 않는다. 전송과 기록은 3 과 같다.
//        자동 머지를 끈 저장소와 Draft 는 보지 않는다. 선택을 기다려서 멈춘 것이 아니다. worker 의 목록을 읽지 못한 틱과 도는 머지 큐가 그 PR 을 맡은 동안에도 보내지 않는다.
//        선택이 있는 PR 은 기록 파일만 읽는다. 선택이 없고 worker 가 일하는 PR 이 있을 때만 틱마다 그 Run 의 보고를 한 번 읽는다.
//
// 검증 기록도 표시도 없는 저장소에서는 파일만 읽는다. GitHub 호출과 자식 프로세스가 늘지 않는다. worker 목록은 멈춤 확인이 읽은 것을 함께 쓴다.

import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { currentChecks } from "../../core/checks.ts"
import { isObject, objectOr } from "../../core/json.ts"
import { dispatchReleased } from "../../core/lost-workers.ts"
import { carriedCommit } from "../../core/merge-readiness.ts"
import {
  canChooseAhead,
  CHOICE_MISSING,
  hasChoice,
  lastMerge,
  readyCommand,
  requestsOf,
  sameAssignee,
  VERIFICATION_COMMANDS,
  verificationHold,
  verificationState,
  verifiedCommit,
  verifySpecRegistered,
} from "../../core/verification.ts"
import type { BranchRecord, VerificationHold } from "../../core/verification.ts"
import type { Assignee, VerificationEvent } from "../../core/verifications.schema.ts"
import { cloudRecords, surePr } from "../../lib/cloud/records.ts"
import type { CloudRecord } from "../../lib/cloud/records.ts"
import { cloudMark } from "../../lib/cloud/prompt.ts"
import { surePrOf } from "../../lib/cloud/track.ts"
import { findMain } from "../../lib/coordinator/main-coordinator.ts"
import { realPath } from "../../lib/fs.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { handedOver } from "../../lib/distribution/handoff-records.ts"
import { withNext } from "../../lib/help/next.ts"
import { allLaunches, launchUnreadable, readLaunch } from "../../lib/launch/launched.ts"
import { launchWaits } from "../../lib/launch/launch-queue.ts"
import { orcaJson } from "../../lib/orca.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { stateFile, type StateFile } from "../../lib/state-layout.ts"
import { checkReadiness } from "../../lib/pr/merge-readiness.ts"
import { specTargets, verificationSpecs } from "../../lib/pr/spec-targets.ts"
import { mask, readPrivateWords } from "../../lib/private-words.ts"
import { isQueueCommand, processes } from "../../lib/queue/queue-process.ts"
import { readTurns } from "../../lib/queue/queue-turn.ts"
import { reviewPrOfSpec, verifyTargetOfSpec } from "../../lib/review/review.ts"
import { context as questionContext, readyOf } from "../../lib/spec/completion.ts"
import { readSpecFrontmatter, specMeta, validBranch } from "../../lib/spec/spec-frontmatter.ts"
import { verificationNeedOf, workerRoleOf } from "../../lib/spec/spec.ts"
import { assignRegistered, pullState, registerFrom, registerSpecChoice } from "../../lib/verification/register.ts"
import { linkVerification, readVerification, verificationRecords, withVerificationLock } from "../../lib/verification/store.ts"
import { readPause } from "../../lib/worker/pause.ts"
import { isLive, LOST_DETAILS } from "../../lib/worker/worker-state.ts"
import { workerRows, worktreePaths } from "../../lib/worker/workers.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { iso, log, oneLine, ownerOf, rowsOf } from "./shared.ts"
import type { OwnPr } from "./shared.ts"
import { parseVerificationNotices, type VerificationNotices } from "./verification-notices.schema.ts"

type Row = Record<string, unknown>
type Events = readonly VerificationEvent[]
type Open = { number: number; branch: string }

// 중단을 적을 때 기록 잠금을 기다리는 시간. 머지 큐가 쥐고 있으면 다음 틱이 다시 본다
const STOP_WAIT_MS = 2_000

// ---- 알림 기록 ----

// 체크가 없는 HEAD 를 재검증 대상으로 알리기 전에 CI 가 붙기를 기다리는 시간
const BARE_WAIT_MS = 10 * 60_000

const noticeFile = (repo: string): StateFile => stateFile(repo, "verification-notices.json")

// 없거나 깨졌으면 빈 기록이다. 같은 알림이 한 번 더 갈 뿐이다
const readNotices = (repo: string): VerificationNotices => parseVerificationNotices(jsonOf(noticeFile(repo)))

// 바뀐 것이 없으면 쓰지 않는다. 보낸 알림이나 적을 것이 없는 저장소에는 파일이 생기지 않는다
function writeNotices(repo: string, before: string, notices: VerificationNotices): string {
  const next = JSON.stringify(notices)
  if (next === before) return before
  saveText(noticeFile(repo), `${next}\n`)
  return next
}

// ---- worker 의 상태 ----

type Workers = {
  // dispatch 마다의 행. Orca 가 최신부터 주는 순서를 지킨다
  rows: Map<string, Row>
  // 목록을 읽지 못한 Run
  unread: Set<string>
}

function readWorkers(ctx: StepContext): Workers {
  const workers: Workers = { rows: new Map(), unread: new Set() }
  for (const { run } of ctx.lookup.runs) {
    if (!run) continue
    const got = rowsOf(run, ctx.lookup)
    if (!got.ok || got.shapeOk === false) workers.unread.add(run)
    else for (const row of got.rows) if (row.dispatchId && !workers.rows.has(String(row.dispatchId))) workers.rows.set(String(row.dispatchId), row)
  }
  return workers
}

const currentAssign = (events: Events, pr: number | null, round: string | null) =>
  events.findLast((event): event is VerificationEvent & { type: "assign" } => event.type === "assign" && event.pr === pr && event.round === round)

// 목록에 있는 worker 가 할 일(검증 결과나 선택)을 적을 수 없게 된 이유. 아직 적을 수 있으면 null 이다.
// ended 는 끝난 dispatch 의 터미널에 다시 맡긴 것이다. 그 dispatch 가 끝나 있는 것은 이유가 아니다.
// 사용 한도와 일시 중지로 멈춘 worker 는 이어서 할 수 있으므로 이유가 아니다. 한도 알림도 fired 를 켜므로 멈춤의 종류까지 본다
function endedReason(row: Row, ended: boolean, state: StepState, who = "검증 worker", undone = "결과를"): string | null {
  const { terminalState, resource, projection, dispatchStatus } = row
  const { ownershipState, releaseState } = objectOr(resource)
  const { stage, liveness } = objectOr(projection)
  if ([terminalState, ownershipState, releaseState].includes("released")) return `${who} 를 반납했다`
  if (LOST_DETAILS.has(String(objectOr(stage).detail)) || objectOr(liveness).verdict === "exited") return `${who} 의 터미널이 사라졌다`
  if (ended) return null
  if (dispatchReleased(row) || !isLive(row)) return `${who} 가 ${undone} 적지 않고 끝났다(${String(dispatchStatus)})`
  const dispatch = String(row.dispatchId)
  const stall = state.stalls?.[dispatch]
  const stuck = stall?.fired === true && stall.state !== "limited" && !state.limited.has(dispatch) && !readPause(dispatch)
  return stuck ? `${who} 가 멈췄고 자동으로 다시 진행시키지 못했다` : null
}

// 지금 담당자가 아직 결과를 낼 수 있는가. 모르면 참이다. 살아 있을지 모르는 담당자를 바꾸지 않는다
function holderAlive(events: Events, pr: number | null, workers: Workers, state: StepState): boolean {
  const { assignee, round } = verificationState(events, pr)
  if (!assignee) return false
  if (assignee.kind === "agent") return true
  const row = workers.rows.get(assignee.dispatch)
  return row ? endedReason(row, currentAssign(events, pr, round)?.ended === true, state) === null : workers.unread.size > 0
}

// ---- 1. 보충 ----

// 지시서의 글. 지시서가 지워졌으면 null 이고, 그 밖의 실패는 던진다
function specText(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

// 검증 지시서가 검증하는 열린 PR. 검증 지시서가 아니거나 열린 PR 이 없으면 null 이다. 막을 머지가 없으면 등록하지 않는다
// 대상을 틀리게 적은 지시서는 오류 이유로만 알린다. 하나 때문에 저장소 전체의 자동 머지를 멈추지 않는다
// 검증을 맡겼는지, 어느 브랜치의 것인지 알 수 없는 지시서의 글은 unsure 에 더한다
function verifiedPull(spec: string | null | undefined, open: readonly Open[], problems: Set<string>, unsure: string[]): Open | null {
  const text = spec ? specText(spec) : null
  if (text !== null && readSpecFrontmatter(text).format === "invalid") {
    problems.add(`지시서 형식이 틀려 검증 지시서인지 보지 못했다: ${spec}`)
    unsure.push(text)
  }
  if (text === null || workerRoleOf(text) !== "verify") return null
  const number = reviewPrOfSpec(text)
  let branch: string | undefined
  try {
    if (number === null) branch = verifyTargetOfSpec(text)?.branch
  } catch (error) {
    problems.add(`검증 지시서의 대상을 읽지 못했다: ${spec}: ${oneLine(error)}`)
    // 대상이 어느 브랜치인지 모른다
    unsure.push("")
    return null
  }
  return open.find((pr) => (number === null ? pr.branch === branch : pr.number === number)) ?? null
}

const MARKS = /<!-- orch-cloud [\w-]+ -->/g

// 기록에 적힌 번호가 아니어도 이 작업이 연 PR 인가. 한 작업이 PR 을 둘 이상 열거나 닫고 다시 열어도 기록의 번호는 하나다.
// 막는 쪽에서만 쓰는 근거라 자기 표시가 코드 블록 밖에 한 줄로 있으면 다른 작업의 표시가 함께 있어도 참이다. 세션 주소는 surePrOf 의 엄격한 근거 그대로 본다
function claims(work: CloudRecord, pr: OwnPr): boolean {
  if (pr.body.includes("claude.ai/code/session_") && surePrOf(work, [pr])) return true
  const mark = cloudMark(work.id)
  return pr.body.includes(mark) && surePrOf(work, [{ ...pr, body: pr.body.replace(MARKS, (one) => (one === mark ? one : "")) }])?.by === "mark"
}

// 클라우드 세션이 연 PR 에 옮겨 적을 검증. 띄울 때의 등록은 지시서의 브랜치와 첫 PR 에 있어, 다른 이름의 브랜치로 연 PR 과 둘째 PR 을 막지 못한다.
// 지시서는 그 뒤에 지우거나 바꿔 썼을 수 있어 등록한 기록을 먼저 본다. 거기서 취소했으면 옮기지 않는다. 앞 PR 의 요청이면, 이 작업의 표시가 있는 PR 은 앞 PR 이 머지됐어도 막고 표시가 없는 PR 은 머지됐을 때 지금 지시서를 본다.
// 취소한 요청이면 앞 PR 의 상태를 GitHub 에 묻지 않고, 기록에 머지가 남았을 때만 지금 지시서를 본다. 옮길 것이 없어 틱마다 묻게 된다.
// 막는 쪽이라 surePr 가 아닌 작업도 본다. works 는 이 PR 을 연 작업 가운데 지시서의 브랜치나 기록의 번호가 다른 것이다
function cloudNeeds(
  ctx: StepContext,
  works: readonly CloudRecord[],
  clouds: readonly CloudRecord[],
  pr: OwnPr,
  eventsOf: (branch: string) => Events,
  merged: (events: Events, before: number) => boolean,
): { path: string; reason: string }[] {
  const { repo } = ctx
  // 표시를 코드 블록 같은 곳에 인용한 PR 이 다른 일의 브랜치면 그 일의 PR 이다. 이 작업의 PR 이 확실하면 맥에서 이어받은 브랜치라도 막는다
  const quoted = (work: CloudRecord) => work.prBy === "mark" && pr.body.includes(cloudMark(work.id)) && !claims(work, pr)
  const others = () => clouds.some((row) => row.specBranch === pr.branch) || specTargets(repo, ctx.runs).targets.has(pr.branch) || allLaunches(repo).some((launch) => launch.branch === pr.branch)
  return works.flatMap((work) => {
    if (quoted(work) && others()) return []
    const path = realPath(work.spec)
    const events = eventsOf(work.specBranch)
    const asked = requestsOf(events, "spec", path).at(-1)
    if (asked) {
      const cancelled = verificationState(events, asked.pr).status === "cancelled"
      const done = asked.pr !== null && asked.pr !== pr.number && (cancelled ? lastMerge(events, asked.pr)?.step === "done" : !claims(work, pr) && merged(events, asked.pr))
      if (!done) return cancelled ? [] : [{ path, reason: asked.reason }]
    }
    const text = specText(work.spec)
    const need = text === null ? null : verificationNeedOf(text)
    return need?.branch === work.specBranch ? [{ path, reason: need.reason }] : []
  })
}

function supplement(
  ctx: StepContext,
  state: StepState,
  mine: readonly OwnPr[],
  open: readonly Open[],
  workers: Workers,
  notices: VerificationNotices,
  problems: Set<string>,
  unsure: string[],
  clouds: readonly CloudRecord[],
): Map<string, string> {
  const { repo } = ctx
  const gaps = new Map<string, string>()
  const { records } = verificationRecords(repo)
  const failed = (branch: string, reason: string) => {
    gaps.set(branch, reason)
    problems.add(`${branch}: ${reason}`)
  }
  // 브랜치 하나의 실패로 나머지를 멈추지 않는다
  const guard = (branch: string, action: () => void) => {
    try {
      if (!handedOver(repo, branch)) action()
    } catch (error) {
      failed(branch, `독립 검증을 등록하지 못했다: ${oneLine(error)}`)
    }
  }
  const eventsOf = (branch: string): Events => {
    const read = readVerification(repo, branch)
    if (!read.ok) throw new Error(read.error)
    return read.events ?? []
  }
  const recordOf = (key: string, dispatch: string): BranchRecord | undefined => records.find(({ events }) => verifySpecRegistered(events, key, dispatch))

  // 지시서 칸
  const { specs, invalid, invalidTexts, unread } = verificationSpecs(repo, ctx.runs)
  unsure.push(...invalidTexts)
  for (const line of invalid) problems.add(`지시서 형식이 틀려 독립 검증 표시를 보지 못했다: ${line}`)
  if (unread.length > 0) throw new Error(`지시서를 읽지 못했다: ${unread.join("; ")}`)
  const kept = new Set<number>()
  // 요청이 있던 앞 PR 이 머지됐는가. 열려 있으면 거짓이고, 읽지 못하면 던진다. GitHub 에 물은 답은 notices.merged 에 남겨 한 번만 묻는다
  const merged = (events: Events, before: number): boolean => {
    if (open.some((one) => one.number === before)) return false
    if (lastMerge(events, before)?.step === "done") return true
    const status = notices.merged.includes(before) ? "MERGED" : pullState(repo, before)
    if (status === null) throw new Error(`앞 PR ${before} 이 머지됐는지 읽지 못했다`)
    if (status === "MERGED") kept.add(before)
    return status === "MERGED"
  }
  for (const pr of mine) {
    const found: { path: string; reason: string }[] = specs.filter((one) => one.branch === pr.branch && (one.pr ?? pr.number) === pr.number)
    const known = records.find(({ branch }) => branch === pr.branch)
    const asked = (path: string) => known !== undefined && requestsOf(known.events, "spec", path).some((event) => event.pr === pr.number)
    // 이미 옮긴 작업은 다시 보지 않는다. 닫힌 앞 PR 의 상태를 틱마다 묻지 않는다
    const works = clouds.filter((row) => (row.pr === pr.number ? row.specBranch !== pr.branch : claims(row, pr)) && !asked(realPath(row.spec)))
    if (works.length > 0) guard(pr.branch, () => void found.push(...cloudNeeds(ctx, works, clouds, pr, eventsOf, merged)))
    for (const spec of found) {
      if (asked(spec.path)) continue
      guard(pr.branch, () => {
        // PR 을 열기 전에 등록한 요청이면 먼저 이 PR 에 연결한다
        const linked = linkVerification(repo, pr.branch)
        if (!linked.ok) throw new Error(linked.error)
        const events = linked.events ?? []
        const before = requestsOf(events, "spec", spec.path).at(-1)?.pr
        if (before === null || before === pr.number) return
        // 이 작업의 표시가 있는 PR 은 앞 PR 이 머지됐어도 같은 지시서의 일이다
        const same = clouds.some((row) => realPath(row.spec) === spec.path && claims(row, pr))
        if (before !== undefined && !same && merged(events, before)) return
        registerFrom(repo, { branch: pr.branch, pr: pr.number }, { source: "spec", key: spec.path, reason: spec.reason })
        log(`VERIFICATION-REGISTERED #${pr.number} 지시서 ${spec.path}`)
      })
    }
  }
  notices.merged = [...kept]

  // 띄우기 대기 목록의 검증 지시서. 다시 띄울 때와 같은 번호를 쓴다(lib/launch/launch-queue.ts 의 verificationNumber)
  for (const wait of launchWaits(repo)) {
    const key = wait.verification ?? wait.id
    if (wait.outcome || wait.command !== "launch" || recordOf(key, key)) continue
    const target = verifiedPull(wait.spec, open, problems, unsure)
    if (!target) continue
    guard(target.branch, () => registerFrom(repo, { branch: target.branch, pr: target.number }, { source: "verify-spec", key, reason: "띄우기를 기다리는 검증 지시서가 있다" }))
  }

  // 살아 있는 검증 worker. 최신부터 봐서 가장 나중에 띄운 worker 가 담당자가 된다
  for (const [dispatch, row] of workers.rows) {
    if (!isLive(row)) continue
    const launch = readLaunch(repo, dispatch)
    if (!launch) {
      if (launchUnreadable(repo, dispatch)) throw new Error(`${dispatch} 의 띄우기 기록을 읽지 못했다`)
      continue
    }
    const key = launch.verification ?? dispatch
    const worker = { dispatch, terminal: launch.terminal }
    const record = recordOf(key, dispatch)
    if (record) {
      if (missingAssign(record.events, key, dispatch, workers, state)) {
        guard(record.branch, () => {
          if (missingAssign(eventsOf(record.branch), key, dispatch, workers, state)) assignRegistered(repo, record.branch, key, worker)
        })
      }
      continue
    }
    const target = verifiedPull(launch.spec, open, problems, unsure)
    if (!target) continue
    guard(target.branch, () => {
      const alive = holderAlive(eventsOf(target.branch), target.number, workers, state)
      registerFrom(repo, { branch: target.branch, pr: target.number }, { source: "verify-spec", key, reason: "등록되지 않은 검증 worker 가 떠 있다", ...(alive ? {} : { assignee: worker }) })
      log(`VERIFICATION-REGISTERED #${target.number} 검증 worker ${dispatch}`)
    })
  }

  // 목록을 읽지 못한 Run 의 검증 worker 는 살아 있는지 모른다. 등록하지 않은 것이 있으면 그 PR 만 이번 틱에 걸지 않는다
  if (workers.unread.size > 0) {
    for (const launch of allLaunches(repo)) {
      if (!launch.run || !workers.unread.has(launch.run) || recordOf(launch.verification ?? launch.dispatch, launch.dispatch)) continue
      const target = verifiedPull(launch.spec, open, problems, unsure)
      if (target && !handedOver(repo, target.branch)) failed(target.branch, `검증 worker ${launch.dispatch} 가 살아 있는지 확인하지 못했다`)
    }
  }
  return gaps
}

// 프론트매터의 맨 바깥 칸에 적힌 값 하나하나. 본문의 예시는 보지 않는다. 읽어 내지 못한 글이라 YAML 로 풀지 않고 줄로 본다.
// 닫지 않은 프론트매터는 어디까지인지 몰라 빈 목록이다
function frontValues(text: string, key: string): string[] {
  const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(text)
  if (!front || front.index !== 0) return []
  return [...front[1].matchAll(new RegExp(`^${key}:(.*)$`, "gm"))].map(([, value]) =>
    value
      .replace(/[ \t]#.*$/, "")
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2"),
  )
}

// YAML 의 기호로 시작하거나 글이 아닌 값은 브랜치 이름이 아니다
const isBranch = (value: string): boolean => validBranch(value) && !/^[&*!|>{}[\]%@`,?#"']|^(?:null|true|false|[\d.]+)$/i.test(value)
const isTarget = (value: string): boolean => {
  const [branch, commit, ...rest] = value.split(/[ \t]+/)
  return isBranch(branch) && rest.length === 0 && (commit === undefined || /^[0-9a-f]{7,40}$/.test(commit))
}

// 읽어 내지 못한 지시서가 이 PR 의 것일 수 있는가. 글에 브랜치 이름이나 `pr:` 번호가 있거나, 누구의 것인지 올바르게 적은 칸이 없으면 참이다.
// 검증 지시서의 `branch:` 는 검증하는 쪽의 브랜치라 대상으로 보지 않는다. 종류를 모르면 검증 지시서로 본다
function mayConcern(text: string, { number, branch }: OwnPr): boolean {
  if (text.includes(branch) || new RegExp(`^pr:.*\\b${number}\\b`, "m").test(text)) return true
  const kinds = frontValues(text, "kind")
  const work = kinds.length === 1 && ["work", "pr"].includes(kinds[0])
  const known = work ? frontValues(text, "branch").map(isBranch) : [...frontValues(text, "target").map(isTarget), ...frontValues(text, "pr").map((value) => /^[1-9]\d*$/.test(value))]
  return known.length === 0 || known.includes(false)
}

// 같은 지시서나 같은 브랜치로 띄운 작업에 이 PR 말고 다른 PR 이 있는가. 있으면 그 이유고 없으면 null 이다. 앞 PR 이 닫혔는지 머지됐는지는 따지지 않는다.
// 작업 기록의 번호는 하나라 그 작업들의 브랜치마다 검증 기록에 남은 다른 번호도 본다. 읽지 못한 기록이 있으면 던진다
function otherPr(repo: string, work: CloudRecord, { number, branch }: OwnPr, mine: readonly OwnPr[], open: readonly Open[], clouds: readonly CloudRecord[]): string | null {
  const path = realPath(work.spec)
  const works = clouds.filter((row) => row.specBranch === branch || realPath(row.spec) === path)
  const launched = allLaunches(repo).flatMap((launch) => (launch.branch && launch.spec && realPath(launch.spec) === path ? [launch.branch] : []))
  const branches = new Set([branch, ...launched, ...works.flatMap((row) => [row.specBranch, row.branch, ...(row.oldPr ? [row.oldPr.branch] : [])])])
  const numbers = [
    ...works.flatMap((row) => [row.pr, row.boardPr, row.oldPr?.number]),
    ...open.flatMap((one) => (branches.has(one.branch) ? [one.number] : [])),
    ...mine.flatMap((one) => (works.some((row) => claims(row, one)) ? [one.number] : [])),
  ]
  const other = numbers.find((one) => typeof one === "number" && one !== number)
  if (other !== undefined) return `같은 작업의 다른 PR #${other} 이 있다`
  // 번호 없이 끝난 작업의 세션이 뒤늦게 PR 을 열었다 닫았을 수 있다. 그 PR 은 기록 어디에도 남지 않는다.
  // failure 는 세션이 없는 것을 확인한 시도에만 있다(lib/cloud/records.ts 의 failCloud). 세션이 생긴 뒤 끝났거나 생겼는지 모르는 시도는 null 이라 막는다
  const unknown = works.find((row) => row.pr === null && row.launchedAt !== null && row.failure === null)
  if (unknown) return `같은 일로 띄운 작업 ${unknown.id} 이 연 PR 을 모른다`
  for (const name of branches) {
    const read = readVerification(repo, name)
    if (!read.ok) throw new Error(read.error)
    const event = read.events?.find((one) => one.pr !== number)
    if (event) return `${name} 브랜치에 ${event.pr === null ? "PR 에 연결하지 않은" : `다른 PR #${event.pr} 의`} 독립 검증 기록이 있다`
  }
  return null
}

// 클라우드 작업의 지시서가 미리 적은 선택을 그 작업의 PR 에 적는다. gaps 는 이번 틱에 등록할 검증을 다 확인하지 못한 브랜치고,
// unsure 는 검증이 필요하다고 적었을 수 있는데 읽어 내지 못한 지시서의 글이다. "필요 없음" 을 적지 않고 사람에게 맡긴 PR 과 그 이유를 돌려준다
function chooseAhead(
  ctx: StepContext,
  mine: readonly OwnPr[],
  open: readonly Open[],
  clouds: readonly CloudRecord[],
  gaps: ReadonlyMap<string, string>,
  unsure: readonly string[],
  problems: Set<string>,
): Map<number, string> {
  const { repo } = ctx
  const left = new Map<number, string>()
  for (const pr of mine) {
    const { number, branch } = pr
    const own = clouds.find((row) => row.pr === number && surePr(row))
    // 번호가 다른 작업은 이 PR 에 적지 않는 이유를 알리려고만 본다
    const work = own ?? clouds.find((row) => row.pr !== null && row.pr !== number && row.specBranch === branch && claims(row, pr))
    // 작업 표시를 본문에 인용한 다른 PR 도 그 작업의 PR 로 잡힐 수 있어(lib/cloud/track.ts 의 prBasis) 지시서의 브랜치인지도 본다
    if (!work || work.specBranch !== branch || gaps.has(branch)) continue
    // 띄운 뒤 다른 일로 바꿔 쓰거나 cloud 표시를 뺀 지시서의 칸은 이 PR 의 것이 아니다
    const meta = specMeta(work.spec)
    if (!meta?.cloud || meta.branch !== branch) continue
    const choice = meta.merge?.verification === undefined ? "not-needed" : "needed"
    const reason = meta.merge?.verification ?? meta.merge?.no_verification
    if (reason === undefined || (choice === "needed" && !own)) continue
    const read = readVerification(repo, branch)
    // 다른 PR 의 사건은 아래 otherPr 가 이유와 함께 본다. 저장할 때 잠금 안에서 전체를 다시 확인한다
    if (!read.ok || !canChooseAhead(read.events?.filter((event) => event.pr === number || event.pr === null) ?? null, number, choice)) continue
    if (unsure.some((text) => mayConcern(text, pr))) {
      problems.add(`#${number} 이 PR 의 것일 수 있는 지시서를 읽어 내지 못해, 지시서에 적은 독립 검증 선택을 기록하지 않았다`)
      continue
    }
    try {
      if (ctx.skipPeerPr(number, branch) || handedOver(repo, branch)) continue
      const other = choice === "not-needed" ? otherPr(repo, work, pr, mine, open, clouds) : null
      if (other !== null) {
        left.set(number, `지시서에 필요 없음을 적었지만 ${other}. 그래서 이 PR 의 선택으로 기록하지 않았다`)
        continue
      }
      if (registerSpecChoice(repo, { branch, pr: number }, { id: work.id, spec: work.spec, choice, reason })) log(`VERIFICATION-CHOICE #${number} ${choice} 지시서 ${work.spec}`)
    } catch (error) {
      problems.add(`#${number} 지시서에 적은 독립 검증 선택을 기록하지 못했다: ${oneLine(error)}`)
    }
  }
  return left
}

// 등록은 했는데 그 worker 가 담당자로 적힌 적이 없는가. 띄운 뒤나 이어 띄운 뒤에 담당자를 적지 못한 경우다.
// 지금 담당자가 살아 있으면, 번호로 등록하고 띄운 worker 의 등록이 그 담당자보다 나중일 때만 바꾼다.
// 번호 없는 옛 worker 의 등록은 여기서 뒤늦게 적은 것이라 순서가 띄운 순서와 다르다
function missingAssign(events: Events, key: string, dispatch: string, workers: Workers, state: StepState): boolean {
  const request = requestsOf(events, "verify-spec", key).at(-1)
  if (!request || (request.pr !== null && lastMerge(events, request.pr)?.step === "done")) return false
  const { status, round } = verificationState(events, request.pr)
  if (round !== request.round || !["waiting", "running", "stopped"].includes(status)) return false
  if (events.some((event) => event.type === "assign" && event.round === round && event.assignee.kind === "worker" && event.assignee.dispatch === dispatch)) return false
  const current = currentAssign(events, request.pr, round)
  return !current || !holderAlive(events, request.pr, workers, state) || (key !== dispatch && events.indexOf(request) > events.indexOf(current))
}

// ---- 2. 중단 ----

function stopEnded(ctx: StepContext, state: StepState, workers: Workers, problems: Set<string>): void {
  const { repo } = ctx
  const { records, errors } = verificationRecords(repo)
  for (const error of errors) problems.add(error)
  let main: ReturnType<typeof findMain> | undefined
  // 이번 틱의 목록에 없는 dispatch 마다 한 번만 확인한 결과
  const missing = new Map<string, string | null>()

  // 목록에 없는 담당자. 목록을 읽은 뒤에 띄웠을 수 있어 맡은 Run 의 목록을 새로 읽는다. Run 을 모르거나 읽지 못하면 null 이다
  const missingReason = (dispatch: string): string | null => {
    const run = readLaunch(repo, dispatch)?.run
    if (!run) return null
    const got = workerRows(run, undefined, { shapeStatus: true })
    if (!got.ok || got.shapeOk === false) return null
    return got.rows.some((row) => row.dispatchId === dispatch) ? null : "검증 worker 가 Orca 의 worker 목록에 없다"
  }
  const reasonOf = (assignee: Assignee, ended: boolean): string | null => {
    if (assignee.kind === "agent") {
      main ??= findMain(repo)
      return main.kind === "main" && main.run !== assignee.run ? `검증을 맡은 코디네이터(${assignee.run})가 메인이 아니다. 지금 메인은 ${main.run} 이다` : null
    }
    const row = workers.rows.get(assignee.dispatch)
    if (row) return endedReason(row, ended, state)
    if (!missing.has(assignee.dispatch)) missing.set(assignee.dispatch, missingReason(assignee.dispatch))
    return missing.get(assignee.dispatch) ?? null
  }
  const stopped = (events: Events, pr: number | null): VerificationEvent | null => {
    const { status, round, assignee } = verificationState(events, pr)
    if (status !== "running" || round === null || !assignee || (pr !== null && lastMerge(events, pr)?.step === "done")) return null
    const assign = currentAssign(events, pr, round)
    const reason = assign && sameAssignee(assign.assignee, assignee) ? reasonOf(assignee, assign.ended === true) : null
    return reason === null ? null : { id: randomUUID(), at: iso(), type: "stopped", pr, round, assignee, reason }
  }

  for (const { branch, events } of records) {
    for (const pr of new Set(events.map((event) => event.pr))) {
      try {
        if (!stopped(events, pr) || handedOver(repo, branch)) continue
        // 그 사이 결과가 적혔거나 담당자가 바뀌었을 수 있어 잠금 안에서 다시 본다
        withVerificationLock(
          repo,
          branch,
          (record) => {
            const event = stopped(record.events ?? [], pr)
            if (!event || event.type !== "stopped") return
            record.append(event)
            log(`VERIFICATION-STOPPED ${pr === null ? branch : `#${pr}`} ${event.reason}`)
          },
          STOP_WAIT_MS,
        )
      } catch (error) {
        problems.add(`${branch}: 독립 검증의 중단을 적지 못했다: ${oneLine(error)}`)
      }
    }
  }
}

// ---- 3. 알림 ----

// 그 PR 이 독립 검증 때문에 막힌 이유. 머지 전 판정과 같은 규칙이다. 통과한 검증만 git 으로 커밋을 확인한다
// 체크 이름(required)과 체크 없는 HEAD 의 허용은 자동 머지와 같은 값을 준다. 이어 쓰는 통과는 CI 도 보기 때문이다(queue.verification_carry_over)
async function holdOf(
  ctx: StepContext,
  pr: OwnPr,
  required: string[] | undefined,
  notices: VerificationNotices,
  sent: (round: string | null, code: string) => boolean,
  problems: Set<string>,
): Promise<{ hold: VerificationHold; round: string | null } | null> {
  const first = readVerification(ctx.repo, pr.branch)
  if (first.ok && !first.events?.some((event) => event.type !== "merge")) return null
  const read = linkVerification(ctx.repo, pr.branch)
  if (!read.ok) return { hold: { code: "verification-lookup", text: read.error, next: "기록 파일을 읽을 수 있게 고친다" }, round: null }
  const { round } = verificationState(read.events ?? [], pr.number)
  const hold = verificationHold(read.events, pr.number)
  if (hold) return { hold, round }
  // 이미 알린 HEAD 는 다시 확인하지 않는다. 확인할 때마다 git fetch 가 돈다
  if (verifiedCommit(read.events, pr.number) === null || sent(round, "verification-stale")) return null
  const { repo } = ctx
  const { number, head, base, branch, host, slug, draft } = pr
  const rows = currentChecks(pr.rollup, head)
  const { reasons, snapshot } = await checkReadiness(
    { repo, number, head, base, branch, host, slug, draft },
    { scope: "light", only: ["verification"], mergesBase: true },
    { known: { checks: { ok: true, value: rows } }, required: required ?? [], allowNoChecks: ctx.allowNoChecks },
  )
  const [reason] = reasons
  const bareKey = `${number}@${head}`
  const carried = carriedCommit(snapshot.facts) !== null
  if (!carried || rows.length > 0) delete notices.bare?.[bareKey]
  // 앞 독립 검증을 이어 쓰거나, 머지 큐가 기준 브랜치를 합치면 이어 쓸 PR 은 알리지 않는다(queue.verification_carry_over)
  if (!reason) return null
  // 커밋을 확인하지 못한 것은 다음 틱에 풀릴 수 있다. 보류로 알리지 않고 오류 이유로 낸다
  if (reason.code !== "verification-stale") {
    problems.add(`#${number} ${reason.text}`)
    return null
  }
  if (carried) {
    // 필수 체크 이름을 모르는 틱에는 CI 가 끝났는지 정할 수 없다
    if (required === undefined) return null
    if (rows.length === 0) {
      const since = ((notices.bare ??= {})[bareKey] ??= iso())
      if (Date.now() - Date.parse(since) < BARE_WAIT_MS) return null
    }
  }
  return { hold: { code: reason.code, text: reason.text, next: reason.next ?? "" }, round }
}

async function notifyHolds(ctx: StepContext, ciNames: StepState["ciNames"], mine: readonly OwnPr[], notices: VerificationNotices, save: () => void, problems: Set<string>): Promise<void> {
  const numbers = new Set(mine.map((pr) => String(pr.number)))
  for (const key of Object.keys(notices.sent)) if (!numbers.has(key.slice(0, key.indexOf("@")))) delete notices.sent[key]
  const heads = new Set(mine.map((pr) => `${pr.number}@${pr.head}`))
  for (const key of Object.keys(notices.bare ?? {})) if (!heads.has(key)) delete notices.bare![key]
  for (const pr of mine) {
    const keyOf = (round: string | null, code: string) => [pr.number, pr.head, round ?? "-", code].join("@")
    const found = ctx.skipPeerPr(pr.number, pr.branch) ? null : await holdOf(ctx, pr, ciNames?.get(pr.number), notices, (round, code) => Object.hasOwn(notices.sent, keyOf(round, code)), problems)
    if (!found) continue
    const key = keyOf(found.round, found.hold.code)
    if (Object.hasOwn(notices.sent, key)) continue
    // 기록을 읽지 못한 이유는 checkReadiness 를 거치지 않은 원문이고 기록의 경로가 든다
    const words = readPrivateWords()
    const [text, next] = [mask(found.hold.text, words), mask(found.hold.next, words)]
    announce(ctx, "VERIFICATION-HOLD", pr.number, withNext(`#${pr.number} HEAD ${pr.head.slice(0, 8)} ${text}`, next), key, notices, save)
  }
}

// 보낸 뒤에만 키를 적는다. 실패하면 다음 틱이 다시 보낸다
function announce(ctx: StepContext, kind: string, pr: number, text: string, key: string, notices: VerificationNotices, save: () => void): void {
  log(`${kind} ${text}`)
  try {
    sendNotice(kind, pr, text, ctx.primary, ctx.repo)
  } catch (error) {
    log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(error)}`)
    return
  }
  notices.sent[key] = iso()
  save()
}

// ---- 4. 선택 알림 ----

const choiceKey = (pr: number): string => `${pr}@choice`

// 기록을 읽지 못한 PR 은 보류 알림이 맡는다
function choiceNeeded(repo: string, pr: OwnPr): boolean {
  const read = readVerification(repo, pr.branch)
  return read.ok && !hasChoice(read.events, pr.number)
}

// 그 Run 이 받은 준비됨 보고. PASSIVE 로 남아 ask 로 다시 보낸 준비됨은 question 으로 온다. 읽지 못하면 다음 틱에 다시 본다
function readyReports(run: string): { pr: number; dispatch: string }[] {
  const got = orcaJson<unknown>(["orchestration", "check", "--run", run, "--all", "--types", "merge_ready,question"])
  const messages = got.ok ? objectOr(got.data).messages : null
  if (!Array.isArray(messages)) {
    log(`orch-loop: ${run} 의 준비됨 보고를 읽지 못했다${got.ok ? "" : `: ${oneLine(got.error)}`}`)
    return []
  }
  return messages.filter(isObject).flatMap((message) => {
    const ready = readyOf(message)
    const dispatch = questionContext(message)[1]
    return ready && dispatch ? [{ pr: ready.pr, dispatch: String(dispatch) }] : []
  })
}

// 고를 worker 가 없을 때 코디네이터가 할 일. 이미 등록된 검증이 있으면 그 상태에 맞춘다. 통과한 PR 에 다시 등록하면 그 통과가 효력을 잃는다
function mergeSteps(repo: string, { number, branch }: OwnPr): string {
  const read = readVerification(repo, branch)
  const events = read.ok ? read.events : null
  const merge = `\`orch queue merge ${number}\``
  const hold = verificationHold(events, number)
  if (hold) return `등록된 독립 검증부터 끝낸다. ${hold.next}. 통과한 뒤 ${merge}`
  if (events && verificationState(events, number).status === "passed") return `독립 검증을 이미 통과했다. ${merge}`
  return `검증이 필요하면 \`${VERIFICATION_COMMANDS.request(String(number))}\` 로 등록하고, 통과한 뒤 ${merge}. 필요 없으면 바로 ${merge}`
}

// 도는 머지 큐가 맡은 PR. 직접 건 큐는 선택을 기다리지 않아 알릴 것이 없다. 프로세스를 읽지 못하면 null 이다
function queuedPrs(repo: string): Set<number> | null {
  const list = processes()
  if (list === null) return null
  const queues = new Set(list.filter((proc) => isQueueCommand(proc.command)).map((proc) => proc.pid))
  return new Set(readTurns(repo, (pid) => queues.has(pid)).flatMap((turn) => turn.prs))
}

function notifyChoices(ctx: StepContext, state: StepState, mine: readonly OwnPr[], left: ReadonlyMap<number, string>, notices: VerificationNotices, save: () => void, problems: Set<string>): void {
  const { repo, autoMerge, lookup } = ctx
  // 리뷰 설정이 없는 저장소는 어떤 PR 도 스스로 걸지 않는다(조건 표의 review-config)
  if (!autoMerge.enabled || autoMerge.review === null) return
  const open = mine.filter((pr) => !pr.draft && !Object.hasOwn(notices.sent, choiceKey(pr.number)) && !ctx.skipPeerPr(pr.number, pr.branch) && choiceNeeded(repo, pr))
  if (open.length === 0) return
  const { targets } = specTargets(repo, ctx.runs)
  const waiting = open.filter((pr) => targets.has(pr.branch))
  if (waiting.length === 0) return
  const launches = allLaunches(repo)
  const paths = (lookup.paths ??= worktreePaths(repo))
  const reports = new Map<string, ReturnType<typeof readyReports>>()

  // 알릴 이유와 할 일. 아직 worker 가 고를 수 있으면 null 이다
  const missing = (pr: OwnPr): { why: string; next: string } | null => {
    const { number, branch } = pr
    const latest = launches.find((launch) => launch.branch === branch)
    const path = paths.get(branch) ?? latest?.worktree
    // 이 루프가 맡지 않은 Run 의 worker 일 수 있다. 그 Run 의 목록까지 봐야 일하는 worker 를 없다고 알리지 않는다
    const run = latest?.run
    const runs = run && !lookup.runs.some((one) => one.run === run) ? [...lookup.runs, { run, specsDir: null }] : lookup.runs
    const owner = path ? ownerOf(path, { ...lookup, runs }) : { ok: true as const, found: null }
    if (!owner.ok) {
      problems.add(`#${number} 의 worker 를 확인하지 못했다: ${oneLine(owner.error)}`)
      return null
    }
    const { found } = owner
    const why = found ? endedReason(found.row, false, state, "worker", "선택을") : (left.get(number) ?? "맡은 worker 를 찾지 못했다")
    if (!found || why) {
      return { why: why ?? "", next: mergeSteps(repo, pr) }
    }
    if (!found.run) return null
    const dispatch = String(found.row.dispatchId)
    let sent = reports.get(found.run)
    if (!sent) reports.set(found.run, (sent = readyReports(found.run)))
    const own = new Set([dispatch, ...launches.filter((launch) => launch.branch === branch || launch.worktree === path).map((launch) => launch.dispatch)])
    if (!sent.some((report) => report.pr === number && own.has(report.dispatch))) return null
    return {
      why: "worker 가 선택 없이 준비됨을 보냈다",
      next: `\`orch worker send --dispatch ${dispatch} --no-reply --body "독립 검증이 필요한지 골라 다시 보고한다: ${readyCommand(number)}"\`. 기다리지 않고 머지하려면 \`orch queue merge ${number}\``,
    }
  }

  // 알릴 PR 이 있을 때만 프로세스 목록을 읽는다
  let queued: Set<number> | null | undefined
  for (const pr of waiting) {
    const found = missing(pr)
    // 보고를 읽는 사이 worker 가 골랐을 수 있다
    if (!found || !choiceNeeded(repo, pr)) continue
    if (queued === undefined) queued = queuedPrs(repo)
    // 큐가 맡았거나 큐를 확인하지 못했으면 다음 틱에 다시 본다
    if (queued === null || queued.has(pr.number)) continue
    announce(
      ctx,
      "VERIFICATION-CHOICE-MISSING",
      pr.number,
      withNext(`#${pr.number} ${CHOICE_MISSING}. 고를 때까지 자동 머지하지 않는다. ${found.why}`, found.next),
      choiceKey(pr.number),
      notices,
      save,
    )
  }
}

export async function syncVerifications(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const { prs } = state
  const problems = new Set<string>()
  const unsure: string[] = []
  let verificationGaps: Map<string, string> | null = null
  let left: ReadonlyMap<number, string> = new Map()
  try {
    const workers = readWorkers(ctx)
    const notices = readNotices(ctx.repo)
    let saved = JSON.stringify(notices)
    const save = () => void (saved = writeNotices(ctx.repo, saved, notices))
    if (prs.ok) {
      const open = [...prs.mine, ...(prs.others ?? [])]
      // 이 맥이 띄운 클라우드 작업. 늦게 시작한 것이 먼저다. 읽지 못해도 지시서의 브랜치와 같은 PR 의 등록은 그대로 하므로 자동 머지를 멈추지 않는다
      let clouds: CloudRecord[] = []
      try {
        clouds = cloudRecords(ctx.repo).sort((a, b) => b.startedAt - a.startedAt)
      } catch (error) {
        problems.add(`클라우드 작업의 독립 검증 선택을 확인하지 못했다. 지시서와 다른 이름의 브랜치로 연 클라우드 PR 과 둘째 PR 은 검증이 필요해도 막지 못했을 수 있다: ${oneLine(error)}`)
      }
      // 대상을 모르면 등록만 못 한다. 이미 있는 기록의 중단과 알림은 그대로 한다
      try {
        verificationGaps = supplement(ctx, state, prs.mine, open, workers, notices, problems, unsure, clouds)
      } catch (error) {
        problems.add(`독립 검증을 맡긴 PR 을 모두 확인하지 못해 이번 틱은 자동 머지를 하지 않는다: ${oneLine(error)}`)
      }
      if (verificationGaps) left = chooseAhead(ctx, prs.mine, open, clouds, verificationGaps, unsure, problems)
    }
    stopEnded(ctx, state, workers, problems)
    if (prs.ok) {
      await notifyHolds(ctx, state.ciNames, prs.mine, notices, save, problems)
      try {
        notifyChoices(ctx, state, prs.mine, left, notices, save, problems)
      } catch (error) {
        problems.add(`독립 검증을 고르지 않은 PR 을 확인하지 못했다: ${oneLine(error)}`)
      }
    }
    save()
  } catch (error) {
    verificationGaps = null
    problems.add(oneLine(error))
  }
  report("verification", problems.size > 0 ? [...problems].join("; ") : null)
  return { errors, verificationGaps }
}
