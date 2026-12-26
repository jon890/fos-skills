// orch init 의 제안 단계를 임시 저장소와 대역 gh 로 본다. 제안은 설정과 공통 지시서를 쓰지 않고 후보 명령을 실행하지 않는다.
// 스펙: docs/features/orch/orch-onboarding/spec.md 의 REQ4, REQ6, REQ7.
// 프로세스를 띄우지 않는다. 저장소는 git 메모리 가짜, gh 는 실행기가 답하는 대역이다(tests/helpers/init-repo.ts).
// 진입점(bin/orch.ts)이 `orch init` 을 init/orch-init.ts 로 푸는지는 throughEntry 로 함수로 본다.
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { cleanupRepos, initScript, makeRepo, orchInit, readMaybe, trackedChanges } from "../../tests/helpers/init-repo.ts"

afterEach(cleanupRepos)

const CI = "name: CI\non: [pull_request]\njobs:\n  test:\n    name: unit\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n      - run: |\n          npm test\n"
const MARK = 'touch "$PWD/ran-marker"'

function proposal(stdout: string) {
  return JSON.parse(stdout).proposal as {
    items: { key: string; status: string; proposed: unknown; candidates: { value: string; evidence: string[] }[]; note: string }[]
    suggestions: { topic: string; text: string; change?: unknown }[]
    cleanup: { path: string }[]
    manual: { path: string; action: string }[]
    problems: { path: string }[]
  }
}

const item = (p: ReturnType<typeof proposal>, key: string) => p.items.find((i) => i.key === key)!

test("제안은 기준 브랜치, 필수 체크, 검증 명령과 근거를 보이고 후보 명령을 실행하거나 설정과 지시서를 쓰지 않는다", async () => {
  const repo = makeRepo({
    "package.json": JSON.stringify({ scripts: { test: MARK, build: MARK } }),
    Makefile: `test:\n\t${MARK}\n`,
    ".github/workflows/ci.yml": CI,
  })
  const done = await orchInit(repo, [], '["unit"]')
  assert.equal(done.status, 0, done.stderr)
  assert.match(done.stdout, /^INIT-PROPOSAL /m)
  assert.match(done.stdout, /기준 브랜치 \[제안\] 지금 값: 없음, 제안: main/)
  assert.match(done.stdout, /필수 CI 체크 \[제안\].*제안: \["unit"\]/)
  assert.match(done.stdout, /`npm test` \(근거: package\.json 의 scripts\.test, \.github\/workflows\/ci\.yml\)/)
  assert.match(done.stdout, /`make test` \(근거: Makefile 의 test 대상\)/)
  assert.equal(existsSync(join(repo.dir, "ran-marker")), false, "후보 명령을 실행하지 않는다")
  assert.equal(existsSync(join(repo.dir, ".orch")), false, "제안은 orch 루트도 만들지 않는다")
  assert.equal(trackedChanges(repo), "", "Git 변경이 없다")
  assert.match(readFileSync(repo.log, "utf8"), /^api --hostname github\.com repos\/o\/r\/rules\/branches\/main /m)
})

test("이미 쓰는 저장소에서도 제안은 설정과 공통 지시서를 그대로 둔다", async () => {
  const spec = "- 검증 명령(`npm test`)을 실제로 실행한다. <!-- orch-rule: verify -->\n"
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: MARK } }) }, { orch: { config: { queue: { method: "merge" } }, spec } })
  const config = readMaybe(join(repo.dir, ".orch", "config.json"))
  const done = await orchInit(repo, ["--json"], "[]")
  assert.equal(done.status, 0, done.stderr)
  assert.equal(readMaybe(join(repo.dir, ".orch", "config.json")), config)
  assert.equal(readMaybe(join(repo.dir, ".orch", "specs", "spec-common.md")), spec)
  assert.equal(item(proposal(done.stdout), "verify_command").status, "ready")
})

test("워크플로와 규칙의 필수 체크가 모두 없으면 CI 없음을 확인받는다", async () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "x" } }) })
  const p = proposal((await initScript(repo, ["--json"], "[]")).stdout)
  assert.equal(item(p, "required_checks").status, "none")
  assert.match(item(p, "required_checks").note, /queue\.allow_no_checks/)
  assert.equal(item(p, "base_branch").status, "ready", "다른 제안은 이어 간다")
})

test("규칙 조회 실패와 요금제 제한은 CI 없음이 아니라 보류다", async () => {
  const repo = makeRepo({ ".github/workflows/ci.yml": CI })
  for (const rules of ["fail", "plan"]) {
    const checks = item(proposal((await initScript(repo, ["--json"], rules)).stdout), "required_checks")
    assert.equal(checks.status, "hold", rules)
    assert.match(checks.note, rules === "plan" ? /요금제 제한/ : /Bad credentials/)
    assert.deepEqual(
      checks.candidates.map((c) => c.value),
      ["unit"],
      "워크플로 job 이름은 후보로만 보인다",
    )
  }
})

test("워크플로는 있는데 규칙의 필수 체크가 없으면 job 이름을 후보로 보이고 고를 때까지 적용하지 않는다", async () => {
  const repo = makeRepo({ ".github/workflows/ci.yml": CI })
  const checks = item(proposal((await initScript(repo, ["--json"], "[]")).stdout), "required_checks")
  assert.equal(checks.status, "choose")
  assert.equal(checks.proposed, null)
})

test("모듈마다 다른 검증 명령과 기준 브랜치 충돌은 근거와 함께 모두 보이고 선택을 기다린다", async () => {
  const repo = makeRepo(
    {
      "web/package.json": JSON.stringify({ scripts: { test: "vitest" } }),
      "web/pnpm-lock.yaml": "",
      "api/build.gradle.kts": "",
      "api/settings.gradle.kts": "",
      "api/gradlew": "",
    },
    { orch: { config: { finish: { base_branch: "develop" } } } },
  )
  const p = proposal((await initScript(repo, ["--json"], "[]")).stdout)
  const verify = item(p, "verify_command")
  assert.equal(verify.status, "choose")
  assert.deepEqual(verify.candidates.map((c) => c.value).sort(), ["cd api && ./gradlew build", "cd web && pnpm run test"])
  const base = item(p, "base_branch")
  assert.equal(base.status, "choose")
  assert.deepEqual(
    base.candidates.map((c) => [c.value, c.evidence[0]]),
    [
      ["main", "origin/HEAD"],
      ["develop", "config.json 의 finish.base_branch"],
    ],
  )
  assert.match(base.note, /git remote set-head origin/)
})

test("무거운 검사, 리뷰 봇, 보드 단계의 근거와 제안을 보이고 봇 신뢰는 설정에 넣지 않는다", async () => {
  const repo = makeRepo({
    "build.gradle": "",
    gradlew: "",
    ".github/workflows/claude-review.yml": "name: review\njobs:\n  claude-review:\n    runs-on: x\n    steps:\n      - uses: anthropics/claude-code-action@v1\n",
  })
  const p = proposal((await initScript(repo, ["--json"], "[]")).stdout)
  const heavy = p.suggestions.find((s) => s.topic === "무거운 검사")!
  assert.match(heavy.text, /Gradle/)
  assert.deepEqual(heavy.change, { op: "set", path: "heavy.exclusive", value: ["\\bgradlew?\\b"] })
  const review = p.suggestions.find((s) => s.topic === "리뷰 봇")!
  assert.deepEqual(review.change, { op: "set", path: "queue.auto_review", value: { review_checks: ["claude-review"] } })
  assert.match(review.text, /trusted_bots 는 사용자에게 따로 확인받아/)
  assert.match(p.suggestions.find((s) => s.topic === "보드 단계")!.text, /기본 단계를 쓴다/)
})

test("정리 후보는 기본값과 같은 값, 생략과 같은 null, 옛 키이고 지운 키는 조치만 안내하며 잘못된 값은 위치를 알린다", async () => {
  const repo = makeRepo(
    {},
    {
      orch: {
        config: {
          queue: { method: "merge", skipped_is_missing: true, before: "x", poll_min_sec: -1, typo_key: 1 },
          finish: { pid_file: null, deploy_workflow: "cd.yml", deploy_branch: "main" },
        },
      },
    },
  )
  const done = await initScript(repo, ["--json"], "[]")
  const p = proposal(done.stdout)
  assert.deepEqual(p.cleanup.map((c) => c.path).sort(), ["finish.pid_file", "queue.method", "queue.skipped_is_missing"])
  assert.deepEqual(
    p.manual.map((m) => m.path),
    ["queue.before"],
  )
  assert.match(p.manual[0].action, /migrate-hooks/)
  assert.deepEqual(p.problems.map((x) => x.path).sort(), ["queue.poll_min_sec", "queue.typo_key"])
  const text = (await initScript(repo, [], "[]")).stdout
  assert.match(text, /오류가 있는 동안 config\.json 에는 위 경로를 고치거나 지우는 변경만 적용한다/)
})

test("확인 파일 초안은 고르지 않은 상태로 저장소 밖에만 쓴다", async () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "x" } }) })
  const out = join(repo.tmp, "draft.json")
  const done = await initScript(repo, ["--out", out], '["unit"]')
  assert.equal(done.status, 0, done.stderr)
  const draft = JSON.parse(readFileSync(out, "utf8"))
  assert.equal(draft.format, "orch-init-confirm/1")
  assert.deepEqual(
    Object.values(draft.required).map((r: any) => r.choice),
    [null, null, null],
  )
  assert.deepEqual(draft.state, { config: "missing", spec: "missing" })
  const inside = await initScript(repo, ["--out", join(repo.dir, "draft.json")])
  assert.equal(inside.status, 2)
  assert.match(inside.stderr, /저장소 안/)
  writeFileSync(join(repo.tmp, "x"), "")
})

test("확인 파일 초안을 쓰지 못하면 이유 한 줄과 2 로 끝난다", async () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "x" } }) })
  for (const out of [join(repo.tmp, "없는 폴더", "draft.json"), repo.tmp]) {
    const done = await initScript(repo, ["--out", out], '["unit"]')
    assert.equal(done.status, 2, done.stdout)
    assert.match(done.stderr, /^orch init: 확인 파일 초안을 쓰지 못했다.*\n$/)
  }
})

test("진입점은 orch init 을 init/orch-init.ts 로 풀고 받은 인자를 넘긴다", async () => {
  const repo = makeRepo({})
  const r = await throughEntry((start) => orch(["init", "--json", "--repo", repo.dir], start), repo.dir)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.started.length, 1)
  assert.equal(r.started[0].script, "init/orch-init.ts")
  assert.ok(r.started[0].args.includes("--json"))
})
