// 되돌린 PR 을 근거에서 빼는 판정을 본다(docs/features/board/board-refresh/design.md 의 「조건으로 닫기」).
import assert from "node:assert/strict"
import { test } from "node:test"
import type { PrFact } from "../github/condition-query.ts"
import { revertStates, type Revert } from "./issue-reverts.ts"

const oid = (name: string) => name.repeat(40)

const pr = (number: number, commit: string, revertedBy: number[] | null = []): PrFact => ({
  number,
  commit: oid(commit),
  revertedBy,
  updatedAt: "",
  mergedAt: "",
  onBase: true,
  editedLate: false,
  writers: [],
  mark: { claims: [] },
})

const states = (facts: PrFact[], reverts: Revert[] = [], inside: Record<string, string[]> = {}) =>
  revertStates(new Map(facts.map((one) => [one.number, one])), reverts, (merge, sha) => !!inside[merge]?.includes(sha))

test("GitHub 의 되돌리기 버튼으로 되돌리고 다시 되돌린 PR 은 병합 방식과 관계없이 근거로 센다", () => {
  const facts = [pr(1, "a", [2]), pr(2, "b", [3]), pr(3, "c")]
  // 스쿼시는 병합 커밋의 글에, 병합은 가지의 커밋에 되돌림 문구가 남는다
  const squash = [
    { sha: oid("b"), target: oid("a") },
    { sha: oid("c"), target: oid("b") },
  ]
  assert.equal(states(facts, squash)(1), "standing")
  const merged = [
    { sha: oid("d"), target: oid("a") },
    { sha: oid("e"), target: oid("b") },
  ]
  assert.equal(states(facts, merged, { [oid("b")]: [oid("d")], [oid("c")]: [oid("e")] })(1), "standing")
  assert.equal(
    states(
      facts.slice(0, 2).map((one) => ({ ...one, revertedBy: one.number === 1 ? [2] : [] })),
      squash.slice(0, 1),
    )(1),
    "undone",
  )
})

test("짧게 적은 해시로 되돌린 것도 찾는다", () => {
  assert.equal(states([pr(1, "a")], [{ sha: oid("b"), target: "aaaaaaa" }])(1), "undone")
})

test("되돌림 PR 을 읽지 못했거나 이 PR 을 가리키는 PR 을 다 읽지 못했으면 확인하지 못한 것으로 남긴다", () => {
  assert.equal(states([pr(1, "a", [2])])(1), "unknown")
  assert.equal(states([pr(1, "a", null)])(1), "unknown")
  assert.equal(states([pr(1, "a", [2]), pr(2, "b", null)])(1), "unknown")
})
