// 다른 세션, 이 Run 밖, 사람이 머지한 PR 을 기능 폴더로 찾아 보드 기능 항목에 연결한다(docs/features/board/board-follow/design.md 「다른 세션 PR 연결」).
// 사용법: board-follow.ts [--repo DIR] [--board FILE] [--run RUN] [--dry-run] [--since <커밋>]
// 루프 보드 단계(loop/steps/board.ts)가 board-sync 다음에 부르고, 진입점은 `orch board follow` 다.
//
// 한 번 도는 순서:
//   1. 기준 브랜치를 전체 이름(refs/heads/…)으로 origin/<기준> 에 받는다. 이름만 적으면 이름이 같은 태그를 받는다. 실패하면 커서를 그대로 두고 끝낸다. 기준 브랜치는 origin/HEAD, 읽지 못하면 main 이다.
//   2. 커서(연결 기록의 cursor)부터 `origin/<기준>` 의 first-parent 커밋을 읽는다. 처음이면 지금 끝을 커서로 두고 끝낸다.
//      커서가 기준 브랜치의 조상이 아니면(다시 썼다) 지금 끝으로 옮긴다. --since 는 커서 대신 그 커밋부터 본다.
//   3. 새 커밋이 있으면 `gh pr list --state merged` 한 번으로 머지 커밋과 PR 을 짝짓는다. 목록에는 커밋을 넣지 않는다.
//      rebase 머지 판정에 커밋 제목이 필요한 PR 만 `gh pr view <번호> --json commits` 로 읽는다. 없는 커밋은 제목의 번호로 `gh pr view` 한다.
//      번호가 없는 커밋은 건너뛴다. gh 가 실패하면 커서를 옮기지 않는다.
//   4. PR 마다 바꾼 파일(최종, 커밋마다, spec.md 의 바뀐 줄)을 git 으로 읽어 core/feature-link.ts 로 폴더와 단계를 정하고 기록한다.
//      board-sync 와 마무리(finish-pr)가 맡는 PR(merged-pr, auto-undone, worker 줄의 PR 이나 브랜치, 살아 있는 finish-<PR>.pid, 요청 항목)과
//      항목이 생기기 전에 머지된 PR 은 기록하지 않는다. 판정할 파일이 없으면 skipped, 같은 폴더 항목이 둘 이상이면 각 항목에 held 다.
//   5. 항목마다 머지 시각이 가장 이른 pending 을 판정해 하나만 연결한다. 쓰기는 보드 저장소 트랜잭션의 계획 함수(linkPlan, redesignPlan)가
//      잠금 안의 항목이 판정 때와 같은지(줄 지문, 적용 설계 커밋) 보고 저장한다. 다르면 다음 틱에 다시 판정한다.
//      판정이 갈리거나 첫 미완료 기능 단계와 다르거나 보드 저장소가 그 밖의 이유로 거절하면 held 로 두고 BOARD-LINK-HOLD 를 한 번 보낸다.
//      주 Run 이 없으면(--run 없음) 처음 보류한 틱에만 출력하고, 주 Run 이 생긴 틱에 보낸다.
//      held 나 pending 의 PR 이 merged-pr 에 생기면(코디네이터가 직접 붙였다) linked, auto-undone 에 생기면 ignored 로 바꾼다.
//      held 는 그 항목의 첫 미완료 기능 단계가 바뀌거나(many-items 는 후보가 하나로 줄면) pending 으로 돌린다. 알림은 PR 마다 한 번이다.
//   연결 알림(BOARD-AUTO)은 루프 보드 단계가 보드의 되돌리기 기록에서 만든다(lib/board/board-auto-notice.ts). 여기서 보내지 않는다.
// --dry-run 은 보드, 기록, 커서를 쓰지 않고 알림도 보내지 않는다. 판정을 보이려고 연결한 셈 치고 같은 항목의 다음 PR 도 이어서 판정한다.
//   항목 생성 시각을 모르면(createdAt, worker 줄, 처음 본 시각 모두 없음) 지난 머지를 거르지 않는다.
// 출력: PR 마다 `BOARD-FOLLOW <항목> PR #<N> link <단계>[ -> <더한 단계>]|held <이유> <판정 단계>/<첫 미완료 기능 단계>|skip|wait handed-off`, 끝 줄 `BOARD-FOLLOW-DONE <연결 수>`.
//   fetch 나 gh 가 실패하면 `BOARD-FOLLOW-SKIP <이유>` 를 내고 0 이다. 종료 코드: 0 성공, 1 보드나 기록을 읽거나 쓰지 못했다, 2 사용법 오류.
import { existsSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { boardHelp } from "../lib/help/board.ts"
import { linesRev } from "../../../../modules/work-board/item.ts"
import { designNewer, designTable } from "../lib/board/design-table.ts"
import { hasPrRows } from "../../../../modules/work-board/pr-rows.ts"
import {
  featureFolders,
  firstOpenFeatureStep,
  holdText,
  linkStages,
  linkVerdict,
  markPathOnly,
  normalizeFolder,
  stageLabel,
  type FileChange,
  type HoldReason,
  type LinkInput,
  type LinkPlan,
  type SpecChange,
  type StageName,
} from "../core/feature-link.ts"
import { prNumbers, type BoardItem, type BoardStep } from "../core/board.ts"
import { boardWorkerRows } from "../core/board-workers.ts"
import { featureStageOfLine } from "../core/feature-stages.ts"
import { itemSteps, readBoard } from "../lib/board/board.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { featureLinkOp, redesignOp } from "../lib/board/board-ops.ts"
import { find, undonePrs } from "../../../../modules/work-board/ops.ts"
import { transact, type BoardOp, type PurePlan, type TxResult } from "../../../../modules/work-board/store.ts"
import type { FollowState, LinkRecord } from "../lib/board/board-follow.schema.ts"
import { peekFollowState, setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { ignoredPrs } from "../lib/board/board-unmatched.ts"
import { followAuto, hasFeaturePr, rowChangeLines } from "../lib/board/feature-advance.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { defaultBase, git, mainCheckout } from "../lib/git.ts"
import { pathOf } from "../lib/paths.ts"
import { baseRefspec, retryRefLock } from "../lib/pr/merge-readiness.ts"
import { pidFileAlive } from "../lib/process.ts"
import { deliveryRequestItems } from "../lib/coordinator/requests.ts"
import { sendNotice } from "../lib/coordinator/run-notice.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { loopCaller } from "../lib/coordinator/main-guard-context.ts"

const USAGE = "사용법: board-follow.ts [--repo <폴더>] [--board <파일>] [--run <Run>] [--dry-run] [--since <커밋>] [--not-main <이유>]"

// 한글 같은 경로를 따옴표와 이스케이프 없이 받는다. 기능 폴더 이름과 그대로 비교하기 위해서다
const RAW_PATHS = ["-c", "core.quotePath=false"]
const LIST_LIMIT = 50
const NOT_A_PR = /Could not resolve to a PullRequest|no pull requests? found|not found/i
// 목록에 commits 를 넣으면 PR 수와 커밋 노드가 곱해져 GitHub 조회 노드 상한(500,000)을 넘는다. 칸을 줄여 상한 바로 아래에 맞추지 않는다.
const LIST_FIELDS = "number,mergedAt,mergeCommit,headRefName,body"
const VIEW_FIELDS = "number,state,mergedAt,mergeCommit,headRefName,body"

type MergedPr = { number: string; mergedAt: string; commit: string; head: string; body: string; headlines: string[] }
type Send = (kind: string, pr: number | null, text: string, run: string | null) => void
export type FollowOptions = { repo: string; board?: string; run?: string | null; dryRun?: boolean; since?: string; send?: Send; out?: (line: string) => void; now?: () => Date; lockWaitMs?: number }

export const holdLine = (id: string, pr: string, reason: string, current: string | null | undefined) =>
  `BOARD-LINK-HOLD ${id} PR #${pr}: ${reason}${current ? ` (첫 미완료 기능 단계 ${current})` : ""}, 무시: orch board ignore ${id} ${pr}`

function nameStatus(text: string): FileChange[] {
  return text.split("\n").flatMap((line) => {
    const [status, ...paths] = line.split("\t")
    if (!status || !paths.length) return []
    // 이름 바꾸기와 복사는 옛 경로를 지운 것, 새 경로를 더한 것으로 본다
    if (/^[RC]/.test(status) && paths.length === 2) return [...(status.startsWith("R") ? [{ status: "D", path: paths[0] }] : []), { status: "A", path: paths[1] }]
    return [{ status, path: paths[0] }]
  })
}

// `git diff -U0` 의 새 쪽 줄 번호와 이전 쪽(지우거나 바꾼) 줄 번호
function changedLines(diff: string): { lines: number[]; removed: number[] } {
  const lines: number[] = []
  const removed: number[] = []
  const range = (start: string, count: string | undefined, into: number[]) => {
    for (let i = 0; i < (count === undefined ? 1 : Number(count)); i++) into.push(Number(start) + i)
  }
  for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    range(match[1], match[2], removed)
    range(match[3], match[4], lines)
  }
  return { lines, removed }
}

// folders 는 보드 기능 항목이 가리키는 폴더다. 그 아래에서 옮기거나 경로만 고친 문서를 가려낸다
function linkInput(root: string, pr: MergedPr, folders: string[]): LinkInput | null {
  const commit = pr.commit
  const parents = git(root, ["rev-list", "--parents", "-n", "1", commit])
  if (parents.code !== 0) return null
  const ids = parents.stdout.trim().split(/\s+/).slice(1)
  if (!ids.length) return null
  // 부모가 하나인 커밋은 커밋 합치기나 rebase 머지다. PR 커밋이 둘 이상이고 기준 브랜치의 직전 커밋 제목들이 PR 커밋 제목과 차례로 같으면
  // rebase 머지로 보고 그 커밋들 전체를 PR 범위로 읽는다. 아니면 커밋 합치기라 이 커밋 하나다
  let start = `${commit}^1`
  let rebased = false
  if (ids.length === 1 && pr.headlines.length > 1) {
    const last = git(root, ["log", "--first-parent", "--format=%H%x00%s", "-n", String(pr.headlines.length), commit])
    const rows =
      last.code === 0
        ? last.stdout
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split("\u0000"))
            .reverse()
        : []
    if (rows.length === pr.headlines.length && rows.every(([, subject], i) => subject === pr.headlines[i])) {
      start = `${rows[0][0]}^1`
      rebased = true
    }
  }
  const final = git(root, [...RAW_PATHS, "diff", "--no-renames", "--name-status", start, commit])
  if (final.code !== 0) return null
  const contents = new Map<string, string>()
  let unread = false
  const finalFiles = markPathOnly(nameStatus(final.stdout), folders.map(normalizeFolder).filter(Boolean), (side, path) => {
    const object = `${side === "old" ? start : commit}:${path}`
    const known = contents.get(object)
    if (known !== undefined) return known
    const shown = git(root, ["show", object])
    if (shown.code !== 0) unread = true
    contents.set(object, shown.stdout)
    return shown.stdout
  })
  if (unread) return null
  let commitFiles: FileChange[] = []
  if (ids.length > 1 || rebased) {
    const log = git(root, [...RAW_PATHS, "log", "--no-renames", "--format=", "--name-status", ids.length > 1 ? `${commit}^1..${commit}^2` : `${start}..${commit}`])
    if (log.code !== 0) return null
    commitFiles = nameStatus(log.stdout)
  }
  const specs: Record<string, SpecChange> = {}
  for (const file of finalFiles) {
    if (!/^docs\/features\/.+\/spec\.md$/.test(file.path) || file.status.startsWith("D")) continue
    const text = git(root, ["show", `${commit}:${file.path}`])
    const diff = git(root, [...RAW_PATHS, "diff", "-U0", start, commit, "--", file.path])
    if (text.code !== 0 || diff.code !== 0) return null
    const { lines, removed } = changedLines(diff.stdout)
    const added = file.status.startsWith("A")
    const old = added ? null : git(root, ["show", `${start}:${file.path}`])
    if (old && old.code !== 0) return null
    specs[file.path] = { added, changedLines: lines, text: text.stdout, ...(old ? { oldText: old.stdout, removedLines: removed } : {}) }
  }
  return { finalFiles, commitFiles, body: pr.body, specs }
}

// 항목이 생긴 시각(ms). createdAt, 가장 이른 worker 줄 at, 처음 본 시각 순이다. 모르면 null
function createdAt(item: BoardItem, state: FollowState): number | null {
  // worker 줄 시각은 시간대 꼴이 섞일 수 있어 시각으로 바꿔 가장 이른 값을 쓴다
  const rows = boardWorkerRows(item)
    .map((row) => Date.parse(String(row.at ?? "")))
    .filter(Number.isFinite)
  const values = [Date.parse(String(item.createdAt ?? "")), rows.length ? Math.min(...rows) : NaN, Date.parse(String(state.since[item.id] ?? ""))]
  return values.find(Number.isFinite) ?? null
}

// board-sync 나 마무리가 맡는 PR 이면 그 이유
// 마무리(finish-pr), 요청 항목, worker 줄이 그 PR 을 맡는지. 기록할 때와 대기 기록을 연결하기 직전에 함께 본다
function handedOff(root: string, item: BoardItem, pr: string, requests: Set<string>): boolean {
  if (requests.has(item.id) || hasFeaturePr(item, pr)) return true
  if (boardWorkerRows(item).some((row) => String(row.pr ?? "") === pr)) return true
  return pidFileAlive(join(pathOf("queue", root), `finish-${pr}.pid`))
}

function handled(root: string, item: BoardItem, pr: MergedPr, requests: Set<string>): boolean {
  if (prNumbers(item["merged-pr"]).has(pr.number) || prNumbers(item["auto-undone"]).has(pr.number)) return true
  if (pr.head && boardWorkerRows(item).some((row) => row.branch === pr.head)) return true
  return handedOff(root, item, pr.number, requests)
}

// 연결 대상으로 보는 상태
const followed = (item: Record<string, unknown>): boolean => item.status === "doing" || item.status === "wait"

// 끝낼 단계가 마지막 구현 단계이고 그 단계를 맡은 worker 줄이 아직 머지 전이면 PR 만 잇고 단계는 두는 계획으로 바꾼다.
// 걸린 PR 이 merged-pr 에 없거나, PR 없이 작업 중인 줄이다. 항목에서 제외한 PR(ignored)이 걸린 줄은 기다리지 않는다. worker PR 의 머지 반영(core/feature-stages.ts 의 implementationHold)과 같은 규칙이다
function heldPlan(item: BoardItem, steps: BoardStep[], plan: LinkPlan, ignored: Set<string>): LinkPlan {
  const finals = steps.filter((step) => {
    const stage = plan.done.includes(step.number) ? featureStageOfLine(step.text) : undefined
    return stage?.name === "implementation" && stage.part === stage.total
  })
  const numbers = finals.map((step) => String(step.number))
  const merged = new Set([...prNumbers(item["merged-pr"]), ...ignored])
  const waiting = boardWorkerRows(item).some(
    (row) => !row["feature-report"] && Boolean(row["feature-steps"]?.split(",").some((number) => numbers.includes(number))) && (row.pr ? !merged.has(String(row.pr)) : row.status === "working"),
  )
  return waiting ? { ...plan, done: plan.done.filter((number) => !numbers.includes(String(number))), add: null, status: "doing", lastStage: false } : plan
}

// 연결 쓰기의 계획 함수. 잠금 안에서 받은 항목의 줄 지문이 판정 때(rev)와 다르면 다음 틱에 다시 판정한다.
// 지문은 orch 가 직접 비교하고 동작에는 넣지 않는다(지문은 CLI 에만 둔다, 설계 DECISION7). 대신 board.ts 가 지문을 보기 전에
// 바뀐 것 없이 끝내던 경우(이미 merged-pr 나 되돌린 PR, 보고를 이미 반영한 worker 줄)는 먼저 보고 동작을 그대로 넘긴다.
// 항목이 없으면 동작을 그대로 넘겨 저장소가 「항목이 없다」 로 거절하게 한다
export function linkPlan(id: string, op: BoardOp, rev: string): PurePlan {
  if (op.kind !== "feature-advance") throw new Error(`연결 쓰기는 feature-advance 동작이어야 한다: ${op.kind}`)
  return (fresh) => {
    const item = find(fresh, id)
    if (!item) return [op]
    const merged = new Set(String(item["merged-pr"] ?? "").match(/\d+/g) ?? [])
    const reported =
      op.report !== undefined && (Array.isArray(item.workers) ? (item.workers as Record<string, unknown>[]) : []).some((row) => row.dispatch === op.report && row["feature-report"] === "done")
    if ((op.pr && (merged.has(op.pr) || undonePrs(item).includes(op.pr))) || reported) return [op]
    if (linesRev(item) !== rev) return { refuse: { kind: "retry-later", message: `읽은 뒤 ${id} 의 줄이 바뀌어 저장하지 않았다` } }
    // 연결은 상태를 작업 중으로 바꾼다. 그 사이 닫았거나 결정 대기로 바꾼 항목을 되돌리지 않는다
    if (!followed(item)) return { refuse: { kind: "retry-later", message: `읽은 뒤 ${id} 의 상태가 바뀌어 저장하지 않았다` } }
    return [op]
  }
}

// 재설계 쓰기의 계획 함수. 잠금 안에서 받은 항목의 적용 설계 커밋이 판정 때(applied)와 다르면 다음 틱에 다시 판정한다.
// board.ts 가 먼저 끝내던 경우(같은 설계 커밋, 되돌린 PR)는 동작을 그대로 넘긴다
export function redesignPlan(id: string, op: BoardOp, applied: string): PurePlan {
  if (op.kind !== "pr-rows-apply") throw new Error(`재설계 쓰기는 pr-rows-apply 동작이어야 한다: ${op.kind}`)
  return (fresh) => {
    const item = find(fresh, id)
    if (!item) return [op]
    if (item["pr-rows-design"] === op.design || (op.pr && undonePrs(item).includes(op.pr))) return [op]
    if (String(item["pr-rows-design"] ?? "") !== applied) return { refuse: { kind: "retry-later", message: `읽은 뒤 ${id} 의 설계 반영이 바뀌어 저장하지 않았다` } }
    // 새 줄이 생기면 끝난 항목도 다시 열린다. 그 사이 닫았거나 결정 대기로 바꾼 항목은 고치지 않는다
    if (!followed(item)) return { refuse: { kind: "retry-later", message: `읽은 뒤 ${id} 의 상태가 바뀌어 저장하지 않았다` } }
    return [op]
  }
}

// 판정 뒤 보드가 바뀌어 저장하지 않은 거절이다. 다음 틱에 다시 판정한다
const retryLater = (result: Extract<TxResult, { ok: false }>) => ["retry-later", "conflict"].includes(result.refusal.kind)

// PR 나눔 표를 적용했으면 생긴 줄과 남긴 줄을 로그 줄로 만든다
function changeLines(id: string, result: Extract<TxResult, { ok: true }>): string[] {
  return result.outcomes.flatMap((outcome) => (outcome.value ? rowChangeLines(id, JSON.stringify(outcome.value)) : []))
}

// 거절이면 held refused 에 남길 글이다. 경고가 있으면 첫 경고, 없으면 거절 글의 첫 줄이다
function refusedDetail(result: Extract<TxResult, { ok: false }>): string {
  const message = result.warnings[0]?.message ?? result.refusal.message
  return (result.refusal.kind === "busy" ? message.replace("파일 잠금을", "보드 잠금을") : message).trim().split("\n")[0]
}

function parentIds(root: string, sha: string): string[] | null {
  const parents = git(root, ["rev-list", "--parents", "-n", "1", sha])
  if (parents.code !== 0) return null
  return parents.stdout.trim().split(/\s+/).slice(1).filter(Boolean)
}

// 커밋 제목은 rebase 범위가 커밋 여러 개일 때만 필요하다. 부모가 하나가 아니면 머지 커밋이라 필요 없다.
// 부모가 하나여도 직전 커밋이 다른 PR 의 머지이거나, 직전 커밋의 부모가 하나가 아니면(머지 커밋이나 루트) 이 커밋 하나로 끝난다.
// 직전 커밋도 부모가 하나면 그 커밋이 rebase 머지의 앞 커밋일 수 있어 제목을 읽는다.
function needsRebaseTitles(root: string, sha: string, mergeShas: Set<string>): boolean {
  const ids = parentIds(root, sha)
  if (!ids || ids.length !== 1 || mergeShas.has(ids[0])) return false
  return parentIds(root, ids[0])?.length === 1
}

function readCommitTitles(root: string, number: string): string[] | null {
  const one = jsonResult<{ commits?: unknown }>(github().pulls.viewJson(number, "commits", { cwd: root }))
  if (!one.ok || !Array.isArray(one.data?.commits) || one.data.commits.length === 0) return null
  return one.data.commits.map((commit) => String((commit as { messageHeadline?: unknown })?.messageHeadline ?? ""))
}

// 머지 커밋마다 PR. null 이면 gh 조회가 실패했다
function mergedPrs(root: string, base: string, tip: string, commits: { sha: string; subject: string }[]): MergedPr[] | null {
  type Row = { number?: unknown; mergedAt?: unknown; mergeCommit?: { oid?: unknown } | null; headRefName?: unknown; body?: unknown; state?: unknown }
  const list = jsonResult<Row[]>(
    github().pulls.list(
      { state: "merged", base: base, limit: LIST_LIMIT, fields: LIST_FIELDS }, // 공유 캐시(60초)가 새 머지 전의 목록을 돌려주면 번호 없는 rebase PR 이 빠진 채 커서가 넘어간다. 끝 커밋을 열쇠에 넣어 새 커밋마다 새로 읽는다
      { cwd: root, cacheKey: `board-follow:${tip}`, ttlSeconds: () => 60 },
    ),
  )
  if (!list.ok || !Array.isArray(list.data)) return null
  const mergeShas = new Set(list.data.flatMap((row) => (typeof row.mergeCommit?.oid === "string" ? [row.mergeCommit.oid] : [])))
  const toPr = (row: Row, sha: string): MergedPr | null => {
    const headlines = needsRebaseTitles(root, sha, mergeShas) ? readCommitTitles(root, String(row.number)) : []
    if (headlines === null) return null
    return { number: String(row.number), mergedAt: String(row.mergedAt ?? ""), commit: sha, head: String(row.headRefName ?? ""), body: String(row.body ?? ""), headlines }
  }
  const bySha = new Map(list.data.flatMap((row) => (typeof row.mergeCommit?.oid === "string" ? [[row.mergeCommit.oid, row] as const] : [])))
  const found: MergedPr[] = []
  for (const { sha, subject } of commits) {
    const row = bySha.get(sha)
    if (row) {
      const pr = toPr(row, sha)
      if (!pr) return null
      found.push(pr)
      continue
    }
    const number = /^Merge pull request #(\d+)/.exec(subject)?.[1] ?? /\(#(\d+)\)\s*$/.exec(subject)?.[1]
    if (!number) {
      // 목록이 한도까지 찼으면 목록 밖의 rebase PR 일 수 있어 SHA 로 찾는다. 찾지 못한 커밋(직접 push, rebase 중간 커밋)은 건너뛴다
      if (list.data.length < LIST_LIMIT) continue
      const search = jsonResult<Row[]>(github().pulls.list({ state: "merged", base: base, search: sha, limit: 5, fields: LIST_FIELDS }, { cwd: root, prHistory: false }))
      if (!search.ok || !Array.isArray(search.data)) return null
      const hit = search.data.find((one) => one.mergeCommit?.oid === sha)
      if (!hit) continue
      const pr = toPr(hit, sha)
      if (!pr) return null
      found.push(pr)
      continue
    }
    const one = jsonResult<Row>(github().pulls.viewJson(number, VIEW_FIELDS, { cwd: root }))
    // 제목의 번호가 PR 이 아니면(직접 push 한 커밋이 이슈 번호로 끝난다) 그 커밋만 건너뛴다. 일시 장애만 커서를 멈춘다
    if (!one.ok && NOT_A_PR.test(one.error)) continue
    if (!one.ok) return null
    if (one.data?.state === "MERGED" && one.data.mergeCommit?.oid === sha) {
      const pr = toPr(one.data, sha)
      if (!pr) return null
      found.push(pr)
    }
  }
  return found
}

export function followTick(options: FollowOptions): number {
  const out = options.out ?? ((line: string) => console.log(line))
  const send = options.send ?? ((kind: string, pr: number | null, text: string, runId: string | null) => sendNotice(kind, pr, text, runId))
  const now = options.now ?? (() => new Date())
  const dryRun = Boolean(options.dryRun)
  const lockWaitMs = options.lockWaitMs ?? 5000
  const root = mainCheckout(options.repo)
  const board = options.board ? resolve(options.board) : boardPath(root)
  if (!existsSync(board)) {
    out("BOARD-FOLLOW-DONE 0")
    return 0
  }
  const base = defaultBase(root) ?? "main"
  const fetched = retryRefLock(() => git(root, ["fetch", "-q", "origin", baseRefspec(base)], { timeoutMs: 60_000 }))
  if (fetched.code !== 0) {
    out(`BOARD-FOLLOW-SKIP fetch: ${(fetched.stderr || fetched.stdout).trim().split("\n")[0] || `종료 코드 ${fetched.code}`}`)
    return 0
  }
  const tipRun = git(root, ["rev-parse", `refs/remotes/origin/${base}`])
  if (tipRun.code !== 0) {
    out(`BOARD-FOLLOW-SKIP origin/${base} 를 읽지 못했다`)
    return 0
  }
  const tip = tipRun.stdout.trim()

  let items: BoardItem[]
  let state: FollowState
  try {
    items = readBoard(board)
    state = peekFollowState(root)
  } catch (e) {
    process.stderr.write(`board-follow: 보드나 연결 기록을 읽지 못했다: ${(e as Error).message}\n`)
    return 1
  }
  const features = items.filter((item) => followed(item) && typeof item.feature === "string" && item.feature && item["feature-repo"] && resolve(String(item["feature-repo"])) === root)
  const stamp = now().toISOString()

  // 2. 새 커밋
  const start = options.since ?? state.cursor
  let commits: { sha: string; subject: string }[] = []
  let moveTo: string | null = tip
  if (start) {
    const ancestor = git(root, ["merge-base", "--is-ancestor", start, tip]).code === 0
    if (ancestor) {
      const log = git(root, ["log", "--first-parent", "--reverse", "--format=%H%x00%s", `${start}..${tip}`])
      if (log.code !== 0) {
        out(`BOARD-FOLLOW-SKIP git log: ${log.stderr.trim().split("\n")[0]}`)
        return 0
      }
      commits = log.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [sha, subject] = line.split("\u0000")
          return { sha, subject: subject ?? "" }
        })
    } else if (options.since) {
      out(`BOARD-FOLLOW-SKIP ${options.since} 는 origin/${base} 의 조상이 아니다`)
      return 0
    }
  }

  // 3, 4. 새 머지 PR 판정과 기록. 보드 기능 항목이 없으면 gh 를 부르지 않는다
  const found: { id: string; pr: string; record: LinkRecord }[] = []
  const requests = deliveryRequestItems(root)
  if (commits.length && features.length) {
    const prs = mergedPrs(root, base, tip, commits)
    if (prs === null) {
      out("BOARD-FOLLOW-SKIP gh 조회가 실패해 커서를 옮기지 않았다")
      return 0
    }
    const folderOf = (item: BoardItem) => normalizeFolder(String(item.feature))
    for (const pr of prs) {
      const input = linkInput(root, pr, features.map(folderOf))
      if (!input) {
        out(`BOARD-FOLLOW-SKIP PR #${pr.number} 의 바꾼 파일을 읽지 못해 커서를 옮기지 않았다`)
        moveTo = null
        break
      }
      const { folders, source } = featureFolders(input, features.map(folderOf))
      if (!source) continue
      for (const folder of folders) {
        const owners = features.filter((item) => folderOf(item) === folder)
        const stages = linkStages(input, folder, source)
        for (const item of owners) {
          if (state.prs[item.id]?.[pr.number] || handled(root, item, pr, requests)) continue
          // 생성 시각을 모르는 항목은 지금 처음 본 것으로 친다. dry-run 은 지난 사례를 재현하려고 거르지 않는다
          const created = createdAt(item, state) ?? (dryRun ? null : Date.parse(stamp))
          if (created !== null && Date.parse(pr.mergedAt) < created) continue
          const record: LinkRecord = !stages.length
            ? { state: "skipped", mergedAt: pr.mergedAt, stages, notified: null }
            : owners.length > 1
              ? { state: "held", reason: "many-items", mergedAt: pr.mergedAt, commit: pr.commit, stages, stage: null, notified: null }
              : { state: "pending", mergedAt: pr.mergedAt, commit: pr.commit, stages, notified: null }
          found.push({ id: item.id, pr: pr.number, record })
          if (record.state === "skipped") out(`BOARD-FOLLOW ${item.id} PR #${pr.number} skip`)
        }
      }
    }
  }

  // 5. 연결과 알림. 기록은 잠금 안에서 다시 읽은 것에 합친다
  let linked = 0
  const auto = followAuto(root)
  const notices: { id: string; pr: string; text: string; ids?: string[] }[] = []
  // 이 틱 앞에 이미 보류였던 기록. 주 Run 이 없으면 알림을 보내지 못해 notified 가 비므로, 로그에 틱마다 되풀이하지 않게 여기서 거른다
  const heldBefore = (id: string, pr: string): boolean => state.prs[id]?.[pr]?.state === "held"
  const work = (current: FollowState) => {
    if (!dryRun) {
      if (moveTo) current.cursor = moveTo
      for (const item of features) {
        if (createdAt(item, current) === null && !Object.hasOwn(current.since, item.id)) {
          Object.defineProperty(current.since, item.id, { value: stamp, enumerable: true, configurable: true, writable: true })
        }
      }
      // 틱이 보드를 읽은 뒤 인계로 받은 항목의 기록을 지우지 않게 지금 보드로 정한다. 읽기는 보드 잠금을 잡지 않는다.
      // 항목을 더하는 쪽은 보드를 먼저 쓰고 기록을 적으므로, 이 잠금 안에서 보이는 기록의 항목은 보드에 이미 있다
      const ids = new Set(readBoard(board).map((item) => item.id))
      for (const id of Object.keys(current.prs)) if (!ids.has(id)) delete current.prs[id]
      for (const id of Object.keys(current.since)) if (!ids.has(id)) delete current.since[id]
    }
    for (const { id, pr, record } of found) {
      if (current.prs[id]?.[pr]) continue
      setRecord(current, id, pr, { ...record })
      if (record.state === "held") out(`BOARD-FOLLOW ${id} PR #${pr} held many-items ${record.stages.join("+") || "-"}/-`)
    }
    for (const item of features) {
      const records = current.prs[item.id]
      if (!records) continue
      for (const [pr, record] of Object.entries(records)) {
        // 연결 쓰기 뒤 기록을 고치기 전에 멈췄으면 보드의 merged-pr 로 고친다(코디네이터가 직접 붙인 held 도 같다). 되돌린 PR 은 다시 붙이지 않는다
        if ((record.state === "pending" || record.state === "held") && prNumbers(item["merged-pr"]).has(pr)) record.state = "linked"
        if ((record.state === "pending" || record.state === "held") && prNumbers(item["auto-undone"]).has(pr)) record.state = "ignored"
      }
      // 대기나 보류가 없는 항목은 단계 목록을 읽지 않는다. 이 일은 연결 기록 잠금 안에서 돈다
      if (!Object.values(records).some((record) => record.state === "pending" || record.state === "held")) continue
      let steps: BoardStep[] = itemSteps(item)
      const owners = features.filter((one) => normalizeFolder(String(one.feature)) === normalizeFolder(String(item.feature))).length
      const currentStage = stageLabel(firstOpenFeatureStep(steps)?.stage)
      for (const [, record] of Object.entries(records)) {
        if (record.state === "held" && (record.reason === "many-items" ? owners <= 1 : record.stage !== currentStage)) record.state = "pending"
      }
      const pending = Object.entries(records)
        .filter(([, record]) => record.state === "pending")
        .sort(([a, x], [b, y]) => (Date.parse(x.mergedAt) || 0) - (Date.parse(y.mergedAt) || 0) || Number(a) - Number(b))
      const rev = linesRev(item)
      for (const [pr, record] of pending) {
        // 기록한 뒤 마무리가 시작됐으면 배포를 기다리는 동안 그쪽이 항목을 맡는다. 머지 순서를 지키려고 이 항목은 다음 틱으로 미룬다
        if (handedOff(root, item, pr, requests)) {
          out(`BOARD-FOLLOW ${item.id} PR #${pr} wait handed-off`)
          break
        }
        const verdict =
          owners > 1 ? { kind: "hold" as const, reason: "many-items" as HoldReason, current: currentStage } : linkVerdict(record.stages as StageName[], steps, hasPrRows(item), { pr, auto })
        if (verdict.kind === "skip") {
          record.state = "skipped"
          continue
        }
        if (verdict.kind === "hold") {
          Object.assign(record, { state: "held", reason: verdict.reason, stage: verdict.current })
          out(`BOARD-FOLLOW ${item.id} PR #${pr} held ${verdict.reason} ${record.stages.join("+") || "-"}/${verdict.current ?? "-"}`)
          continue
        }
        // 설계 머지는 머지 커밋의 PR 나눔 표를 읽는다. 읽지 못하면 다음 틱에 다시 읽고, 표가 깨졌으면 보류로 알린다
        let table: { rows: unknown[]; commit: string } | undefined
        if (verdict.kind === "redesign" || verdict.stage === "technical-design") {
          const read = designTable(root, pr, String(item.feature), record.commit)
          if (read.kind === "unreadable") {
            process.stderr.write(`board-follow: ${read.reason}. PR #${pr} 를 다음 틱에 다시 읽는다\n`)
            break
          }
          if (read.kind === "invalid") {
            Object.assign(record, { state: "held", reason: "refused", detail: `PR 나눔 표를 읽지 못했다. ${read.problems[0] ?? ""}`.trim(), stage: currentStage })
            out(`BOARD-FOLLOW ${item.id} PR #${pr} held refused ${record.stages.join("+") || "-"}/${currentStage ?? "-"}`)
            continue
          }
          // 이미 적용한 설계보다 옛 커밋의 표는 적용하지 않는다
          if (read.kind === "valid" && designNewer(root, item["pr-rows-design"], read.commit)) table = { rows: read.rows, commit: read.commit }
        }
        if (verdict.kind === "redesign") {
          // 표가 없거나 옛 커밋이면 이미 적용한 표를 유지한다
          if (!table) {
            record.state = "skipped"
            out(`BOARD-FOLLOW ${item.id} PR #${pr} skip`)
            continue
          }
          out(`BOARD-FOLLOW ${item.id} PR #${pr} link pr-rows`)
          if (dryRun) {
            linked++
            continue
          }
          const applied = String(item["pr-rows-design"] ?? "")
          const wrote = transact(board, redesignPlan(item.id, redesignOp(item.id, pr, table), applied), { waitMs: lockWaitMs })
          if (wrote.ok) {
            record.state = "linked"
            linked++
            for (const line of changeLines(item.id, wrote)) out(line)
            break
          }
          if (retryLater(wrote)) {
            process.stderr.write(`board-follow: ${item.id} 의 PR 줄이 바뀌어 PR #${pr} 를 다음 틱에 다시 판정한다\n`)
            break
          }
          Object.assign(record, { state: "held", reason: "refused", detail: refusedDetail(wrote), stage: currentStage })
          out(`BOARD-FOLLOW ${item.id} PR #${pr} held refused ${record.stages.join("+") || "-"}/${currentStage ?? "-"}`)
          break
        }
        const plan = heldPlan(item, steps, verdict.plan, ignoredPrs(root, item, current.prs))
        out(`BOARD-FOLLOW ${item.id} PR #${pr} link ${verdict.stage}${table ? " -> pr-rows" : plan.add ? ` -> ${plan.add.replace(/^\[(?:auto|ask)\] 기능 | \(앞 사건[^)]*\)$/g, "")}` : ""}`)
        if (dryRun) {
          // 판정을 이어서 보이려고 반영한 셈 친다
          linked++
          const done = new Set(plan.done)
          steps = steps.map((step) => (done.has(step.number) ? { ...step, done: true } : step))
          if (plan.add) steps = [...steps, { number: Math.max(0, ...steps.map((step) => step.number)) + 1, done: false, text: `${Math.max(0, ...steps.map((step) => step.number)) + 1}. ${plan.add}` }]
          continue
        }
        const wrote = transact(board, linkPlan(item.id, featureLinkOp(item.id, pr, plan, table), rev), { waitMs: lockWaitMs })
        if (wrote.ok) {
          record.state = "linked"
          linked++
          for (const line of changeLines(item.id, wrote)) out(line)
          break
        }
        // 줄 지문이 바뀌었으면 다음 틱에 다시 판정한다. 그 밖의 거절은 같은 PR 이 뒤 머지를 막지 않게 보류로 두고 한 번 알린다
        if (retryLater(wrote)) {
          process.stderr.write(`board-follow: ${item.id} 의 줄이 바뀌어 PR #${pr} 를 다음 틱에 다시 판정한다\n`)
          break
        }
        Object.assign(record, { state: "held", reason: "refused", detail: refusedDetail(wrote), stage: currentStage })
        out(`BOARD-FOLLOW ${item.id} PR #${pr} held refused ${record.stages.join("+") || "-"}/${currentStage ?? "-"}`)
        break
      }
    }
    // 같은 폴더 항목이 둘 이상이라 기록만 남긴 held 도 알린다
    // 아직 알리지 못한 보류(처음 보류했거나 앞 틱의 전송이 실패했다)를 틱마다 모은다
    for (const item of features) {
      for (const [pr, record] of Object.entries(current.prs[item.id] ?? {})) {
        if (record.state !== "held" || record.notified || record.reason === "many-items") continue
        const reason = (record.reason ?? "stage-mismatch") as HoldReason
        const text = reason === "refused" && record.detail ? `${holdText.refused}: ${record.detail}` : (holdText[reason] ?? String(record.reason))
        notices.push({ id: item.id, pr, text: holdLine(item.id, pr, text, record.stage) })
      }
    }
    // 항목이 둘 이상인 보류의 알림은 PR 마다 한 번이라, 후보 가운데 하나라도 알렸으면 보내지 않고 보내면 후보 모두에 적는다
    const many = new Map<string, string[]>()
    for (const [id, records] of Object.entries(current.prs)) {
      for (const [pr, record] of Object.entries(records)) {
        if (record.state === "held" && record.reason === "many-items") many.set(pr, [...(many.get(pr) ?? []), id])
      }
    }
    for (const [pr, ids] of many) {
      if (ids.some((id) => current.prs[id]?.[pr]?.notified)) continue
      // 무시 명령은 항목마다 하나다. ignore 는 항목 하나와 PR 하나를 받는다
      notices.push({
        id: ids.join(", "),
        pr,
        ids,
        text: `BOARD-LINK-HOLD ${ids.join(", ")} PR #${pr}: ${holdText["many-items"]}, 무시: ${ids.map((id) => `orch board ignore ${id} ${pr}`).join("; ")}`,
      })
    }
  }
  try {
    if (dryRun) work(structuredClone(state))
    else updateFollowState(root, work)
  } catch (e) {
    process.stderr.write(`board-follow: 연결 기록을 쓰지 못했다: ${(e as Error).message}\n`)
    return 1
  }

  // 알림은 기록을 쓴 뒤 보내고, 보낸 것만 notified 를 적는다
  const sent: { ids: string[]; pr: string }[] = []
  for (const notice of notices) {
    if (dryRun || !options.run) {
      if (dryRun || !(notice.ids ?? [notice.id]).some((id) => heldBefore(id, notice.pr))) out(notice.text)
      continue
    }
    try {
      send("BOARD-LINK-HOLD", Number(notice.pr), notice.text, options.run)
      sent.push({ ids: notice.ids ?? [notice.id], pr: notice.pr })
    } catch (e) {
      process.stderr.write(`NOTICE-FAIL BOARD-LINK-HOLD ${(e as Error).message}\n`)
    }
  }
  if (sent.length) {
    try {
      updateFollowState(root, (current) => {
        for (const { ids, pr } of sent)
          for (const id of ids) {
            const record = current.prs[id]?.[pr]
            if (record) record.notified = stamp
          }
      })
    } catch (e) {
      process.stderr.write(`board-follow: 알림 기록을 쓰지 못했다: ${(e as Error).message}\n`)
    }
  }
  out(`BOARD-FOLLOW-DONE ${linked}`)
  return 0
}

export function main(argv: string[]): number {
  let values
  try {
    values = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        ...MAIN_GUARD_OPTIONS,
        repo: { type: "string" },
        board: { type: "string" },
        run: { type: "string" },
        "dry-run": { type: "boolean" },
        since: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }).values
  } catch (e) {
    process.stderr.write(`${USAGE}\n${(e as Error).message}\n`)
    return 2
  }
  if (values.help) {
    console.log(boardHelp("follow", []))
    return 0
  }
  const repo = resolve(values.repo ?? ".")
  if (!values["dry-run"]) {
    // 보드를 쓰므로 board-sync 와 같은 주 Run 확인을 거친다. 루프 한 틱이면 --repo 기준, 아니면 보드 파일이 든 저장소 기준이다
    let board: string
    try {
      board = values.board ? resolve(values.board) : boardPath(mainCheckout(repo))
    } catch (e) {
      process.stderr.write(`board-follow: ${(e as Error).message}\n`)
      return 2
    }
    const target = loopCaller(mainCheckout(repo)) ? repo : boardRepo(repo, board)
    const mainGuard = guardWrite(target, "board follow", values["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
  }
  return followTick({ repo, board: values.board, run: values.run ?? null, dryRun: values["dry-run"], since: values.since })
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
