// verify_task 가 틀린 계획을 통과시키거나 맞는 계획을 막던 입력을 본다.

import assert from "node:assert/strict"
import { realpathSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { type Entry, type Extra, git, inspect, type Phase, Repo, run, tempDir, VERIFY, verify, writePlan } from "../tests/helpers.ts"
import { checkEstimatedSize, checkTestReferences, shellCommands } from "./verify_task.ts"

const SOURCE = "src/a.ts"
const TEST = "src/a.spec.ts"
const PASSES: string[] = []

// 운영 코드 하나와 테스트 하나를 고치는 phase 를 검사해 위반만 낸다
function violations(command: string, source = SOURCE, spec = TEST, extra: Extra = {}): string[] {
  const entries: Entry[] = [
    [source, "수정"],
    [spec, "수정"],
  ]
  return inspect(`### 1. \`${source}\` 와 \`${spec}\` 을 고친다`, command, entries, extra).violations
}

function edited(text: string, from: RegExp, to: string): string {
  const next = text.replace(from, () => to)
  assert.notEqual(next, text, String(from))
  return next
}

const matching = (lines: string[], word: string) => lines.filter((line) => line.includes(word))

test("하위 명령 test 는 테스트 경로가 아니다", () => {
  for (const command of ["go test ./...", "go test ./pkg/..."]) assert.deepEqual(violations(command, "pkg/a.go", "pkg/a_test.go"), PASSES, command)
  for (const command of ["bun test", "bun run test", "deno test", "make test", "npx playwright test"]) assert.deepEqual(violations(command), PASSES, command)
  assert.deepEqual(violations("go test ./test/...", "pkg/a.go", "test/a_test.go"), PASSES)
  for (const command of ["bun test test/b.spec.ts", "npx playwright test test/b.spec.ts"]) {
    assert.equal(matching(violations(command, SOURCE, "test/a.spec.ts"), "실행하지 않는다: test/a.spec.ts").length, 1, command)
  }
})

test("리다이렉션은 명령의 인자가 아니다", () => {
  for (const command of ["pnpm test 2>&1 | tail -20", "npm test > /tmp/x.log", "bun test >o.log 2>&1", "npx vitest run &> out.txt", "pnpm test < /dev/null", "pnpm test </dev/null> /tmp/log"]) {
    assert.deepEqual(violations(command), PASSES, command)
  }
  // 명령 `1` 을 판정하지 못한 명령으로 보아 경고로 낮추지 않는다
  assert.equal(matching(violations("pnpm lint 2>&1"), "검증 절에 테스트 실행 명령이 없다").length, 1)
  const commands = (line: string) => shellCommands(`\`\`\`bash\n${line}\n\`\`\``).map((c) => c.command)
  assert.deepEqual(commands('grep \'>\' a.txt 2>/dev/null && echo "a > b" c2 >> "out file"'), [
    ["grep", ">", "a.txt"],
    ["echo", "a > b", "c2"],
  ])
  assert.deepEqual(commands("diff <(sort a) b"), [["diff", "<"], ["sort", "a"], ["b"]])
  assert.deepEqual(commands("cat <in>out x"), [["cat", "x"]])
})

test("부정한 검사 명령만으로는 완료할 수 없다", () => {
  for (const command of ["! git grep foo -- docs", "! grep -rn foo src"]) assert.equal(matching(violations(command), "검증 절에 테스트 실행 명령이 없다").length, 1, command)
})

test("pnpm vitest run 의 run 은 경로가 아니다", () => {
  for (const command of ["pnpm vitest run", "yarn vitest run --coverage", "npm exec vitest run"]) assert.deepEqual(violations(command), PASSES, command)
  assert.equal(matching(violations("pnpm vitest run src/other", SOURCE, "src/auth/a.spec.ts"), "실행하지 않는다").length, 1)
})

test("줄을 이어 써도 실패를 숨기는 명령을 찾는다", () => {
  assert.equal(matching(violations("pnpm test \\\n  || true"), "테스트 실패를 무시하는 명령").length, 1)
})

test("코드 예시와 주석 안의 글은 계획의 내용이 아니다", () => {
  const broken = (text: (phase: string) => string) => violations("pnpm test", SOURCE, TEST, { text })
  const table = /\| 파일 \| 변경 \|[\s\S]*수정 \|\n/
  assert.equal(
    matching(
      broken((t) => t.replace(table, (all) => `\`\`\`markdown\n${all}\`\`\`\n`)),
      "변경 파일 목록이 비었다",
    ).length,
    1,
  )
  assert.equal(
    matching(
      broken((t) => t.replace(/```bash[\s\S]*?```/, (all) => `<!--\n${all}\n-->`)),
      "실행할 명령이 없다",
    ).length,
    1,
  )
  assert.equal(
    matching(
      broken((t) => t.replace(/### 1\..*/, (all) => `\`\`\`bash\n${all}\n\`\`\``)),
      "작업 항목이 없다",
    ).length,
    1,
  )
  assert.equal(
    matching(
      broken((t) => t.replace("## 목표", "### 목표")),
      "필수 섹션 누락: ## 목표",
    ).length,
    1,
  )
  assert.equal(
    matching(
      broken((t) => t.replace(/\*\*범위 외\*\*.*/, (all) => `\`\`\`\n${all}\n\`\`\``)),
      "필수 섹션 누락: **범위 외**",
    ).length,
    1,
  )
  const example = "| `src/example.ts` | 틀린 종류 |\n"
  for (const hidden of [`\n\`\`\`markdown\n${example}\`\`\`\n`, `\n<!--\n${example}-->\n`])
    assert.deepEqual(
      broken((t) => t + hidden),
      PASSES,
      hidden,
    )
})

test("뒤 phase 에서 지우는 파일은 앞 phase 에서 고쳐도 운영 코드 상한에 세지 않는다", () => {
  const repo = new Repo()
  repo.file("src/old.ts", "x\n".repeat(500))
  repo.file("lib/moved.ts", "x\n".repeat(300))
  const size = (...entries: Entry[]) => checkEstimatedSize("plan", new Set(entries.map((entry) => entry.join("\0"))), repo.root, [])!.core
  assert.equal(size(["src/old.ts", "수정"], ["src/old.ts", "삭제"]), 0)
  assert.equal(size(["src/old.ts", "삭제"]), 0)
  assert.equal(size(["src/new.ts", "신규"], ["src/new.ts", "삭제"]), 60)
  // 고친 뒤 옮긴 파일은 그대로 옮긴 파일이 아니라 새 파일의 줄을 센다
  assert.equal(size(["lib/moved.ts", "수정"], ["lib/moved.ts", "삭제"], ["src/moved.ts", "신규"]), 60)
})

function planRepo(name: string, phase: Phase, index: Record<string, unknown> = {}): Repo {
  const repo = new Repo("verify-task-", true)
  repo.file("docs/flow.md")
  writePlan(repo, name, [phase], { index })
  return repo
}

const commit = (repo: Repo) => {
  git(repo.root, "add", "-A")
  git(repo.root, "commit", "-q", "-m", "c")
}

test("한글이나 공백이 든 계획은 커밋한 자기 자신과 번호가 겹치지 않는다", () => {
  for (const name of ["plan12-취소", "plan12-a b"]) {
    const repo = planRepo(name, { command: "pnpm test" })
    commit(repo)
    const done = verify(repo, [name])
    assert.deepEqual(matching([...done.violations, ...done.warnings], "번호가 겹친다"), [], name)
  }
})

test("한글 경로의 호출 파일과 테스트도 변경 파일에 없다고 알린다", () => {
  const phase: Phase = { work: "### 1. `src/job.ts` 의 `cancelJob()` 을 고친다", command: "pnpm test", entries: [["src/job.ts", "수정"]] }
  const repo = planRepo("plan1-x", phase)
  repo.file("src/job.ts", "export function cancelJob() {}\n")
  repo.file("src/취소.ts", 'import { cancelJob } from "./job.ts"\ncancelJob()\n')
  repo.file("src/취소.spec.ts", 'import { cancelJob } from "./job.ts"\ncancelJob()\n')
  commit(repo)
  const { warnings } = verify(repo, ["plan1-x"])
  assert.equal(matching(warnings, "src/취소.ts").length, 1, warnings.join("\n"))
  assert.equal(matching(warnings, "import 하는 테스트가 plan 의 변경 파일에 없다: src/취소.spec.ts").length, 1, warnings.join("\n"))
})

test("검증에 적은 한글 테스트 경로를 잘라 읽지 않는다", () => {
  const repo = new Repo("verify-task-", true)
  repo.file("tests/취소.spec.ts")
  commit(repo)
  const out: string[] = []
  checkTestReferences("p", "node --test tests/취소.spec.ts", [], repo.root, out)
  assert.deepEqual(out, [])
  // 한글이 붙어 이어진 경로는 나눠서 찾는다
  repo.file("tests/b.spec.ts")
  commit(repo)
  checkTestReferences("p", "tests/b.spec.ts와tests/b.spec.ts, 새테스트tests/b.spec.ts, E2E테스트tests/b.spec.ts, src/a.ts와tests/b.spec.ts", [], repo.root, out)
  assert.deepEqual(out, [])
  checkTestReferences("p", "node --test tests/없음.spec.ts", [], repo.root, out)
  // 한글 폴더나 이름의 뒷부분만 맞는 다른 파일로 통과시키지 않는다
  const missing = ["tests/결제/run.py", "tests/결제/UserIT.java", "tests/없음b.spec.ts", "none.spec.ts와tests/b.spec.ts"]
  const others: string[] = []
  checkTestReferences("p", missing.join(" "), [], repo.root, others)
  assert.equal(others.length, missing.length, others.join("\n"))
  assert.deepEqual(out, ["p — 검증에 적은 테스트 파일이 git 추적 파일이나 신규 계획에 없다: tests/없음.spec.ts"])
})

test("원격 검증의 선행 조건은 인수 검증 계획과 같은 꼴을 받는다", () => {
  const remote = (prerequisite: string, timing: string) => {
    const repo = planRepo("plan1-x", { command: "pnpm test" })
    repo.file(
      "tasks/plan1-x/remote-verification.md",
      `| 선행 조건 | 시점 | 실행 위치 | 명령 | 기대값 |\n| --- | --- | --- | --- | --- |\n| ${prerequisite} | ${timing} | 저장소 | \`scripts/check.sh\` | 통과 |\n`,
    )
    return matching(verify(repo, ["plan1-x"]).violations, "remote-verification.md")
  }
  for (const prerequisite of ["배포(app)", "배포: app", "배포 app"]) {
    assert.deepEqual(remote(prerequisite, "PR 뒤"), [], prerequisite)
    assert.equal(matching(remote(prerequisite, "PR 전"), "PR 전에 돌릴 수 없다").length, 1, prerequisite)
  }
  assert.equal(matching(remote("배포됨", "PR 뒤"), "선행 조건은").length, 1)
})

test("deferred 항목의 null 은 빈 값이다", () => {
  const index = { created_at: "2026-12-01", pr_scope: "하나를 끝낸다", deferred: [{ what: "x", why: null, after: null }] }
  assert.equal(matching(verify(planRepo("plan1-x", { command: "pnpm test" }, index), ["plan1-x"]).violations, "deferred[0] 에 why, after 가 비었다").length, 1)
})

test("각주 정의는 링크가 아니다", () => {
  const done = violations("pnpm test", SOURCE, TEST, { text: (t) => t.replace("## 검증", "값을 바꾼다[^1].\n\n[^1]: 기존 동작은 유지한다.\n[참고]: 없는.md\n\n## 검증") })
  assert.equal(done.length, 1, done.join("\n"))
  assert.match(done[0], /링크 대상 파일이 없다: 없는\.md/)
})

// 다른 폴더가 저장소에 있어야 그 폴더만 돌린다고 판정할 수 있다
const FOLDERS = { "other/b_test.go": "", "pkg/b_test.go": "", "e2e/login/b.spec.ts": "", "src/other/b.spec.ts": "", "test/b.spec.ts": "", "web/b_test.go": "", "crates/a/b.rs": "" }

test("다른 폴더의 테스트만 돌리는 하위 명령은 막는다", () => {
  const cases = [
    ["go test ./other/...", "pkg/a_test.go"],
    ["go test ./pkg", "pkg/sub/a_test.go"],
    ["go test ./pkg/b_test.go", "pkg/sub/a_test.go"],
    ["go test", "pkg/a_test.go"],
    ["cd web && go test ./...", "api/a_test.go"],
    ["go test -C web ./...", "api/a_test.go"],
    ["npx playwright test e2e/login", "e2e/cancel.spec.ts"],
    ["deno test src/other", "src/auth/a.test.ts"],
    ["bun run test src/other", "src/auth/a.spec.ts"],
    ["bun run vitest run src/other", "src/auth/a.spec.ts"],
    ["npx playwright test -- e2e/login", "e2e/cancel.spec.ts"],
    ["bun test --bail test/b.spec.ts", TEST],
    ["cd crates/a && cargo test", "crates/b/tests/a_test.rs"],
  ]
  for (const [command, spec] of cases) assert.equal(matching(violations(command, SOURCE, spec, { files: FOLDERS }), `실행하지 않는다: ${spec}`).length, 1, command)
})

test("그 폴더의 테스트를 돌리는 하위 명령은 통과한다", () => {
  const cases = [
    ["go test -v -run TestCancel ./pkg/...", "pkg/sub/a_test.go"],
    ["go test ./pkg", "pkg/a_test.go"],
    ["go test ./pkg/a.go ./pkg/a_test.go", "pkg/a_test.go"],
    ["go test --timeout 30s ./... -args x", "pkg/a_test.go"],
    ["go test -C backend ./pkg/...", "backend/pkg/a_test.go"],
    ["cd backend && go test ./test/...", "backend/test/a_test.go"],
    ["go test $(go list ./...)", "test/a_test.go"],
    ["deno test ./test/", "test/a.test.ts"],
    ["cd web && deno test test/", "web/test/a.test.ts"],
    ["dotnet test ./test/App.Tests", "test/App.Tests/FooTests.cs"],
    ["dotnet test test/App.Tests/App.Tests.csproj --filter Foo", "test/App.Tests/FooTests.cs"],
    ["dotnet test /p:CollectCoverage=true -- RunConfiguration.MaxCpuCount=1", "src/App.Tests/FooTests.cs"],
    ["npx playwright test --config test/playwright.config.ts", "test/a.spec.ts"],
    ["npx playwright test -c e2e/playwright.config.ts --project chromium", "e2e/a.spec.ts"],
    ["npx playwright test login", "test/login.spec.ts"],
    ["npx playwright test e2e/login.spec.ts:42", "e2e/login.spec.ts"],
    ["cargo test --manifest-path test/Cargo.toml cancel", "test/a_test.rs"],
    ["cd crates/a && cargo test --workspace", "crates/b/tests/a_test.rs"],
    ["bun run test src/auth", "src/auth/a.spec.ts"],
    ["bun run vitest run", "test/a.spec.ts"],
    ["bun run test --timeout 5000 --preload ./setup.ts --coverage-reporter lcov", "test/a.spec.ts"],
    ["bun run test --config vitest.config.ts --project unit", "test/a.spec.ts"],
  ]
  for (const [command, spec] of cases) assert.deepEqual(violations(command, SOURCE, spec, { files: FOLDERS }), PASSES, command)
})

test("하위 명령이 실행할 경로를 알 수 없으면 막지 않고 경고한다", () => {
  const entries: Entry[] = [
    [SOURCE, "수정"],
    ["pkg/a_test.go", "수정"],
  ]
  const done = inspect("### 1. `src/a.ts` 와 `pkg/a_test.go` 를 고친다", "go test example.com/app/pkg/...", entries)
  assert.deepEqual(done.violations, PASSES)
  assert.equal(matching(done.warnings, "실행할 경로를 판정하지 못했다").length, 1, done.warnings.join("\n"))
})

test("채우지 않은 자리표시자를 리다이렉션으로 지우지 않는다", () => {
  for (const command of ["pnpm test <파일>", "npm test -- <path>", "bun test <spec>"]) assert.notDeepEqual(violations(command), PASSES, command)
})

test("주석은 근거 문서 문단을 끊지 않는다", () => {
  const docs = (body: string) => violations("pnpm test", SOURCE, TEST, { files: { "docs/flow.md": "" }, text: (t) => edited(t, /\*\*근거 문서\*\*.*/, body) })
  assert.deepEqual(docs("**근거 문서**:\n<!-- 흐름\n\n문서 -->\n- `docs/flow.md`"), PASSES)
  assert.equal(matching(docs("**근거 문서**: `docs/flow.md`\n<!-- 덤 -->\n`docs/none.md`"), "없는 경로를 가리킨다: docs/none.md").length, 1)
})

test("주석 줄 끝의 역슬래시는 다음 줄을 잇지 않는다", () => {
  assert.equal(matching(violations("pnpm test\n# 뒤는 참고 \\\npnpm test || true"), "테스트 실패를 무시하는 명령").length, 1)
  assert.deepEqual(violations("# 참고 \\\npnpm test"), PASSES)
})

test("BOM 이 있는 phase 도 첫 절을 읽는다", () => {
  assert.deepEqual(violations("pnpm test", SOURCE, TEST, { text: (t) => `\uFEFF${t.slice(t.indexOf("## "))}` }), PASSES)
})

test("원격 검증 표와 인수 검증 계획도 주석 안의 글을 읽지 않는다", () => {
  const table = "| 선행 조건 | 시점 | 실행 위치 | 명령 | 기대값 |\n| --- | --- | --- | --- | --- |\n| 배포 app | PR 뒤 | 저장소 | `scripts/check.sh` | 통과 |\n"
  const remote = (text: string) => {
    const repo = planRepo("plan1-x", { command: "pnpm test" })
    repo.file("tasks/plan1-x/remote-verification.md", text)
    return matching(verify(repo, ["plan1-x"]).violations, "remote-verification.md")
  }
  assert.equal(matching(remote(`<!--\n${table}-->\n`), "원격 검증 표가 없다").length, 1)
  assert.deepEqual(remote(`<!--\n| 예시 |\n| --- |\n-->\n${table}`), [])
  const repo = planRepo("plan1-x", { command: "pnpm test" }, { created_at: "2026-12-01", pr_scope: "하나", deferred: [], verification_plan: "verification-plan.md" })
  repo.file("tasks/plan1-x/verification-plan.md", "## 인수 검증 계획\n<!-- tests/old.spec.ts -->\n")
  commit(repo)
  assert.deepEqual(matching(verify(repo, ["plan1-x"]).violations, "tests/old.spec.ts"), [])
})

test("staged: phase 를 심볼릭 링크를 거친 절대 경로로 줘도 계획 메타데이터를 범위 밖으로 보지 않는다", () => {
  const repo = new Repo("verify-task-", true)
  const dir = writePlan(repo, "plan1-x", [{ entries: [[SOURCE, "신규"]] }])
  repo.file(SOURCE, "export {}\n")
  repo.git("add", "-A")
  const link = join(tempDir("verify-link-"), "repo")
  symlinkSync(repo.root, link)
  for (const root of [repo.root, link]) assert.deepEqual(verify(repo, ["--staged", `${root}/${dir}/phase-01.md`]).violations, PASSES, root)
})

test("staged: 하위 폴더에서 불러 phase 를 찾지 못하면 실행한 위치와 저장소 루트에서 부르라는 안내를 낸다", () => {
  const repo = new Repo("verify-task-", true)
  const phase = `${writePlan(repo, "plan1-x", [{ entries: [[SOURCE, "신규"]] }])}/phase-01.md`
  repo.file(SOURCE, "export {}\n")
  const done = run(VERIFY, { cwd: join(repo.root, "src"), args: ["--staged", phase] })
  assert.equal(done.code, 2, done.stdout)
  assert.ok(done.stderr.includes(`지금 실행한 위치는 ${realpathSync(join(repo.root, "src"))} 다. 저장소 루트에서 부른다`), done.stderr)
})
