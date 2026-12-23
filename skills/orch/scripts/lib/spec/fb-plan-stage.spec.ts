// plan 을 고를 수 있는 기능 단계로 받는 동작과, 띄울 때 보드의 같은 단계 줄을 겹치지 않게 쓰는 동작을 본다(스킬 개선 후보 plan-stage-not-in-loop-stages).
// 단계 판정은 값으로, 지시서 검사는 spec-lint 의 main 으로, 보드 줄은 저장소 interface(transact)로 본다.
// 프로세스를 띄우지 않는다. spec-lint 의 main 은 in-process.ts 의 inProcess 로 부르고, git 은 modules/testkit/git-memory.ts 의 MemoryGit 이 답한다.
// 추천 1등 조회(liveRecommend 의 자식 프로세스)는 고정값(없음)으로 둔다. 단계 검사는 추천과 상관없다.

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { fixedRecommend, main as specLint } from "../../spec/spec-lint.ts"
import { adoptsAskStage as adopts, stepSource } from "../../../../../modules/work-board/item.ts"
import { readBoard, transact, type BoardOp } from "../../../../../modules/work-board/store.ts"
import { startStageProblem } from "../../core/board-find.ts"
import type { BoardItem } from "../../core/board-details.ts"
import { prDecisionOf } from "./completion.ts"
import { featureStagesOf } from "./spec.ts"
import { readSpecFrontmatter, specOutputPaths } from "./spec-frontmatter.ts"
import { advanceLines, featureStageOfLine, featureStageText, nextFeatureStage, parseFeatureStages, prlessStages, sameFeatureStage, unreadFeatureStageLine } from "../../core/feature-stages.ts"

test("plan 은 설계와 구현 사이의 고를 수 있는 단계로 읽고, 설계 다음 차례는 여전히 구현이다", () => {
  assert.deepEqual(parseFeatureStages("plan")?.map(featureStageText), ["plan"])
  assert.deepEqual(parseFeatureStages("technical-design plan implementation 1/2")?.map(featureStageText), ["technical-design", "plan", "implementation 1/2"])
  assert.deepEqual(parseFeatureStages("technical-design implementation")?.map(featureStageText), ["technical-design", "implementation 1/1"])
  for (const invalid of ["plan technical-design", "spec plan", "plan verify", "implementation plan"]) assert.equal(parseFeatureStages(invalid), null, invalid)
  assert.deepEqual(nextFeatureStage(parseFeatureStages("technical-design")!), { name: "implementation", part: 1, total: 1 })
  assert.deepEqual(nextFeatureStage(parseFeatureStages("plan")!), { name: "implementation", part: 1, total: 1 })
  assert.deepEqual(featureStageOfLine("3. 기능 plan: PR 나눔 계획"), { name: "plan" })
  assert.equal(unreadFeatureStageLine("3. 기능 plan: PR 나눔 계획"), false)
})

test("PR 없이 끝나는 단계는 plan 뿐이고, plan 과 PR 단계를 함께 맡으면 PR 을 연다", () => {
  assert.equal(prlessStages(parseFeatureStages("plan")!), true)
  assert.equal(prlessStages(parseFeatureStages("plan implementation 1/1")!), false)
  assert.equal(prlessStages([]), false)
})

test("같은 단계 판정은 구현 차수까지 보고 구현 전체 수는 보지 않는다", () => {
  assert.equal(sameFeatureStage({ name: "implementation", part: 1, total: 6 }, { name: "implementation", part: 1, total: 1 }), true)
  assert.equal(sameFeatureStage({ name: "implementation", part: 2, total: 6 }, { name: "implementation", part: 1, total: 6 }), false)
  assert.equal(sameFeatureStage({ name: "plan" }, { name: "plan" }), true)
})

async function lint(t: TestContext, head: string[]) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "fb-plan-stage-")))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const fake = new MemoryGit()
  assert.equal(fake.run(["init", "-q", folder]).code, 0)
  const file = join(folder, "plan.md")
  writeFileSync(
    file,
    [
      "# 계획 단계",
      "브랜치: `plan/sample`",
      "보드 항목: 새로",
      "worker 선택: `codex` `gpt-6.1-sol` effort `medium`. 행: impl-planned. 이유: 검사 표본이다.",
      ...head,
      "## 할 일",
      "루프를 쓴다(스펙: 새로 쓴다)",
      "",
      "## 완료 기준",
      "",
      "- worker_done 첫 줄을 `완료:` 로 쓰고 계획 경로를 적는다.",
      "",
    ].join("\n"),
  )
  const done = await inProcess(() => withGitExec(fake.exec, () => specLint(["--repo", folder, file], fixedRecommend(null))), {
    runner: (argv, opts, refuse) => (argv[0] === "git" ? fake.run(argv.slice(1), { cwd: opts.cwd }) : refuse(argv, opts)),
  })
  assert.deepEqual(done.spawned, [], "spec-lint 는 git 말고 다른 명령을 띄우지 않는다")
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

test("plan 단계만 맡는 지시서는 단계 검사를 통과하고, PR 을 연다고 정하면 단계 발견으로 막는다", async (t) => {
  const plain = await lint(t, ["기능 단계: plan", "허락: push 와 PR 은 열지 않는다."])
  assert.doesNotMatch(plain.stdout, /: 단계: /, plain.stdout)
  const opens = await lint(t, ["기능 단계: plan", "허락: push, PR 생성을 허락한다."])
  assert.equal(opens.status, 1, opens.stderr || opens.stdout)
  assert.match(opens.stdout, /^plan\.md:5: 단계: plan 단계는 PR 없이 끝나는데 지시서가 PR 을 연다/m)
  // plan 과 구현을 함께 맡으면 PR 을 여는 일이라 막지 않는다
  const both = await lint(t, ["기능 단계: plan implementation 1/1", "허락: push, PR 생성을 허락한다."])
  assert.doesNotMatch(both.stdout, /: 단계: /, both.stdout)
})

const steps = (item: BoardItem) => stepSource(item)[1]
const opts = { id: "f", newSpec: false, hasDesign: true, adopts }

test("설계 머지 뒤 [ask] 구현 줄이 있거나 단계 줄 없이 설계가 있으면 plan 지시서를 받는다", () => {
  const asked: BoardItem = {
    id: "f",
    details: [
      { text: "1. 기능 technical-design", done: true },
      { text: "2. [ask] 기능 implementation 1/1", done: false },
    ],
  }
  assert.equal(startStageProblem(steps(asked), { name: "plan" }, opts), null)
  assert.equal(startStageProblem([], { name: "plan" }, opts), null)
  // 설계가 아직 끝나지 않았으면 막는다
  const designing: BoardItem = { id: "f", details: [{ text: "1. 기능 technical-design", done: false }] }
  assert.match(startStageProblem(steps(designing), { name: "plan" }, opts)!, /다음 단계는 technical-design 인데 지시서는 plan 부터/)
  // 구현 2차수를 기다릴 때는 plan 을 끼우지 않는다
  const second: BoardItem = { id: "f", details: [{ text: "3. [ask] 기능 implementation 2/3", done: false }] }
  assert.match(startStageProblem(steps(second), { name: "plan" }, opts)!, /다음 단계는 implementation 2\/3 인데 지시서는 plan 부터/)
})

function board(t: TestContext, details: { text: string; done: boolean }[]) {
  const folder = mkdtempSync(join(tmpdir(), "fb-plan-stage-board-"))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const file = join(folder, "board.json")
  writeFileSync(file, JSON.stringify({ items: [{ id: "f", title: "기능", status: "doing", details }] }))
  const apply = (...ops: BoardOp[]) => {
    const result = transact(file, () => ops, { recompute: false })
    assert.equal(result.ok, true, JSON.stringify(result))
  }
  const item = () => readBoard(file).items.find((one) => one.id === "f")!
  return { apply, item, texts: () => (item().details as { text: string; done: boolean }[]).map((line) => `${line.done ? "✓" : " "} ${line.text}`) }
}

const add = (worktree: string, featureStages: string[], extra: Partial<Extract<BoardOp, { kind: "worker-add" }>> = {}): BoardOp => ({
  kind: "worker-add",
  id: "f",
  role: "follow",
  fields: { worktree, branch: `b-${worktree}` },
  dispatch: `d-${worktree}`,
  featureStages,
  ...extra,
})

test("코디네이터가 먼저 적은 같은 단계 줄이 있으면 띄울 때 새 줄을 더하지 않고, 기다리던 [ask] 줄은 지운다", (t) => {
  const b = board(t, [
    { text: "1. 기능 technical-design", done: true },
    { text: "2. [ask] 기능 implementation 1/1", done: false },
    { text: "3. [auto] 기능 implementation 1/6: PR1 틀", done: false },
    { text: "4. 기능 implementation 2/6: PR2", done: false },
  ])
  b.apply(add("pr1", ["기능 implementation 1/1"]))
  assert.deepEqual(b.texts(), ["✓ 1. 기능 technical-design", "  3. [auto] 기능 implementation 1/6: PR1 틀", "  4. 기능 implementation 2/6: PR2"])
  const row = (b.item().workers as Record<string, unknown>[]).find((one) => one.worktree === "pr1")!
  assert.equal(row["feature-steps"], "3")
})

test("plan worker 는 [ask] 구현 줄 옆에 plan 줄을 더하고, 완료 보고 뒤에는 그 [ask] 줄이 다음 차례로 남는다", (t) => {
  const b = board(t, [
    { text: "1. 기능 technical-design", done: true },
    { text: "2. [ask] 기능 implementation 1/1", done: false },
  ])
  b.apply(add("plan", ["기능 plan"], { featureReport: true }))
  assert.deepEqual(b.texts(), ["✓ 1. 기능 technical-design", "  2. [ask] 기능 implementation 1/1", "  3. 기능 plan"])
  const row = (b.item().workers as Record<string, unknown>[]).find((one) => one.worktree === "plan")!
  assert.equal(row["feature-steps"], "3")
  assert.equal(row["feature-report"], "pending")
  // 보고를 받으면 plan 줄만 끝내고 구현 줄은 더하지 않는다(이미 [ask] 줄이 있다)
  const lines = (b.item().details as { text: string; done: boolean }[]).map((line, i) => ({ ...line, number: i + 1 }))
  const plan = advanceLines(lines, [lines[2]], [{ name: "plan" }], { pr: null, auto: true })
  assert.deepEqual({ done: plan.done, add: plan.add, status: plan.status }, { done: [3], add: null, status: "doing" })
  b.apply({ kind: "worker-end", id: "f", result: "done", dispatch: "d-plan" }, { kind: "feature-advance", id: "f", status: plan.status, done: plan.done.join(","), report: "d-plan", guard: {} })
  assert.deepEqual(b.texts(), ["✓ 1. 기능 technical-design", "  2. [ask] 기능 implementation 1/1", "✓ 3. 기능 plan"])
})

test("plan 지시서 틀은 칸을 채우면 형식 검사를 통과하고 PR 없는 plan 단계로 읽힌다", () => {
  const template = readFileSync(fileURLToPath(new URL("../../../templates/spec-plan.md", import.meta.url)), "utf8")
  const values: Record<string, string> = { SPECS_DIR: "/abs/.orch/specs", 에이전트: "claude", effort: "medium" }
  const text = template.replace(/\{\{([^}]+)\}\}/g, (_, name: string) => values[name] ?? "run-cancel")
  const read = readSpecFrontmatter(text)
  assert.ok(read.format === "frontmatter", JSON.stringify(read))
  assert.deepEqual(specOutputPaths(read), [], "출력 위치를 적으면 orch spec lint 와 띄우기가 막는다")
  assert.equal(prDecisionOf(text).decision, "no-pr")
  assert.deepEqual(featureStagesOf(text), [{ name: "plan" }])
})
