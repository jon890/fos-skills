// orch init --apply 가 확인 파일의 변경만 설정에 반영하고 저장소 파일을 상태대로 다루는지 임시 저장소로 본다.
// 스펙: docs/features/orch/orch-onboarding/spec.md 의 REQ5, REQ6, REQ7 과 docs/features/orch/common-rules-from-skill/spec.md 의 REQ7.
import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { ownMark } from "../spec/common-document.ts"
import { cleanupRepos, draftWith, initScript, makeRepo, orchInit, readMaybe } from "../../../tests/helpers/init-repo.ts"

afterEach(cleanupRepos)

const MARK = 'touch "$PWD/ran-marker"'
const config = (dir: string) => readMaybe(join(dir, ".orch", "config.json"))
const spec = (dir: string) => readMaybe(join(dir, ".orch", "specs", "spec-common.md"))
const OLD_SPEC = "## 공통\n\n- 저장소만의 규칙\n- 검증 명령(`npm test`)을 실제로 실행한다. <!-- orch-rule: verify -->\n- 다른 줄\n"

test("처음 쓰는 저장소에서 값이 모두 있으면 값은 설정에, 저장소 파일에는 정리 표시만 쓴다", async () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: MARK } }), "CLAUDE.md": "" })
  const file = await draftWith(repo, '["unit"]', (d) => {
    d.required.base_branch.choice = "proposed"
    d.required.required_checks.choice = "proposed"
    d.required.verify_command.choice = "proposed"
    d.spec_values = { format_command: false, design_dir: "docs/rfc/" }
  })
  const done = await orchInit(repo, ["--apply", file], '["unit"]')
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.equal(spec(repo.dir), `${ownMark()}\n`)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { worker: { common: { verify_command: "npm test", format_command: false, design_dir: "docs/rfc/" } } }, "기본값과 같은 선택은 설정에 쓰지 않는다")
  assert.equal(existsSync(join(repo.dir, "ran-marker")), false, "적용도 후보 명령을 실행하지 않는다")
  assert.ok(existsSync(join(repo.dir, ".orch", "config.reference.jsonc")), "참고 파일을 만든다")
})

test("처음 쓰는 저장소에서 값이 빠지면 저장소 파일을 만들지 않고 이름을 알리며 다른 설정은 적용한다", async () => {
  const repo = makeRepo({})
  const file = await draftWith(repo, "[]", (d) => {
    d.required.verify_command.choice = "input"
    d.required.verify_command.value = "make test"
    d.changes = [{ op: "set", path: "queue.method", value: "squash" }]
  })
  const done = await initScript(repo, ["--apply", file])
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.equal(spec(repo.dir), null)
  assert.match(done.stdout, /INIT-MISSING 빠진 값 format_command: orch config set worker\.common\.format_command/)
  assert.match(done.stdout, /INIT-SKIPPED spec .*빠진 값이 있어 만들지 않았다/)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { method: "squash" }, worker: { common: { verify_command: "make test" } } })
})

test("정리한 저장소와 정리하지 않은 저장소의 파일은 바꾸지 않고 검증 명령은 설정에 쓴다", async () => {
  for (const [before, want] of [
    [`${ownMark()}\n- 저장소 규칙\n`, /INIT-MISSING 빠진 값 format_command/],
    [OLD_SPEC, /INIT-MANUAL spec 정리하지 않은 공통 지시서 사본이다.*orch spec common-migrate/],
  ] as const) {
    const repo = makeRepo({}, { orch: { spec: before } })
    const file = await draftWith(repo, "[]", (d) => {
      d.required.verify_command.choice = "input"
      d.required.verify_command.value = "make test"
    })
    const done = await initScript(repo, ["--apply", file])
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.equal(spec(repo.dir), before)
    assert.match(done.stdout, want)
    // 사본은 손으로 고치지 않고 정리 명령으로 정리한다. 할 일은 하나만 낸다
    assert.ok(!done.stdout.includes("그 파일을 직접 고친다"), done.stdout)
    assert.deepEqual(JSON.parse(config(repo.dir)!), { worker: { common: { verify_command: "make test" } } })
  }
})

test("모르는 값 이름이나 여러 줄 값은 확인 파일 오류다", async () => {
  const repo = makeRepo({}, { orch: { config: {} } })
  for (const bad of [{ no_such: "x" }, { design_dir: "a\nb" }, { verify_command: "x" }, { pr_format: "" }]) {
    const file = await draftWith(repo, "[]", (d) => {
      d.spec_values = bad
    })
    const done = await initScript(repo, ["--apply", file])
    assert.equal(done.status, 2)
    assert.match(done.stdout, /INIT-INVALID spec_values 는/)
  }
  assert.equal(config(repo.dir), "{}\n")
})

test("정리 후보는 고른 것만 지우고 다른 값과 지시서는 보존한다", async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { method: "merge", poll_min_sec: 60 }, finish: { deploy_workflow: "cd.yml", deploy_branch: "main" } }, spec: OLD_SPEC } })
  const file = await draftWith(repo, "[]", (d) => {
    d.changes = [{ op: "unset", path: "queue.method" }]
  })
  const done = await initScript(repo, ["--apply", file])
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { poll_min_sec: 60 }, finish: { deploy_workflow: "cd.yml", deploy_branch: "main" } })
  assert.equal(spec(repo.dir), OLD_SPEC)
})

test("CI 없음을 확인받으면 allow_no_checks 를 켜고, 다른 브랜치를 고르면 설정에 쓰고 origin/HEAD 를 맞추라고 알린다", async () => {
  const repo = makeRepo({}, { orch: { config: {} } })
  const file = await draftWith(repo, "[]", (d) => {
    d.required.required_checks.choice = "none"
    d.required.base_branch.choice = "input"
    d.required.base_branch.value = "develop"
  })
  const done = await initScript(repo, ["--apply", file])
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { allow_no_checks: true }, finish: { base_branch: "develop" } })
  assert.match(done.stdout, /INIT-NOTE .*git remote set-head origin develop/)
})

test("확인 파일을 만든 뒤 설정이 바뀌면 아무것도 쓰지 않고 새 제안을 낸다", async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { method: "merge" } }, spec: OLD_SPEC } })
  const file = await draftWith(repo, "[]", (d) => {
    d.required.verify_command.choice = "input"
    d.required.verify_command.value = "make"
    d.changes = [{ op: "unset", path: "queue.method" }]
  })
  writeFileSync(join(repo.dir, ".orch", "config.json"), '{"queue":{"method":"squash"}}\n')
  const done = await initScript(repo, ["--apply", file])
  assert.equal(done.status, 1)
  assert.match(done.stdout, /^INIT-STALE /m)
  assert.match(done.stdout, /^INIT-PROPOSAL /m)
  assert.equal(config(repo.dir), '{"queue":{"method":"squash"}}\n')
  assert.equal(spec(repo.dir), OLD_SPEC)
})

test("설정에 오류가 있으면 오류 수정만 적용하고 오류 키를 둔 채 다른 키를 바꾸지 않는다", async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { typo_key: 1 } }, spec: OLD_SPEC } })
  const other = await draftWith(repo, "[]", (d) => {
    d.changes = [{ op: "set", path: "queue.method", value: "squash" }]
    d.required.verify_command.choice = "input"
    d.required.verify_command.value = "make"
  })
  const rejected = await initScript(repo, ["--apply", other])
  assert.equal(rejected.status, 1)
  assert.match(rejected.stdout, /INIT-REJECTED config .*오류를 고치는 변경만 받는다.*queue\.method/)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { typo_key: 1 } })
  assert.equal(spec(repo.dir), OLD_SPEC)

  const fix = await draftWith(repo, "[]", (d) => {
    d.changes = [{ op: "unset", path: "queue.typo_key" }]
  })
  assert.equal((await initScript(repo, ["--apply", fix])).status, 0)
  assert.deepEqual(JSON.parse(config(repo.dir)!), {})
})

test("설정을 쓴 뒤 저장소 파일을 만들지 못하면 반영한 설정과 까닭을 함께 알린다", async () => {
  const repo = makeRepo({})
  writeFileSync(join(repo.dir, "notes"), "x")
  const file = await draftWith(repo, "[]", (d) => {
    d.required.verify_command.choice = "input"
    d.required.verify_command.value = "make"
    d.spec_values = { format_command: false }
    d.changes = [{ op: "set", path: "finish.specs_dir", value: "notes" }]
  })
  const done = await initScript(repo, ["--apply", file])
  assert.equal(done.status, 1, done.stderr)
  assert.match(done.stdout, /INIT-APPLIED config set finish\.specs_dir "notes"/)
  assert.match(done.stdout, /INIT-MANUAL spec .*ENOTDIR/)
  assert.equal(JSON.parse(config(repo.dir)!).finish.specs_dir, "notes")
})

test("지운 키를 지우는 변경은 핸들러 이행을 안내하며 거절하고 잘못된 값의 설정도 거절한다", async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { before: "backup.sh" } } } })
  const removed = await draftWith(repo, "[]", (d) => {
    d.changes = [{ op: "unset", path: "queue.before" }]
  })
  const done = await initScript(repo, ["--apply", removed])
  assert.equal(done.status, 1)
  assert.match(done.stdout, /migrate-hooks/)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { before: "backup.sh" } })

  const clean = makeRepo({}, { orch: { config: {} } })
  const bad = await draftWith(clean, "[]", (d) => {
    d.changes = [{ op: "set", path: "queue.poll_min_sec", value: -1 }]
  })
  const badDone = await initScript(clean, ["--apply", bad])
  assert.equal(badDone.status, 1)
  assert.match(badDone.stdout, /INIT-REJECTED config .*queue\.poll_min_sec/)
})

test("선택이 필요한 항목에 proposed 를 주거나 형식이 틀린 확인 파일은 아무것도 쓰지 않는다", async () => {
  const repo = makeRepo({ "a/package.json": JSON.stringify({ scripts: { test: "x" } }), "b/package.json": JSON.stringify({ scripts: { test: "y" } }) }, { orch: { spec: OLD_SPEC } })
  const file = await draftWith(repo, "[]", (d) => {
    d.required.verify_command.choice = "proposed"
  })
  const done = await initScript(repo, ["--apply", file])
  assert.equal(done.status, 2)
  assert.match(done.stdout, /INIT-INVALID required\.verify_command: 상태가 choose 라 proposed 를 받지 않는다/)
  assert.equal(spec(repo.dir), OLD_SPEC)
})

test("지운 옛 키가 남아 있어도 관계없는 설정 변경은 적용한다", async () => {
  const repo = makeRepo({}, { orch: { config: { queue: { before: "backup.sh" } } } })
  const file = await draftWith(repo, "[]", (d) => {
    d.changes = [{ op: "set", path: "queue.method", value: "squash" }]
  })
  const done = await initScript(repo, ["--apply", file])
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.deepEqual(JSON.parse(config(repo.dir)!), { queue: { before: "backup.sh", method: "squash" } })
})

test("백틱이 든 명령, 잘못된 브랜치 이름, 겹치는 변경 경로는 확인 파일 오류다", async () => {
  const repo = makeRepo({}, { orch: { config: {} } })
  const file = await draftWith(repo, "[]", (d) => {
    d.required.verify_command.choice = "input"
    d.required.verify_command.value = "echo `x`"
    d.required.base_branch.choice = "input"
    d.required.base_branch.value = "-x"
    d.changes = [
      { op: "set", path: "queue.auto_review.review_checks", value: ["r"] },
      { op: "set", path: "queue.auto_review", value: {} },
    ]
  })
  const done = await initScript(repo, ["--apply", file])
  assert.equal(done.status, 2)
  assert.match(done.stdout, /verify_command\.value 는 백틱 없는/)
  assert.match(done.stdout, /base_branch\.value 는 브랜치 이름/)
  assert.match(done.stdout, /겹치는 경로/)
  assert.equal(config(repo.dir), "{}\n")
})
