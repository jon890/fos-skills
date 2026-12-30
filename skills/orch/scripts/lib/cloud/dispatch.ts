// 대기 목록의 표시한 작업을 클라우드 세션에서 시작하고, 시작하다 끊긴 작업을 복구한다. 상주 루프의 대기열 단계만 재시도 잠금 안에서 부른다. 시작은 잠금을 쥐었는지 스스로 확인하고 아니면 거절한다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「실패와 일관성」.
//
// 순서  대기 목록 잠금 안에서 기록(starting)을 먼저 쓰고 항목을 뺀다. 실행 시각은 터미널을 열기 직전에 적는다.
//       그 뒤에 끊기면 세션이 생겼을 수 있어 다시 시작하지 않는다.
//       상태는 starting 일 때만 다음으로 넘긴다. 그 사이 복구가 실패로 끝냈으면 항목이 이미 대기 목록으로 돌아갔으므로 터미널을 열지 않는다.
// 시작 전에 막히면 항목을 그대로 두고 이유를 cloudBlocked 에 적는다. 같은 틱의 맥 재시도가 이어서 띄우고, 맥에도 자리가 없으면 다음 틱에 다시 본다.
// 열린 PR 상한에 걸린 항목은 이유를 prHold 에만 적고 클라우드 표시를 그대로 둔다. 맥으로 넘겨도 같은 상한에 걸리기 때문이다. 자리를 잡는 잠금 안에서 다시 센다.
// 세션이 없는 것을 확인한 실패는 항목을 되돌리고 이유를 cloudReturned 에 적는다. 그 항목은 맥에서만 기다린다.
// 클라우드에서만 시작하는 항목(cloudOnly)은 어느 경우에도 맥으로 넘기지 않는다. 시작 전에 막히면 이유를 적고 다음 틱에 다시 보고, 세션 없이 끝나면 새 id 로 되돌려 다시 시작한다.
//   기다려도 풀리지 않는 이유(Verdict 의 fix)이거나 START_FAILURES 번 실패했으면 결과(LAUNCH-WAIT-FAILED)를 붙인다. 대기열 단계가 한 번 알리고 뺀다.
import { git } from "../git.ts"
import { withTicket, requestStart, NotSent, RETRY_TIMEOUT_MS } from "../launch/start-channel.ts"
import { launchCodex, type CodexJob } from "./codex-run.ts"
import { codexDir, codexRoom, codexVerdict, type CodexTarget } from "./gate.ts"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { issueKey } from "../../core/issue-text.ts"
import { lintSpecs, renderFinding, fixedRecommend } from "../../spec/spec-lint.ts"
import { optionValue } from "../args.ts"
import { boardPath } from "../board/board-file.ts"
import { readBoard } from "../board/board.ts"
import { handlerFile } from "../coordinator/events.ts"
import { STREAK_LIMIT } from "../coordinator/notice-digest.ts"
import { handoffHold } from "../distribution/handoff-hold.ts"
import { lockFile, readRecords } from "../distribution/handoff-records.ts"
import { locked } from "../flock.ts"
import { claimStartRefusal, issueStartRefusal } from "../launch/claim-start.ts"
import {
  clearCloud,
  dropOnly,
  editLaunchWaits,
  fitCloud,
  holdStart,
  keepOffCloud,
  launchWaits,
  launchWaitRoot,
  onlyWait,
  openPrGate,
  raiseCloudWaits,
  releaseCloudFirst,
  settleWaitBoards,
  waitBoardsPending,
  type LaunchWait,
  type OpenPrGate,
} from "../launch/launch-queue.ts"
import type { ModelSwap } from "../launch/launch-wait-row.ts"
import { pathOf } from "../paths.ts"
import { ownsQueueLock } from "../queue/queue-lock.ts"
import { commonRefOf, readCommonDocument } from "../spec/common-document.ts"
import { cloudWork } from "../usage/routing-cloud.ts"
import { allLiveSpecPaths, liveSpecPaths, siblingSpecs } from "../spec/spec.ts"
import { readSpecFrontmatter, type SpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { boardItemOf, boardMoved, cloudBoardItem, cloudIssue, linkCloudIssue, madeItem, noteWaitBoard, takenItem } from "./board.ts"
import { cloudSpecProblems, cloudTarget, cloudVerdict, featureDocs, MAC_FIX, noteActive, prBaseOf, roomLeft, withCloudLock, type CloudAccount, type FeatureDocs, type Verdict } from "./gate.ts"
import { macWork, remoteWork, type MacWork } from "./mac-work.ts"
import { localPath, localReason, outgoingText } from "./outgoing.ts"
import { cloudOff, cloudRecords, editCloudRecords, failCloud, freshId, newCloudRecord, retryCloud, runCloud, sessionRefusal, updateCloudRecord, updateStarting, type CloudRecord } from "./records.ts"
import { macOnly, MODEL_MOVED, NO_CLOUD, sendRefusal, startChoice } from "./work-place.ts"
import { refreshClone, startCloudSession, type CloudStart, type StartInput } from "./start.ts"
import { existsMoved, readLive as readLiveFile } from "../folder-paths.ts"
import type { StateFile } from "../fs.ts"
import { folderFile } from "../usage-mark.ts"

type Say = (line: string) => void

// 클라우드에서만 시작하는 항목이 세션 없이 끝나도 되는 횟수. 루프가 이어진 오류를 알리는 횟수와 같다
export const START_FAILURES = STREAK_LIMIT

// 지금 지시서가 아직 cloud: only 인지. 저장하는 중이라 읽거나 해석하지 못하면 아니라고 본다. 파일이 없어진 것은 바꾸는 중으로 보지 않는다
function stillOnly(file: string): boolean {
  try {
    const spec = readSpecFrontmatter(readLiveFile(file))
    return spec.format === "frontmatter" && spec.meta.cloud === "only"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
}

// 항목의 실패를 확정하는 한 곳. 지금 지시서를 읽어 아직 cloud: only 일 때만 끝낸다. 확인하는 사이 고쳤으면 syncCloudOnly 가 표시를 맞춘다.
// 읽지 못한 항목은 남아 다음 틱에 다시 본다. 깨진 채로 있으면 상주 루프가 LAUNCH-WAIT-SPEC 으로 알린다
function giveUp(row: LaunchWait, text: string): void {
  if (stillOnly(row.spec!)) row.outcome = { kind: "LAUNCH-WAIT-FAILED", text }
}

// ---- 복구 ----

// 대기 목록이 비어도 끊긴 작업이나 되돌리지 않은 보드 항목이 있으면 루프가 이 단계를 연다
export const needsRecovery = (repo: string): boolean => cloudRecords(repo).some((row) => row.state === "starting" || row.returning) || waitBoardsPending(repo)

// 클라우드에서만 시작하는 항목이 돌아갈 꼴. 끝난 기록이 앞 id 를 쓰므로 새 id 를 준다
function onlyAgain(record: CloudRecord, records: CloudRecord[]): LaunchWait {
  const { cloudFirst: _first, ...row } = record.row
  const cloudFailures = (row.cloudFailures ?? 0) + 1
  const reason = record.failure ?? "이유를 읽지 못했다"
  const again: LaunchWait = { ...row, id: freshId(records, row.id), cloudFailures }
  again.cloudBlocked = onlyWait(`세션을 만들지 못했다(${cloudFailures}/${START_FAILURES}): ${reason}`)
  if (cloudFailures >= START_FAILURES)
    giveUp(again, `클라우드에서 ${cloudFailures}번 시작하지 못해 멈췄다. 클라우드에서만 시작하는 작업이라 맥에서 띄우지 않았다. 마지막 이유: ${reason}. 이유를 고친 뒤 다시 띄운다`)
  return again
}

function macAgain(record: CloudRecord): LaunchWait {
  const row = { ...record.row }
  dropOnly(row)
  clearCloud(row)
  return { ...row, cloudReturned: record.failure ?? "이유를 읽지 못했다" }
}

// 보내기 직전에 띄울 모델이 바뀐 항목이 돌아갈 꼴. 클라우드의 차례를 지켜 다음 틱이 새 모델로 처음부터 준비한다
function cloudAgain(record: CloudRecord, records: CloudRecord[]): LaunchWait {
  const row = { ...record.row, id: freshId(records, record.row.id) }
  keepTurn(row)
  return row
}

// 맥에 자리가 있어도 이번 틱의 맥 재시도가 가져가지 않게 클라우드의 차례를 적는다
function keepTurn(row: LaunchWait): void {
  row.cloudFirst = true
  delete row.cloudBlocked
}

// 되돌린 항목은 클라우드 표시를 빼고 등록했던 자리에 넣는다. 다시 준비할 항목은 표시를 그대로 둔다. 항목을 먼저 넣고 표시를 지워, 사이에 끊겨도 항목이 사라지지 않는다
async function returnRows(repo: string): Promise<void> {
  const records = cloudRecords(repo)
  const back = records.filter((row) => row.returning)
  if (back.length === 0) return
  await editLaunchWaits(repo, (rows) => {
    for (const record of back) {
      // 그 사이 맥에서만 하는 일로 바꾼 지시서는 cloud: only 였어도 맥에서 기다린다
      const back = macOnly(record.row.spec) ? macAgain(record) : record.again ? cloudAgain(record, records) : record.row.cloudOnly ? onlyAgain(record, records) : macAgain(record)
      if (rows.some((row) => row.id === back.id)) continue
      const at = rows.findIndex((other) => other.registeredAt > back.registeredAt)
      rows.splice(at < 0 ? rows.length : at, 0, back)
    }
  })
  editCloudRecords(repo, (rows) => {
    for (const row of rows) if (back.some((record) => record.id === row.id)) row.returning = false
  })
  await settleWaitBoards(repo)
}

export async function recoverClouds(repo: string, now: number): Promise<void> {
  await settleWaitBoards(repo)
  const records = cloudRecords(repo)
  if (records.length === 0) return
  // 기록을 쓰고 항목을 빼기 전에 끊겼다. 끝난 기록의 항목은 되돌아온 것이라 둔다
  const held = new Set(records.filter((row) => row.state !== "ended").map((row) => row.id))
  if (launchWaits(repo).some((row) => held.has(row.id))) {
    await editLaunchWaits(repo, (rows) => {
      for (let at = rows.length - 1; at >= 0; at--) if (held.has(rows[at].id)) rows.splice(at, 1)
    })
  }
  if (records.some((row) => row.state === "starting")) {
    editCloudRecords(repo, (rows) => {
      for (const row of rows.filter((entry) => entry.state === "starting")) {
        if (row.launchedAt === null) failCloud(row, "터미널을 열기 전에 루프가 멈췄다", now)
        else runCloud(row, { note: "시작 결과를 적기 전에 루프가 멈춰 세션이 생겼는지 모른다" })
      }
    })
  }
  await returnRows(repo)
}

// ---- 시작 ----

type Ready = {
  // 지시서에 표시가 없어 출근 모드가 골랐다
  auto: boolean
  // 지시서의 값. 출근 모드가 모델을 바꿨으면 worker 는 실제로 띄울 값이고 swap 이 바꾼 이유다
  meta: SpecFrontmatter
  swap?: ModelSwap
  docs: FeatureDocs | null
  title: string
  body: string
  text: string
  common: string
  dir: string
  base: string
  defaultBranch: string
  execution: { provider: "claude"; account: CloudAccount; settings: Parameters<typeof roomLeft>[0] } | { provider: "codex"; target: CodexTarget; start: string }
  limitsNote: string | null
}

// 맡은 쪽을 확인할 보드 항목. 항목 없이 이슈만 준비한 요청은 같은 이슈의 항목으로 본다.
// 한 이슈를 여러 항목이 나눠 쓸 수 있어 작업을 적을 항목을 고르는 데는 쓰지 않는다
function onBoard(repo: string, row: LaunchWait): string | null {
  const own = boardItemOf(repo, row.item ?? null)
  if (own) return String(own.id)
  const key = issueKey(row.cloud?.issue)
  if (key === null || !existsMoved(boardPath(repo))) return null
  return (readBoard(boardPath(repo)).find((item) => issueKey(item.issue) === key)?.id as string | undefined) ?? null
}

const nameOf = (row: LaunchWait): string => optionValue(row.args, "--name") ?? row.id

const madeByWait = (repo: string, row: LaunchWait): string | null => {
  if (!row.waitBoard?.copy || !existsMoved(boardPath(repo))) return null
  const item = madeItem(readBoard(boardPath(repo)), row.waitBoard)
  return item ? String(item.id) : null
}

// 기다리는 동안 만든 항목이 있으면 브랜치로도 찾는다. 그 항목이 먼저 찾아져 같은 브랜치를 넘긴 항목을 가리지 않게 한다
const holdOf = (repo: string, row: LaunchWait, branch: string | undefined) => handoffHold(repo, { item: row.item, branch }) ?? (row.waitBoard?.copy ? handoffHold(repo, { branch }) : null)

function nameTaken(repo: string, row: LaunchWait, meta: SpecFrontmatter): string | null {
  // 기다리는 동안 올린 항목은 브랜치를 고쳤어도 이 작업의 것이다
  if (madeByWait(repo, row)) return null
  const taken = takenItem(repo, meta, nameOf(row))
  return taken
    ? `새 항목의 이름이 이미 있는 보드 항목 ${taken} 와 겹친다. 클라우드에서 시작하려면 \`orch worker wait-drop ${row.id}\` 로 빼고, 다른 일이면 다른 --name 으로, 같은 일이면 지시서에 \`board: { id: ${taken} }\` 를 적어 띄운다`
    : null
}

function heldBy(repo: string, row: LaunchWait, meta: SpecFrontmatter): string | null {
  const hold = holdOf(repo, row, meta.branch)
  if (hold) return `${hold.item} 은 인계 준비 중이다(${hold.handoff})`
  // 인계가 끝나면 보드 항목이 지워져 맡음 확인이 볼 이슈가 없다. 이슈를 아는 요청은 ready 가 이슈에서 맡은 쪽을 보므로, 모르는 요청만 넘긴 기록으로 본다
  try {
    // 기다리는 동안 만든 항목은 되돌아온 기능이 아니다
    const own = onBoard(repo, row)
    if (!row.item || row.cloud?.issue || (own && own !== madeByWait(repo, row))) return null
    // 새 항목의 id 가 띄우기의 이름이면 브랜치가 다른 끝난 인계는 이름만 같은 다른 일이다
    const other = (branch: string) => meta.board.new === true && row.item === nameOf(row) && branch !== meta.branch
    const given = readRecords(repo).find((one) => one.role === "send" && one.state === "done" && one.item === row.item && !other(one.branch))
    return given ? `${given.item} 은 다른 맥에 넘겼다(${given.id}). 맥에서도 띄우지 않으려면 \`orch worker wait-drop ${row.id}\` 로 뺀다` : null
  } catch (error) {
    return `인계 기록이나 보드를 읽지 못했다: ${(error as Error).message}`
  }
}

// 요청의 Run 만 본다. Run 을 모르는 요청만 모두 본다
const macNow = (repo: string, row: LaunchWait, branch: string): MacWork => macWork(repo, row.spec!, branch, () => (row.run ? liveSpecPaths(row.run) : allLiveSpecPaths()))

const macReason = (work: NonNullable<MacWork>): string => ("found" in work ? work.found : `${work.unknown}. 맥에서 도는 일인지 몰라 시작하지 않는다`)

const providerOf = (row: LaunchWait): string => row.cloud?.provider ?? "claude"

// 기다리는 사이 지시서나 설정을 고쳤으면 대기 항목의 제공자와 대기 목록에 보일 모델도 달라진다.
// 읽어 둔 row 도 같이 고쳐 이어지는 확인이 새 값을 본다
async function noteWorker(repo: string, row: LaunchWait, agent: string, swap: ModelSwap | undefined): Promise<void> {
  if (providerOf(row) === agent && JSON.stringify(row.cloudSwap) === JSON.stringify(swap)) return
  await editLaunchWaits(repo, (rows) => {
    const own = rows.find((entry) => entry.id === row.id)
    if (own?.cloud) fitCloud(own, agent, swap)
  })
  fitCloud(row, agent, swap)
}

// 시작 직전의 확인. 기다리는 동안 지시서, 맡음, 인계, 한도가 바뀔 수 있어 모두 다시 본다. 네트워크를 쓰는 확인은 뒤에 둔다
async function ready(repo: string, row: LaunchWait, now: number, log: Say, readLive: () => Set<string> | null): Promise<Verdict<Ready>> {
  const no = (reason: string, fix?: string) => ({ ok: false as const, reason, ...(fix ? { fix } : {}) })
  const target = cloudTarget(repo, row)
  if (!target.ok) return target
  if (handlerFile("before-launch", repo)) return no("before-launch 핸들러가 있는 저장소는 맥에서만 띄운다. 핸들러가 볼 워크트리가 없다", MAC_FIX)
  let text: string
  try {
    text = readLiveFile(row.spec!)
  } catch (error) {
    return no(`지시서를 읽지 못했다: ${(error as Error).message}`)
  }
  const spec = readSpecFrontmatter(text)
  const choice = startChoice(repo, row.spec!, spec, now)
  // 출근 모드가 고른 항목(workAt)은 기다리는 사이 지시서에 cloud 를 직접 적었어도 지금 띄울 제공자에 맞춘다. 옛 제공자로 두면 cloud: only 인 항목이 아래의 비교에 걸려 시작 없이 끝난다.
  // 처음부터 cloud 를 적은 항목의 제공자는 고치지 않는다
  await noteWorker(repo, row, choice.ok && (choice.auto || row.workAt !== undefined) ? choice.meta.worker.agent : providerOf(row), choice.ok ? choice.swap : undefined)
  if (spec.format !== "frontmatter" || !choice.ok) return no(choice.ok ? NO_CLOUD : choice.reason)
  const { meta, swap, auto } = choice
  if (boardMoved(row.waitBoard, meta)) return no("기다리는 사이 지시서의 board 를 고쳤다. 다음 확인에서 보드를 맞춘다")
  const hold = heldBy(repo, row, meta) ?? nameTaken(repo, row, meta)
  // 인계를 시작한 뒤에 등록한 요청은 넘기는 쪽이 표시를 지우지 못했다. 인계가 끝나면 막을 근거가 없어지므로 여기서 지운다
  const handing = hold ? holdOf(repo, row, meta.branch) : null
  if (handing && readRecords(repo).some((one) => one.id === handing.handoff && one.role === "send")) await keepOffCloud(repo, { ids: row.item ? [row.item] : [], issue: null, branch: meta.branch })
  if (hold) return no(hold)
  // 같은 틱에서 앞 항목이 같은 브랜치로 시작했을 수 있다. 기록은 재시도 잠금을 쥔 이 단계만 만들어, 여기서 보면 자리를 잡을 때까지 그대로다
  const clouded = sessionRefusal(repo, row.spec!)
  if (clouded) return no(clouded)
  if (providerOf(row) !== meta.worker.agent) return no("대기 중 에이전트가 달라졌다", MAC_FIX)
  const verdict = meta.worker.agent === "codex" ? codexVerdict(repo, meta.worker.model, now) : cloudVerdict(repo, meta.worker.model, now)
  if (!verdict.ok) return verdict
  const [problem] = cloudSpecProblems(meta)
  if (problem) return no(problem.text, "지시서를 고친 뒤 다시 띄운다")
  const known = featureDocs(repo, verdict.base, meta)
  if (!known.ok) return known
  const base = prBaseOf(meta) ?? verdict.base
  // 지시서를 띄운 뒤 코디네이터의 Run 이 바뀌었을 수 있어 모든 Run 을 본다
  let live: Set<string> | null = null
  const mac = macWork(repo, row.spec!, meta.branch!, () => (live = readLive()))
  if (mac) return no(macReason(mac))
  const active = siblingSpecs(row.spec!, live ?? [])
  const acked = optionValue(row.args, "--lint-ack") !== null
  const found = lintSpecs({ repo, specs: [row.spec!], active, base, recommend: fixedRecommend(null) }).find((one) => one.blocking && (!acked || one.kind === "클라우드"))
  if (found) return no(`지시서 검사가 막았다: ${renderFinding(found)}`)
  const own = onBoard(repo, row)
  const claim = !own && row.cloud?.issue ? await issueStartRefusal(repo, row.cloud.issue) : await claimStartRefusal(repo, own ?? row.item ?? meta.board.id, { out: log, err: log })
  if (claim) return no(claim)
  const common = readCommonDocument(repo, { file: commonRefOf(row.spec!, repo) })
  if (common.errors.length) return no(`공통 지시서: ${common.errors[0]}`)
  const remote = remoteWork(repo, meta.branch!)
  if (remote) return no(macReason(remote))
  if ("target" in verdict) {
    const ref = "refs/heads/" + base
    const fetch = git(repo, ["fetch", "--no-tags", "origin", ref], { timeoutMs: 120000 })
    const start = git(repo, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]).stdout.trim()
    const remoteBase = git(repo, ["ls-remote", "--heads", "origin", ref])
    if (fetch.code !== 0 || !/^[a-f0-9]{40}$/.test(start) || remoteBase.code !== 0 || remoteBase.stdout.trim() !== start + "\t" + ref) return no("원격 기준 커밋을 확인하지 못했다")
    // 주 checkout 의 origin/<base> 는 오래됐을 수 있다. 세션이 시작할 커밋에서 문서를 다시 본다
    const atStart = featureDocs(repo, verdict.base, meta, start)
    if (!atStart.ok) return atStart
    return {
      ok: true,
      auto,
      meta,
      swap,
      title: spec.title ?? meta.branch!,
      docs: atStart.docs,
      body: spec.body,
      text,
      common: common.text,
      dir: repo,
      base,
      defaultBranch: verdict.base,
      execution: { provider: "codex", target: verdict.target, start },
      limitsNote: null,
    }
  }
  const clone = refreshClone(verdict.slug, base)
  if (!clone.ok) return clone
  // 주 checkout 이 받아 둔 기준 브랜치는 오래됐을 수 있다. 세션이 시작할 커밋에서 문서를 다시 본다
  const fresh = featureDocs(clone.dir, base, meta)
  if (!fresh.ok) return fresh
  return {
    ok: true,
    auto,
    docs: fresh.docs,
    meta,
    swap,
    title: spec.title ?? meta.branch!,
    body: spec.body,
    text,
    common: common.text,
    dir: clone.dir,
    base,
    defaultBranch: verdict.base,
    execution: { provider: "claude", account: verdict.account, settings: verdict.settings },
    limitsNote: verdict.limitsNote,
  }
}

// 자리를 잡는다. 머신 잠금 안에서 수를 세고, 대기 항목이 그대로일 때만 기록을 쓴 다음 항목을 뺀다.
// 인계 송신과 같은 잠금 안에서 인계를 다시 본다. 복사본을 받는 사이 들어온 인계를 놓치지 않고, 기록을 쓴 뒤의 인계는 board-handoff 가 거절한다
async function reserve(repo: string, row: LaunchWait, input: Ready, clock: () => number, gate: OpenPrGate | null): Promise<Verdict> {
  return await locked(lockFile(repo), () => {
    const hold = heldBy(repo, row, input.meta) ?? nameTaken(repo, row, input.meta)
    if (hold) return { ok: false as const, reason: hold }
    // 복사본을 받는 사이 맥에서 먼저 떴을 수 있다. 잠금을 오래 쥐지 않게 원격은 다시 묻지 않는다
    const mac = macNow(repo, row, input.meta.branch!)
    return mac ? { ok: false as const, reason: macReason(mac) } : takeRoom(repo, row, input, clock, gate)
  })
}

function takeRoom(repo: string, row: LaunchWait, input: Ready, clock: () => number, gate: OpenPrGate | null): Promise<Verdict> {
  return withCloudLock(async () => {
    const now = clock()
    const exec = input.execution
    if (exec.provider === "codex") {
      const room = codexRoom(repo, exec.target.slug, input.meta.worker.model, now)
      if (!room.ok) return room
      exec.target = room.target
    } else {
      const room = roomLeft(exec.settings, now)
      if (!room.ok) return room
    }
    noteActive(repo)
    return editLaunchWaits(repo, (rows): Verdict => {
      const at = rows.findIndex((entry) => entry.id === row.id)
      const own = rows[at]
      if (!own?.cloud || own.outcome || own.held || own.claimedAt !== undefined) return { ok: false, reason: "그 사이 대기 항목이 바뀌었다" }
      const hold = holdStart(repo, gate, rows, own)
      if (hold) return { ok: false, reason: hold }
      const changed = sendRefusal(repo, own.spec!, input, clock())
      if (changed) return { ok: false, reason: changed }
      const { meta, title } = input
      const effort = meta.worker.effort ?? null
      if (providerOf(own) !== exec.provider) return { ok: false, reason: "대기 중 제공자가 바뀌었다" }
      // 기록의 사본에 남는 이유가 실제로 띄우는 모델의 것이 되게 한다
      fitCloud(own, exec.provider, input.swap)
      const work = cloudWork(repo, input.dir, own.spec!, input.text, meta.worker.model, meta.worker.row ?? null)
      const record = newCloudRecord(own, { path: own.spec!, title, branch: meta.branch!, model: meta.worker.model, effort, base: prBaseOf(meta), work }, now)
      if (exec.provider === "codex") {
        mkdirSync(codexDir(repo), { recursive: true, mode: 0o700 })
        Object.assign(record, { provider: "codex", base: input.base, codex: { slug: exec.target.slug, start: exec.start } })
      }
      editCloudRecords(repo, (records) => void records.push(record))
      rows.splice(at, 1)
      return { ok: true }
    })
  })
}

async function startOne(repo: string, row: LaunchWait, input: Ready, deps: Required<CloudDeps>, held: string): Promise<void> {
  const { now, log } = deps
  // 자리를 잡을 때의 확인과 기록 쓰기 사이에 맥에서 떴을 수 있다. 맥은 브랜치를 만든 뒤 기록을 읽으므로, 기록을 쓴 뒤 브랜치를 다시 읽으면 둘 가운데 하나는 상대를 본다
  const mac = macNow(repo, row, input.meta.branch!)
  if (mac) {
    if (updateStarting(repo, row.id, (record) => failCloud(record, macReason(mac), now()))) await returnRows(repo)
    return
  }
  const name = nameOf(row)
  // 새 항목을 만들지 못했을 때 업무나 브랜치가 같은 다른 항목의 이슈를 본문에 넣지 않는다
  let item = input.meta.board.new ? null : (row.item ?? null)
  let linked = false
  let itemPending = true
  // 루프가 줄을 읽은 뒤 띄우기가 보드에 올렸을 수 있어, 자리를 잡을 때 기록한 줄을 본다
  const waited = (cloudRecords(repo).find((record) => record.id === row.id)?.row as LaunchWait | undefined)?.waitBoard
  try {
    item = cloudBoardItem(repo, { meta: input.meta, text: input.text, branch: input.meta.branch!, known: row.item ?? null, name, waited }, log, (next) => noteWaitBoard(repo, row.id, next))
    itemPending = false
    linked = await linkCloudIssue(repo, item, row.cloud!.key, log)
  } catch (error) {
    log(`CLOUD-BOARD-FAIL ${row.id} ${(error as Error).message}`)
  }
  const issue = cloudIssue(repo, item, row.cloud!)
  const exec = input.execution
  const { auto, meta, docs, title, body, common, base, defaultBranch } = input
  const prompt = outgoingText(repo, {
    auto,
    id: row.id,
    meta,
    docs,
    title,
    body,
    common,
    base,
    defaultBranch,
    issue,
    ...(exec.provider === "codex" ? { codex: { slug: exec.target.slug, start: exec.start } } : {}),
  })
  // 보드와 이슈를 맞추는 사이 지시서나 모드가 바뀌었을 수 있고, 공통 지시서는 고른 뒤에 바뀌었을 수 있다. 시작 기록을 끝내고 되돌린다
  const local = auto ? localPath(prompt, repo) : null
  const changed = local ? localReason(local) : sendRefusal(repo, row.spec!, input, now())
  if (changed) {
    const again = changed === MODEL_MOVED
    if (updateStarting(repo, row.id, (record) => (again ? retryCloud : failCloud)(record, changed, now()))) await returnRows(repo)
    return log(`CLOUD-START-SKIP ${row.id} ${changed}`)
  }
  requireLock(repo, held)
  const mine = updateStarting(repo, row.id, (record) => {
    record.item = item
    record.itemPending = itemPending
    if (linked) record.issueKey = null
    record.launchedAt = now()
    // 위의 본문이 브랜치를 먼저 push 하게 한다. 루프가 그 브랜치로 시작을 확인한다
    if (exec.provider === "codex") runCloud(record, { note: "시작 확인 중" })
    else {
      record.startSignal = true
      if (exec.account.id) record.account = exec.account.id
    }
  })
  // 되돌리는 일은 상태를 바꾼 쪽이 한다. 여기서 또 되돌리면 이미 맥에서 뜬 항목이 다시 들어갈 수 있다
  if (!mine) return log(`CLOUD-START-SKIP ${row.id} 시작하는 사이 기록이 바뀌어 터미널을 열지 않았다`)
  const { model, effort } = input.meta.worker
  if (exec.provider === "codex") {
    const job = { ...exec.target, repo, id: row.id, branch: input.meta.branch!, model, effort: effort ?? null, prompt }
    const answer = process.env.ORCH_START_TICK ? await requestStart({ kind: "codex", job }) : null
    if (answer === "unsent") throw new NotSent()
    const started = answer === null ? await deps.codex(job).catch(() => null) : answer === "unknown" ? null : answer.code === 0
    requireLock(repo, held)
    if (started === null) return log(`CLOUD-START ${row.id} Codex 시작 여부 미확인`)
    if (!started) {
      updateCloudRecord(repo, row.id, (record) => {
        if (record.state === "running") failCloud(record, "Codex 실행기를 시작하지 못했다", now())
      })
      await returnRows(repo)
    }
    log(`CLOUD-START ${row.id} Codex ${started ? "시작 요청" : "실행 실패"}`)
    return
  }
  const done = await deps.start({
    id: row.id,
    repo,
    dir: input.dir,
    account: exec.account,
    model,
    effort: effort ?? null,
    prompt,
    onTerminal: (handle) => {
      requireLock(repo, held)
      updateStarting(repo, row.id, (record) => void (record.terminal = handle))
    },
  })
  log(`CLOUD-START ${row.id} ${done.kind}${done.kind === "started" ? "" : ` ${done.reason}`}${input.limitsNote ? `. ${input.limitsNote}` : ""}`)
  requireLock(repo, held)
  const moved = updateStarting(repo, row.id, (record) => {
    if (done.kind === "none") failCloud(record, done.reason, now())
    else runCloud(record, done.kind === "started" ? { url: done.url } : { note: done.reason })
  })
  // 터미널을 연 뒤 다른 쪽이 상태를 넘겼다. 복구는 세션이 생겼는지 모르고 running 으로 두므로, 세션이 없는 것을 확인했으면 여기서 되돌린다.
  // 사람이 끝낸 작업은 상태를 두고, 여기서만 아는 주소만 남긴다
  if (!moved) {
    updateCloudRecord(repo, row.id, (record) => {
      if (done.kind === "started") record.url = done.url
      if (record.state !== "running") return
      if (done.kind === "none") failCloud(record, done.reason, now())
      else record.note = done.kind === "started" ? null : done.reason
    })
  }
  if (done.kind === "none") await returnRows(repo)
}

export type CloudDeps = {
  codex?: (job: CodexJob) => Promise<boolean>
  now?: () => number
  log?: Say
  start?: (input: StartInput) => Promise<CloudStart>
  // 열린 PR 상한을 볼 값. 루프는 틱에서 이미 읽은 열린 PR 로 만든 것을 준다
  gate?: () => Promise<OpenPrGate | null>
}

// 대기 목록 재시도 잠금. 복구, 클라우드 시작, 맥 재시도가 이 잠금 안에서 차례로 돈다
// 다른 저장소의 루프도 틱이 끝날 때까지 쥐므로, 그사이 폴더를 옮겨도 풀 수 있게 손잡이로 낸다
export const replayLock = (repo: string): StateFile => folderFile(join(pathOf("queue", repo), "launch-wait-replay.lock"))

// 잠금 없이 시작하면 다른 틱의 복구가 시작 중인 기록을 끊긴 것으로 본다
function requireLock(repo: string, held: string): void {
  if (!ownsQueueLock(replayLock(repo), held)) throw new Error("대기 목록 재시도 잠금을 쥐지 않아 클라우드에서 시작하지 않는다. 다른 실행이 같은 항목을 복구하거나 시작할 수 있다")
}

// held 는 acquireQueueLock 이 준 재시도 잠금의 값이다. 앞 항목의 시작이 오래 걸리므로 항목마다 다시 확인한다.
// 표시한 항목을 등록 순서대로 시작한다. 맥의 자리는 보지 않고, 맨 앞이 아니어도 본다. 시작하지 못한 항목은 맥의 차례로 넘긴다
export async function startCloudWaits(repo: string, held: string, given: CloudDeps = {}, expired = () => false): Promise<void> {
  requireLock(repo, held)
  const deps = { now: Date.now, log: () => {}, start: startCloudSession, codex: launchCodex, gate: () => openPrGate(repo), ...given }
  const marked = (row: LaunchWait) => row.cloud && row.spec && row.command === "launch" && !row.outcome && !row.held && row.claimedAt === undefined
  const waits = launchWaits(repo)
  let rows = waits.filter(marked)
  if (rows.length === 0 && !waits.some((row) => row.cloudOnly)) return
  const off = cloudOff(repo)
  if (off) {
    const { reason, fix } = off
    if (fix)
      await editLaunchWaits(repo, (all) => {
        for (const row of all) if (row.cloudOnly && !row.outcome && !row.held) giveUp(row, `거부: 클라우드에서만 시작하는 작업인데 ${reason}. ${fix}`)
      })
    return releaseCloudFirst(repo, reason)
  }
  // 등록할 때 보드에 쓰지 못했거나 이 기능이 생기기 전부터 기다리던 항목이다
  await raiseCloudWaits(repo, deps.log, { held: (row, meta) => heldBy(repo, row, meta) !== null })
  rows = launchWaits(repo).filter(marked)
  // 모든 Run 의 조회는 비싸 막힌 항목이 이어지는 동안은 다시 읽지 않는다. 세션 시작은 오래 걸려, 시작한 뒤에는 그 사이 뜬 worker 와의 파일 겹침을 보게 다시 읽는다. 복사본을 받는 사이의 겹침은 보지 않는다
  let live: { specs: Set<string> | null } | undefined
  const readLive = () => (live ??= { specs: allLiveSpecPaths() }).specs
  const gate = rows.some((row) => row.newWork) ? await deps.gate() : null
  // 앞 항목이 시작해 상한에 이르렀을 수 있어 항목마다 다시 센다. 걸렸으면 복사본과 원격을 읽지 않는다
  const waitsForPrs = async (id: string): Promise<boolean> =>
    editLaunchWaits(repo, (all) => {
      const own = all.find((entry) => entry.id === id)
      return own !== undefined && holdStart(repo, gate, all, own) !== null
    })
  for (const row of rows.sort((a, b) => a.registeredAt - b.registeredAt)) {
    requireLock(repo, held)
    if (expired()) return
    const until = deps.now() + RETRY_TIMEOUT_MS
    if ((gate || row.prHold !== undefined) && (await waitsForPrs(row.id))) continue
    // 한 항목의 확인이 예외로 끝나도 뒤의 항목은 본다. 이유는 그 항목에 남긴다
    const input = await ready(repo, row, deps.now(), deps.log, readLive).catch((error: Error): Verdict<Ready> => ({ ok: false, reason: `확인하다 오류가 났다: ${error.message.split("\n")[0]}` }))
    const taken = input.ok
      ? await reserve(repo, row, input, deps.now, gate).catch((error: Error): Verdict => {
          // 기록을 이미 썼으면 맥으로 넘기지 않는다. 다음 틱의 복구가 정한다
          if (cloudRecords(repo).some((record) => record.id === row.id && record.state === "starting")) throw error
          return { ok: false, reason: `자리를 잡다 오류가 났다: ${error.message.split("\n")[0]}` }
        })
      : input
    if (input.ok && taken.ok) {
      const tick = process.env.ORCH_START_TICK
      const start = () => startOne(repo, row, input, deps, held)
      try {
        if (tick) await withTicket({ tick, repo, root: launchWaitRoot(repo), id: row.id, until }, start)
        else await start()
      } catch (error) {
        if (error instanceof NotSent) {
          requireLock(repo, held)
          updateCloudRecord(repo, row.id, (record) => {
            if (record.state === "starting" || (record.codex && record.state === "running")) retryCloud(record, "담당이 바뀌어 보내지 않았다", deps.now())
          })
          await returnRows(repo)
        }
        throw error
      }
      live = undefined
      continue
    }
    if (launchWaits(repo).find((entry) => entry.id === row.id)?.prHold !== undefined) continue
    const { reason: why, fix } = taken as { reason: string; fix?: string }
    const reason = row.cloudOnly ? onlyWait(why) : why
    if (row.cloudBlocked === reason && !row.cloudFirst && !(row.cloudOnly && fix)) continue
    await editLaunchWaits(repo, (all) => {
      const own = all.find((entry) => entry.id === row.id)
      if (!own?.cloud || own.outcome || own.held) return
      if (own.cloudOnly && fix) return giveUp(own, `거부: 클라우드에서만 시작하는 작업인데 ${why}. ${fix}`)
      if (why === MODEL_MOVED) return keepTurn(own)
      own.cloudBlocked = reason
      delete own.cloudFirst
    })
  }
}
