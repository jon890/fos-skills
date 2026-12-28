import assert from "node:assert/strict"
import { test } from "node:test"
import {
  featureMergePlan,
  featurePlanProblem,
  nextPendingStep,
  openFeatureStageLine,
  featureStageLineHead,
  featureStageOfLine,
  featureStageText,
  isFeatureItem,
  nextFeatureStage,
  parseFeatureStages,
  unreadFeatureStageLine,
  followStageLine,
  nextStageLine,
} from "./feature-stages.ts"
import { featureFolderOf, featureStageLine } from "../lib/spec/spec.ts"

test("보드 기능 단계의 설명은 단계 판정에 쓰지 않는다", () => {
  assert.deepEqual(featureStageOfLine("3. 기능 implementation 1/2: 기존 응답 확인"), { name: "implementation", part: 1, total: 2 })
  assert.deepEqual(featureStageOfLine("3. [ask] 기능 implementation 1/2 : 확인 범위: 기존 응답"), { name: "implementation", part: 1, total: 2 })
  assert.equal(featureStageOfLine("3. 기능 implementation 3/2: 기존 응답 확인"), undefined)
  assert.equal(parseFeatureStages("implementation 1/2: 기존 응답 확인"), null)
})

test("진행 표시와 대기 조건에 콜론이 있어도 기능 단계를 읽는다", () => {
  for (const mark of ["[auto]", "[ask]", "[wait]", "[wait: 사용자 답변 10:30]"]) {
    const head = `5. ${mark} 기능 verify`
    const line = `${head}: 화면 확인`
    assert.equal(featureStageLineHead(line), head)
    assert.deepEqual(featureStageOfLine(line), { name: "verify" }, mark)
  }
})

test("N/M 뒤 괄호 설명이나 단계 이름에 바로 붙은 괄호가 있어도 기능 단계로 읽는다", () => {
  assert.deepEqual(featureStageOfLine("3. 기능 implementation 2/3 (PR2 주제 문서 한 꼴과 하루 정리)"), { name: "implementation", part: 2, total: 3 })
  assert.deepEqual(featureStageOfLine("3. [ask] 기능 implementation 2/3(PR2)"), { name: "implementation", part: 2, total: 3 })
  assert.deepEqual(featureStageOfLine("6. 기능 verify(화면 확인)"), { name: "verify" })
  assert.deepEqual(featureStageOfLine("6. 기능 verify （화면 확인）"), { name: "verify" })
  // worker-add 가 [ask] 줄을 이어받을 때 머리와 설명을 나누는 기준도 같다
  assert.equal(featureStageLineHead("3. [ask] 기능 implementation 2/3 (PR2: 설명)"), "3. [ask] 기능 implementation 2/3")
  // 괄호 앞이 단계가 아니면 여전히 읽지 않는다
  assert.equal(featureStageOfLine("3. 기능 implementation 2/3 PR2 (설명)"), undefined)
})

test("기능 단계를 적으려 했지만 읽지 못하는 줄만 골라낸다", () => {
  for (const line of ["4. 구현 PR(파일 읽기)", "3. 기능 implementation 2/3 PR2", "5. [ask] 기능 검증", "7. docs-consolidate 정리"]) {
    assert.equal(unreadFeatureStageLine(line), true, line)
  }
  for (const line of ["3. 기능 implementation 2/3 (PR2)", "6. [ask] 기능 verify: 화면 확인", "2. PR 머지 확인", "- 기능 verify 메모"]) {
    assert.equal(unreadFeatureStageLine(line), false, line)
  }
})

test("지시서의 기능 단계는 순서와 구현 차수를 검사한다", () => {
  for (const invalid of [
    "",
    "unknown",
    "spec implementation",
    "verify implementation",
    "implementation 0/2",
    "implementation 2/1",
    "implementation 1/2 verify docs-consolidate",
    "implementation 1/9007199254740992",
  ]) {
    assert.equal(parseFeatureStages(invalid), null, invalid)
  }
  assert.deepEqual(parseFeatureStages("implementation 3/3 verify docs-consolidate")?.map(featureStageText), ["implementation 3/3", "verify", "docs-consolidate"])
  assert.deepEqual(nextFeatureStage(parseFeatureStages("implementation 2/3 verify")!), { name: "implementation", part: 3, total: 3 })
  assert.deepEqual(nextFeatureStage(parseFeatureStages("implementation 3/3 verify")!), { name: "docs-consolidate" })
  assert.equal(nextFeatureStage(parseFeatureStages("docs-consolidate")!), null)
  assert.deepEqual(featureStageLine("# 기능\n기능 단계: spec\n## 할 일\n기능 단계: verify"), { text: "spec", line: 2 })
  assert.equal(featureStageLine("## 할 일\n기능 단계: verify"), null)
  assert.equal(featureFolderOf("## 할 일\n루프를 쓴다(스펙: /outside/a/spec.md)", "/repo"), null)
})

test("스펙 PR 에서 기능 폴더 하나를 찾고 다른 단계는 그대로 둔다", () => {
  const item = { id: "a", details: ["1. 기능 spec", "2. 수동 확인"], workers: [{ worktree: "wt", pr: 77, "feature-steps": "1" }] }
  const steps = item.details.map((text, i) => ({ number: i + 1, done: false, text }))
  assert.equal(isFeatureItem(item), true)
  assert.equal(featureMergePlan(item, steps, "78", []), null)
  assert.deepEqual(featureMergePlan(item, steps, "77", ["docs/features/a/spec.md"]), {
    done: [1],
    status: "doing",
    lastStage: false,
    add: "[auto] 기능 technical-design (앞 사건: #77 merge)",
    feature: "docs/features/a",
    featureUnknown: false,
    design: false,
  })
  assert.equal(featureMergePlan(item, steps, "77", ["docs/features/a/spec.md", "docs/features/b/spec.md"])?.featureUnknown, true)
  // 기능 폴더를 영역으로 묶은 저장소(`docs/features/<영역>/<기능>/`)
  assert.equal(featureMergePlan(item, steps, "77", ["docs/features/board/a/spec.md"])?.feature, "docs/features/board/a")
})

test("기능 단계를 확인하지 못한 이유를 꼬리표로 구분한다", () => {
  const steps = [
    { number: 1, text: "1. 기능 spec", done: false },
    { number: 2, text: "2. 수동 확인", done: false },
  ]
  const item = (feature: string) => ({ id: "a", feature: "docs/features/a", "merged-pr": 70, workers: [{ worktree: "w", role: "impl", pr: 77, "feature-steps": feature, status: "done" }] })
  assert.equal(featurePlanProblem(item("1"), steps, "77"), null)
  assert.match(featurePlanProblem(item("1,2"), steps, "77")!, /^stage-count: /)
  assert.match(featurePlanProblem(item("1"), steps, "78")!, /^worker-row-missing: /)
  assert.match(featurePlanProblem(item("1"), steps, { report: "d9" })!, /^worker-row-missing: /)
  assert.match(featurePlanProblem(item("1"), steps, "70")!, /^already-reflected: /)
  assert.match(featurePlanProblem({ id: "b", details: [] }, steps, "77")!, /^not-feature: /)
})

test("머지 뒤 후속 단계는 보드 번호가 아닌 worker가 맡은 순서로 정한다", () => {
  const item = { id: "a", feature: "docs/features/a", workers: [{ worktree: "wt", pr: 77, "feature-steps": "2,1" }] }
  const steps = [
    { number: 1, done: false, text: "1. 기능 verify" },
    { number: 2, done: false, text: "2. 기능 implementation 1/1" },
  ]
  const plan = featureMergePlan(item, steps, "77", [])
  assert.deepEqual(plan?.done, [2, 1])
  assert.equal(plan?.add, "[auto] 기능 docs-consolidate (앞 사건: #77 merge)")
})

test("다음 단계를 맡은 열린 줄이 미리 있으면 단계 줄을 더하지 않는다", () => {
  const plan = (texts: string[], owned: string) => {
    const steps = texts.map((text, i) => ({ number: i + 1, done: false, text }))
    return featureMergePlan({ id: "a", feature: "docs/features/a", workers: [{ worktree: "wt", pr: 77, "feature-steps": owned }] }, steps, "77", [])
  }
  const prewritten = ["1. 기능 technical-design", "2. 기능 implementation 1/4", "3. 기능 implementation 2/4", "4. 기능 implementation 3/4"]
  // 미리 적은 1/4 가 1/1 을, 2/4 가 2/4 를 맡는다([ask] 표시와 설명이 달라도 같은 단계다)
  assert.equal(plan(prewritten, "1")?.add, null)
  assert.equal(plan(prewritten, "2")?.add, null)
  assert.equal(plan(["1. 기능 implementation 1/4", "2. [ask] 기능 implementation 3/4: 남은 화면"], "1")?.add, null)
  assert.equal(plan(["1. 기능 implementation 2/3", "2. [auto] 기능 implementation 3/3"], "1")?.add, null)
  assert.equal(plan(["1. 기능 implementation 3/3", "2. [wait: 사용자] 기능 verify"], "1")?.add, null)
  // 미리 적은 줄이 없거나 차수가 앞이거나 이미 끝났으면 지금처럼 더한다
  assert.equal(plan(["1. 기능 technical-design", "2. 수동 확인"], "1")?.add, "[auto] 기능 implementation 1/1 (앞 사건: #77 merge)")
  assert.equal(plan(["1. 기능 implementation 2/4", "2. 기능 implementation 1/4"], "1")?.add, "[auto] 기능 implementation 3/4 (앞 사건: #77 merge)")
  const finished = plan(["1. 기능 implementation 1/4", "2. 기능 verify"], "1")
  assert.equal(finished?.add, "[auto] 기능 implementation 2/4 (앞 사건: #77 merge)")
  assert.equal(openFeatureStageLine([{ text: "2. 기능 implementation 2/4", done: true }], { name: "implementation", part: 2, total: 4 }), undefined)
})

test("다음 단계 줄은 앞 PR 이나 보고를 근거로 [auto] 로 더하고, 자동 진행을 끈 저장소만 [ask] 로 더한다", () => {
  const item = { id: "a", feature: "docs/features/a", workers: [{ worktree: "wt", pr: 77, "feature-steps": "1" }] }
  const steps = [{ number: 1, done: false, text: "1. 기능 technical-design" }]
  assert.equal(featureMergePlan(item, steps, "77", [])?.add, "[auto] 기능 implementation 1/1 (앞 사건: #77 merge)")
  assert.equal(featureMergePlan(item, steps, "77", [], false)?.add, "[ask] 기능 implementation 1/1")
  const reported = { id: "a", feature: "docs/features/a", workers: [{ worktree: "wt", dispatch: "d1", "feature-steps": "1", "feature-report": "pending" }] }
  assert.equal(featureMergePlan(reported, [{ number: 1, done: false, text: "1. 기능 plan" }], { report: "d1" }, [])?.add, "[auto] 기능 implementation 1/1 (앞 사건: 보고)")
})

test("앞 사건만 근거인 [auto] 기능 단계 줄과 [ask] 줄만 worker 가 표시를 떼고 이어받는 다음 단계 줄이다", () => {
  for (const line of ["2. [auto] 기능 verify (앞 사건: #5 merge)", "2. [auto] 기능 implementation 1/2: 남은 화면 (앞 사건: 보고)"]) {
    assert.equal(followStageLine(line), true, line)
    assert.equal(nextStageLine(line), true, line)
    assert.ok(featureStageOfLine(line), line)
  }
  for (const line of [
    "2. [auto] 기능 verify",
    "2. [auto] 기능 verify (계획: docs/a)",
    "2. [auto] 기능 verify (스펙: docs/a/spec.md) (앞 사건: #5 merge)",
    "2. [auto] 기능 verify (앞 사건: #5 deploy)",
    "2. [auto] 배포 (앞 사건: #5 merge)",
    "2. 기능 verify (앞 사건: #5 merge)",
  ])
    assert.equal(followStageLine(line), false, line)
  assert.equal(nextStageLine("2. [ask] 기능 verify"), true)
})

const pending = (...texts: string[]) => nextPendingStep(texts.map((text, i) => ({ text: `${i + 1}. ${text}`, done: false })))?.text

test("열린 verify, docs-consolidate 줄 뒤에 구현 줄이 있으면 그 구현 줄이 다음이다", () => {
  assert.equal(pending("기능 verify", "[auto] 기능 implementation 2/2"), "2. [auto] 기능 implementation 2/2")
  assert.equal(pending("기능 verify", "기능 docs-consolidate", "기능 implementation 2/2"), "3. 기능 implementation 2/2")
})

test("첫 미완료 줄이 [ask], [wait], 기능 단계가 아닌 줄, 앞 단계면 뒤에 구현 줄이 있어도 그 줄에서 멈춘다", () => {
  for (const first of ["[ask] 기능 verify", "[wait: 사용자] 기능 verify", "사용자가 확인", "[wait] 배포 확인", "기능 technical-design"])
    assert.equal(pending(first, "[auto] 기능 implementation 2/2"), `1. ${first}`, first)
  assert.equal(pending("기능 verify", "사용자가 확인"), "1. 기능 verify", "구현 줄이 없으면 첫 줄이다")
})

test("열린 verify 줄과 다음 구현 줄 사이에 다른 끝나지 않은 줄이 있으면 그 줄에서 멈춘다", () => {
  for (const between of ["[wait: 배포 확인] 운영 반영", "사용자가 확인", "[ask] 기능 verify", "[wait] 기능 docs-consolidate", "기능 technical-design"])
    assert.equal(pending("기능 verify", between, "[auto] 기능 implementation 2/2"), `2. ${between}`, between)
})
