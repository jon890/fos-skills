// CI 가 실패한 묶음을 나누는 순수 판정(docs/features/merge/batch-merge/design.md 의 「CI 가 실패할 때」).
// GitHub 와 묶음 기록을 읽지 않는다. 호출하는 쪽이 실패한 체크, 기준 커밋의 체크, 이미 모아 둔 증거를 넘긴다.

import type { Batch, BatchEvidence } from "./batches.schema.ts"
import { FAILED_CONCLUSIONS, FAILED_STATES } from "./checks.ts"

// 합친 사본 검사가 실패했을 때 쓰는 체크 이름. 큐가 직접 돌리는 검사라 묶음 PR 의 CI 에는 실패 로그가 없다
export const VERIFY_CHECK = "verify-merged"

// success 만 기본 브랜치가 정상이라는 증거다. skipped 는 건너뛴 체크라 증거가 아니다.
export type CheckOutcome = "success" | "failure" | "skipped" | "missing"

// run 은 다시 돌릴 Actions 실행 번호다. 외부 체크면 null 이다
export type CheckView = { name: string; outcome: CheckOutcome; run: number | null }

// 이미 머지된 묶음. tree 가 실패한 묶음의 기준 커밋 tree 와 같으면 내용이 같은 묶음의 통과다
export type PassedBatch = { tree: string; baseCommit: string; pr: number | null; checks: readonly string[] }

// 혼자 검사했는데도 실패한 PR. 증거 없이 둘이 되면 묶음을 멈춘다
export type AloneFailure = { pr: number; checks: readonly string[] }

// 지금 실패한 묶음 하나를 나누는 데 필요한 사실
export type SplitFacts = {
  // 이번에 실패한 묶음 PR 번호. 이유에 적는다. 모르면 null 이고 이유에 번호가 없다
  pull: number | null
  // 아직 이 묶음에 남은 구성 PR. 합친 순서다
  prs: readonly number[]
  // 이번에 실패한 체크. 통과했거나 아직인 체크는 넣지 않는다
  failed: readonly CheckView[]
  // 이 묶음을 만든 기준 커밋의 체크. 읽지 못한 체크는 넣지 않거나 missing 이다
  baseChecks: readonly CheckView[]
  // 이 묶음 PR 의 커밋에서 실패한 잡을 이미 한 번 다시 돌렸는가
  reran: boolean
  evidence: readonly BatchEvidence[]
  failedAlone: readonly AloneFailure[]
  passed: readonly PassedBatch[]
  // 이 PR 과 같은 묶음에 있다가 이미 머지된 PR. 혼자 남은 PR 의 이유에 적는다
  mergedPartners: readonly number[]
  baseCommit: string
  // 이번 묶음 PR 이 합친 tree. 증거와 비교하지 않는다
  tree: string
  // 이 묶음을 만든 기준 커밋의 tree. 앞 절반이 머지되면 그 묶음의 tree 와 같다. 비어 있으면 내용이 같은 통과를 증거로 쓰지 않는다
  baseTree: string
}

export type SplitAction =
  | { kind: "rerun"; runs: number[] }
  | { kind: "stop"; reason: string }
  | { kind: "split"; front: number[]; back: number[] }
  | { kind: "drop"; pr: number; blame: boolean; after: number[]; checks: string[]; reason: string }

// 앞 절반은 절반을 올림한 만큼이다. 3개면 2개와 1개로 나눈다. 하나뿐이면 null 이다
export function splitHalf(prs: readonly number[]): { front: number[]; back: number[] } | null {
  if (prs.length < 2) return null
  const mid = Math.ceil(prs.length / 2)
  return { front: prs.slice(0, mid), back: prs.slice(mid) }
}

// 체크 결론을 증거로 쓸 수 있는 결과로 바꾼다. GraphQL 은 대문자, REST 는 소문자다
export function checkOutcome(conclusion: string | null | undefined): CheckOutcome {
  const value = (conclusion ?? "").trim().toUpperCase()
  if (value === "SUCCESS") return "success"
  if (value === "SKIPPED" || value === "NEUTRAL") return "skipped"
  if (FAILED_CONCLUSIONS.includes(value) || FAILED_STATES.includes(value)) return "failure"
  return "missing"
}

// 같은 묶음에 있다가 이미 머지된 PR. past 에 있던 묶음을 먼저, 그 묶음에 합친 순서로 낸다
export function mergedPartners(batch: Batch, pr: number): number[] {
  const found: number[] = []
  for (const pull of [...batch.past, ...(batch.current ? [batch.current] : [])]) {
    if (!pull.prs.includes(pr)) continue
    for (const other of pull.prs) {
      if (other === pr || found.includes(other)) continue
      if (batch.members.some((one) => one.pr === other && one.merged)) found.push(other)
    }
  }
  return found
}

const unique = (names: readonly string[]): string[] => [...new Set(names)]

// 기준 커밋을 만든 머지된 묶음의 tree. 앞 절반을 머지하면 새 기준 커밋의 내용이 그 묶음과 같다
export function baseContentTree(batch: Batch, baseCommit: string): string {
  if (!baseCommit) return ""
  const pulls = [...batch.past, ...(batch.current ? [batch.current] : [])]
  return pulls.find((pull) => pull.merged?.commit === baseCommit)?.tree ?? ""
}

// 통과한 묶음의 tree 가 이번 기준 커밋의 tree 와 같은가. 실패한 묶음 자신의 tree 와 비교하면 앞 절반의 통과를 놓친다
function sameBase(facts: SplitFacts, tree: string): boolean {
  return facts.baseTree !== "" && tree === facts.baseTree
}

// name 이 기본 브랜치에서 통과했다는 증거가 있는가. 건너뛴 체크와 읽지 못한 체크는 증거가 아니다
function covered(name: string, facts: SplitFacts): boolean {
  if (!name) return false
  if (facts.baseChecks.some((check) => check.name === name && check.outcome === "success")) return true
  for (const item of facts.evidence) {
    if (!item.checks.includes(name)) continue
    if ((item.kind === "base-check" || item.kind === "batch") && item.baseCommit === facts.baseCommit) return true
    if (item.kind === "same-content" && facts.passed.some((pull) => pull.pr === item.pr && sameBase(facts, pull.tree))) return true
  }
  return facts.passed.some((pull) => sameBase(facts, pull.tree) && pull.checks.includes(name))
}

// 예전에 혼자 실패했고, 그 체크가 지금도 설명되지 않는 PR 인가
function unexplained(item: AloneFailure, facts: SplitFacts): boolean {
  return item.checks.length === 0 || item.checks.some((name) => !covered(name, facts))
}

const listed = (prs: readonly number[]): string => prs.map((pr) => `#${pr}`).join(", ")

// 이유 끝에 붙일 실패한 묶음 PR 번호. Draft 인 구성 PR 에는 CI 가 돌지 않아 실패 로그가 묶음 PR 에만 있다.
// `실패 로그는 orch ci log <번호> 로 본다` 는 STOP 줄의 할 일(lib/help/queue.ts)이 읽는다
function failedPull(pull: number | null, checks: readonly string[]): string {
  if (pull === null) return ""
  const log = checks.some((name) => name !== VERIFY_CHECK) ? `. 실패 로그는 orch ci log ${pull} 로 본다` : ""
  return `. 실패한 묶음 PR 은 #${pull} 이다${log}`
}

function dropReason(pr: number, blame: boolean, after: readonly number[], checks: readonly string[], pull: number | null): string {
  const failed = `실패한 체크: ${checks.join(", ")}${failedPull(pull, checks)}`
  const together = after.length > 0 ? `${listed(after)} 과 함께 있으면 실패한다. ` : ""
  const merged = after.length > 0 ? ` ${listed(after)} 은 먼저 머지했다.` : ""
  if (blame && after.length > 0) return `${together}#${pr} 을 혼자 검사해도 실패했다.${merged} 이 PR 의 변경 때문이다. ${failed}`
  if (blame) return `#${pr} 을 혼자 검사해도 실패했다. 기본 브랜치가 이 체크를 통과한 기록이 있다. 이 PR 의 변경 때문이다. ${failed}`
  if (after.length > 0) return `${together}#${pr} 을 혼자 검사해도 실패했다.${merged} 기본 브랜치가 정상이라는 증거는 없다. ${failed}`
  return `#${pr} 을 혼자 검사해도 실패했지만 기본 브랜치가 정상이라는 증거는 없다. ${failed}`
}

// 묶음이 끝날 때 보낼 CI 이유. 뺄 때 적은 문장은 그때의 증거만 안다. 나중에 같은 기준 커밋을 통과한 묶음이 생기면 여기서 다시 계산한다.
// 혼자 실패한 기록이 없거나 CI 가 아닌 이유는 null 이다. 묶음을 멈춘 이유는 그대로 둔다
export function removalReason(batch: Batch, pr: number): string | null {
  const member = batch.members.find((one) => one.pr === pr)
  const alone = member?.failedAlone
  const removed = member?.removed
  if (!alone || !removed || removed.cause !== "ci") return null
  const checks = alone.checks.filter((name) => name)
  const pulls = [...batch.past, ...(batch.current ? [batch.current] : [])]
  const tree = pulls.find((pull) => pull.prs.includes(pr) && pull.baseCommit === alone.baseCommit)?.tree ?? ""
  // 뺀 PR 은 다시 묶지 않으므로 그 PR 이 든 마지막 묶음이 혼자 검사해 실패한 묶음이다. 앞의 것은 여럿을 함께 검사한 묶음이다
  const failedOn = pulls.findLast((pull) => pull.prs.includes(pr) && pull.baseCommit === alone.baseCommit && !pull.merged)
  const baseTree = baseContentTree(batch, alone.baseCommit)
  const facts: SplitFacts = {
    pull: failedOn?.pr ?? null,
    prs: [pr],
    failed: checks.map((name) => ({ name, outcome: "failure", run: null })),
    baseChecks: [],
    reran: true,
    evidence: batch.evidence,
    failedAlone: [],
    passed: batch.past
      .filter((pull) => pull.merged)
      .map((pull) => ({
        tree: pull.tree,
        baseCommit: pull.baseCommit,
        pr: pull.pr,
        checks: batch.evidence.find((item) => (item.kind === "batch" || item.kind === "same-content") && item.pr === pull.pr)?.checks ?? [],
      })),
    mergedPartners: mergedPartners(batch, pr),
    baseCommit: alone.baseCommit,
    tree,
    baseTree,
  }
  const blame = checks.length > 0 && checks.every((name) => covered(name, facts))
  return dropReason(pr, blame, facts.mergedPartners, checks, facts.pull)
}

// 실패한 잡을 한 번 다시 돌릴지, 기준 커밋도 깨져 멈출지, 반으로 나눌지, 혼자 남은 PR 을 뺄지를 정한다
export function nextSplit(facts: SplitFacts): SplitAction {
  if (!facts.reran) {
    const runs = unique(facts.failed.flatMap((check) => (check.run === null ? [] : [String(check.run)]))).map(Number)
    if (runs.length > 0) return { kind: "rerun", runs }
  }
  const failed = unique(facts.failed.map((check) => check.name))
  const broken = failed.filter((name) => facts.baseChecks.some((check) => check.name === name && check.outcome === "failure"))
  if (broken.length > 0) {
    return { kind: "stop", reason: `기본 브랜치가 깨졌다. 기준 커밋에서도 같은 체크가 실패했다: ${broken.join(", ")}. 어느 PR 때문인지는 적지 않는다${failedPull(facts.pull, failed)}` }
  }
  if (facts.prs.length >= 2) {
    const parts = splitHalf(facts.prs)
    if (parts) return { kind: "split", front: parts.front, back: parts.back }
  }
  if (facts.prs.length === 1) {
    const pr = facts.prs[0]
    const blame = failed.length > 0 && failed.every((name) => covered(name, facts))
    const priors = facts.failedAlone.filter((item) => item.pr !== pr && unexplained(item, facts))
    if (!blame && priors.length > 0) {
      return {
        kind: "stop",
        reason: `혼자 실패한 PR 이 둘이고 기본 브랜치가 정상이라는 증거가 없다. 기본 브랜치가 깨졌을 수 있다. 어느 PR 때문인지는 적지 않는다${failedPull(facts.pull, failed)}`,
      }
    }
    const after = [...facts.mergedPartners]
    return { kind: "drop", pr, blame, after, checks: failed, reason: dropReason(pr, blame, after, failed, facts.pull) }
  }
  return { kind: "stop", reason: "나눌 PR 이 없다" }
}
