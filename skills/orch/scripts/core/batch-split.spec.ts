// CI 가 실패한 묶음을 나누는 순수 판정(core/batch-split.ts)을 본다. GitHub 와 기록 파일은 쓰지 않는다.

import assert from "node:assert/strict"
import { test } from "node:test"
import type { Batch, BatchMember, BatchPull } from "./batches.schema.ts"
import { checkOutcome, mergedPartners, nextSplit, removalReason, splitHalf, VERIFY_CHECK, type CheckView, type SplitFacts } from "./batch-split.ts"

const SHA = "a".repeat(40)
const TREE = "b".repeat(40)
const OTHER = "c".repeat(40)
const AT = "2026-01-01T00:00:00.000Z"

const failure = (name: string, run: number | null = null): CheckView => ({ name, outcome: "failure", run })
const success = (name: string): CheckView => ({ name, outcome: "success", run: null })

function facts(over: Partial<SplitFacts> = {}): SplitFacts {
  return {
    pull: 90,
    prs: [1, 2, 3, 4],
    failed: [failure("Tests", 9)],
    baseChecks: [],
    reran: false,
    evidence: [],
    failedAlone: [],
    passed: [],
    mergedPartners: [],
    baseCommit: SHA,
    tree: TREE,
    baseTree: "",
    ...over,
  }
}

const member = (pr: number, merged: boolean): BatchMember => ({
  pr,
  branch: `feat/${pr}`,
  head: SHA,
  draft: false,
  finishArgs: [],
  finishSince: null,
  removed: null,
  failedAlone: null,
  beforeMerge: null,
  merged: merged ? { commit: SHA, at: AT } : null,
  openNotifiedAt: null,
  closedAt: null,
  afterMerge: null,
  branchCleanedAt: null,
})

const pull = (prs: number[], over: Partial<BatchPull> = {}): BatchPull => ({
  branch: "orch/batch/b1",
  pr: 90,
  prs,
  head: SHA,
  tree: TREE,
  baseCommit: SHA,
  createdAt: AT,
  rerun: null,
  merged: null,
  cleanup: { ciCancelledAt: null, closedAt: null, branchDeletedAt: null },
  ...over,
})

function batch(over: Partial<Batch> = {}): Batch {
  return {
    version: 1,
    id: "b1",
    repository: "github.com/o/r",
    base: "main",
    createdAt: AT,
    run: null,
    owner: null,
    resumeNotifiedAt: null,
    phase: "waiting",
    phaseSince: AT,
    members: [],
    pending: [],
    current: null,
    past: [],
    evidence: [],
    stopped: null,
    ...over,
  }
}

test("실패한 잡이 있으면 그 실행만 한 번 다시 돌리라고 한다", () => {
  assert.deepEqual(nextSplit(facts()), { kind: "rerun", runs: [9] })
  assert.deepEqual(nextSplit(facts({ failed: [failure("Tests", 9), failure("Lint", 9), failure("Build", 4)] })), { kind: "rerun", runs: [9, 4] })
})

test("다시 돌릴 수 없는 외부 체크는 바로 나눈다", () => {
  assert.deepEqual(nextSplit(facts({ failed: [failure("Tests", null)] })), { kind: "split", front: [1, 2], back: [3, 4] })
})

test("이미 한 번 다시 돌렸으면 같은 실패를 또 돌리지 않는다", () => {
  assert.equal(nextSplit(facts({ reran: true })).kind, "split")
})

test("기준 커밋에서도 같은 체크가 실패하면 멈추고 어느 PR 때문인지 적지 않는다", () => {
  const action = nextSplit(facts({ reran: true, baseChecks: [failure("Tests")] }))
  assert.equal(action.kind, "stop")
  if (action.kind !== "stop") return
  assert.match(action.reason, /기본 브랜치가 깨졌다/)
  assert.match(action.reason, /Tests/)
  assert.doesNotMatch(action.reason, /이 PR 의 변경/)
  assert.doesNotMatch(action.reason, /#1/)
})

test("기준 커밋에서 다른 체크만 실패했으면 기본 브랜치가 깨졌다고 멈추지 않고 나눈다", () => {
  const action = nextSplit(facts({ reran: true, baseChecks: [failure("Lint"), success("Tests")] }))
  assert.deepEqual(action, { kind: "split", front: [1, 2], back: [3, 4] })
})

test("실패한 체크 둘 가운데 하나만 기준 커밋에서도 실패해도 나누지 않고 멈춘다", () => {
  const action = nextSplit(facts({ reran: true, failed: [failure("Tests"), failure("Lint")], baseChecks: [success("Tests"), failure("Lint")] }))
  assert.equal(action.kind, "stop")
  if (action.kind !== "stop") return
  assert.match(action.reason, /기준 커밋에서도 같은 체크가 실패했다: Lint\./)
})

test("네 개, 세 개, 두 개를 앞 절반과 뒤 절반으로 나눈다", () => {
  assert.deepEqual(splitHalf([1, 2, 3, 4]), { front: [1, 2], back: [3, 4] })
  assert.deepEqual(splitHalf([1, 2, 3]), { front: [1, 2], back: [3] })
  assert.deepEqual(splitHalf([1, 2]), { front: [1], back: [2] })
  assert.equal(splitHalf([1]), null)
  assert.deepEqual(nextSplit(facts({ reran: true, prs: [1, 2, 3] })), { kind: "split", front: [1, 2], back: [3] })
})

test("기준 커밋이 그 체크를 통과했으면 혼자 남은 PR 의 변경 때문이라고 적는다", () => {
  const action = nextSplit(facts({ reran: true, prs: [2], failed: [failure("Tests", null)], baseChecks: [success("Tests")] }))
  assert.equal(action.kind, "drop")
  if (action.kind !== "drop") return
  assert.equal(action.blame, true)
  assert.match(action.reason, /이 PR 의 변경 때문이다/)
  assert.match(action.reason, /실패한 체크: Tests/)
})

test("기준 커밋의 체크를 건너뛰었거나 읽지 못하면 PR 때문이라고 적지 않는다", () => {
  for (const baseChecks of [[{ name: "Tests", outcome: "skipped" as const, run: null }], [], [{ name: "Tests", outcome: "missing" as const, run: null }]]) {
    const action = nextSplit(facts({ reran: true, prs: [2], failed: [failure("Tests", null)], baseChecks }))
    assert.equal(action.kind, "drop")
    if (action.kind !== "drop") continue
    assert.equal(action.blame, false)
    assert.doesNotMatch(action.reason, /이 PR 의 변경 때문이다/)
    assert.match(action.reason, /증거는 없다/)
  }
})

test("실패한 체크 둘 가운데 하나만 기본 브랜치에서 통과했으면 PR 때문이라고 적지 않는다", () => {
  const action = nextSplit(facts({ reran: true, prs: [2], failed: [failure("Tests"), failure("Lint")], baseChecks: [success("Tests")] }))
  assert.equal(action.kind === "drop" && action.blame, false)
  assert.match(action.kind === "drop" ? action.reason : "", /증거는 없다/)
})

test("이름이 다른 체크나 다른 기준 커밋의 통과로는 PR 때문이라고 적지 않는다", () => {
  const passes: Array<[string, Partial<SplitFacts>]> = [
    ["기준 커밋의 다른 체크", { baseChecks: [success("Lint")] }],
    ["같은 기준 커밋을 쓴 묶음의 다른 체크", { evidence: [{ kind: "batch", baseCommit: SHA, checks: ["Lint"], pr: 80, at: AT }] }],
    ["다른 기준 커밋을 쓴 묶음의 같은 체크", { evidence: [{ kind: "batch", baseCommit: OTHER, checks: ["Tests"], pr: 80, at: AT }] }],
  ]
  for (const [name, over] of passes) {
    const action = nextSplit(facts({ reran: true, prs: [2], ...over }))
    assert.equal(action.kind === "drop" && action.blame, false, name)
  }
})

test("설명되지 않은 혼자 실패가 이미 하나 있으면 멈추고 PR 때문이라고 적지 않는다", () => {
  const action = nextSplit(facts({ reran: true, prs: [2], failed: [failure("Tests", null)], failedAlone: [{ pr: 1, checks: ["Tests"] }] }))
  assert.equal(action.kind, "stop")
  if (action.kind !== "stop") return
  assert.match(action.reason, /기본 브랜치가 깨졌을 수 있다/)
  assert.doesNotMatch(action.reason, /이 PR 의 변경/)
})

test("예전에 혼자 실패한 체크가 지금은 설명되면 그 PR 을 세지 않고 이번 PR 을 뺀다", () => {
  const action = nextSplit(
    facts({
      reran: true,
      prs: [2],
      failed: [failure("Tests", null)],
      baseChecks: [success("Tests")],
      failedAlone: [{ pr: 1, checks: ["Tests"] }],
    }),
  )
  assert.equal(action.kind, "drop")
  if (action.kind !== "drop") return
  assert.equal(action.blame, true)
})

test("앞서 혼자 실패한 PR 의 체크 둘 가운데 하나만 설명되면 여전히 멈춘다", () => {
  const action = nextSplit(facts({ reran: true, prs: [2], failed: [failure("Lint")], baseChecks: [success("Tests")], failedAlone: [{ pr: 1, checks: ["Tests", "Lint"] }] }))
  assert.equal(action.kind, "stop")
})

test("이번 실패와 앞선 실패 가운데 하나라도 PR 탓으로 밝혀졌으면 멈추지 않고 이번 PR 만 뺀다", () => {
  // 이번 PR 의 실패만 설명된다
  const blamed = nextSplit(facts({ reran: true, prs: [2], failed: [failure("Tests")], baseChecks: [success("Tests")], failedAlone: [{ pr: 1, checks: ["Lint"] }] }))
  assert.equal(blamed.kind === "drop" && blamed.pr === 2 && blamed.blame, true)
  // 앞선 PR 의 실패만 설명된다
  const explained = nextSplit(facts({ reran: true, prs: [2], failed: [failure("Lint")], baseChecks: [success("Tests")], failedAlone: [{ pr: 1, checks: ["Tests"] }] }))
  assert.equal(explained.kind === "drop" && explained.pr === 2, true)
  assert.equal(explained.kind === "drop" && explained.blame, false)
})

test("함께 실패했던 PR 이 먼저 머지됐으면 이유에 그 번호를 적는다", () => {
  const action = nextSplit(facts({ reran: true, prs: [2], failed: [failure("Tests", null)], mergedPartners: [1] }))
  assert.equal(action.kind, "drop")
  if (action.kind !== "drop") return
  assert.deepEqual(action.after, [1])
  assert.match(action.reason, /#1 과 함께 있으면 실패한다/)
  assert.match(action.reason, /#1 은 먼저 머지했다/)
  assert.equal(action.blame, false)
})

test("같은 기준 커밋의 다른 묶음이 통과했으면 그 체크는 증거다", () => {
  const action = nextSplit(
    facts({
      reran: true,
      prs: [4],
      failed: [failure("Tests", null)],
      evidence: [{ kind: "batch", baseCommit: SHA, checks: ["Tests"], pr: 80, at: AT }],
    }),
  )
  assert.equal(action.kind, "drop")
  if (action.kind !== "drop") return
  assert.equal(action.blame, true)
})

test("앞 절반이 머지된 기준 커밋의 내용과 같은 묶음이 통과했을 때만 그 통과를 증거로 쓴다", () => {
  const passed = { tree: TREE, baseCommit: OTHER, pr: 80, checks: ["Tests"] }
  // 실패한 묶음 자신의 tree 가 같아도 기준 커밋의 tree 가 다르면 증거가 아니다
  const same = nextSplit(facts({ reran: true, prs: [4], failed: [failure("Tests", null)], baseTree: TREE, tree: OTHER, passed: [passed] }))
  const other = nextSplit(facts({ reran: true, prs: [4], failed: [failure("Tests", null)], baseTree: OTHER, tree: TREE, passed: [passed] }))
  assert.equal(same.kind === "drop" && same.blame, true)
  assert.equal(other.kind === "drop" && other.blame, false)
})

test("앞 절반을 머지한 커밋이 기준이면 그 통과를 빼는 이유의 증거로 다시 계산한다", () => {
  const removed = { reason: "옛 이유", at: AT, notifiedAt: null, cause: "ci" as const, after: [1] }
  const failedAlone = { checks: ["Tests"], baseCommit: OTHER, at: AT }
  const held = batch({
    members: [member(1, true), { ...member(2, false), removed, failedAlone }],
    past: [pull([1], { pr: 80, tree: TREE, merged: { commit: OTHER, at: AT } }), pull([1, 2], { pr: 81, tree: "d".repeat(40), baseCommit: SHA })],
    evidence: [{ kind: "batch", baseCommit: SHA, checks: ["Tests"], pr: 80, at: AT }],
  })
  const reason = removalReason(held, 2)
  assert.match(reason ?? "", /#1 과 함께 있으면 실패한다/)
  assert.match(reason ?? "", /이 PR 의 변경 때문이다/)
})

test("나중에 같은 기준 커밋을 통과한 묶음이 생기면 빼는 이유에 그 PR 의 변경이라고 적는다", () => {
  const removed = { reason: "옛 이유", at: AT, notifiedAt: null, cause: "ci" as const, after: [] as number[] }
  const failedAlone = { checks: ["Tests"], baseCommit: SHA, at: AT }
  const held = batch({
    members: [{ ...member(1, false), removed, failedAlone }, member(2, true)],
    past: [pull([1, 2], { merged: { commit: SHA, at: AT } })],
  })
  const before = removalReason(held, 1)
  assert.ok(before)
  assert.match(before, /증거는 없다/)
  assert.doesNotMatch(before, /이 PR 의 변경 때문이다/)
  const later = removalReason({ ...held, evidence: [{ kind: "batch", baseCommit: SHA, checks: ["Tests"], pr: 90, at: AT }] }, 1)
  assert.match(later ?? "", /이 PR 의 변경 때문이다/)
  assert.equal(removalReason(held, 2), null)
})

test("이유를 다시 계산할 때 기준 커밋 체크의 통과도 증거로 쓰되 실패한 체크가 모두 통과했어야 한다", () => {
  const removed = { reason: "옛 이유", at: AT, notifiedAt: null, cause: "ci" as const, after: [] as number[] }
  const failedAlone = { checks: ["Tests", "Lint"], baseCommit: SHA, at: AT }
  const held = (checks: string[]) =>
    batch({ members: [{ ...member(1, false), removed, failedAlone }], past: [pull([1])], evidence: [{ kind: "base-check", baseCommit: SHA, checks, pr: null, at: AT }] })
  assert.match(removalReason(held(["Tests", "Lint"]), 1) ?? "", /이 PR 의 변경 때문이다/)
  assert.match(removalReason(held(["Tests"]), 1) ?? "", /증거는 없다/)
})

test("이유를 다시 계산할 때 기준 커밋을 만든 묶음의 증거만 쓰고 다른 묶음의 통과와 섞지 않는다", () => {
  const removed = { reason: "옛 이유", at: AT, notifiedAt: null, cause: "ci" as const, after: [] as number[] }
  const failedAlone = { checks: ["Tests"], baseCommit: OTHER, at: AT }
  const first = "d".repeat(40)
  const held = batch({
    members: [{ ...member(1, false), removed, failedAlone }, member(2, true), member(3, true)],
    past: [
      pull([2], { pr: 80, tree: "e".repeat(40), merged: { commit: first, at: AT } }),
      pull([3], { pr: 81, tree: TREE, baseCommit: first, merged: { commit: OTHER, at: AT } }),
      pull([1], { pr: 82, tree: "f".repeat(40), baseCommit: OTHER }),
    ],
    evidence: [
      { kind: "batch", baseCommit: SHA, checks: ["Tests"], pr: 80, at: AT },
      { kind: "batch", baseCommit: first, checks: ["Lint"], pr: 81, at: AT },
    ],
  })
  assert.match(removalReason(held, 1) ?? "", /증거는 없다/)
})

test("혼자 실패해 빠진 PR 과 함께 있으면 실패해 빠진 PR 의 이유에 실패한 묶음 PR 번호를 적는다", () => {
  for (const over of [{ baseChecks: [success("Tests")] }, {}, { mergedPartners: [1] }, { baseChecks: [success("Tests")], mergedPartners: [1] }]) {
    const action = nextSplit(facts({ reran: true, prs: [2], ...over }))
    assert.equal(action.kind, "drop")
    if (action.kind !== "drop") continue
    assert.match(action.reason, /실패한 체크: Tests\. 실패한 묶음 PR 은 #90 이다\. 실패 로그는 orch ci log 90 로 본다$/)
  }
})

test("묶음을 멈춘 이유에도 실패한 묶음 PR 번호를 적고, 번호를 모르면 적지 않는다", () => {
  for (const over of [{ baseChecks: [failure("Tests")] }, { prs: [2], failedAlone: [{ pr: 1, checks: ["Tests"] }] }]) {
    const known = nextSplit(facts({ reran: true, ...over }))
    const unknown = nextSplit(facts({ reran: true, pull: null, ...over }))
    assert.equal(known.kind === "stop" && known.reason.endsWith("적지 않는다. 실패한 묶음 PR 은 #90 이다. 실패 로그는 orch ci log 90 로 본다"), true)
    assert.equal(unknown.kind === "stop" && unknown.reason.endsWith("적지 않는다"), true)
  }
})

test("합친 사본 검사의 실패는 묶음 PR 의 CI 에 로그가 없어 번호만 적는다", () => {
  const action = nextSplit(facts({ reran: true, prs: [2], failed: [failure(VERIFY_CHECK)] }))
  assert.equal(action.kind === "drop" && action.reason.endsWith("실패한 체크: verify-merged. 실패한 묶음 PR 은 #90 이다"), true)
})

test("이유를 다시 계산해도 여럿을 함께 검사한 묶음이 아니라 혼자 검사한 묶음 PR 번호를 적는다", () => {
  const removed = { reason: "옛 이유", at: AT, notifiedAt: null, cause: "ci" as const, after: [] as number[] }
  const failedAlone = { checks: ["Tests"], baseCommit: SHA, at: AT }
  const held = (alone: number | null) =>
    batch({
      members: [{ ...member(1, false), removed, failedAlone }, member(2, true)],
      past: [pull([1, 2], { pr: 80 }), pull([1], { pr: alone }), pull([2], { pr: 82, merged: { commit: OTHER, at: AT } })],
    })
  assert.match(removalReason(held(81), 1) ?? "", /실패한 묶음 PR 은 #81 이다\. 실패 로그는 orch ci log 81 로 본다$/)
  // 묶음 PR 번호가 없는 기록이나 그 묶음을 찾지 못하는 기록은 번호 없이 낸다
  assert.match(removalReason(held(null), 1) ?? "", /실패한 체크: Tests$/)
  assert.match(removalReason({ ...held(81), past: [] }, 1) ?? "", /실패한 체크: Tests$/)
})

test("나눌 PR 이 없으면 멈춘다", () => {
  const action = nextSplit(facts({ reran: true, prs: [], failed: [] }))
  assert.deepEqual(action, { kind: "stop", reason: "나눌 PR 이 없다" })
})

test("체크 결론은 대소문자와 관계없이 성공, 실패, 건너뛰기로 읽는다", () => {
  assert.equal(checkOutcome("SUCCESS"), "success")
  assert.equal(checkOutcome("success"), "success")
  assert.equal(checkOutcome("failure"), "failure")
  assert.equal(checkOutcome("ERROR"), "failure")
  assert.equal(checkOutcome("skipped"), "skipped")
  assert.equal(checkOutcome("NEUTRAL"), "skipped")
  assert.equal(checkOutcome(""), "missing")
  assert.equal(checkOutcome(null), "missing")
})

test("시간 초과나 취소로 끝난 체크를 읽지 못한 체크로 여기지 않고 실패로 읽는다", () => {
  assert.equal(checkOutcome("timed_out"), "failure")
  assert.equal(checkOutcome("CANCELLED"), "failure")
})

test("먼저 머지된 같은 묶음의 PR 만 이유에 넣을 번호로 고른다", () => {
  const found = mergedPartners(
    batch({
      members: [member(1, true), member(2, false), member(3, false)],
      past: [pull([1, 2], { merged: { commit: SHA, at: AT } })],
      current: pull([2, 3]),
    }),
    2,
  )
  assert.deepEqual(found, [1])
})

test("함께 묶인 적이 없는 머지된 PR 은 이유에 넣지 않고, 두 번 함께 묶인 PR 은 한 번만 고른다", () => {
  const held = batch({
    members: [member(1, true), member(2, false), member(3, true), member(4, true)],
    past: [pull([1, 2, 3]), pull([1, 2]), pull([1], { merged: { commit: SHA, at: AT } }), pull([3, 4], { merged: { commit: OTHER, at: AT } })],
    current: pull([2]),
  })
  assert.deepEqual(mergedPartners(held, 2), [1, 3])
})
