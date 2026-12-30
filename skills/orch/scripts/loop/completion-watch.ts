// 완료 보고와 준비 상태를 따로 읽어 루프에서 확인한다. 메일을 소비하지 않는다.
// 보낸 알림 기록: DONE-SUSPECT 는 state/done-seen/<runKey>.json 의 suspects(dispatch id 목록)에 남긴다. 키는 dispatch 이고 같은 dispatch 의
//   worker_done 이 또 와도 다시 보내지 않는다. 파일이 디스크에 있어 루프를 다시 띄워도 이어진다. WORKER-LOST 는 lib/worker/lost-workers.ts 가
//   state/wait-important-lost.json 의 <Run>.<dispatch> 로 같은 방식으로 막는다. 전송이 성공한 뒤에만 기록해 실패는 다음 틱이 다시 보낸다.
// 머지 전 완료 보고: PR 이 열린 채 온 worker_done(근거 없는 보고, 또는 준비됨 뒤 아직 열린 PR)은 DONE-SUSPECT 로 알리기 전에
//   그 worker 를 같은 워크트리에서 이어 맡긴다(lib/worker/continue-worker.ts). 이어 맡기면 DONE-RETURNED 를 알리고(실패하면 되돌리지 않고 알림만 다음 틱이 다시 보낸다) DONE-SUSPECT 는 보내지 않는다.
//   dispatch 는 이미 completed 로 닫혀 send 는 ENDED, resume 은 RESUME-FAIL 이었다. 같은 PR 은 한 번만 되돌린다(state 의 returned: dispatch 와 `pr:<번호>`).
//   이어 맡기지 못하면 이유와 `orch worker continue --dispatch <id>` 를 DONE-SUSPECT 에 적는다. 전송 기록은 되돌린 직후에 남겨 다음 틱이 다시 보내지 않는다.
//   되돌리는 지시가 갔는지 모르면(continueWorker 의 unsure) 되돌린 것과 같이 기록하고 DONE-SUSPECT 로 확인할 일을 알린다. 그 알림이 실패하면 다음 틱이 알림만 다시 보낸다.
//   returned 의 `unsure:<dispatch>` 가 returnNotes 의 글을 DONE-SUSPECT 로 보낼 표시다. 보내지 못한 것이 분명한 실패는 기록하지 않아, 알림이 실패하면 다음 틱이 다시 되돌린다.
//   준비됨 뒤 PR 이 열린 채 온 보고를 되돌릴 대상이 아니라며 건너뛰어도(지시서 없음, dispatch 가 아직 살아 있음, 브랜치에 다른 PR 이 열려 있음 등) 이유를 붙여 DONE-SUSPECT 로 한 번 알린다.
//   이 알림은 suspects 에 `skip:<dispatch>` 로 남긴다. 같은 dispatch 의 보고가 또 오면 되돌리기만 다시 해 보고, 또 건너뛰면 알리지 않는다.
//   PR 을 조회한 뒤 되돌리기 전에 머지됐으면 알리지 않는다. 건너뛴 종류가 no-open-pr 이고 찾아본 브랜치가 그 PR 의 브랜치일 때다.
//   PR 을 맡지 않는 dispatch(리뷰, PR 없는 일)와 다른 저장소의 일로 확인된 dispatch 도 알리지 않는다. 준비 보고의 번호는 그 저장소의 PR 이라, 번호가 같은 이 저장소의 PR 을 잘못 가리킨다.
// PR 을 열기 전에 온 완료 보고: 근거 없는 worker_done 인데 브랜치에 열린 PR 도, 띄운 뒤 머지된 PR 도 없으면 같은 워크트리의 worker 에게
//   한 번 되돌리고 DONE-RETURNED 를 알린다(사용자 결정 2026-12-05). 같은 브랜치는 한 번만 되돌린다(state 의 returned: `branch:<브랜치>`).
//   그 기능에 끝나지 않은 맥 사이 인계 기록(준비 표시 포함)이 있으면 되돌리지 않고 DONE-HANDOFF 를 한 번 알린다(lib/distribution/handoff-hold.ts).
//   일시 중지한 worker(lib/worker/pause.ts)는 되돌리지 않고 DONE-SUSPECT 로 알린다. 되돌리면 멈춘 일이 다시 움직인다.
//   두 번째나 전송 실패는 DONE-SUSPECT 에 이유와 수동 명령을 적는다. 실패 보고, PR 없는 작업, 리뷰 worker, 사람이 머지하는 지시서는 되돌리지 않는다.
// 리뷰 dispatch 는 띄우기 기록이 지워져도 영구 이력의 spec 으로 알아본다(lib/review/review.ts).
// 다른 저장소의 dispatch: 한 Run 에 저장소마다 루프가 있으면 모든 루프가 같은 worker_done 을 읽는다. 이 저장소에 띄우기 기록이 없고
//   Orca 의 worker 워크트리가 다른 저장소의 것이고 그 저장소에 이 Run 을 보는 살아 있는 루프가 있으면, 근거 없는 보고를 알리지 않고 본 것으로만 남긴다.
//   띄운 저장소의 루프가 맡는다. 그 저장소에 루프가 없으면 이 루프가 알린다. finish 가 워크트리를 지웠으면 worktreeId 앞부분의 Orca 저장소 id 로
//   `orca repo list` 에서 저장소를 찾는다.
//   띄운 루프는 지시서를 지운 뒤 「(지시서를 읽지 못했다)」 를 붙여 본문이 달라, Run 알림의 중복 억제(lib/coordinator/run-notice.ts)를 지나 두 번 갔다(2026-11-19).
// 머지된 dispatch: 근거 없는 보고라도 띄우기 기록의 브랜치(없으면 지시서의 첫 `브랜치:` 줄)에 열린 PR 이 없고 MERGED PR 이 있으면
//   이미 끝난 일이라 DONE-SUSPECT 를 보내지 않는다. PR 조회가 실패하면 판단하지 않고 그대로 알린다.
//   띄운 시각 뒤에 머지된 PR 만 센다. 되돌린 dispatch 는 영구 이력의 retry_of 로 처음 띄운 dispatch 의 시각을 쓴다(lib/launch/launch-history.ts 의 launchedAt).
//   되돌리는 사이에 머지되면 준비됨 status 는 앞 Task 에 있고 머지 시각은 새 dispatch 보다 앞서 거짓 DONE-SUSPECT 가 났다.
//   영구 이력에 없는 dispatch 는 띄운 기록 파일을 쓴 시각을 쓴다. worker-start 가 실패를 돌려줬지만 worker 가 뜬 띄우기는 띄운 기록만 남아
//   머지된 PR 의 완료 보고를 DONE-SUSPECT 로 알렸다(2026-12-07 nhncloud-cli).
//   시작 기록이 빠진 후속 Task 는 같은 Run 과 워크트리의 앞 배정에 이어졌을 때만 그 Task 에 적힌 원본 지시서로 PR 필요 여부를 확인한다.
//   머지 알림으로 열린 후속 Task 는 Orca 의 followUpOf 로 이전 준비 보고를 찾고, PR 의 브랜치·head·머지 커밋을 대조한다.
import { existsSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { writeFileAtomic } from "../../../../modules/kit/atomic-write.ts"
import { classify, context, followUpTaskSpec, isReport, noPrInstruction, payload, priorReadyOf, REPORT_TYPES } from "../lib/spec/completion.ts"
import { senderOf } from "../core/message-fields.ts"
import { mergeNotice } from "../core/merge-notice.ts"
import { orcaJson } from "../lib/orca.ts"
import { withGhReserveErrors } from "../lib/github/gh.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { linkBoardPr, prTaskRef } from "../lib/board/board.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"
import { inside, isFile, realPath } from "../lib/fs.ts"
import { makeParent, orchDir } from "../lib/paths.ts"
import { stateFile } from "../lib/state-layout.ts"
import { isRegistered, loopStatus, runKey } from "../lib/coordinator/loop.ts"
import { reviewPrOf, reviewPrOfDispatch, verifySpecOf } from "../lib/review/review.ts"
import { readLaunch } from "../lib/launch/launched.ts"
import { launchedAt, launchHistory } from "../lib/launch/launch-history.ts"
import { git, mainCheckout } from "../lib/git.ts"
import { fire } from "../lib/coordinator/events.ts"
import { notifyRun } from "../lib/coordinator/run-notice.ts"
import { continueWorker, openPrOf } from "../lib/worker/continue-worker.ts"
import { pauseReason } from "../lib/worker/pause.ts"
import { handoffHold } from "../lib/distribution/handoff-hold.ts"
import { dispatchRepo } from "../lib/coordinator/main-guard.ts"
import { assignsMergeToHuman, branchesOf, originalWorkerSpec, taskInRun } from "../lib/spec/spec.ts"
import { parseDoneSeen, type DoneSeen } from "./done-seen.schema.ts"
import { existsMoved, livePath, readLive } from "../lib/folder-paths.ts"
import { StateUnavailable } from "../lib/folder-place.ts"

type Json = Record<string, any>
const PR_FIELDS = "number,title,headRefName,headRefOid,author,isDraft,url,state"

function messages(args: string[]): Json[] {
  const got = orcaJson<Json>(["orchestration", ...args])
  if (!got.ok) throw new Error(got.error)
  if (!Array.isArray(got.data?.messages)) throw new Error("완료 보고 조회의 messages 가 목록이 아니다")
  return got.data.messages
}

const time = (m: Json): string => String(m.created_at ?? m.createdAt ?? "")

export function completionMessages(run: string): Json[] {
  return messages(["check", "--run", run, "--all", "--types", "worker_done"]).filter((m) => m.type === "worker_done")
}

// finish 가 워크트리를 지웠으면 worktreeId 의 앞부분(`<Orca 저장소 id>::<경로>`)으로 Orca 에 등록된 저장소를 찾는다. 모르면 null
function orcaRepoOf(shown: ReturnType<typeof orcaJson<Json>>): string | null {
  const worker = shown.ok ? shown.data?.worker : null
  const id = String(worker?.worktreeId ?? worker?.startOptions?.resolvedWorktreeId ?? "")
  if (!id.includes("::")) return null
  const repoId = id.slice(0, id.indexOf("::"))
  const listed = orcaJson<Json>(["repo", "list"])
  const repos = listed.ok && Array.isArray(listed.data?.repos) ? listed.data.repos : []
  const found = repos.find((row: Json) => row?.id === repoId)?.path
  return typeof found === "string" && existsSync(found) ? mainCheckout(found) : null
}

// Orca 의 worker 워크트리가 다른 저장소의 것이고 그 저장소에 이 Run 을 보는 살아 있는 루프가 있는지.
// 워크트리가 지워졌으면 Orca 저장소 id 로 찾는다. 그래도 저장소를 알 수 없으면 모른다(false). 그 저장소에 루프가 없으면 어디서도 알리지 않게 되므로 false 다
function foreignDispatch(repo: string, run: string, dispatch: string, shown: ReturnType<typeof orcaJson<Json>>): boolean {
  const found = dispatchRepo(repo, dispatch, shown)
  const owner = found !== null && existsSync(found) ? found : orcaRepoOf(shown)
  if (owner === null) return false
  const mine = mainCheckout(repo)
  if (owner === mine || owner.startsWith(`${mine}/`)) return false
  return isRegistered(owner, run) && loopStatus(owner, Date.now()).alive
}

// 저장소의 공용 git 폴더. 주 checkout, 연결된 워크트리, bare 저장소가 같은 답을 낸다. git 이 읽지 못하면 null
function commonDirOf(dir: string): string | null {
  const got = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  const path = got.stdout.trim()
  return got.code === 0 && path ? realPath(path) : null
}

// 워크트리가 make-worktree 가 만드는 자리(`<주 checkout>/worktrees/<그 폴더 이름>/<이름>`)면 그 주 checkout. 아니면 null.
// 이름에 `/` 가 들 수 있어 조상을 차례로 본다
function makerOf(worktree: string): string | null {
  for (let root = dirname(worktree); root !== dirname(root); root = dirname(root)) {
    const main = dirname(dirname(root))
    if (root === dedicatedFolder(main) && existsSync(join(main, ".git"))) return main
  }
  return null
}

// dispatch 가 다른 저장소의 일로 확인됐는지. 저장소를 알 수 없으면 false 다. recorded 는 띄운 기록의 워크트리다.
// Orca 저장소 id 로 찾은 저장소를 먼저 보고, 없으면 `.git` 이 있는 워크트리의 저장소, 워크트리의 자리로 안 저장소 순서로 본다.
// `.git` 없이 폴더만 남은 워크트리에 git 을 부르면 바깥의 상관없는 저장소가 나와 쓰지 않는다
function inOtherRepo(repo: string, dispatch: string, recorded: string | undefined): boolean {
  const shown = orcaJson<Json>(["orchestration", "worker-show", "--dispatch", dispatch])
  const worker = shown.ok ? shown.data?.worker : null
  const id = String(worker?.worktreeId ?? worker?.startOptions?.resolvedWorktreeId ?? worker?.startOptions?.worktree ?? "")
  const path = id.includes("::") ? id.slice(id.indexOf("::") + 2) : id.replace(/^path:/, "")
  const worktrees = [path, recorded ?? ""].filter((dir) => isAbsolute(dir))
  const candidates = [orcaRepoOf(shown), ...worktrees.filter((dir) => existsSync(join(dir, ".git"))), ...worktrees.map(makerOf)]
  const owner = candidates.map((dir) => (dir ? commonDirOf(dir) : null)).find((dir) => dir !== null)
  const mine = commonDirOf(repo)
  return owner !== undefined && mine !== null && owner !== mine
}

// dispatch 의 브랜치에 열린 PR 이 없고 MERGED PR 이 있는지. 브랜치를 모르거나 조회가 실패하면 false.
// 띄운 시각(since) 뒤에 머지된 PR 만 센다. 같은 이름의 옛 브랜치 PR 로 새 dispatch 의 경고를 숨기지 않으려는 것이다. 띄운 시각을 모르면 숨기지 않는다
function branchMerged(repo: string, launch: { branch?: string | null; spec?: string | null } | undefined, since: string | null): boolean {
  const after = since ? Date.parse(since) : NaN
  if (Number.isNaN(after)) return false
  let branch = launch?.branch ?? null
  if (!branch && launch?.spec) {
    try {
      branch = branchesOf(readLive(launch.spec))[0] ?? null
    } catch {
      branch = null
    }
  }
  if (!branch) return false
  // 열린 PR 은 따로 조회한다. 머지된 PR 이 많으면 한 번의 --state all 목록에서 열린 PR 이 밀려날 수 있다
  const open = openPrOf(repo, branch)
  if (!open.ok || open.pr) return false
  const got = jsonResult<Json[]>(github().pulls.list({ state: "merged", head: branch, limit: 5, fields: "number,state,mergedAt", order: "head-first" }, { cwd: repo, prHistory: false }))
  if (!got.ok || !Array.isArray(got.data)) return false
  return got.data.some((pr) => Date.parse(String(pr?.mergedAt ?? "")) >= after)
}

// 띄운 기록 파일(lib/launch/launched.ts 의 state/launched-workers/<dispatch>.json)을 쓴 시각. 기록은 dispatch 마다 한 번 쓴다.
// 영구 이력이 빠진 dispatch 의 띄운 시각을 대신한다. 기록이 없거나 읽지 못하면 null
export function launchRecordedAt(repo: string, dispatch: string): string | null {
  if (!readLaunch(repo, dispatch)) return null
  const at = stateFile(repo, "launched-workers", `${dispatch}.json`).read((file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs)
  return at === undefined ? null : new Date(at).toISOString()
}

// 보고가 적은 번호의 PR 이 이 저장소에 없다. 다시 물어도 그 보고만 실패한다
class PrGone extends Error {}

const PR_GONE = /Could not resolve to a PullRequest/

export async function watchCompletions(repo: string, run: string, base: string, completed?: Json[]): Promise<void> {
  const file = stateFile(repo, "done-seen", `${runKey(run)}.json`)
  const before = file.read((path) => (existsSync(path) ? parseDoneSeen(JSON.parse(readFileSync(path, "utf8"))) : null))
  let done = completed ?? completionMessages(run)
  const oldest = (rows: Json[]) => rows.map(time).filter(Boolean).sort()[0] ?? ""
  if (done.length >= 100 && before && oldest(done) > before.last) {
    const inbox = messages(["inbox", "--terminal", `run:${run}`, "--limit", "3000"])
    const mine = inbox.filter((m) => m.type === "worker_done" && (m.run_id ?? m.runId) === run)
    if (!mine.length || oldest(mine) > before.last) throw new Error("완료 보고 일부를 읽지 못했다")
    done = [...new Map([...mine, ...done].map((m) => [String(m.id), m])).values()]
  }
  done.sort((a, b) => time(a).localeCompare(time(b)))
  const seen: DoneSeen = before ?? { ids: [], last: new Date().toISOString(), suspects: [], events: [] }
  const save = () => {
    file.write((path) => {
      makeParent(path, repo)
      writeFileAtomic(path, JSON.stringify(seen))
    })
  }
  if (!before) {
    seen.ids = done.map((m) => String(m.id))
    if (done.length) seen.last = time(done.at(-1)!) || seen.last
    save()
    return
  }
  const fresh = done.filter((m) => !seen.ids.includes(String(m.id)))
  if (!fresh.length) return
  let statuses = messages(["check", "--run", run, "--all", "--types", [...REPORT_TYPES].join(",")])
  const history = launchHistory(repo)
  const historyByDispatch = new Map(history.map((row) => [row.dispatch, row]))
  const launchOf = (dispatch: string) => readLaunch(repo, dispatch) ?? historyByDispatch.get(dispatch)
  const isReview = (dispatch: string) => reviewPrOfDispatch(repo, dispatch, historyByDispatch) !== null
  const launchedInOtherRepo = (dispatch: string, worktree: string) => {
    if (!existsSync(repo) || !existsSync(worktree)) return false
    // 폴더만 남았으면 git 이 바깥의 상관없는 저장소를 답할 수 있어 Orca 의 저장소와 워크트리의 자리로 본다
    if (!existsSync(join(worktree, ".git"))) return inOtherRepo(repo, dispatch, worktree)
    const [current, target] = [repo, worktree].map(commonDirOf)
    return current !== null && target !== null && current !== target
  }
  const specNoPr = (dispatch: string): boolean | "unreadable" => {
    const spec = launchOf(dispatch)?.spec
    if (!spec) return false
    try {
      return noPrInstruction(readFileSync(spec, "utf8"))
    } catch {
      return "unreadable"
    }
  }
  const options = {
    isReview,
    isNoPr: (dispatch: string): boolean | "unreadable" => {
      if (isReview(dispatch)) return false
      const launch = launchOf(dispatch)
      if (launch?.completion === "none") return true
      if (launch?.worktree && launchedInOtherRepo(dispatch, launch.worktree)) return true
      return specNoPr(dispatch)
    },
  }
  // 준비 보고의 PR 을 이 저장소에서 맡은 dispatch 인지
  const ownsPr = (dispatch: string) => !isReview(dispatch) && specNoPr(dispatch) !== true && !inOtherRepo(repo, dispatch, launchOf(dispatch)?.worktree)
  let classified = classify(fresh, statuses, options)
  if (classified.some((m) => m.type === "suspicious_worker_done")) {
    const inbox = messages(["inbox", "--terminal", `run:${run}`, "--limit", "3000"])
    const mine = inbox.filter((m) => isReport(m) && (m.run_id ?? m.runId) === run)
    statuses = [...statuses, ...mine]
    classified = classify(fresh, statuses, options)
  }
  // 같은 틱의 원본 지시서 확인과 머지 확인은 한 번 읽은 Task 를 같이 쓴다.
  const tasks = new Map<string, ReturnType<typeof taskInRun>>()
  function taskOf(id: string): ReturnType<typeof taskInRun> {
    const cached = tasks.get(id)
    if (cached !== undefined) return cached
    const task = taskInRun(run, id)
    tasks.set(id, task)
    return task
  }

  function followUpKind(dispatch: string, task: unknown, shown: Json): "no-pr" | "review" | null {
    const next = shown.dispatch
    if (typeof task !== "string" || typeof next?.followUpOf !== "string" || next.id !== dispatch || next.taskId !== task || next.runId !== run) return null
    const original = launchOf(next.followUpOf)
    if (original?.run !== run || !original.task || original.task === task || !original.worktree) return null
    const id = String(shown.worker?.worktreeId ?? shown.worker?.startOptions?.resolvedWorktreeId ?? shown.worker?.startOptions?.worktree ?? "")
    const worktree = id.includes("::") ? id.slice(id.indexOf("::") + 2) : id.replace(/^path:/, "")
    if (!isAbsolute(worktree) || realPath(worktree) !== realPath(original.worktree)) return null
    const owner = existsSync(join(worktree, ".git")) ? worktree : orcaRepoOf({ ok: true, data: shown })
    const here = commonDirOf(repo)
    if (!here || !owner || commonDirOf(owner) !== here) return null
    const spec = followUpTaskSpec(taskOf(task), run, dispatch, task, next.followUpOf, next)
    const source = spec === null ? null : originalWorkerSpec(spec)
    if (!source) return null
    try {
      const path = realPath(livePath(source, { soft: true }))
      if (![mainCheckout(repo), orchDir(repo)].some((root) => inside(path, realPath(root))) || !isFile(path)) return null
      const text = readFileSync(path, "utf8")
      if (reviewPrOf(basename(path), text) !== null) return "review"
      if (verifySpecOf(text)) return null
      return noPrInstruction(text) ? "no-pr" : null
    } catch {
      return null
    }
  }

  function mergedFollowUp(message: Json, dispatch: string, task: unknown, prior: Json | null) {
    if (typeof task !== "string" || typeof prior?.followUpOf !== "string" || prior.runId !== run || prior.taskId !== task || prior.id !== dispatch) return null
    const original = launchOf(prior.followUpOf)
    if (original?.run !== run || !original.task || original.task === task || !original.branch) return null
    const ready = priorReadyOf(statuses, message, original.task, prior.followUpOf)
    if (!ready) return null
    let spec: unknown
    try {
      spec = taskOf(task)?.spec
    } catch {
      // 머지 알림의 Task 를 조회하지 못했으면 기존 PR 완료 검사로 이어 간다.
      return null
    }
    const firstLine = typeof spec === "string" ? spec.split("\n", 1)[0] : ""
    if (!firstLine.startsWith(`PR #${ready.pr} 이 MERGED 됐다`)) return null
    const got = jsonResult<Json>(github().pulls.viewJson(String(ready.pr), `${PR_FIELDS},mergeCommit`, { cwd: repo }))
    if (!got.ok) return null
    const { data } = got
    const commit = data.mergeCommit?.oid
    if (data.state !== "MERGED" || data.headRefName !== original.branch || data.headRefOid !== ready.head || typeof commit !== "string" || !commit || firstLine !== mergeNotice(ready.pr, commit))
      return null
    return { data, verified: { status: "ready", ...ready } }
  }

  const failures: string[] = []
  // 100행 밖으로 밀린 보고를 last 로 찾으므로, 실패한 보고가 있으면 last 를 그 뒤로 옮기지 않는다
  const passed = (message: Json) => {
    seen.ids.push(String(message.id))
    if (!failures.length && time(message) > seen.last) seen.last = time(message)
    save()
  }
  const mergedSince = (dispatch: string, launch: ReturnType<typeof launchOf>) =>
    withGhReserveErrors(() => branchMerged(repo, launch, launchedAt(historyByDispatch, dispatch) ?? launchRecordedAt(repo, dispatch)))
  const watchOne = async (message: Json) => {
    const [task, dispatchValue] = context(message)
    const dispatch = String(dispatchValue ?? "")
    const id = String(message.id)
    const launch = launchOf(dispatch)
    let verified = message.completionVerification as Json | undefined
    const shown = !launch?.spec && !launch?.verification && dispatch && verified?.status === "suspicious" ? orcaJson<Json>(["orchestration", "worker-show", "--dispatch", dispatch]) : null
    if (!launch && shown && foreignDispatch(repo, run, dispatch, shown)) {
      passed(message)
      return
    }
    const recoveredKind = shown?.ok ? followUpKind(dispatch, task, shown.data) : null
    if (recoveredKind) {
      const [recovered] = classify([{ ...message, type: "worker_done" }], statuses, {
        isNoPr: () => recoveredKind === "no-pr",
        isReview: () => recoveredKind === "review",
      })
      verified = recovered.completionVerification as Json | undefined
    }
    if (launch?.completion !== "none" && (verified?.status === "ready" || verified?.status === "suspicious")) {
      let pr: Json | null = null
      let prState: string | null = null
      // 아래의 PR 조회는 다른 서비스의 몫을 남기려고 쉬면 던진다. PR 이 없거나 머지되지 않은 것으로 읽지 않고 다음 틱에 다시 본다
      const followUp = !launch && !recoveredKind && shown?.ok ? withGhReserveErrors(() => mergedFollowUp(message, dispatch, task, shown.data.dispatch ?? null)) : null
      let v = followUp?.data
      if (followUp) verified = followUp.verified
      if (!v && verified.status === "ready" && typeof verified.pr === "number") {
        const number = String(verified.pr)
        const got = withGhReserveErrors(() => jsonResult<Json>(github().pulls.viewJson(number, PR_FIELDS, { cwd: repo })))
        // 이 저장소가 띄우지 않은 dispatch(기록 없음)의 PR 번호는 다른 저장소의 것일 수 있다. 여러 저장소의 루프가 한 Run 에 있으면
        // 남의 PR 번호로 조회가 실패하므로, 그 dispatch 는 건너뛰고 띄운 저장소의 루프가 맡는다
        if (!got.ok && !launch) {
          passed(message)
          return
        }
        if (!got.ok) throw PR_GONE.test(got.error) ? new PrGone(got.error) : new Error(got.error)
        v = got.data
      }
      if (v) {
        pr = { number: v.number, title: v.title, branch: v.headRefName, head: v.headRefOid, author: v.author?.login ?? null, draft: v.isDraft, url: v.url }
        prState = typeof v.state === "string" ? v.state : null
        if (existsMoved(boardPath(repo)) && typeof pr.branch === "string") linkBoardPr(repo, boardPath(repo), String(pr.number), pr.branch, prTaskRef(repo, String(pr.title ?? "")))
      }
      if (!seen.events.includes(id)) {
        await fire(
          "worker-done",
          { worker: { task, dispatch, terminal: senderOf(message) || null, worktree: null, spec: null }, outcome: message.outcome ?? payload(message).outcome ?? null, evidence: verified.status, pr },
          { repo, run, base },
        )
        seen.events.push(id)
        save()
      }
      let notice = verified.status === "suspicious" ? String(verified.reason) : ""
      const skipped = `skip:${dispatch}`
      let mark = dispatch
      // 사람이 머지할 PR 은 worker 에게 되돌리지 않는다. 필요한 준비 보고가 없으면 알림만 보낸다.
      let shouldReturn = !recoveredKind && (verified.status === "suspicious" || prState === "OPEN")
      if (shouldReturn && launch?.spec) {
        try {
          shouldReturn = !assignsMergeToHuman(readLive(launch.spec))
        } catch (error) {
          // 지시서를 확인하지 못하면 기존 절차를 따른다. 폴더를 정하지 못한 동안에는 사람이 머지할 PR 일 수 있어 알림만 보낸다
          if (error instanceof StateUnavailable) shouldReturn = false
        }
      }
      // 인계하려고 표시했거나 넘기는 중인 기능의 worker 는 되돌리지 않는다(lib/distribution/handoff-hold.ts). 알림은 한 번만 보낸다
      const hold =
        shouldReturn && !seen.suspects.includes(dispatch) && !seen.returned?.includes(dispatch)
          ? handoffHold(repo, { worktree: launch?.worktree, dispatch, branch: launch?.branch ?? (typeof pr?.branch === "string" ? pr.branch : null) })
          : null
      const paused = shouldReturn ? pauseReason(dispatch) : null
      if (hold) {
        const sent = notifyRun(
          run,
          "DONE-HANDOFF",
          `${dispatch} ${hold.item} 은 인계 준비 중이라(${hold.handoff}) 되돌리지 않았다. 인계를 거두려면 orch board handoff ${hold.item} --prepare --cancel 뒤 orch worker continue --dispatch ${dispatch}`,
        )
        if (!sent.ok) throw new Error(`NOTICE-FAIL DONE-HANDOFF ${sent.error}`)
        seen.suspects.push(dispatch)
        notice = ""
      } else if (paused) {
        const merged = verified.status === "suspicious" && mergedSince(dispatch, launch)
        notice = merged ? "" : `${notice || "PR 이 열린 채 완료 보고가 왔다"} (${paused}. 되돌리지 않았다. 이어 하려면 orch worker continue --dispatch ${dispatch})`
      } else if (shouldReturn && !seen.suspects.includes(dispatch) && !seen.returned?.includes(dispatch)) {
        const exclude = (seen.returned ?? []).flatMap((key) => /^pr:(\d+)$/.exec(key)?.[1] ?? []).map(Number)
        const excludeBranches = (seen.returned ?? []).flatMap((key) => /^branch:(.+)$/.exec(key)?.[1] ?? [])
        // PR 을 열지 않는 지시서(허락 줄의 `PR 은 열지 않는다`)는 보고 형식만 틀려도 근거 없는 완료가 된다. PR 을 열라는 글로 되돌리지 않는다
        const early = verified.status === "suspicious" && options.isNoPr(dispatch) === false
        const back = await continueWorker(repo, dispatch, { run, knownPr: typeof pr?.number === "number" ? pr.number : null, exclude, excludeBranches, early })
        if (back.kind === "ok") {
          // 되돌린 기록과 알릴 글을 함께 남긴다. 알림이 실패해도 다음 틱이 되돌리지 않고 알림만 다시 보낸다
          const opened = back.target.pr
          ;(seen.returned ??= []).push(dispatch, opened ? `pr:${opened.number}` : `branch:${back.target.branch}`)
          ;(seen.returnNotes ??= {})[dispatch] = opened
            ? `${dispatch} PR #${opened.number} 이 아직 열려 있어 같은 워크트리의 worker 에게 되돌렸다(새 dispatch ${back.dispatch || "-"}). 머지될 때까지 맡는다`
            : `${dispatch} ${back.target.branch} 의 PR 을 열기 전에 완료 보고가 와 같은 워크트리의 worker 에게 되돌렸다(새 dispatch ${back.dispatch || "-"}). 지시서의 완료 기준을 채울 때까지 맡는다`
          save()
          notice = ""
        } else if (back.kind === "fail" && back.unsure && back.target) {
          // 지시가 이미 갔을 수 있다. 알림이 실패한 다음 틱에 다시 보내지 않게 되돌린 것으로 적는다
          ;(seen.returned ??= []).push(dispatch, back.target.pr ? `pr:${back.target.pr.number}` : `branch:${back.target.branch}`, `unsure:${dispatch}`)
          ;(seen.returnNotes ??= {})[dispatch] =
            `${dispatch} ${notice || "PR 이 열린 채 완료 보고가 왔다"} (이어 맡기는 지시가 worker 에게 갔는지 모른다: ${back.unsure}. 다시 되돌리지 않았다. worker 화면을 확인하고 받지 않았을 때만 orch worker continue --dispatch ${dispatch})`
          save()
          notice = ""
        } else if (back.kind === "fail") {
          notice = `${notice || "PR 이 열린 채 완료 보고가 왔다"} (이어 맡기지 못했다: ${back.reason}. 고친 뒤 orch worker continue --dispatch ${dispatch})`
        } else if (verified.status === "suspicious" && mergedSince(dispatch, launch)) {
          notice = ""
        } else if (back.why === "returned") {
          // 준비됨 뒤의 두 번째 조기 완료도 알린다. 근거 없는 보고의 이유가 없으면 PR 이 열려 있다는 사실이 이유다
          notice = `${notice || "PR 이 열린 채 완료 보고가 왔다"} (${back.reason})`
        } else if (pr && prState === "OPEN" && !(back.why === "no-open-pr" && back.branch === pr.branch) && !seen.suspects.includes(skipped) && ownsPr(dispatch)) {
          notice = `PR #${pr.number}(${pr.branch}) 이 열린 채 완료 보고가 왔다 (되돌리지 못했다: ${back.reason})`
          mark = skipped
        }
      }
      const pending = seen.returnNotes?.[dispatch]
      if (pending) {
        const unsure = seen.returned?.includes(`unsure:${dispatch}`) === true
        const kind = unsure ? "DONE-SUSPECT" : "DONE-RETURNED"
        const sent = notifyRun(run, kind, pending)
        if (!sent.ok) throw new Error(`NOTICE-FAIL ${kind} ${sent.error}`)
        if (unsure) seen.suspects.push(dispatch)
        delete seen.returnNotes![dispatch]
        save()
      }
      if (notice && !seen.suspects.includes(dispatch) && !seen.returned?.includes(dispatch)) {
        const sent = notifyRun(run, "DONE-SUSPECT", `${dispatch} ${notice}`)
        if (!sent.ok) throw new Error(`NOTICE-FAIL DONE-SUSPECT ${sent.error}`)
        seen.suspects.push(mark)
      }
    }
    passed(message)
  }

  // 보고의 PR 이 없어 실패하면 뒤 보고는 이어서 본다. 실패한 보고는 seen 에 넣지 않아 다음 틱이 다시 본다.
  // 그 밖의 실패(연결 끊김, 한도, 전송 실패)는 뒤 보고도 함께 실패해 잘못 끝낸 것으로 적을 수 있어 여기서 멈춘다
  for (const message of classified)
    try {
      await watchOne(message)
    } catch (e) {
      failures.push((e as Error).message)
      if (!(e instanceof PrGone)) break
    }
  if (failures.length) throw new Error([...new Set(failures)].join("; "))
}
