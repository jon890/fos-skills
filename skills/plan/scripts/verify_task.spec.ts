// verify_task 가 틀린 계획을 통과시키거나 맞는 계획을 막던 입력을 본다.

import assert from "node:assert/strict"
import { realpathSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { type Entry, type Extra, git, inspect, kind, type Phase, Repo, run, tempDir, VERIFY, verify, writePlan } from "../tests/helpers.ts"
import { checkEstimatedSize, checkTestReferences, isTest, runnableTest, shellCommands } from "./verify_task.ts"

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

test("변경 파일 행은 경로 하나와 아는 변경 종류를 적고 저장소 안의 경로여야 한다", () => {
  const rows = (row: string) => violations("pnpm test", SOURCE, TEST, { text: (t) => edited(t, /(?<=수정 \|\n)(?!\|)/, `${row}\n`) })
  assert.deepEqual(rows("| `./src/b.ts` | 수정 (설명) |"), PASSES)
  for (const row of ["| `src/b.ts` `src/c.ts` | 수정 |", "| `src/b.ts` | 변경 |", "| `src/b.ts` | 수정함 |", "| `src/b.ts` | 미수정 |", "| `src/b.ts` | |"])
    assert.equal(matching(rows(row), "변경 파일 행의 경로 또는 변경 종류가 잘못됐다").length, 1, row)
  for (const path of ["/src/b.ts", "../b.ts", "$HOME/b.ts", "~/b.ts"]) assert.equal(matching(rows(`| \`${path}\` | 수정 |`), "저장소 상대경로가 필요하다").length, 1, path)
  assert.equal(matching(rows("| `./src/a.ts` | 수정 |"), "변경 파일 중복: src/a.ts").length, 1)
})

// phase 파일은 하나인데 index 의 phases 만 바꿔 index.json 위반을 낸다
function indexed(phases: unknown, extra: Record<string, unknown> = {}): string[] {
  const index = { phases, total_phases: Array.isArray(phases) ? phases.length : 1, ...extra }
  return matching(verify(planRepo("plan1-x", { command: "pnpm test" }, index), ["plan1-x"]).violations, "index.json")
}

test("index 의 phase 는 실제 phase 파일과 하나씩 맞고 아는 실행 등급을 하나만 적는다", () => {
  const phase = { number: 1, file: "phase-01.md" }
  for (const grade of [{ execution_profile: "fast" }, { execution_profile: "standard" }, { execution_profile: "deep" }, { model: "haiku" }, { model: "sonnet" }, { model: "opus" }])
    assert.deepEqual(indexed([{ ...phase, ...grade }]), [], JSON.stringify(grade))
  for (const grade of [{}, { execution_profile: "slow" }, { model: "gpt" }, { model: 1 }, { execution_profile: "fast", model: "opus" }, { execution_profile: "fast", model: "gpt" }])
    assert.equal(matching(indexed([{ ...phase, ...grade }]), "execution_profile/model schema 오류").length, 1, JSON.stringify(grade))
  const good = { ...phase, execution_profile: "fast" }
  assert.equal(matching(indexed([null]), "phases[0] 가 객체가 아니다").length, 1)
  assert.equal(matching(indexed([{ number: 1, execution_profile: "fast" }]), "phases[0] 에 file 가 없다").length, 1)
  assert.equal(matching(indexed([{ ...good, file: "phase-02.md" }]), "phase-02.md 가 없다").length, 1)
  for (const phases of [[], [good, { ...good, number: 2 }]]) assert.equal(matching(indexed(phases), "phases 목록과 실제 phase 파일이 일치하지 않는다").length, 1)
  for (const phases of [{}, undefined]) assert.equal(matching(indexed(phases ?? null), "index 객체와 phases 배열이 필요하다").length, 1)
})

test("앞 phase 가 만들거나 지운 파일을 glob 으로 적어도 뒤 phase 의 파일 상태에 반영한다", () => {
  const states = (first: Entry[], second: Entry[]) => {
    const repo = new Repo("verify-task-", true)
    repo.file("docs/flow.md")
    repo.file("gen/a.ts")
    writePlan(repo, "plan1-x", [{ entries: first }, { entries: second }])
    return verify(repo, ["plan1-x"]).violations.filter((line) => /존재|덮는다/.test(line))
  }
  assert.deepEqual(states([["src/new.ts", "신규"]], [["src/*.ts", "수정"]]), [])
  assert.deepEqual(states([["src/*.ts", "신규/수정"]], [["src/new.ts", "수정"]]), [])
  for (const second of ["gen/a.ts", "gen/*.ts"]) assert.equal(matching(states([["gen/*.ts", "삭제"]], [[second, "수정"]]), `수정 파일이 존재하지 않는다: ${second}`).length, 1, second)
  assert.deepEqual(states([["src/a*.ts", "신규"]], [["src/*.ts", "수정"]]), [])
  assert.deepEqual(states([["gen/*.ts", "삭제"]], [["gen/a.ts", "신규"]]), [])
  assert.equal(matching(states([["src/*.ts", "신규"]], [["src/new.ts", "신규"]]), "앞 phase 의 glob src/*.ts 이 이미 덮는다: src/new.ts").length, 1)
})

test("파일을 다루거나 검사만 하는 명령은 테스트 실행으로 세지 않는다", () => {
  const programs =
    "echo printf cat ls cd pwd git grep rg egrep sed awk find jq curl wc head tail diff cmp mkdir rm cp mv touch export source set sleep exit true false : test [ ruff flake8 pylint mypy black isort eslint prettier tsc shellcheck shfmt docker kubectl"
  for (const program of programs.split(" ")) assert.equal(kind(`${program} src`), "other", program)
  for (const command of ["bash", "sh -n scripts/check-a.sh", "python3 -c pass", "python manage.py", "python3 manage.py", "bash build.sh", "sh build.sh", "tools/check-a.sh"])
    assert.equal(kind(command), "other", command)
  assert.equal(kind("just src"), "unknown")
})

test("테스트를 빼고 돌리거나 테스트가 아닌 하위 명령은 테스트 실행이 아니다", () => {
  for (const command of [
    "gradle build -x test",
    "gradle :api:build --exclude-task :api:test",
    "./gradlew build --exclude-task=check",
    "gradle -m test",
    "gradle assemble",
    "mvn compile",
    "mvnw clean",
    "mvn test --skipTests",
    "mvn test -DskipTests=true",
    "go vet ./...",
    "cargo build",
    "deno lint",
    "dotnet build",
    "gmake lint",
    "playwright install",
    "npm exec playwright install",
    "python3 -m http.server",
    "npm run",
    "pnpm lint test",
    "eslint --test",
    "eslint -m pytest",
    "python3 tool.py pytest",
  ])
    assert.equal(kind(command), "other", command)
  const runners = [
    "gradle clean test",
    "pytest-3",
    "nox",
    "mocha",
    "phpunit",
    "ctest",
    "python -m pytest",
    "python3 -m unittest",
    "gradle check",
    "gradle :api:build",
    "mvn package",
    "mvn install",
    "./mvnw verify",
    "gmake check",
    "playwright test",
    "npm exec playwright test",
  ]
  for (const command of runners) assert.equal(kind(command), "test", command)
})

test("저장소 안에 있고 검사 이름을 가진 스크립트만 테스트로 센다", () => {
  const files = {
    "scripts/check-a.sh": "",
    "scripts/test_a.sh": "",
    "tests/verify.a.sh": "",
    "test/run.sh": "",
    "scripts/build.sh": "",
    "scripts/recheck-a.sh": "",
    "tools/test_a.py": "",
    "tools/a.py": "",
    "test/test-b.sh": "",
    "scripts/test-b.sh": "",
  }
  for (const command of [
    "bash scripts/check-a.sh",
    "bash test/run.sh",
    "bash test/test-b.sh",
    "bash scripts/test-b.sh",
    "sh ./scripts/test_a.sh",
    "tests/verify.a.sh",
    "python3 tools/test_a.py",
    "python tools/test_a.py",
  ])
    assert.equal(kind(command, files), "test", command)
  for (const command of ["python3 tools/a.py", "bash scripts/build.sh", "bash scripts/recheck-a.sh", "bash scripts/check-none.sh", "python3 tools/test_none.py", "bash ../scripts/check-a.sh"])
    assert.equal(kind(command, files), "other", command)
})

test("node 는 값 옵션을 건너뛰고 --test 와 스크립트를 찾는다", () => {
  const files = { "scripts/run-tests.ts": "", "scripts/run-tests.mjs": "", "scripts/run-tests.js": "", "scripts/run-tests.cjs": "", "myscripts/run-tests.ts": "" }
  for (const option of ["--import", "--require", "-r", "--loader", "--experimental-loader", "--env-file", "--conditions", "-C"])
    for (const rest of ["--test", "scripts/run-tests.ts"]) assert.equal(kind(`node ${option} tsx ${rest}`, files), "test", `${option} ${rest}`)
  for (const suffix of ["js", "mjs", "cjs"]) assert.equal(kind(`node scripts/run-tests.${suffix}`, files), "test", suffix)
  assert.equal(kind("node myscripts/run-tests.ts", files), "other")
})

test("값을 따로 받는 옵션의 값은 실행할 폴더로 읽지 않는다", () => {
  const packages =
    "-t --testNamePattern --test-name-pattern --testPathPattern --testPathPatterns --coverageDirectory --coverage-dir --coverage.reportsDirectory --outputFile --output-file --reporter --reporters --maxWorkers -w --config -c --testTimeout --test-timeout --project"
  const bun = "-t --test-name-pattern --timeout --rerun-each --preload -r --reporter --reporter-outfile --coverage-dir --coverage-reporter --seed --max-concurrency"
  const cases = [
    ...packages.split(" ").map((option) => `pnpm test -- ${option} value`),
    ...bun.split(" ").map((option) => `bun test ${option} value`),
    ...["--concurrency", "--timeout", "--max-wait", "--out", "--wait"].map((option) => `node scripts/run-tests.ts ${option} value`),
  ]
  const run = (command: string) => violations(command, SOURCE, TEST, { files: { "scripts/run-tests.ts": "" } })
  for (const command of cases) assert.deepEqual(run(command), PASSES, command)
  // 값 옵션이 아니면 그 폴더만 돌리는 것으로 본다
  for (const command of ["pnpm test -- --silent value", "bun test --bail value", "node scripts/run-tests.ts --with-tsc value"])
    assert.equal(matching(run(command), `실행하지 않는다: ${TEST}`).length, 1, command)
})

test("감싼 명령과 패키지 관리자의 값 옵션을 건너뛰고 테스트 명령을 찾는다", () => {
  const commands = ["pnpm dlx jest", "yarn dlx jest", "yarn exec jest", "npm --workspace web test", "pnpm -F web test", "pnpm -C web test", "pnpm --dir web test", "bun --filter web test"]
  for (const option of ["--python", "--project", "--directory", "--package", "--from", "-p"]) commands.push(`uv run ${option} value pytest`)
  for (const command of commands) assert.equal(kind(command), "test", command)
})

test("통과를 강제하는 꼬리는 모양이 달라도 실패를 무시하는 명령이다", () => {
  for (const tail of ["true", ":", "exit 0", "true;", "true # 정리", ": ; echo x"]) assert.equal(matching(violations(`pnpm test || ${tail}`), "테스트 실패를 무시하는 명령").length, 1, tail)
  for (const command of ["pnpm test || truefalse", "rm x || true\npnpm test"]) assert.deepEqual(violations(command), PASSES, command)
})

test("사람이 보고 판정하는 검증과 뒤로 미룬 테스트를 여러 말로 적어도 막는다", () => {
  const work = (line: string, command = "pnpm test") => violations(command, SOURCE, TEST, { work: `### 1. \`${SOURCE}\` 와 \`${TEST}\` 을 고친다\n${line}` })
  for (const line of ["수동 검토", "수동 확인", "수동검증", "눈으로 확인", "직접 확인", "육안"]) assert.equal(matching(work(`결과를 ${line}한다.`), "사람 의존 검증").length, 1, line)
  for (const verb of ["작성", "추가", "미루", "미룬", "넘기", "넘긴", "진행", "수행", "다루", "다룬", "구현", "보강", "처리"])
    assert.equal(matching(work(`회귀 검증은 이후 단계에서 ${verb}다.`), "테스트를 다른 phase 로 미루는 지시").length, 1, verb)
  for (const line of ["테스트는 이 phase 에서 작성한다.", "문서는 다음 phase 에서 작성한다.", "테스트를 다음 phase 로 미루지 말고 작성한다.", "회귀 테스트를 후속 plan 으로 넘기지 않는다."])
    assert.deepEqual(work(line), PASSES, line)
  for (const verb of ["수정", "변경", "적용", "교체", "리팩토링", "삭제"]) assert.equal(matching(work(`전체 ${verb}`), "모호한 범위 지시").length, 1, verb)
  for (const tail of ["으로", "로", "에서", "및", "할", "해", "합", "되", "된", "될", "시키", "시켜"]) assert.equal(matching(work(`전체 적용${tail} 둔다`), "모호한 범위 지시").length, 1, tail)
  const manual = (line: string) => violations("", SOURCE, TEST, { text: (t) => edited(t, /```bash[\s\S]*?```/, line) })
  for (const line of ["사람이 확인", "담당자가 검토", "사용자가 판정", "화면에서 확인", "화면을 검토"]) assert.equal(matching(manual(`${line}한다.`), "명령 없는 사람 의존 검증").length, 1, line)
})

test("테스트 이름과 코드 확장자로 테스트 파일을 가린다", () => {
  for (const suffix of "java kt groovy scala py js mjs cjs ts tsx jsx go rs cs rb php swift sh bash c cpp".split(" ")) {
    for (const name of [`test_a.${suffix}`, `aTest.${suffix}`, `aTests.${suffix}`, `a.test.${suffix}`, `a_test.${suffix}`, `a-test.${suffix}`, `a.spec.${suffix}`, `a_spec.${suffix}`])
      assert.ok(isTest(`src/${name}`) && runnableTest(`./src/${name}`), name)
    for (const name of [`tests/test-a.${suffix}`, `test/aSpec.${suffix}`, `__tests__/aIT.${suffix}`]) assert.ok(runnableTest(name), name)
  }
  for (const name of ["src/latest_a.ts", "src/a.test.ts.md", "src/aTest.b.ts", "src/a.spec.md", "src/a-spec.ts", "src/aSpec.java", "src/test-a.ts"]) assert.equal(isTest(name), false, name)
  for (const name of ["tests/helper.ts", "tests/a.md", "tests/fixtures/a.test.ts", "tests/my-test-a.ts", "tests/aSpec.b.ts"]) assert.equal(runnableTest(name), false, name)
})

test("스킬 번들 명령을 부르는 셸 블록은 cwd 주석이 있어야 한다", () => {
  const paths = ["$SKILL_DIR", "${SKILL_DIR}", "~/.claude/skills", "~/.codex/skills", "$HOME/.claude/skills", "$HOME/.codex/skills"]
  const block = (language: string, body: string) => matching(violations("pnpm test", SOURCE, TEST, { text: (t) => `${t}\n\`\`\`${language}\n${body}\n\`\`\`\n` }), "cwd 주석 누락").length
  for (const path of paths) assert.equal(block("bash", `node ${path}/a.ts`), 1, path)
  for (const language of ["sh", "shell", "zsh"]) assert.equal(block(language, "node $SKILL_DIR/a.ts"), 1, language)
  assert.equal(block("bash", "node $SKILL_DIR/a.ts # cwd: 저장소"), 1)
  assert.equal(block("bash", "# cwd: 저장소\nnode $SKILL_DIR/a.ts"), 0)
  assert.equal(block("text", "node $SKILL_DIR/a.ts"), 0)
})

test("변경 파일 절이 없는 phase 와 읽지 못한 셸 블록을 통과시키지 않는다", () => {
  const text = (from: RegExp, to: string) => violations("pnpm test", SOURCE, TEST, { text: (t) => edited(t, from, to) })
  assert.equal(matching(text(/## 변경 파일[\s\S]*/, ""), "변경 파일 절이 없다").length, 1)
  for (const language of ["", "sh", "shell", "zsh"]) {
    assert.deepEqual(text(/```bash/, `\`\`\`${language}`), PASSES, language)
    assert.equal(matching(text(/```bash\npnpm test/, `\`\`\`${language}\npnpm test || true`), "테스트 실패를 무시하는 명령").length, 1, language)
  }
  assert.equal(matching(text(/```bash/, "```text"), "검증 절에 실행할 명령이 없다").length, 1)
})

test("코드를 고치면 작업 항목이 이번에 바꾸는 테스트나 검증 스크립트를 가리켜야 한다", () => {
  const NONE = "코드 변경을 검증할 테스트 파일 또는 검증 스크립트 작업이 같은 phase 에 없다"
  const work = (text: string, command: string, ...entries: Entry[]) => matching(inspect(`### 1. ${text}`, command, [[SOURCE, "수정"], ...entries]).violations, NONE).length
  const glob: Entry = ["src/*.spec.ts", "수정"]
  for (const name of ["CancelTest", "CancelTests", "CancelSpec", "src/a.spec.ts"]) assert.equal(work(`\`src/a.ts\` 와 \`${name}\``, "pnpm test", glob), 0, name)
  for (const name of ["src/a.ts", "CancelTester"]) assert.equal(work(`\`${name}\``, "pnpm test", glob), 1, name)
  // 이름을 적지 않은 테스트, 다른 테스트만 가리킨 작업, 지우는 테스트는 세지 않는다
  assert.equal(work("`src/a.ts` 와 `src/b.spec.ts`", "pnpm test", [TEST, "수정"]), 1)
  assert.equal(work("`src/a.ts` 와 `src/a.spec.ts`", "pnpm test", [TEST, "삭제"]), 1)
  // 명령의 낱말이 작업 항목에 있어도 바꾸는 검증 스크립트가 아니면 테스트 작업이 아니다
  assert.equal(work("`src/a.ts` 를 고치고 pnpm test 를 돌린다", "pnpm test"), 1)
  const script: Entry = ["scripts/check-a.sh", "신규"]
  for (const command of ["bash scripts/check-a.sh", "bash ./scripts/check-a.sh"]) assert.equal(work(`\`${command.slice(5)}\` 추가`, command, script), 0, command)
  assert.equal(work("`src/a.ts` 만 고친다", "bash scripts/check-a.sh", script), 1)
})

test("테스트가 아닌 명령의 폴더와 다른 Python 파일은 작업 항목의 테스트를 실행한 것이 아니다", () => {
  const missed = (command: string, spec: string) => matching(violations(command, SOURCE, spec), `실행하지 않는다: ${spec}`).length
  assert.equal(missed("pnpm lint src/auth\npnpm test src/other", "src/auth/a.spec.ts"), 1)
  assert.equal(missed("pytest tests/test_b.py", "tests/test_a.py"), 1)
  assert.equal(missed("pytest tests/test_a.py", "tests/test_a.py"), 0)
  for (const program of ["gradle", "gradlew", "mvn", "mvnw"]) assert.deepEqual(violations(`${program} test`), PASSES, program)
})

test("claude plugin test 는 그 폴더 아래의 .test.ts 만 실행한 것으로 센다", () => {
  const run = (command: string, spec: string) => violations(command, SOURCE, spec).length
  for (const spec of ["skills/a/x.test.ts", "skills/a/deep/x.test.tsx"])
    for (const command of ["claude plugin test skills/a", "claude plugin test --json skills/a/", "cd skills && claude plugin test a", "claude plugin test"])
      assert.equal(run(command, spec), 0, `${command} ${spec}`)
  for (const [command, spec] of [
    ["claude plugin test skills/a", "skills/b/x.test.ts"],
    ["claude plugin test skills/a", "skills/ab/x.test.ts"],
    ["claude plugin test skills/a", "skills/a/x.spec.ts"],
    ["claude plugin list skills/a", "skills/a/x.test.ts"],
    ["claude mcp test skills/a", "skills/a/x.test.ts"],
  ])
    assert.equal(run(command, spec), 1, `${command} ${spec}`)
})

test("하위 명령 test 의 솔루션, 프로젝트, 줄 번호, 이름 필터를 읽어 실행할 폴더를 정한다", () => {
  const files = { "test/App.Tests/App.Tests.csproj": "", "test/Other/Other.csproj": "", "e2e/login.spec.ts": "" }
  const ran = (command: string, spec: string) => {
    const done = inspect(`### 1. \`${SOURCE}\` 와 \`${spec}\``, command, [[SOURCE, "수정"], [spec, "수정"]], { files }) // prettier-ignore
    return matching(done.warnings, "실행할 경로를 판정하지 못했다").length ? "모름" : done.violations.length === 0
  }
  const cs = "test/App.Tests/FooTests.cs"
  for (const target of ["App.sln", "App.slnx", "bin/App.dll", "/p:CollectCoverage=true", "test/App.Tests/App.Tests.csproj", "test/App.Tests", "--filter Foo"])
    assert.equal(ran(`dotnet test ${target}`, cs), true, target)
  assert.equal(ran("dotnet test test/Other/Other.csproj", cs), false)
  assert.equal(ran("dotnet test App.sln.bak", cs), "모름")
  for (const target of ["login", "e2e/login.spec.ts:42", "e2e/login.spec.ts:42:7", "e2e"]) assert.equal(ran(`playwright test ${target}`, "e2e/login.spec.ts"), true, target)
  assert.equal(ran("playwright test e2e/login.spec.ts:42", "e2e/cancel.spec.ts"), false)
  assert.equal(ran("playwright test logout", "e2e/login.spec.ts"), "모름")
  for (const command of ["cd pkg && cargo test --all", "cargo test cancel"]) assert.equal(ran(command, "tests/a_test.rs"), true, command)
  assert.equal(ran("go test example.com/x ./pkg", "pkg/a_test.go"), "모름")
})

test("모듈 이름이 될 수 없는 Python 테스트는 그 파일을 직접 실행할 때만 받는다", () => {
  const skipped = (command: string, spec = "tests/test-foo.py") => matching(violations(command, SOURCE, spec), "모듈 이름이 될 수 없어").length
  for (const runner of ["python", "python3", "pytest", "pytest-3", "python3 -m pytest", "python -m pytest -q"]) assert.equal(skipped(`${runner} tests/test-foo.py`), 0, runner)
  assert.equal(skipped("pytest tests/test-foo.py::test_a"), 0)
  for (const command of ["pytest tests", "python3 -m unittest discover", "python3 -m unittest tests/test-foo.py", "python3 tests/run.py tests/test-foo.py", "mocha tests/test-foo.py"])
    assert.equal(skipped(command), 1, command)
  assert.equal(skipped("pytest tests", "tests/test_foo.py"), 0)
})

test("원격 검증 표는 시점 말고 다른 열이 빠지면 막는다", () => {
  const columns = ["선행 조건", "시점", "실행 위치", "명령", "기대값"]
  const remote = (names: string[]) => {
    const repo = planRepo("plan1-x", { command: "pnpm test" })
    repo.file("tasks/plan1-x/remote-verification.md", `| ${names.join(" | ")} |\n|${" --- |".repeat(names.length)}\n| ${names.map((name) => (name === "시점" ? "PR 뒤" : "없음")).join(" | ")} |\n`)
    return matching(verify(repo, ["plan1-x"]).violations, "원격 검증 표에 열이 없다")
  }
  for (const missing of columns) assert.equal(remote(columns.filter((name) => name !== missing)).length, missing === "시점" ? 0 : 1, missing)
})

test("검증에 적은 테스트 파일은 검사하는 확장자마다 저장소나 신규 계획에 있어야 한다", () => {
  const repo = new Repo("verify-task-", true)
  repo.file("web/tests/b.spec.ts")
  commit(repo)
  const missing = (text: string, ...entries: Entry[]) => {
    const out: string[] = []
    checkTestReferences("p", text, entries, repo.root, out)
    return out.length
  }
  for (const suffix of ["ts", "tsx", "js", "jsx", "py", "java", "kt", "mjs", "sh", "rb"]) assert.equal(missing(`tests/none.${suffix}`), 1, suffix)
  for (const text of ["./tests/b.spec.ts", "tests/b.spec.ts", "tests/[ab].spec.ts", "tests/*.spec.ts"]) assert.equal(missing(text), 0, text)
  assert.equal(missing("tests/new.spec.ts", ["tests/*.spec.ts", "신규"]), 0)
  assert.equal(missing("tests/new.spec.ts", ["web/tests/new.spec.ts", "신규"]), 0)
  for (const entry of [["tests/new.spec.ts", "수정"], ["other/*.spec.ts", "신규"], ["tests/renew.spec.ts", "신규"]] as Entry[]) assert.equal(missing("tests/new.spec.ts", entry), 1, entry[0]) // prettier-ignore
  // 이 날짜에 만든 계획부터 위반이다
  for (const [created_at, count] of [
    ["2026-10-24", 0],
    ["2026-10-25", 1],
  ] as const) {
    const plan = planRepo("plan1-x", { command: "node --test tests/none.spec.ts" }, { created_at, pr_scope: "하나", deferred: [] })
    assert.equal(matching(verify(plan, ["plan1-x"]).violations, "tests/none.spec.ts").length, count, created_at)
  }
})

test("원격 브랜치에만 있는 계획과도 번호가 겹치면 막는다", () => {
  const repo = planRepo("plan3-a", { command: "pnpm test" })
  commit(repo)
  repo.git("update-ref", "refs/remotes/origin/work", repo.git("rev-parse", "HEAD").trim())
  repo.git("rm", "--quiet", "-r", "tasks/plan3-a")
  repo.git("commit", "--quiet", "-m", "remove")
  writePlan(repo, "plan03-b", [{ command: "pnpm test" }])
  writePlan(repo, "fe-plan3-c", [{ command: "pnpm test" }])
  assert.match(matching(verify(repo, ["plan03-b"]).violations, "번호가 겹친다").join("\n"), /^[^\n]*겹친다: plan3-a \(origin\/work, [^\n]*$/)
})

test("계약 검증 규칙이 틀리면 건너뛰지 않고 멈추고 규칙의 명령을 인자까지 대조한다", () => {
  const contract = (command: string, rules: unknown, config = "rules.json") =>
    inspect("### 1. 계약 수정", command, [["contracts/api.yaml", "수정"]], { files: { "rules.json": JSON.stringify(rules), ".claude/plan-overlay.md": `| 계약 검증 규칙 | \`${config}\` |\n` } })
  const rule = { files: ["contracts/*.yaml"], commands: ["./scripts/verify.sh contracts"] }
  for (const [rules, config] of [
    [[rule], "/rules.json"],
    [[rule], "../rules.json"],
    [{ ...rule }],
    [["rule"]],
    [[{ ...rule, files: "contracts/*.yaml" }]],
    [[{ ...rule, files: [" "] }]],
    [[{ ...rule, commands: [] }]],
    [[{ ...rule, commands: [1] }]],
    [[{ ...rule, commands: ["pnpm test && pnpm lint"] }]],
  ] as [unknown, string?][]) {
    const done = contract("pnpm test", rules, config)
    assert.equal(done.code, 2, JSON.stringify(rules))
    assert.match(done.stderr, /계약 검증 규칙|files glob 목록|명령 하나를 적는다/)
  }
  const missing = (command: string) => matching(contract(command, [rule]).violations, "계약 파일 변경에 필요한 검증 명령이 없다").length
  for (const command of ["scripts/verify.sh contracts", "./scripts/verify.sh contracts", "cd contracts && ../scripts/verify.sh contracts"]) assert.equal(missing(command), 0, command)
  for (const command of ["scripts/verify.sh", "scripts/verify.sh contracts --dry", "/scripts/verify.sh contracts"]) assert.equal(missing(command), 1, command)
})

test("함께 쓰지 못하는 옵션과 phase 가 없는 계획 폴더는 검사하지 않고 2 로 끝낸다", () => {
  const repo = planRepo("plan1-x", { command: "pnpm test" })
  repo.file("tasks/plan2-y/index.json", "{}")
  const phase = "tasks/plan1-x/phase-01.md"
  for (const args of [["plan1-x", "--staged", phase], ["--staged", phase, "--audit"], ["--staged", phase, "--require-verification"], ["plan2-y"], []])
    assert.equal(verify(repo, args).code, 2, args.join(" "))
})

// 작업 항목이 고치는 테스트를 실행하지 않는다는 위반 수
const missed = (command: string, spec: string, files: Record<string, string> = {}) => matching(violations(command, SOURCE, spec, { files }), `실행하지 않는다: ${spec}`)

test("바로 부른 jest, vitest, pytest 가 다른 폴더만 돌리면 막는다", () => {
  const spec = "src/auth/a.spec.ts"
  for (const command of [
    "npx jest src/other",
    "npx vitest run src/other",
    "npx vitest src/other",
    "pnpm exec jest src/other",
    "npx jest src/other\nnpx vitest run src/none",
    "npx jest ./src/other/",
    "npx jest src/auth/b.spec",
  ])
    assert.equal(missed(command, spec).length, 1, command)
  for (const command of ["pytest src/other", "python3 -m pytest src/other", "pytest-3 src/other"]) assert.equal(missed(command, "src/auth/test_a.py").length, 1, command)
  assert.match(missed("npx jest src/other", spec)[0], /명령의 경로에 이 파일이나 그 폴더를 넣는다: npx jest src\/other$/)
})

test("바로 부른 jest, vitest, pytest 가 그 테스트를 돌리거나 범위를 확실히 읽지 못하면 막지 않는다", () => {
  const spec = "src/auth/a.spec.ts"
  for (const command of [
    "npx jest",
    "npx jest src/auth",
    "npx jest ./src/auth/",
    "npx jest auth",
    "npx jest AUTH/A",
    "npx jest 'src/(auth|other)/'",
    "npx jest src/other src/auth",
    "npx jest src/auth/a.spec.ts",
    "npx vitest run src/auth/a",
    "npx vitest related src/other/b.ts --run",
    "npx jest --findRelatedTests src/other/b.ts",
    "npx jest --config src/other/jest.config.ts",
    "npx jest --selectProjects src/other",
    "npx jest --projects src/other -- src/auth",
    "npx jest --unknown src/other",
    "npx jest $CHANGED",
    'npx jest "$(git diff --name-only)"',
    "npx vitest --project src/other",
    "npx vitest run --dir src src/auth",
    "npx vitest run src/other\npnpm test",
    "npx jest src/other && npx jest src/auth",
    "npx mocha src/other",
    "npx jest --watchAll false",
    "npx vitest --watch false",
    "npx jest --ci false src/auth",
    "npx jest '([a-z]+/?)+[.]test'",
    "npx vitest run src/a*",
    "npx jest '^src/auth'",
    "npx jest '.*.*.*.*x'",
    "npx jest src/other\njust test",
    "npx jest src/other\ntimeout 600 pnpm test",
    "npx jest src/other && npx turbo run test",
    "npx jest src/other\nfor i in 1 2; do pnpm test; done",
    "npx jest src/other\npnpm ci:all",
    "npx jest src/other\ndocker compose run web pnpm test",
    "npx jest --runInBand --maxWorkers 2 -t src/auth src/other",
    "npx jest --run-in-band src/other",
    "npx vitest run --reporter dot --coverage src/other",
    "npx jest -- src/other",
    "npx jest 'src/(other|none)/'",
    "npx jest --ci false src/other",
    "npx jest '^src/other'",
    "npx jest src/other\npnpm lint:all && npx tsc --noEmit\ngit status",
    "npx vitest run 'src/(auth|other)/'",
    "npx jest src/other\npnpm run ci",
    "npx jest src/other\npnpm build:test",
  ])
    assert.deepEqual(violations(command, SOURCE, spec), PASSES, command)
  const python = "web/src/auth/test_a.py"
  for (const command of [
    "pytest",
    "pytest .",
    "pytest web",
    "pytest web/src/auth::TestA",
    "pytest --ignore web/src/other",
    "pytest --cov web/src/other",
    "pytest --pyargs other.pkg",
    "cd web && pytest src/auth",
    "cd web && python -m pytest -q src",
    "cd web\npytest src/auth",
    "cd /work/web && pytest src/auth",
    "cd $ROOT/web && pytest src",
    "uv run --directory web pytest src/auth",
    "pytest web/src/a*",
    "pytest */src/[a-c]*",
    "pytest @args.txt",
    "{ cd web && pytest src/auth; }",
    "{ cd web && npm run lint; } && pytest src/auth",
    "if [ -d web ]; then cd web && pytest src/auth; fi",
    "for d in web api; do cd $d && pytest src/auth && cd ..; done",
    "(cd other && npm run lint) && pytest web/src/auth",
    "(cd other && npm run lint); pytest web/src",
    "pytest --rootdir web/src/other -m 'not slow' web/src",
  ])
    assert.deepEqual(violations(command, SOURCE, python), PASSES, command)
  for (const command of ["pytest -k auth src/other", "pytest src/other::TestA", "pytest src/o*", "cd web\npytest src/other", "{ pytest src/other; }"])
    assert.deepEqual(violations(command, SOURCE, python), PASSES, command)
  // 변경 파일을 glob 으로 적으면 어느 파일인지 모른다
  assert.deepEqual(violations("npx jest lib/auth", SOURCE, "src/**/*.spec.ts"), PASSES)
})

test("이름이 테스트가 아닌 보조 파일을 함께 고쳐도 경로만 준 명령을 막지 않는다", () => {
  for (const helper of ["src/test/test-utils.tsx", "src/__tests__/test-utils.ts", "tests/test-helpers.ts"]) {
    const entries: [string, string][] = [SOURCE, "src/auth/a.spec.ts", helper].map((rel) => [rel, "수정"])
    const work = `### 1. ${entries.map(([rel]) => `\`${rel}\``).join(", ")} 를 고친다`
    assert.deepEqual(inspect(work, "npx jest src/auth", entries).violations, PASSES, helper)
  }
})

test("cd 로 옮긴 폴더의 패키지 스크립트에 넘긴 경로도 작업 항목의 테스트와 맞춰 본다", () => {
  const scripts = {
    e2e: "vitest run",
    e2e_all: "vitest run && echo done",
    e2e_pw: "playwright test",
    e2e_nested: "npm run e2e --",
    e2e_moved: "cd app && vitest run",
    e2e_lint: "vitest run && eslint",
    e2e_env: "NODE_ENV=test vitest run",
  }
  const files = { "web/package.json": JSON.stringify({ scripts }), "web/src/other/b.spec.ts": "" }
  const spec = "web/src/auth/a.spec.ts"
  for (const command of ["npm run e2e src/other", "npm run e2e -- src/other", "pnpm e2e src/other", "yarn e2e src/other"]) assert.equal(missed(`cd web && ${command}`, spec, files).length, 1, command)
  for (const command of [
    "npm run e2e",
    "npm run e2e src/auth",
    "npm run e2e -- auth",
    "npm run e2e_all src/other",
    "npm run e2e_lint src/other",
    "npm run e2e_moved src/other",
    "npm run e2e --prefix app src/other",
    "npm run e2e -- --project other",
    "pnpm run e2e_pw src/auth",
    "pnpm run e2e_pw auth",
    "pnpm e2e_pw a.spec.ts:12",
    "pnpm e2e_pw other src/auth",
    "npm run e2e src/other && npm run e2e src/auth",
    "npm run e2e -- --watch false",
    "npm --silent run e2e src/other",
    "pnpm run e2e_pw src/other",
    "npm run e2e_nested -- src/other",
    "npm run e2e_env -- --silent=true src/other",
  ])
    assert.deepEqual(violations(`cd web && ${command}`, SOURCE, spec, { files }), PASSES, command)
})

test("한 줄 전체가 테스트의 실패를 덮는 꼴이면 한 번 묶었어도 막는다", () => {
  for (const command of [
    "(pnpm test || true)",
    "{ pnpm test || true; }",
    "pnpm test; true",
    "pnpm test || echo x",
    "(pnpm test; true)",
    "{ pnpm test || echo x; }",
    "( pnpm test || echo '실패' )",
    "cd web && pnpm test || true",
  ])
    assert.equal(matching(violations(command), `테스트 실패를 무시하는 명령: ${command} (`).length, 1, command)
  for (const block of ["pnpm lint\npnpm test || echo x", "set -e\npnpm test || echo x"]) assert.equal(matching(violations(block), "무시하는 명령").length, 1, block)
  assert.equal(matching(violations("set -e\npnpm test\npnpm test:db:down || true"), "무시하는 명령").length, 1)
  assert.match(matching(violations("(pnpm test || true)"), "무시하는 명령")[0], /를 뺀다\)$/)
})

test("테스트가 실패하면 줄도 실패하거나 테스트가 아닌 명령의 실패만 덮으면 막지 않는다", () => {
  for (const command of [
    "pnpm test || { echo fail; exit 1; }",
    "pnpm test || (echo fail; exit 1)",
    "pnpm test || echo fail && exit 1",
    "pnpm test || { echo fail; false; }",
    "pnpm test || exit 1",
    "pnpm test || exit $?",
    "pnpm test || failed=1; exit $failed",
    "pnpm test || { failed=1; echo fail; }; exit $failed",
    "pnpm test || { notify; echo fail; }",
    "pnpm test || pnpm test",
    "pnpm test || echo retry && pnpm test",
    "pnpm test || (echo retry; pnpm test)",
    "pnpm test || echo fail >> failed.txt",
    "(rm x || true) && pnpm test",
    "(rm x || true); pnpm test",
    "{ rm x || echo none; } && pnpm test",
    "command -v pnpm || echo none; pnpm test",
    "pnpm lint; true; pnpm test",
    "pnpm test; echo $?",
    "pnpm test; code=$?; true; exit $code",
    "pnpm test || exit 1; true",
    "pnpm test || { echo fail; exit 1; }; true",
    "pnpm test && ok=1 || echo fail",
    "pnpm test && ok=1 && break || echo retry",
    "pnpm test && ok=1; true",
    "set -e; pnpm test; true",
    "(set -e; pnpm test; true)",
    "cd web && set -o errexit; pnpm test; true",
    "for i in 1 2; do\n  pnpm test && exit 0 || echo retry\ndone\nexit 1",
    "for i in 1 2; do\n  pnpm test && { ok=1; break; } || echo retry\ndone\n[ $ok = 1 ]",
    "pytest || echo retry; pytest --lf",
    "pnpm test || echo retry\npnpm test",
    "pnpm test || export FAILED=1; true",
    "pnpm test || ((failed++)); true",
    "pnpm test || errors+=1; true",
    "pnpm test || touch .failed; true",
    "pnpm test && true",
    "true && pnpm test",
    "echo 'pnpm test || true' && pnpm test",
    "pnpm test # || echo x",
    "pnpm test --grep 'a || echo'",
    "if ! pnpm test; then echo fail; exit 1; fi",
    "pnpm test $(cat list || true)",
    "set -e\npnpm test; true",
    "npx jest --json --outputFile=o.json || echo done\njq -e .success o.json",
    "pnpm test; true\npnpm lint",
    'set -e\npnpm test\npnpm test:db:down || echo "이미 내려갔다"',
    "pnpm test\npnpm test:db:down; true",
    "swift test\npnpm test:db:down || echo x",
    "time pnpm test\npnpm test:db:down || echo x",
    "trap 'exit 1' ERR\npnpm test; true",
    "pnpm test || echo retry\npnpm test --retry=2",
    "(pnpm test 2>&1 || true) | grep -q ok",
    "(rm x); (pnpm test)",
  ])
    assert.deepEqual(matching(violations(command), "무시하는 명령"), PASSES, command)
})

test("목록 보기, 컴파일만 하기, 미리 보기는 테스트 실행이 아니다", () => {
  const listed = [
    "npx playwright test --list, pnpm playwright test --list, npx vitest list, pnpm vitest list src, npx jest --listTests, pnpm test --listTests, go test -list .",
    "go test -list=. ./..., go test --list ., go test -c, go test -c -o a.test ./pkg, go test -n ./..., cargo test --no-run, cargo test -- --list, make -n test",
    "gmake -kn test, make --just-print test, make --recon test, pytest --co, pytest -q --co, python3 -m pytest --co, pytest --setup-plan, pytest --fixtures, pytest --markers",
    "tox -l, tox --listenvs, tox list, nox -l, nox --list, mocha --list-files, phpunit --list-tests, ctest -N, ctest --show-only=json-v1, deno test --no-run",
    "dotnet test --list-tests, dotnet test -t",
  ].flatMap((line) => line.split(", "))
  for (const command of listed) assert.equal(kind(command), "other", command)
  const done = matching(violations("npx playwright test --list"), "검증 절에 테스트 실행 명령이 없다")
  assert.equal(done.length, 1)
  assert.match(done[0], /옵션이나 하위 명령을 뺀다: npx playwright test --list$/)
  assert.match(violations("npx vitest list").join("\n"), /하위 명령을 뺀다: npx vitest list$/m)
  const files = { "web/package.json": JSON.stringify({ scripts: { e2e: "playwright test" } }) }
  assert.equal(matching(violations("cd web && npm run e2e -- --list", SOURCE, TEST, { files }), "검증 절에 테스트 실행 명령이 없다").length, 1)
  assert.deepEqual(violations("npx playwright test --list\nnpx playwright test"), PASSES)
  for (const command of ["npm publish --dry-run", "make -n deploy", "pnpm lint --help", "pnpm list vitest", "npm list jest", "dotnet list test"])
    assert.match(violations(command).join("\n"), /완료할 수 없다\)$/m, command)
})

test("같은 글자라도 그 실행기에서 다른 뜻인 옵션은 테스트 실행이다", () => {
  for (const command of [
    "pytest -n 4, pytest -c pytest.ini, pytest -l, npx vitest run list, npx vitest -t list, npx jest -c jest.config.js, npx jest list, npx playwright test list",
    "npx playwright test -c a.ts, go test -count=1 ./..., go test -cover ./..., go test -run List ./..., go test ./... -args -list, cargo test list, cargo test -- --nocapture",
    "make -C pkg test, make -j4 test, make -fnew.mk test, tox -e list, tox -- -l, nox -s tests -- -l, ctest -n, dotnet test -c Release, deno test --no-check",
    "npm test -- -n, node --test",
  ].flatMap((line) => line.split(", ")))
    assert.equal(kind(command), "test", command)
})

test("점으로 셸 파일을 읽는 명령은 테스트인지 모르는 명령이 아니다", () => {
  assert.equal(kind(". ./env.sh"), "other")
  assert.equal(matching(violations(". ./env.sh\npnpm lint"), "검증 절에 테스트 실행 명령이 없다").length, 1)
  assert.deepEqual(violations(". ./env.sh\npnpm test"), PASSES)
})

test("폴더를 옮긴 뒤 부른 검사 스크립트도 테스트로 센다", () => {
  const files = { "scripts/check-a.sh": "", "scripts/build.sh": "", "tests/run.sh": "", "tests/setup.sh": "", "tests/test-a.sh": "", "scripts/check-b.py": "", "web/tools/check-c.sh": "" }
  for (const command of [
    "cd scripts && bash check-a.sh",
    "cd scripts && bash ../scripts/check-a.sh",
    "cd scripts && ./check-a.sh",
    "cd scripts && python3 check-b.py",
    "cd web && bash ../scripts/check-a.sh",
    "cd tests && bash test-a.sh",
    "cd scripts\nbash scripts/check-a.sh",
  ])
    assert.deepEqual(violations(command, SOURCE, TEST, { files }), PASSES, command)
  for (const command of [
    "cd scripts && bash build.sh",
    "cd scripts && bash check-none.sh",
    "cd web/tools && bash check-c.sh",
    "cd tests && bash setup.sh",
    "cd scripts && bash ../../scripts/check-a.sh",
  ])
    assert.equal(matching(violations(command, SOURCE, TEST, { files }), "검증 절에 테스트 실행 명령이 없다").length, 1, command)
})

test("다른 모듈의 테스트만 뺀 Gradle 명령은 테스트로 센다", () => {
  const web = "web/src/test/ATest.java"
  for (const command of ["gradle :web:test --exclude-task :api:test", "gradle build --exclude-task :api:test", "./gradlew build -x :api:check", "gradle test --exclude-task=:api:test"])
    assert.deepEqual(violations(command, SOURCE, web), PASSES, command)
  assert.deepEqual(violations("cd backend && ./gradlew build -x :api:test", SOURCE, "backend/web/src/test/ATest.java"), PASSES)
  assert.deepEqual(violations("gradle :web:test -x :api:test", SOURCE, "web/src/test/java/com/acme/api/OrderApiTest.java"), PASSES)
  // 이름이 `api` 로 끝나는 다른 모듈은 api 모듈이 아니다
  assert.deepEqual(violations("gradle :web-api:test -x :api:test", SOURCE, "web-api/src/test/ATest.java"), PASSES)
  const removed: [string, string][] = [
    [SOURCE, "수정"],
    [web, "수정"],
    ["api/src/test/ATest.java", "삭제"],
  ]
  assert.deepEqual(inspect(`### 1. \`${SOURCE}\` 와 \`${web}\` 을 고친다`, "gradle :web:test -x :api:test", removed).violations, PASSES)
  for (const command of [
    "gradle build -x :web:test",
    "gradle :web:build -x :web:test",
    "gradle :web:check -x :web:test",
    "gradle :web:test -x :web:test",
    "gradle build -x test",
    "gradle :web:test -x test",
    "gradle assemble -x :api:test",
    "gradle -m build -x :api:test",
  ])
    assert.equal(matching(violations(command, SOURCE, web), "검증 절에 테스트 실행 명령이 없다").length, 1, command)
  assert.equal(matching(violations("cd backend && ./gradlew build -x :api:test", SOURCE, "backend/api/src/test/ATest.java"), "검증 절에 테스트 실행 명령이 없다").length, 1)
})
