// 인계를 받을 때와 이미 맡은 인계가 다시 왔을 때 받는 항목의 PR 줄을 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { writeBoard } from "../lib/board/board-file.ts"
import { tagFirst } from "../../tests/helpers/tag-first-git.ts"
import { B, enqueue, gitA, handoff, items, setItems, syncB, tick, world, type World } from "../../tests/helpers/distribute-tick-world.ts"

const FOLDER = "docs/features/retarget-pr"
const SPEC = "# 기능\n\n확인: 2026-12-10\n\n## 요구사항과 인수 조건\n\n| ID | 내용 |\n| --- | --- |\n| REQ1 | 한다 |\n"
const DESIGN = "# 설계\n\n## PR 나눔\n\n| 번호 | 이름 | 맡는 요구사항 | 앞 PR |\n| --- | --- | --- | --- |\n| 1 | 앞 | REQ1 | - |\n| 2 | 뒤 | REQ1 | - |\n"
const WORK = [
  "---",
  "version: 1",
  "kind: work",
  "branch: fix/small",
  "common: spec-common.md",
  "worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}",
  "board: {id: feat-a, pr_row: 2}",
  `loop: {spec: ${FOLDER}/spec.md, stages: "implementation 2/2"}`,
  "permissions: []",
  "---",
  "기능 구현 본문이다.",
  "",
].join("\n")

type Row = { number: number; prs: { number: number; merged?: boolean }[] }

// 2번 줄의 구현을 넘겨 받는 쪽이 맡은 상태를 만든다
async function received(prepare: (w: World) => void = () => {}) {
  const w = world()
  writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
  mkdirSync(join(w.a.repo, FOLDER), { recursive: true })
  writeFileSync(join(w.a.repo, FOLDER, "spec.md"), SPEC)
  writeFileSync(join(w.a.repo, FOLDER, "design.md"), DESIGN)
  gitA(w, w.a.repo, "add", FOLDER)
  gitA(w, w.a.repo, "commit", "-q", "-m", "feature")
  gitA(w, w.a.repo, "push", "-q", "origin", "HEAD:refs/heads/main")
  setItems(
    w.a,
    items(w.a).map((item) => ({ ...item, feature: FOLDER })),
  )
  writeFileSync(join(w.a.repo, "w1.md"), WORK)
  enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 2/2" })
  await tick(w.a, 10)
  prepare(w)
  await syncB(w)
  const rows = () => (items(w.b)[0]["pr-rows"] as Row[]).map((row) => [row.number, ...row.prs.map((pr) => `${pr.number} ${pr.merged === true}`)])
  assert.deepEqual(rows(), [[1], [2]])
  // 보낸 쪽이 회신을 처리하기 전에 다시 보낸다. 그 사이 보낸 쪽 1번 줄의 PR 이 머지됐다
  const resend = async () => {
    const [sent] = items(w.a)
    setItems(w.a, [{ ...sent, "pr-rows": [{ id: "r1", number: 1, name: "앞", requirements: ["REQ1"], after: [], prs: [{ repo: "", number: 101, merged: true }] }] }])
    assert.equal((await handoff(w.a, "feat-a", "--on", B.environment)).status, 0)
    const out = String((await syncB(w)).stdout)
    assert.match(out, /HANDOFF-RECEIVED issue-7/)
    return out
  }
  return { w, rows, resend }
}

test("같은 인계가 다시 오면 그 사이 머지된 PR 을 받은 줄에 적는다", async () => {
  const { rows, resend } = await received()
  await resend()
  assert.deepEqual(rows(), [[1, "101 true"], [2]])
})

test("받은 뒤 재설계로 PR 줄이 바뀌었으면 같은 인계가 다시 와도 옛 표로 되돌리지 않고, 자리가 같은 줄에만 머지된 PR 을 적는다", async () => {
  for (const [names, expected] of [
    [
      ["앞", "뒤", "새로 나눈 일"],
      [[1, "101 true"], [2], [3]],
    ],
    // 온 번호가 어느 표의 1번인지 알 수 없어 적지 않고 알린다
    [
      ["새로 나눈 일", "앞", "뒤"],
      [[1], [2], [3]],
    ],
    // 다른 줄의 번호와 이름이 그대로여도 머지된 PR 의 줄이 바뀌었으면 적지 않는다
    [
      ["다른 일", "뒤"],
      [[1], [2]],
    ],
  ] as const) {
    const { w, rows, resend } = await received()
    const table = names.map((name, i) => ({ name, number: i + 1, requirements: ["REQ1"], predecessors: [] }))
    const design = "f".repeat(40)
    const applied = writeBoard(w.b.board, [{ kind: "pr-rows-apply", id: "issue-7", prRows: JSON.stringify(table), design }])
    assert.equal(applied.code, 0, applied.stderr)
    const out = await resend()
    assert.deepEqual([rows(), items(w.b)[0]["pr-rows-design"]], [expected, design])
    const told = /^HANDOFF-PR-ROWS issue-7 재설계로 줄이 바뀌어 PR #101 을 적지 않았다/m
    if (names[0] === "앞") assert.doesNotMatch(out, told)
    else assert.match(out, told)
  }
})

test("재설계로 자리가 바뀐 줄에 이미 걸린 PR 이 머지돼 다시 오면 그 줄을 머지로 적는다", async () => {
  const { w, rows, resend } = await received()
  const apply = (names: string[], design: string, links?: string) => {
    const table = names.map((name, i) => ({ name, number: i + 1, requirements: ["REQ1"], predecessors: [] }))
    const applied = writeBoard(w.b.board, [{ kind: "pr-rows-apply", id: "issue-7", prRows: JSON.stringify(table), design, ...(links ? { links } : {}) }])
    assert.equal(applied.code, 0, applied.stderr)
  }
  apply(["앞", "뒤"], "e".repeat(40), JSON.stringify([{ number: 1, pr: 101, merged: false }]))
  apply(["새로 나눈 일", "앞", "뒤"], "f".repeat(40))
  assert.deepEqual(rows(), [[1], [2, "101 false"], [3]])
  assert.doesNotMatch(await resend(), /적지 않았다/)
  assert.deepEqual(rows(), [[1], [2, "101 true"], [3]])
})

test("원격에 태그 main 이 있어도 브랜치 없는 인계는 지금 main 의 설계 표로 줄을 만든다", async (t) => {
  // received 가 두 줄이 만들어졌는지 확인한다. 받는 쪽의 origin/main 은 설계가 들어오기 전 커밋이다
  const { w } = await received((w) => {
    const old = gitA(w, w.a.repo, "rev-parse", "HEAD~1")
    gitA(w, w.a.repo, "push", "-q", "origin", `${old}:refs/tags/main`)
    gitA(w, w.b.repo, "fetch", "-q", "origin", "refs/tags/main")
    gitA(w, w.b.repo, "update-ref", "refs/remotes/origin/main", old)
    tagFirst(t, w.b.git, "main")
  })
  assert.equal(gitA(w, w.b.repo, "rev-parse", "refs/remotes/origin/main"), gitA(w, w.a.repo, "rev-parse", "HEAD"))
})

test("넘겨받은 브랜치와 이름이 같은 태그가 있어도 그 브랜치 커밋의 설계 표로 줄을 만든다", async (t) => {
  const w = world()
  gitA(w, w.a.repo, "push", "-q", "origin", "HEAD:refs/tags/fix/small")
  gitA(w, w.a.repo, "checkout", "-q", "-b", "fix/small")
  mkdirSync(join(w.a.repo, FOLDER), { recursive: true })
  writeFileSync(join(w.a.repo, FOLDER, "spec.md"), SPEC)
  writeFileSync(join(w.a.repo, FOLDER, "design.md"), DESIGN)
  gitA(w, w.a.repo, "add", FOLDER)
  gitA(w, w.a.repo, "commit", "-q", "-m", "feature")
  gitA(w, w.a.repo, "push", "-q", "origin", "fix/small")
  setItems(
    w.a,
    items(w.a).map((item) => ({ ...item, feature: FOLDER, branch: "fix/small" })),
  )
  writeFileSync(join(w.a.repo, ".git", "info", "exclude"), "/.orch/\n/w1.md\n")
  writeFileSync(join(w.a.repo, "w1.md"), WORK)
  enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 2/2" })
  await tick(w.a, 10)
  tagFirst(t, w.b.git, "fix/small")
  await syncB(w)
  assert.deepEqual(
    (items(w.b)[0]["pr-rows"] as Row[] | undefined)?.map((row) => row.number),
    [1, 2],
  )
})

const work = (stages: string, row?: number) => WORK.replace(", pr_row: 2", row ? `, pr_row: ${row}` : "").replace("implementation 2/2", stages)
const stageLines = (w: World) => (items(w.b)[0].details as Array<{ text: string }>).map((line) => line.text).filter((text) => text.includes("기능 "))

test("PR 줄로 받은 항목에는 기능 단계 줄을 만들지 않고, 번호가 없거나 틀린 PR 줄은 빼고 보낸다", async () => {
  const { w, rows } = await received()
  assert.deepEqual(stageLines(w), [])
  const row = (id: string, number: unknown, ...prs: unknown[]) => ({ id, number, name: id, requirements: ["REQ1"], after: [], prs: prs.map((pr) => ({ repo: "", number: pr, merged: true })) })
  setItems(w.a, [{ ...items(w.a)[0], "pr-rows": [row("앞", 1, 101, 0, 1.5), row("표에서 빠진 줄", null, 102), row("틀린 줄", 1.5, 103), row("영", 0, 104)] }])
  assert.equal((await handoff(w.a, "feat-a", "--on", B.environment)).status, 0)
  assert.match(String((await syncB(w)).stdout), /HANDOFF-RECEIVED issue-7/)
  assert.deepEqual(rows(), [[1, "101 true"], [2]])
})

test("PR 줄이 없는 지시서는 앞 단계를 마친 것만 기능 단계 줄을 만들고, 다시 받아도 줄을 더하지 않는다", async () => {
  for (const [stages, expected] of [
    ["technical-design", []],
    ["implementation 1/2", []],
    ["implementation 2/2", ["1. 기능 implementation 2/2"]],
  ] as const) {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
    writeFileSync(join(w.a.repo, "w1.md"), work(stages))
    enqueue(w.a, "w1", "feat-a", 0, { stage: stages })
    await tick(w.a, 10)
    for (const _ of ["처음", "다시"]) {
      assert.match(String((await syncB(w)).stdout), /HANDOFF-RECEIVED issue-7/)
      assert.deepEqual(stageLines(w), expected)
      assert.equal((await handoff(w.a, "feat-a", "--on", B.environment)).status, 0)
    }
  }
})

test("표에 없는 줄의 일을 받을 때 표의 줄이 모두 머지됐어도 할 단계 줄을 남긴다", async () => {
  const w = world()
  writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
  mkdirSync(join(w.a.repo, FOLDER), { recursive: true })
  writeFileSync(join(w.a.repo, FOLDER, "spec.md"), SPEC)
  writeFileSync(join(w.a.repo, FOLDER, "design.md"), DESIGN)
  gitA(w, w.a.repo, "add", FOLDER)
  gitA(w, w.a.repo, "commit", "-q", "-m", "feature")
  gitA(w, w.a.repo, "push", "-q", "origin", "HEAD:refs/heads/main")
  const row = (number: number, name: string) => ({ id: `r${number}`, number, name, requirements: ["REQ1"], after: [], prs: [{ repo: "", number: 100 + number, merged: true }] })
  setItems(
    w.a,
    items(w.a).map((item) => ({ ...item, feature: FOLDER, "pr-rows": [row(1, "앞"), row(2, "뒤")] })),
  )
  writeFileSync(join(w.a.repo, "w1.md"), work("verify", 3))
  enqueue(w.a, "w1", "feat-a", 0, { stage: "verify" })
  await tick(w.a, 10)
  assert.match(String((await syncB(w)).stdout), /HANDOFF-RECEIVED issue-7/)
  assert.deepEqual(stageLines(w), ["1. 기능 verify"])
})
