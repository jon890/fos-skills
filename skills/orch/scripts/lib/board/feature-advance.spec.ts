// PR 줄이 없는 기능 항목의 마지막 구현 단계를 머지 반영이 언제 닫는지 본다(core/feature-stages.ts 의 implementationHold).
// 반영 계획(featureAdvance)을 실제 보드 동작(applyOp)으로 메모리 보드에 적용해 단계 줄을 확인한다
import assert from "node:assert/strict"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { applyOp, stepsOf } from "../../../../../modules/work-board/ops.ts"
import { setRecord, updateFollowState } from "./board-follow-state.ts"
import { featureAdvance } from "./feature-advance.ts"
import { advanceLines } from "../../core/feature-stages.ts"

type Row = { role: string; worktree: string; branch: string; pr?: number; status: string; "feature-steps": string; at: string }

function featureItem(workers: Row[], implementation = "3. 기능 implementation") {
  return {
    id: "req-137",
    status: "doing",
    feature: "docs/features/a",
    "feature-repo": "/repo",
    pr: workers.flatMap((row) => (row.pr ? [String(row.pr)] : [])).join(", "),
    workers,
    details: [
      { text: "1. 기능 spec", done: true },
      { text: "2. 기능 technical-design", done: true },
      { text: implementation, done: false },
    ],
  }
}

const row = (n: number, pr?: number, status = "working"): Row => ({
  role: "impl",
  worktree: `pr${n}`,
  branch: `feat/a-pr${n}`,
  ...(pr ? { pr } : {}),
  status,
  "feature-steps": "3",
  at: `2026-12-14T0${n}:00:00Z`,
})

// PR 하나의 머지를 반영하고 단계 줄의 글과 끝남을 돌려준다. later 는 머지 마무리의 마지막 PR 판정이 뒤 PR 이 남았다고 했는가다
function merge(repo: string, item: ReturnType<typeof featureItem>, pr: string, later: boolean) {
  const plan = featureAdvance(repo, item, stepsOf(item as never).steps, pr, { laterPr: () => later })
  assert.ok(plan && !("problem" in plan), `PR #${pr} 의 반영 계획을 만들지 못했다: ${JSON.stringify(plan)}`)
  const applied = applyOp(plan.op, { items: [item] } as never)
  assert.ok(applied.ok, JSON.stringify(applied))
  return { plan, lines: item.details.map((line) => `${line.done ? "✓" : " "} ${line.text}`) }
}

test("요청 137 순서: 구현 PR 을 둘 띄워 하나씩 머지하고 뒤 PR 을 이어 띄우면 마지막 PR 머지에서만 implementation 을 닫는다", (t) => {
  const repo = tempDir("feature-hold-", t)
  const item = featureItem([row(1, 1160), row(2, 1161)])
  const open = ["✓ 1. 기능 spec", "✓ 2. 기능 technical-design", "  3. 기능 implementation"]

  // PR2 가 먼저 머지된다. PR1 이 아직 열려 있어 판정이 마지막이라고 해도 닫지 않는다
  const second = merge(repo, item, "1161", false)
  assert.deepEqual(second.lines, open, "PR1 이 머지 전인데 implementation 을 닫고 verify 로 넘겼다")
  assert.deepEqual([second.plan.status, second.plan.add, second.plan.lastStage], ["doing", null, false])
  assert.equal(String(item["merged-pr" as never]), "1161")

  // PR1 이 머지된다. 같은 단계의 다른 줄은 모두 머지됐지만 지시서의 '참고: 뒤 PR' 로 뒤 PR 이 남았다
  const first = merge(repo, item, "1160", true)
  assert.deepEqual(first.lines, open, "뒤 PR 이 남았는데 implementation 을 닫았다")

  // 뒤 PR(PR3)을 이어 띄워 머지한다. 판정이 아직 뒤 PR 이 남았다고 한다
  item.workers.push(row(3, 1168))
  assert.deepEqual(merge(repo, item, "1168", true).lines, open, "PR3 뒤에도 PR 이 남았는데 implementation 을 닫았다")

  // 마지막 PR(PR4)의 머지에서는 지금처럼 단계를 닫고 verify 를 더한다
  item.workers.push(row(4, 1177))
  const last = merge(repo, item, "1177", false)
  assert.deepEqual(
    last.lines,
    ["✓ 1. 기능 spec", "✓ 2. 기능 technical-design", "✓ 3. 기능 implementation", "  4. [auto] 기능 verify (앞 사건: #1177 merge)"],
    "마지막 구현 PR 머지에서 단계를 닫지 않았다",
  )
  assert.equal(String(item["merged-pr" as never]), "1161, 1160, 1168, 1177")
})

test("같은 단계를 맡은 다른 worker 가 PR 없이 작업 중이면 마지막 구현 단계를 닫지 않고, 끊긴 줄은 기다리지 않는다", (t) => {
  const repo = tempDir("feature-hold-", t)
  const working = featureItem([row(1, 1160), row(2)])
  let asked = false
  const plan = featureAdvance(repo, working, stepsOf(working as never).steps, "1160", {
    laterPr: () => {
      asked = true
      return false
    },
  })
  assert.ok(plan && !("problem" in plan))
  assert.deepEqual([plan.op.kind, (plan.op as { done: string }).done, plan.add], ["feature-advance", "", null], "PR 을 아직 열지 않은 PR2 worker 가 있는데 단계를 닫았다")
  assert.equal(asked, false, "다른 줄로 이미 닫지 않기로 했으면 마지막 PR 판정(gh 조회)을 부르지 않는다")

  const lost = featureItem([row(1, 1160), row(2, undefined, "lost")])
  assert.deepEqual(merge(repo, lost, "1160", false).lines.at(-1), "  4. [auto] 기능 verify (앞 사건: #1160 merge)", "PR 없이 끊긴 worker 줄을 기다려 단계를 닫지 못했다")
})

test("구현 차수가 남은 단계(implementation 1/2)는 뒤 PR 이 남아도 지금처럼 다음 차수 줄로 넘긴다", (t) => {
  const repo = tempDir("feature-hold-", t)
  const item = featureItem([row(1, 1160)], "3. 기능 implementation 1/2")
  const { lines } = merge(repo, item, "1160", true)
  assert.deepEqual(lines.slice(2), ["✓ 3. 기능 implementation 1/2", "  4. [auto] 기능 implementation 2/2 (앞 사건: #1160 merge)"])
})

test("구현을 보류하면 같은 worker 가 함께 맡은 verify, docs-consolidate 도 닫지 않는다", (t) => {
  const repo = tempDir("feature-hold-", t)
  const item = featureItem([{ ...row(1, 1160), "feature-steps": "3,4,5" }, row(2, 1161)])
  item.workers[1]["feature-steps"] = "3"
  item.details.push({ text: "4. 기능 verify", done: false }, { text: "5. 기능 docs-consolidate", done: false })
  const { plan, lines } = merge(repo, item, "1160", false)
  assert.deepEqual(lines.slice(2), ["  3. 기능 implementation", "  4. 기능 verify", "  5. 기능 docs-consolidate"], "PR2 가 머지 전인데 검증과 문서 정리 단계를 닫았다")
  assert.deepEqual([plan.status, plan.lastStage], ["doing", false])
})

test("같은 구현 단계의 다른 worker PR 이 머지 전이어도 항목에서 제외한 PR 이면 그 단계를 붙잡지 않는다", (t) => {
  const repo = tempDir("feature-ignored-", t)
  assert.equal(merge(repo, featureItem([row(1, 5), row(2, 6)]), "6", false).lines[2], "  3. 기능 implementation")
  updateFollowState(repo, (state) => setRecord(state, "req-137", "5", { state: "ignored", mergedAt: "", stages: [], notified: null }))
  assert.equal(merge(repo, featureItem([row(1, 5), row(2, 6)]), "6", false).lines[2], "✓ 3. 기능 implementation")
})

// 구현 다섯 차수의 단계 줄(3~7)과 verify(8). worker 는 차수 하나와 verify 를 함께 맡는다
function splitItem(done: number[], parts: number[], lines = [1, 2, 3, 4, 5]) {
  const item = featureItem(parts.map((part) => ({ ...row(part, 1200 + part), "feature-steps": `${part + 2},8` })))
  item.details.splice(2, 1, ...lines.map((part) => ({ text: `${part + 2}. 기능 implementation ${part}/5`, done: done.includes(part) })), { text: "8. 기능 verify", done: false })
  return item
}

const lineOf = (lines: string[], step: number) => lines.find((line) => line.slice(2).startsWith(`${step}. `))

for (const [name, done, part] of [
  ["1/5 머지는 1/5 만 끝내고 verify 를 남긴다", [], 1],
  ["2/5 머지는 2/5 만 끝내고 verify 를 남긴다", [1], 2],
  ["먼저 머지된 5/5 는 끝나고 3/5, 4/5 가 남아 verify 를 남긴다", [1, 2], 5],
] as const) {
  test(name, (t) => {
    const repo = tempDir("feature-split-", t)
    const { plan, lines } = merge(repo, splitItem([...done], [part]), String(1200 + part), true)
    assert.equal(lineOf(lines, part + 2), `✓ ${part + 2}. 기능 implementation ${part}/5`, "맡은 구현 단계를 끝내지 않았다")
    assert.equal(lineOf(lines, 8), "  8. 기능 verify", "남은 구현이 있는데 verify 를 닫았다")
    assert.deepEqual([plan.status, plan.add, plan.lastStage], ["doing", null, false])
  })
}

test("뒤 차수 줄이 아직 없는 1/5 머지는 verify 를 남기고 다음 차수 줄을 더한다", (t) => {
  const repo = tempDir("feature-split-", t)
  const { lines } = merge(repo, splitItem([], [1], [1]), "1201", false)
  assert.deepEqual(lines.slice(2), ["✓ 3. 기능 implementation 1/5", "  8. 기능 verify", "  9. [auto] 기능 implementation 2/5 (앞 사건: #1201 merge)"])
})

test("5/5 가 먼저 끝난 기능에서 마지막으로 남은 4/5 가 머지되면 verify 를 닫고 다음 단계로 넘긴다", (t) => {
  const repo = tempDir("feature-split-", t)
  const { plan, lines } = merge(repo, splitItem([1, 2, 3, 5], [4]), "1204", false)
  assert.deepEqual([lineOf(lines, 6), lineOf(lines, 8)], ["✓ 6. 기능 implementation 4/5", "✓ 8. 기능 verify"])
  assert.equal(plan.add, "[auto] 기능 docs-consolidate (앞 사건: #1204 merge)", "이미 끝난 5/5 를 다시 더하거나 다음 단계를 빠뜨렸다")
})

test("마지막으로 남은 4/5 의 머지 마무리가 뒤 PR 이 남았다고 하면 4/5 와 verify 를 닫지 않는다", (t) => {
  const repo = tempDir("feature-split-", t)
  const { lines } = merge(repo, splitItem([1, 2, 3, 5], [4]), "1204", true)
  assert.deepEqual([lineOf(lines, 6), lineOf(lines, 8)], ["  6. 기능 implementation 4/5", "  8. 기능 verify"])
})

test("열린 구현 차수가 있는데 verify 줄 없이 5/5 가 머지되면 verify 줄을 미리 더하지 않는다", (t) => {
  const repo = tempDir("feature-split-", t)
  const item = splitItem([1, 2], [5])
  item.details.pop()
  item.workers[0]["feature-steps"] = "7"
  const { plan, lines } = merge(repo, item, "1205", false)
  assert.equal(lineOf(lines, 7), "✓ 7. 기능 implementation 5/5")
  assert.equal(plan.add, null, "3/5, 4/5 가 남았는데 verify 줄을 더했다")
})

test("2/5, 3/5, 4/5 의 단계 줄이 아직 없어도 먼저 머지된 5/5 는 verify 를 남긴다", (t) => {
  const repo = tempDir("feature-split-", t)
  const { plan, lines } = merge(repo, splitItem([1], [5], [1, 5]), "1205", false)
  assert.equal(lineOf(lines, 7), "✓ 7. 기능 implementation 5/5")
  assert.equal(lineOf(lines, 8), "  8. 기능 verify", "띄우지 않은 차수가 남았는데 verify 를 닫았다")
  assert.equal(plan.add, "[auto] 기능 implementation 2/5 (앞 사건: #1205 merge)", "빈 차수 줄이 없으면 항목이 멈춘다")
})

test("차수를 3 에서 2 로 다시 나눈 기능은 verify 만 맡은 PR 이 머지되면 verify 를 닫는다", (t) => {
  const repo = tempDir("feature-split-", t)
  const item = featureItem([{ ...row(1, 1201), "feature-steps": "5" }])
  item.details.splice(2, 1, { text: "3. 기능 implementation 1/3", done: true }, { text: "4. 기능 implementation 2/2", done: true }, { text: "5. 기능 verify", done: false })
  const { lines } = merge(repo, item, "1201", false)
  assert.equal(lineOf(lines, 5), "✓ 5. 기능 verify")
})

test("구현 단계 줄이 미리 있어도 스펙 PR 머지는 설계 단계 줄을 더한다", (t) => {
  const repo = tempDir("feature-split-", t)
  const item = featureItem([{ ...row(1, 1201), "feature-steps": "1" }])
  item.details.splice(0, 3, { text: "1. 기능 spec", done: false }, { text: "3. 기능 implementation", done: false })
  const { lines } = merge(repo, item, "1201", false)
  assert.equal(lines.at(-1), "  4. [auto] 기능 technical-design (앞 사건: #1201 merge)", "설계 단계 줄을 빠뜨렸다")
})

test("verify 만 맡은 PR 이 머지돼도 띄우지 않은 구현 차수가 있으면 verify 를 남긴다", (t) => {
  const repo = tempDir("feature-split-", t)
  const item = splitItem([1, 5], [2], [1, 5])
  item.workers[0]["feature-steps"] = "8"
  const { lines } = merge(repo, item, "1202", false)
  assert.equal(lineOf(lines, 8), "  8. 기능 verify", "2/5~4/5 가 남았는데 verify 를 닫았다")
})

test("5/5 가 끝난 뒤 4/5 에 연결한 다른 세션 PR 은 끝난 5/5 줄을 다시 더하지 않는다", () => {
  const item = splitItem([1, 2, 3, 5], [4])
  const steps = stepsOf(item as never).steps
  const four = steps.find((step) => step.number === 6)!
  const plan = advanceLines(steps, [four], [{ name: "implementation", part: 4, total: 5 }], { pr: "99", auto: true })
  assert.equal(plan.add, null)
})

test("verify 가 열린 채 다음 차수 줄이 뒤에 있어도 implementation 2/2 verify worker 는 두 줄을 이어받고 그 PR 머지로 모두 끝난다", (t) => {
  const repo = tempDir("feature-split-", t)
  const item = featureItem([{ ...row(1, 1201), "feature-steps": "3,4" }], "3. 기능 implementation 1/2")
  item.details.push({ text: "4. 기능 verify", done: false })
  merge(repo, item, "1201", false)
  const board = { items: [item] }
  const added = applyOp({ kind: "worker-add", id: item.id, role: "impl", fields: { worktree: "pr2", pr: "1202" }, featureStages: ["기능 implementation 2/2", "기능 verify"] } as never, board as never)
  assert.ok(added.ok, JSON.stringify(added))
  const taken = (board.items[0].workers as Row[]).find((worker) => worker.worktree === "pr2")!
  assert.equal(taken["feature-steps"], "5,4", "열린 verify 줄을 맡지 않고 새 줄을 만들었다")
  const { lines } = merge(repo, board.items[0], "1202", false)
  assert.deepEqual(lines.slice(2, 5), ["✓ 3. 기능 implementation 1/2", "✓ 4. 기능 verify", "✓ 5. 기능 implementation 2/2 (앞 사건: #1201 merge)"])
})
