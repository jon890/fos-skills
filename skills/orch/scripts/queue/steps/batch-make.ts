// 묶음을 만든다. 기준 브랜치 위에 구성 PR 을 PR 마다 머지 커밋 하나로 합쳐 임시 브랜치로 push 하고 묶음 PR 을 연다.
// 머지 커밋을 PR 마다 두면 구성 PR 이 저마다 머지됨이 되고 `git revert -m 1 <그 머지 커밋>` 으로 PR 하나만 되돌릴 수 있다.
// 작업 폴더를 만들지 않고 merge-tree 와 commit-tree 로 합친다. 체크아웃한 파일을 건드리지 않아 주 checkout 의 작업 중 변경과 부딪히지 않는다.

import { reviewOnlyLabel } from "../../core/review-only.ts"
import { guardedGit, localPreflight } from "../../lib/pr/guarded-write.ts"
import { BATCH_BRANCH_PREFIX } from "../../core/batch.ts"
import type { Batch, BatchPull } from "../../core/batches.schema.ts"
import { callerGitSshEnv, git as gitIn } from "../../lib/git.ts"
import { failureText, github } from "../../lib/github/port.ts"
import type { GhFailure } from "../../lib/github/types.ts"
import { oneLine } from "../../lib/output.ts"
import { baseHead, fetchPrHead } from "../../lib/pr/conflicts.ts"
import type { MemberView } from "./batch-pick.ts"
import { editBatch, inPhase, nowIso, Regroup, withPull, type BatchRun } from "./batch-record.ts"
import type { StepState } from "./model.ts"
import { git, stop } from "./runtime.ts"

const COMMIT = /^[0-9a-f]{40}$/

// GitHub 호출이 실패한 까닭 한 줄. 명령줄에는 PR 본문까지 들어 있어 gh 가 낸 글을 먼저 쓴다
export const why = (failure: GhFailure): string => oneLine(failure.stderr.trim() || failureText(failure), 200)

export type Made = { ok: true; head: string; tree: string; baseCommit: string } | { ok: false; pr: number; files: string[] }

// GitHub 가 PR 을 머지할 때 만드는 커밋과 같은 글이다. 기록만 보고 어느 PR 인지 알 수 있다
const mergeMessage = (view: MemberView): string => {
  const { pull } = view
  return `Merge pull request #${view.pr} from ${pull?.owner ?? ""}/${pull?.branch ?? ""}\n\n${pull?.title ?? ""}`.trimEnd()
}

// 지금 기준 브랜치에 넘긴 순서로 합친다. 충돌하면 그 PR 을 알리고 끝낸다. 부른 쪽이 그 PR 을 빼고 처음부터 다시 부른다
export function combine(state: StepState, base: string, views: readonly MemberView[]): Made {
  const cwd = state.repoDir
  const env = callerGitSshEnv(cwd, state.caller)
  const from = baseHead(cwd, base, env)
  if (!from.ok) stop(`묶음 기준 브랜치를 받지 못했다: ${from.error}`)
  let tip = from.sha
  let tree = ""
  for (const view of views) {
    const pull = view.pull
    if (!pull) stop(`묶음 #${view.pr} 의 값을 읽지 못했다`)
    const got = fetchPrHead(cwd, { number: view.pr, headRefName: pull.branch, headRefOid: pull.ph, isCrossRepository: pull.cross }, env)
    if (!got.ok) stop(`묶음 ${got.error}`)
    const merged = gitIn(cwd, ["merge-tree", "--write-tree", "--name-only", "--no-messages", tip, pull.ph])
    const [first, ...files] = merged.stdout.split("\n").filter((line) => line)
    // merge-tree 는 없는 커밋을 받아도 1 로 끝난다. 첫 줄에 트리 id 가 있을 때만 충돌이다
    if (merged.code === 1 && COMMIT.test(first ?? "")) return { ok: false, pr: view.pr, files: [...new Set(files)].sort() }
    if (merged.code !== 0 || !COMMIT.test(first ?? "")) stop(`묶음 #${view.pr} 을 합쳐 보지 못했다(종료 코드 ${merged.code}): ${oneLine(merged.stderr, 200)}`)
    tree = first
    const made = gitIn(cwd, ["commit-tree", tree, "-p", tip, "-p", pull.ph, "-m", mergeMessage(view)])
    const commit = made.stdout.trim()
    if (made.code !== 0 || !COMMIT.test(commit)) stop(`묶음 #${view.pr} 의 머지 커밋을 만들지 못했다(종료 코드 ${made.code}): ${oneLine(made.stderr, 200)}`)
    tip = commit
  }
  return { ok: true, head: tip, tree, baseCommit: from.sha }
}

const branchName = (batch: Batch): string => `${BATCH_BRANCH_PREFIX}${batch.id}-${batch.past.length + 1}`

const list = (views: readonly MemberView[]): string => views.map((view) => `#${view.pr}`).join(", ")

// GitHub 가 구성 PR 의 이슈를 닫거나 연결하지 않게 본문에는 닫는 낱말과 PR 제목을 쓰지 않는다
const body = (views: readonly MemberView[]): string =>
  [
    `머지 큐가 ${list(views)} 를 한 번의 CI 로 머지하려고 연 임시 PR 이다.`,
    "",
    "- 이 PR 을 직접 머지하거나 이 브랜치에 push 하지 않는다. CI 가 통과하면 머지 큐가 머지하고 임시 브랜치를 지운다.",
    "- 리뷰와 고칠 것은 위 PR 에 남긴다. 통과하지 못하면 이 PR 은 닫히고 위 PR 은 그대로 남는다.",
  ].join("\n")

// 합친 커밋을 임시 브랜치로 push 한다. push 하기 전에 검사 중으로 적어, 도중에 꺼져도 남은 브랜치를 찾을 수 있다. 임시 브랜치 이름을 준다
export function pushBatch(state: StepState, run: BatchRun, prs: number[], made: Extract<Made, { ok: true }>): string {
  const cwd = state.repoDir
  const { head, tree, baseCommit } = made
  const saved = editBatch(cwd, run.id, (batch) => {
    const [first, ...rest] = batch.pending
    if (first?.join(" ") !== prs.join(" ")) throw new Regroup("묶는 동안 구성 PR 이 빠졌다")
    const cleanup = { ciCancelledAt: null, closedAt: null, branchDeletedAt: null }
    const current: BatchPull = { branch: branchName(batch), pr: null, prs, head, tree, baseCommit, createdAt: nowIso(), rerun: null, merged: null, cleanup }
    return inPhase({ ...batch, pending: rest, current }, "checking")
  })
  const branch = saved.current?.branch ?? ""
  // 임시 커밋이라 저장소의 pre-push 훅을 돌리지 않는다. 검사는 묶음 PR 의 CI 가 한다
  const pushed = guardedGit({ kind: "push", cwd, repo: run.rules.ref, branch, oid: head }, () => git("-c", "core.hooksPath=/dev/null", "push", "-q", "origin", `${head}:refs/heads/${branch}`))
  if (pushed.code !== 0) stop(`묶음 임시 브랜치를 push 하지 못했다(${branch}): ${oneLine(pushed.stderr, 200)}`)
  return branch
}

// 그 브랜치로 열린 PR 의 번호. 없거나 읽지 못하면 null 이다
export function openNumber(branch: string): number | null {
  const found = github().pulls.list({ state: "open", head: branch, fields: "number" }, { cache: false })
  const rows = found.ok && Array.isArray(found.value) ? (found.value as { number: number }[]) : []
  return rows[0]?.number ?? null
}

// 묶음 PR 을 열고 번호를 적는다. 구성 PR 의 라벨을 모두 붙여 라벨을 보고 도는 CI 와 필수 체크가 구성 PR 과 같게 한다.
// again 은 API 한도를 기다린 뒤 다시 부른 것이다. 거절된 요청이 실제로는 받아들여졌을 수 있어 먼저 찾아본다
export function openPull(state: StepState, run: BatchRun, views: readonly MemberView[], branch: string, again: boolean): number {
  const cwd = state.repoDir
  const { ref, policy } = run.rules
  let number = again ? openNumber(branch) : null
  if (number === null) {
    const labels = [...new Set(views.flatMap((view) => view.labels))]
    if (labels.some(reviewOnlyLabel)) stop("점검 전용 라벨은 직접 설정한다")
    localPreflight({ cwd, repo: ref, kind: "create", branch })
    const opened = github().pulls.create(ref, { head: branch, base: policy.defaultBranch, title: `chore: ${list(views)} 를 묶어 머지한다`, body: body(views), labels }, { cwd })
    if (!opened.ok) stop(`묶음 PR 을 열지 못했다(${branch}): ${why(opened.failure)}`)
    number = Number(/\/pull\/(\d+)$/.exec(opened.value.trim().split("\n").pop() ?? "")?.[1] ?? 0) || openNumber(branch)
  }
  if (number === null) stop(`묶음 PR 의 번호를 읽지 못했다(${branch})`)
  const pr = number
  editBatch(cwd, run.id, (batch) => withPull(batch, branch, () => ({ pr })))
  return pr
}
