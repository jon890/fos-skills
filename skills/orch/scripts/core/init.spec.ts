// core/init.ts 의 제안과 적용 계획을 근거 값만으로 본다. 명령 전체는 init/init-propose.spec.ts 와 init/init-apply.spec.ts 가 본다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { confirmDraft, planOf, propose, type Choice, type Evidence, type Item } from "./init.ts"

const WHERE = { repo: "o/r", orchRoot: "/work/r" }

const evidence = (over: Partial<Evidence> = {}): Evidence => ({
  workdir: "/work/r",
  ...WHERE,
  config: { exists: true, raw: {} },
  originBase: "main",
  checks: { kind: "found", names: [], base: "main" },
  workflows: [],
  commands: [{ value: "npm test", evidence: ["package.json"] }],
  spec: { state: "absent", command: null, format: false },
  state: { config: "missing", spec: "missing" },
  ...over,
})

const checks = (ev: Evidence): Item => propose(ev).items.find((item) => item.key === "required_checks")!

function plan(ev: Evidence, pick: Partial<Record<Item["key"], { choice: Choice; value?: unknown }>>, changes: unknown[] = []) {
  const draft = confirmDraft(propose(ev))
  for (const key of Object.keys(draft.required) as Item["key"][]) Object.assign(draft.required[key], { choice: "keep" }, pick[key])
  return planOf({ ...draft, changes }, WHERE)
}

test("CI 없음으로 확인하면 설정에 남은 필수 체크도 지운다", () => {
  const ev = evidence({ config: { exists: true, raw: { queue: { required: ["unit"] } } } })
  const expected = [
    { op: "set", path: "queue.allow_no_checks", value: true },
    { op: "unset", path: "queue.required" },
  ]
  const done = plan(ev, { required_checks: { choice: "none" } })
  assert.deepEqual(done.errors, [])
  assert.deepEqual(done.plan.changes, expected)
  const same = plan(ev, { required_checks: { choice: "none" } }, [{ op: "unset", path: "queue.required" }])
  assert.deepEqual(same.errors, [], "changes 에 같은 지우기가 있어도 경로가 겹쳤다고 막지 않는다")
  assert.deepEqual(same.plan.changes, expected)
  assert.deepEqual(plan(evidence(), { required_checks: { choice: "none" } }).plan.changes, [expected[0]])
})

test("필수 체크는 순서만 다르면 같은 목록이다", () => {
  const ev = evidence({ config: { exists: true, raw: { queue: { required: ["b", "a"] } } }, checks: { kind: "found", names: ["a", "b"], base: "main" } })
  assert.equal(checks(ev).status, "ready")
  assert.deepEqual(plan(ev, { required_checks: { choice: "proposed" } }).plan.changes, [])
  // 빈 이름이 섞인 틀린 값은 같은 목록이 아니다. 고른 값으로 바로잡는다
  const broken = evidence({ config: { exists: true, raw: { queue: { required: ["a", "b", ""] } } }, checks: { kind: "found", names: ["a", "b"], base: "main" } })
  assert.deepEqual(plan(broken, { required_checks: { choice: "proposed" } }).plan.changes, [{ op: "set", path: "queue.required", value: ["a", "b"] }])
  const other = evidence({ config: { exists: true, raw: { queue: { required: ["a"] } } }, checks: { kind: "found", names: ["a", "b"], base: "main" } })
  assert.equal(checks(other).status, "choose")
})

test("무거운 검사 도구가 둘이면 제안을 모두 받아도 적용되고 두 도구가 다 든다", () => {
  const ev = evidence({
    commands: [
      { value: "./gradlew test", evidence: ["build.gradle"] },
      { value: "npx playwright test", evidence: ["package.json"] },
    ],
  })
  const changes = propose(ev).suggestions.flatMap((s) => (s.change ? [s.change] : []))
  assert.deepEqual(changes, [{ op: "set", path: "heavy.exclusive", value: ["\\bgradlew?\\b", "\\bplaywright\\b"] }])
  const { plan: applied, errors } = plan(ev, {}, changes)
  assert.deepEqual(errors, [])
  assert.deepEqual(applied.changes, changes)
})

test("origin/HEAD 를 읽지 못했으면 null 브랜치라고 적지 않는다", () => {
  const { plan: applied } = plan(evidence({ originBase: null }), { base_branch: { choice: "input", value: "develop" } })
  assert.doesNotMatch(applied.notes.join("\n"), /null/)
  assert.match(applied.notes.join("\n"), /origin\/HEAD 를 읽지 못했다.*git remote set-head origin develop/)
})
