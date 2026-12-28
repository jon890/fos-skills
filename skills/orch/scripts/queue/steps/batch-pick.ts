// 묶을 PR 을 고르는 읽기. `orch queue batch-check` 와 `orch queue merge --batch` 가 같은 규칙으로 고르게 함께 쓴다.
// 거절하는 까닭은 docs/features/merge/batch-merge/design.md 의 「맡길 때 거절하는 PR」 이 소유하고, 고르는 규칙은 core/batch.ts 에 있다.
// 머지 조건은 머지 큐와 같은 조건 표(core/merge-readiness.ts)에 구성 PR 로 묻는다(batchMember). 규칙을 두 곳에 두지 않는다.

import { memberBlocks, type BatchCandidate, type BatchPick, type BatchPolicy } from "../../core/batch.ts"
import { isObject } from "../../core/json.ts"
import { ciPassed } from "../../core/merge-readiness.ts"
import { parseSharedGroup, type JudgeOptions } from "../../core/overlap.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import { parseFixDrafts, type FixDrafts } from "../../lib/board/fix-drafts.schema.ts"
import { savedText } from "../../lib/fs.ts"
import { apiTarget } from "../../lib/github/gh.ts"
import { github } from "../../lib/github/port.ts"
import type { RepoRef } from "../../lib/github/types.ts"
import { withNext } from "../../lib/help/next.ts"
import { readinessPolicy } from "../../lib/pr/merge-readiness.ts"
import { readBatchRepo } from "../../lib/queue/batch-rules.ts"
import { stays } from "../../lib/queue/batch-state.ts"
import { readBatches } from "../../lib/queue/batch-store.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { overlapVerdict } from "../overlap_units.ts"
import { askReadiness, loadPr, readOptions, workerFixes } from "./gate.ts"
import { Stop, type Pr, type StepContext, type StepState } from "./model.ts"
import { docsOnly, fetchPrRefs, overlapFiles, prFiles } from "./overlap.ts"
import { gatePr, type GatePr } from "./pr.ts"
import { batchesFacts } from "./head-facts.ts"
import { restPaths, restRepo } from "./rest.ts"
import { riskyReason } from "./update.ts"

// 묶음 하나를 고르고 다시 보는 동안 바뀌지 않는 저장소 규칙
export type BatchRules = { ref: RepoRef; policy: BatchPolicy; overlap: JudgeOptions }

function repoRef(state: StepState): RepoRef | null {
  const known = restRepo(state)
  if (known) return known
  const viewed = github().repos.info(null, "url", { cwd: state.repoDir, cache: false })
  const url = viewed.ok && isObject(viewed.value) ? viewed.value.url : null
  return typeof url === "string" ? apiTarget(url) : null
}

// off 는 저장소가 묶기를 막는 까닭이다. 저장소 규칙을 읽지 못한 것도 막는 것으로 본다
export function batchRules(state: StepState, riskyPaths: readonly RegExp[]): { ok: true; rules: BatchRules } | { ok: false; off: string[] } {
  const ref = repoRef(state)
  if (!ref) return { ok: false, off: ["GitHub 저장소를 정하지 못했다"] }
  const read = readBatchRepo(ref, state.repoDir)
  if (!read.ok) return { ok: false, off: [read.error] }
  if (read.blocks.length > 0) return { ok: false, off: read.blocks }
  const { o } = state
  const policy: BatchPolicy = { defaultBranch: read.defaultBranch, riskyPaths, migrationDirs: readinessPolicy(state.repoDir, {}).migrationDirs }
  const overlap: JudgeOptions = {
    sharedPaths: o.sharedPaths,
    sharedGroups: o.sharedGroups.map(parseSharedGroup),
    unitPrefix: o.unitPrefix,
    docsGlobs: o.docsGlob.split(",").filter((glob) => glob),
    groups: o.unitGroups.map((group) => group.split(",")),
  }
  return { ok: true, rules: { ref, policy, overlap } }
}

// 묶음 기록의 repository 칸에 적는 이름
export const repositoryKey = (ref: RepoRef): string => `${ref.host}/${ref.slug}`.toLowerCase()

// 이미 다른 묶음에 든 PR 은 두 번 묶지 않는다. 기록을 읽지 못하면 어느 PR 이 묶였는지 몰라 모두 거절한다
export function busyMember(state: StepState, repository: string): (pr: number) => string | null {
  const { batches, errors } = readBatches(state.repoDir)
  if (errors.length > 0) return () => `묶음 기록을 읽지 못해 이미 묶인 PR 인지 모른다: ${errors.join("; ")}`
  return (pr) => {
    const found = batches.find((batch) => batch.repository === repository && batch.members.some((one) => one.pr === pr && stays(one)))
    return found ? `이미 묶음 ${found.id} 에 들어 있다` : null
  }
}

export const offLine = (off: readonly string[]): string => withNext(`BATCH-OFF ${off.join("; ")}`, "`orch queue merge <PR>...` 로 하나씩 머지한다")

export function pickLine({ pr, state, reasons }: BatchPick): string {
  const word = { first: "BATCH-OK", next: "BATCH-NEXT", alone: "BATCH-ALONE", reject: "BATCH-REJECT" }[state]
  return [word, pr, reasons.join("; ")].filter(Boolean).join(" ")
}

function readFixes(repo: string): FixDrafts {
  const file = stateFile(repo, "fix-drafts.json")
  const text = savedText(file)
  let found: FixDrafts | null = null
  try {
    found = parseFixDrafts(JSON.parse(text ?? "{}"))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  if (!found) throw new Error(`수정 요청 기록을 읽지 못했다: ${file}`)
  return found
}

// 지금 머지 큐에 걸면 기준 브랜치를 먼저 합칠 PR 인가. 큐의 규칙(steps/update.ts 의 bringUpToDate)과 같다. 판정하지 못하면 큐처럼 합쳐야 하는 것으로 본다
async function needsBase(stepContext: StepContext, state: StepState): Promise<boolean> {
  const { o, p } = state
  if (!fetchPrRefs(stepContext, state)) return true
  if (o.updateDocs) {
    const shared = overlapFiles(stepContext, state)
    if (shared === null || (shared.length > 0 && docsOnly(stepContext, state))) return true
  }
  if (!o.upToDate) return false
  const behind = github().repos.behindBy({ host: p.apiHost, slug: `${p.owner}/${p.repo}` }, p.base, p.ph)
  if (behind.ok && behind.value.trim() === "0") return false
  if (o.upToDateWhen === "risky") return (await riskyReason(stepContext, state)) !== null
  if (o.upToDateWhen !== "overlap") return true
  const done = overlapVerdict({
    base: `origin/${p.base}`,
    head: p.ph,
    sharedPaths: o.sharedPaths,
    sharedGroups: o.sharedGroups,
    unitPrefix: o.unitPrefix,
    docsGlob: o.docsGlob,
    unitGroups: o.unitGroups,
  })
  return "error" in done || done.verdict.update
}

// 구성 PR 로 읽은 값. merged 는 이미 머지된 PR 이다. 거절 이유가 있어도 읽은 데까지 채운다
export type MemberView = BatchCandidate & {
  merged: boolean
  // 기준 브랜치. 읽지 못했으면 빈 글이다
  base: string
  pull: Pr | null
  labels: string[]
  // 판정에 쓴 독립 검증 사건. 기록이 없으면 null 이다
  events: VerificationEvent[] | null
  notes: string[]
  // 구현 worker 가 고칠 이유. 없으면 null 이다
  worker: string | null
}

export const emptyView = (pr: number): MemberView => ({ pr, paths: [], blocks: [], merged: false, base: "", pull: null, labels: [], events: null, notes: [], worker: null })

// PR 의 라벨 이름. 묶음 PR 에 그대로 붙인다. 라벨에 따라 도는 CI 와 필수 체크가 있어 읽지 못한 PR 은 묶지 않는다
function readLabels(n: string, now: GatePr): string[] | null {
  let rows: unknown = now.rest?.labels
  if (!rows) {
    const viewed = github().pulls.view(n, "labels", { shape: "." })
    rows = viewed.ok ? viewed.value.labels : null
  }
  if (!Array.isArray(rows)) return null
  const names = rows.map((row) => (isObject(row) ? row.name : null))
  return names.every((name) => typeof name === "string" && name !== "") ? (names as string[]) : null
}

// expected 는 맡긴 HEAD 다. 지금 HEAD 가 다르면 다른 조건을 보지 않고 거절한다.
// again 은 이미 묶음에 든 PR 을 다시 보는 것이다. 이미 CI 를 통과했다는 이유로 빼지 않는다. fresh 는 체크를 캐시 없이 읽는다
export type MemberAsk = { expected?: string; again?: boolean; fresh?: boolean }

// PR 하나를 읽어 거절 이유를 정한다. 조회 실패와 검사 중 바뀐 HEAD 도 거절 이유다. 확인하지 못한 PR 을 묶을 수 있다고 하지 않는다
export async function judgeMember(stepContext: StepContext, state: StepState, n: string, policy: BatchPolicy, ask: MemberAsk = {}): Promise<MemberView> {
  const view = emptyView(Number(n))
  const rejected = (why: string): MemberView => ({ ...view, blocks: [why] })
  try {
    const fixes = readFixes(state.repoDir)
    const now = await gatePr(stepContext, state, n)
    view.base = now.baseRefName
    if (now.state === "MERGED") return { ...rejected("이미 머지됐다"), merged: true }
    if (now.state !== "OPEN") return rejected(`열린 PR 이 아니다(${now.state})`)
    if (ask.expected !== undefined && now.headRefOid !== ask.expected) return rejected(`맡긴 뒤 HEAD 가 바뀌었다(맡긴 ${ask.expected.slice(0, 8)}, 지금 ${now.headRefOid.slice(0, 8)})`)
    await loadPr(stepContext, state, n, now)
    const { p } = state
    view.pull = p
    const paths = restPaths(state, n, ask.fresh === true) ?? prFiles(stepContext, state)
    if (paths === null) return rejected("바뀐 파일을 읽지 못했다")
    view.paths = paths
    // 고를 때는 방금 읽은 PR 을 다시 묻지 않는다. 이미 묶은 PR 을 머지하기 전에 다시 볼 때는 지금 값을 읽는다.
    // 충돌 여부가 아직 계산 중이면 그 값으로 20초를 기다리지 않게 새로 읽는다. 회사용 서버의 조회는 바꾸지 않는다
    const again = ask.again || ask.fresh || !batchesFacts(restRepo(state)) || now.rest?.mergeable === "UNKNOWN"
    const seen = again ? undefined : { pr: now.rest }
    const readiness = await askReadiness(stepContext, state, { batchMember: { head: p.ph }, requireQuotaConfirmation: true, ...(ask.fresh ? { fresh: true } : {}) }, seen)
    const verification = readiness.snapshot.facts.verification
    view.events = verification?.ok ? verification.value : null
    view.notes = readiness.notes
    if (workerFixes(readiness.reasons)) {
      view.worker = readiness.reasons
        .filter((reason) => reason.kind !== "verification")
        .map((reason) => reason.text)
        .join("; ")
    }
    const labels = readLabels(n, now)
    if (labels === null) return rejected("라벨을 읽지 못했다")
    view.labels = labels
    const facts = {
      base: p.base,
      cross: p.cross,
      paths,
      fixing: Object.hasOwn(fixes, `${p.apiHost}/${p.owner}/${p.repo}#${n}`.toLowerCase()),
      conditions: readiness.reasons.map((reason) => reason.text),
      settled: false,
    }
    const blocks = memberBlocks(facts, policy)
    if (blocks.length > 0 || ask.again) return { ...view, blocks }
    const settled = ciPassed(readiness.snapshot, readinessPolicy(state.repoDir, readOptions(stepContext, state))) && !(await needsBase(stepContext, state))
    return { ...view, blocks: memberBlocks({ ...facts, settled }, policy) }
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    return rejected(error.message.startsWith(`${n} `) ? error.message.slice(n.length + 1) : error.message)
  }
}
