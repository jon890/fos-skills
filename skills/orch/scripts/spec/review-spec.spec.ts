// orch spec review: 리뷰 worker 지시서를 PR 번호로 만든다. 프로세스를 띄우지 않는다.
//   review-spec.ts 의 main 을 inProcess 로 같은 프로세스에서 부른다. GitHub 는 포트의 메모리 모델(fixtures/github-spec.ts 의 memoryOf)이 답하고,
//   git 은 메모리 가짜(modules/testkit/git-memory.ts)가 답한다. 포트를 거치지 않은 gh 와 다른 명령은 inProcess 가 거절해 spawned 에 남는다.
//   만든 지시서의 검사는 spec-lint.ts 의 main 을 같은 방법으로 부른다. 추천 1등은 고정값(없음)이다.
//   진입점(bin/orch.ts)이 `orch spec review` 를 review-spec.ts 로 푸는지 throughEntry 로 본다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess, type InProcessOptions } from "../../tests/helpers/in-process.ts"
import { portCallLine } from "../../tests/fixtures/github-memory.ts"
import { memoryOf, type MemorySpec } from "../../tests/fixtures/github-spec.ts"
import { BOT_SETTING } from "../../tests/fixtures/codex-review.ts"
import { withGitHub } from "../lib/github/port.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { editCloudRecords, type CloudRecord } from "../lib/cloud/records.ts"
import { recordHistory as record } from "../lib/launch/launch-history.ts"
import type { LaunchHistory } from "../lib/launch/launch-history.schema.ts"
import { withRun, type RunOptions, type RunResult } from "../lib/proc.ts"
import { claude, codex, grok, MODEL_TABLE, type ModelTable } from "../core/model-table.ts"
import { fillReviewSpec, implementerOf, reviewBranchFor, reviewerFor, reviewFloorOf, unfilled } from "../lib/review/review-spec.ts"
import { reviewPrOfSpec } from "../lib/review/review.ts"
import { branchesOf, selectionsOf } from "../lib/spec/spec.ts"
import { readSpecFrontmatter } from "../lib/spec/spec-frontmatter.ts"
import { main as reviewSpec } from "./review-spec.ts"
import { fixedRecommend, main as specLint } from "./spec-lint.ts"

const TEMPLATE = fileURLToPath(new URL("../../templates/spec-review.md", import.meta.url))
// memory 는 PR 사실과 조회 실패다(github-spec.ts 의 MemorySpec). make 가 실행마다 새 메모리 모델을 만든다
let repo: string, specs: string, memory: MemorySpec, env: Record<string, string>, fake: MemoryGit
// 마지막 실행에서 메모리 모델이 받은 GitHub 호출(portCallLine 줄)
let lastCalls = ""
const VIEW = { number: 262, title: "fix: 변경 조각 형식을 검사한다", url: "https://github.com/o/r/pull/262", headRefName: "fix/precommit", state: "OPEN" }

const row = (dispatch: string, branch: string, agent: string, at: string, extra: Partial<LaunchHistory> = {}): LaunchHistory => ({
  dispatch,
  terminal: null,
  worktree: repo,
  run: "R",
  branch,
  agent,
  model: agent === "codex" ? "gpt-6.1-sol" : "claude-sonnet-5-5",
  effort: "medium",
  at,
  title: null,
  row: null,
  retry_of: null,
  ...extra,
})

// 테스트의 git 준비. 메모리 가짜에 부르고 실패하면 멈춘다
function git(...args: string[]): string {
  const done = fake.run(args)
  assert.equal(done.code, 0, `git ${args.join(" ")} 실패: ${done.stderr}`)
  return done.stdout.trim()
}

// 제품 코드의 run 이 부르는 git 은 메모리 가짜가 답한다. 다른 명령(포트를 거치지 않은 gh 포함)은 거절해 spawned 에 남긴다
const runner: NonNullable<InProcessOptions["runner"]> = (argv, opts, refuse) => (argv[0] === "git" ? fake.run(argv.slice(1), { cwd: opts.cwd }) : refuse(argv, opts))

const gitOnly = (argv: string[], opts: RunOptions = {}): RunResult => {
  if (argv[0] !== "git") throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
  return fake.run(argv.slice(1), { cwd: opts.cwd })
}

// 영구 이력은 orch 루트를 찾으며 git 을 부른다
const recordHistory = (...args: Parameters<typeof record>) => withRun(gitOnly, () => record(...args))

beforeEach((t) => {
  repo = tempDir("review-spec-", t)
  specs = join(repo, "specs")
  mkdirSync(specs)
  fake = new MemoryGit()
  git("init", "-q", repo)
  memory = { state: { prs: { 262: VIEW } } }
  lastCalls = ""
  env = { ORCH_DIR: join(repo, ".orch"), GIT_CEILING_DIRECTORIES: repo, ORCH_GH_CACHE: "0" }
})

async function make(...args: string[]) {
  const model = memoryOf(memory)
  const done = await inProcess(() => withGitExec(fake.exec, () => withGitHub(model, () => reviewSpec(["--repo", repo, "--specs-dir", specs, ...args]))), { env, runner })
  lastCalls = model.calls.map((call) => portCallLine(call) + "\n").join("")
  // 포트를 거치지 않은 gh 호출과 다른 명령은 없어야 한다
  assert.deepEqual(done.spawned, [])
  return { code: done.code, stdout: done.stdout.trim(), stderr: done.stderr }
}

// 만든 지시서를 spec-lint 로 검사한다
async function lint(file: string) {
  const done = await inProcess(() => withGitExec(fake.exec, () => specLint(["--repo", repo, file], fixedRecommend(null))), { env, runner })
  assert.deepEqual(done.spawned, [])
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

// 마지막 실행에서 메모리 모델이 받은 GitHub 호출
const ghCalls = () => lastCalls
const file = () => join(specs, "spec-review-pr-262.md")

test("믿는 봇을 설정하면 봇 이름을 보여 주며 코디네이터가 요청하면 리뷰 지시서를 만든다", async () => {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  const auto_review = { pass: "PASS", block: "BLOCK", trusted_bots: [BOT_SETTING] }
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue: { auto_review } }))
  const waiting = await make("262", "--force")
  assert.equal(waiting.code, 0, waiting.stdout + waiting.stderr)
  assert.match(waiting.stdout, /^REVIEW-SPEC-BOT-WAIT #262 봇 리뷰 대기 \(chatgpt-codex-connector\) 다음: .*--review-worker/)
  assert.equal(existsSync(file()), false)
  assert.equal(ghCalls(), "")
  const explicit = await make("262", "--review-worker", "--impl-agent", "claude")
  assert.equal(explicit.code, 0, explicit.stdout + explicit.stderr)
  assert.equal(existsSync(file()), true)
})

test("review_checks 만 있으면 리뷰 지시서를 만들지 않고 리뷰 CI 체크 이름을 보여 준다", async () => {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"] } } }))
  const waiting = await make("262", "--force")
  assert.equal(waiting.code, 0, waiting.stdout + waiting.stderr)
  assert.match(waiting.stdout, /^REVIEW-SPEC-CI-WAIT #262 리뷰 CI 대기 \(claude-review\) 다음: .*--review-worker/)
  assert.equal(existsSync(file()), false)
  assert.equal(ghCalls(), "")
  const explicit = await make("262", "--review-worker", "--impl-agent", "claude")
  assert.equal(explicit.code, 0, explicit.stdout + explicit.stderr)
  assert.equal(existsSync(file()), true)
})

test("믿는 봇과 review_checks 가 함께 있으면 봇 대기와 리뷰 CI 대기를 두 줄로 보여 주고 지시서를 만들지 않는다", async () => {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"], trusted_bots: [BOT_SETTING] } } }))
  const waiting = await make("262")
  assert.equal(waiting.code, 0, waiting.stdout + waiting.stderr)
  assert.deepEqual(
    waiting.stdout.split("\n").map((line) => line.split(" 다음: ")[0]),
    ["REVIEW-SPEC-BOT-WAIT #262 봇 리뷰 대기 (chatgpt-codex-connector)", "REVIEW-SPEC-CI-WAIT #262 리뷰 CI 대기 (claude-review)"],
  )
  assert.equal(existsSync(file()), false)
  assert.equal(ghCalls(), "")
})

test("구현 worker 가 Claude 면 Codex 리뷰 지시서를 PR 번호·제목·브랜치로 만든다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-11-10T00:00:00Z"))
  const r = await make("262")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, new RegExp(`^REVIEW-SPEC ${file()}$`, "m"))
  assert.match(r.stdout, /^REVIEW-SPEC-WORKER impl=claude\/claude-sonnet-5-5 review=codex\/gpt-6\.2-sol\/medium$/m)
  assert.match(r.stdout, /^REVIEW-SPEC-FILL PR 이 하는 일 한 줄; 리뷰어가 특히 볼 곳과 이유 다음: .*orch spec lint/m)
  const text = readFileSync(file(), "utf8")
  assert.doesNotMatch(text, /비교:|^experiment:/m)
  const spec = readSpecFrontmatter(text)
  assert.equal(spec.format, "frontmatter")
  if (spec.format === "frontmatter") {
    assert.equal(spec.title, "fix: 변경 조각 형식을 검사한다 리뷰 (PR #262)")
    assert.equal(spec.meta.common, join(specs, "spec-common.md"))
    assert.deepEqual(spec.meta.permissions, ["review-comment"])
  }
  assert.equal(reviewPrOfSpec(text), 262)
  assert.deepEqual(branchesOf(text), ["review/pr-262"])
  assert.match(text, /git fetch origin pull\/262\/head/)
  const [choice] = selectionsOf(text)
  assert.deepEqual([choice.agent, choice.model, choice.effort, choice.row, choice.problems], ["codex", "gpt-6.2-sol", "medium", "review", []])
  assert.match(text, /^## 특히 볼 것$/m)
  assert.deepEqual(unfilled(text), ["PR 이 하는 일 한 줄", "리뷰어가 특히 볼 곳과 이유"])
  assert.ok(!/<!--/.test(text.split("## 배경")[0]), "틀의 복사 안내 주석은 남기지 않는다")
  assert.doesNotMatch(text.replace(/\{\{채울 것:[^}]*\}\}/g, ""), /\{\{/)
})
test("구현 worker 가 Codex 면 Claude 리뷰이고 가장 늦은 구현 행의 제공자를 따른다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-11-10T00:00:00Z"))
  recordHistory(repo, row("d2", "fix/precommit", "codex", "2026-11-10T00:05:00Z", { retry_of: "d1" }))
  recordHistory(repo, row("rv", "review/pr-262", "claude", "2026-11-10T00:09:00Z"))
  const r = await make("#262")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /review=claude\/claude-sonnet-5-6\/high/)
  assert.match(r.stdout, /^REVIEW-SPEC-WARN 구현 이력의 제공자가 둘 이상이다\(claude, codex\)/m)
  const [choice] = selectionsOf(readFileSync(file(), "utf8"))
  assert.deepEqual([choice.agent, choice.model, choice.effort], ["claude", "claude-sonnet-5-6", "high"])
})
test("REQ3: 리뷰는 지시서나 차례의 제공자 대신 실제 구현 제공자의 반대쪽을 고른다", async () => {
  const from = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
  recordHistory(
    repo,
    row("d1", "fix/precommit", "codex", "2026-11-10T00:00:00Z", {
      effective: {
        agent: "claude",
        model: "opus",
        modelId: "claude-opus-5-5",
        alternation: {
          grade: "opus",
          agent: "codex",
          reason: "번갈아: opus 차례",
          from,
        },
      },
    }),
  )
  const r = await make("262")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /impl=claude\/claude-opus-5-5 review=codex\/gpt-6\.2-sol\/high/)
})
test("REQ3: Grok 이 만든 PR 은 같은 등급 이상의 Grok 이 아닌 첫 후보로 리뷰 지시서를 만들고 lint 가 막지 않는다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "grok", "2026-11-10T00:00:00Z", { model: "grok-4.7", effort: "high" }))
  const r = await make("262")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /impl=grok\/grok-4\.7 review=claude\/claude-opus-5-6\/high/)
  const [choice] = selectionsOf(readFileSync(file(), "utf8"))
  assert.deepEqual([choice.agent, choice.model, choice.effort, choice.row], ["claude", "claude-opus-5-6", "high", "review"])
  const checked = await lint(file())
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
})
test("REQ3: 리뷰 자동 생성은 표의 후보를 쓰고 어느 제공자가 만들어도 Grok 을 고르지 않는다", async () => {
  const candidates = [grok("grok-4.7", "high"), codex("gpt-6.2-sol", "medium"), claude("claude-sonnet-5-5", "high")]
  const table: ModelTable = { rows: [{ id: "review", work: "리뷰", candidates, basis: "기준" }], grades: [], limits: [] }
  assert.deepEqual(reviewerFor("grok", table) && [reviewerFor("grok", table)!.agent, reviewerFor("grok", table)!.model, reviewerFor("grok", table)!.effort], ["codex", "gpt-6.2-sol", "medium"])
  assert.equal(reviewerFor("claude", table)?.agent, "codex")
  assert.deepEqual([reviewerFor("codex", table)?.agent, reviewerFor("codex", table)?.effort], ["claude", "high"])
  assert.match(reviewerFor("grok", table)!.reason, /Grok 이 아닌 첫 후보/)
  const given = await make("262", "--impl-agent", "grok")
  assert.equal(given.code, 0, given.stdout + given.stderr)
  assert.match(given.stdout, /impl=grok review=claude\//)
})
test("구현 모델마다 다른 제공자의 같은 등급 이상인 리뷰 모델을 고르고 만든 지시서는 lint 를 통과한다", async () => {
  const cases = [
    ["claude", "claude-opus-5-5", "high", "codex", "gpt-6.2-sol", "high"],
    ["claude", "claude-fable-5-2", "medium", "codex", "gpt-6.3-astra", "medium"],
    ["codex", "gpt-6.3-astra", "medium", "claude", "claude-opus-5-6", "high"],
    ["codex", "gpt-6.2-sol", "high", "claude", "claude-opus-5-6", "high"],
    ["codex", "gpt-6.2-sol", "medium", "claude", "claude-sonnet-5-6", "high"],
    ["claude", "claude-haiku-5-5", null, "codex", "gpt-6.2-sol", "medium"],
  ] as const
  for (const [index, [agent, model, effort, ...expected]] of cases.entries()) {
    recordHistory(repo, row(`d${index}`, `feat/${index}`, agent, "2026-12-18T00:00:00Z", { model, effort }))
    memory = { state: { prs: { 262: { ...VIEW, headRefName: `feat/${index}` } } } }
    const r = await make("262", "--force")
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const [choice] = selectionsOf(readFileSync(file(), "utf8"))
    assert.deepEqual([choice.agent, choice.model, choice.effort], expected, model)
    const checked = await lint(file())
    assert.equal(checked.status, 0, checked.stdout + checked.stderr)
  }
})
test("높은 모델이 만든 뒤 낮은 모델이 고친 PR 은 높은 모델의 등급에 맞춰 고르고 알린다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-12-18T00:00:00Z", { model: "claude-opus-5-5", effort: "high" }))
  recordHistory(repo, row("d2", "fix/precommit", "claude", "2026-12-18T01:00:00Z", { model: "claude-haiku-5-5", effort: null }))
  const r = await make("262")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /review=codex\/gpt-6\.2-sol\/high/)
  assert.match(r.stdout, /^REVIEW-SPEC-WARN 같은 브랜치를 만든 가장 높은 모델 claude-opus-5-5 의 등급에 맞춰 골랐다$/m)
})
test("구현 모델을 모르면 review 행의 후보로 만들고 등급을 확인하라고 알린다", async () => {
  const r = await make("262", "--impl-agent", "codex")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /review=claude\/claude-sonnet-5-6\/high/)
  assert.match(r.stdout, /^REVIEW-SPEC-WARN 구현 모델의 등급을 몰라/m)
})
test("같은 등급 이상의 후보가 없으면 고르지 않고, 보안 리뷰는 구현 제공자와 같아도 Claude 에서 고른다", () => {
  const table = MODEL_TABLE
  const floorOf = (agent: string, model: string, effort: string | null) => reviewFloorOf([{ agent, model, effort, dispatch: "d" }], table)!
  const noAstra: ModelTable = { ...table, grades: table.grades.map((row) => ({ ...row, reviewers: row.reviewers.filter((worker) => worker.model !== "gpt-6.3-astra") })) }
  assert.equal(reviewerFor("claude", noAstra, floorOf("claude", "claude-fable-5-2", "medium")), null)
  const security = (agent: string, model: string, effort: string | null) => reviewerFor(agent, table, floorOf(agent, model, effort), "security-review")
  assert.equal(security("claude", "claude-sonnet-5-5", "high")?.model, "claude-sonnet-5-6")
  assert.equal(security("claude", "claude-opus-5-5", "high")?.model, "claude-opus-5-6")
  assert.equal(security("codex", "gpt-6.3-astra", "medium")?.model, "claude-opus-5-6")
})
test("만든 지시서는 spec-lint 가 막지 않고 남은 자리표시는 채움 경고로 알린다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-11-10T00:00:00Z"))
  assert.equal((await make("262")).code, 0)
  const checked = await lint(file())
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
  assert.equal((checked.stderr + checked.stdout).match(/채움: 자리표시가 남았다/g)?.length, 2)
  writeFileSync(file(), readFileSync(file(), "utf8").replace(/\{\{채울 것:[^}]*\}\}/g, "채웠다"))
  const filled = await lint(file())
  assert.equal(filled.status, 0)
  assert.doesNotMatch(filled.stderr + filled.stdout, /채움:/)
})
test("이력에 구현 worker 가 없으면 만들지 않고 --impl-agent 로 알리면 만든다", async () => {
  const missing = await make("262")
  assert.equal(missing.code, 1)
  assert.match(missing.stdout, /^REVIEW-SPEC-FAIL 구현 worker 를 이력에서 찾지 못했다.*--impl-agent/)
  assert.equal(existsSync(file()), false)
  const given = await make("262", "--impl-agent", "claude")
  assert.equal(given.code, 0, given.stdout + given.stderr)
  assert.match(given.stdout, /impl=claude review=codex\//)
  assert.match(readFileSync(file(), "utf8"), /구현한 쪽: claude\./)
})

const cloudWork = (id: string, edit: Partial<CloudRecord>) =>
  withRun(gitOnly, () =>
    editCloudRecords(
      repo,
      (rows) =>
        void rows.push(
          cloudRow(id, repo, { branch: "fix/precommit", specBranch: "fix/precommit", model: "claude-sonnet-5-6", effort: "high", launchedAt: 1_800_000_000_000, state: "pr-open", ...edit }),
        ),
    ),
  )

test("클라우드 작업이 만든 PR 이면 맥의 옛 이력이 아니라 그 작업의 실제 모델을 구현한 쪽으로 본다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "codex", "2026-11-10T00:00:00Z"))
  cloudWork("c1", { pr: 262, prBy: "mark" })
  const sonnet = await make("262")
  assert.match(sonnet.stdout, /impl=claude\/claude-sonnet-5-6 review=codex\//)
  withRun(gitOnly, () => editCloudRecords(repo, (rows) => void (rows[0].actual = { model: "claude-opus-5-6", effort: "high" })))
  assert.match((await make("262", "--force")).stdout, /impl=claude\/claude-opus-5-6 review=codex\//)
})
test("클라우드 기록과 맥의 이력이 다르고 어느 쪽이 PR 을 만들었는지 모르면 정하지 않고 --impl-agent 를 달라고 한다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "codex", "2026-11-10T00:00:00Z"))
  cloudWork("c1", { pr: 262, prBy: "branch" })
  const unsure = await make("262")
  assert.equal(unsure.code, 1)
  assert.match(unsure.stdout, /^REVIEW-SPEC-FAIL 클라우드 기록과 맥의 이력에 있는 제공자가 달라.*--impl-agent/)
  assert.equal(existsSync(file()), false)
  const given = await make("262", "--impl-agent", "claude")
  assert.match(given.stdout, /impl=claude review=codex\//)
  assert.match(given.stdout, /^REVIEW-SPEC-FILL .*orch worker launch --spec \S+ --name review-pr-262 --impl-agent claude$/m, "띄울 때 다시 묻지 않게 알린다")
})
test("세션이 생기지 않았거나 다른 PR 을 만든 클라우드 작업은 구현한 쪽으로 보지 않는다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "codex", "2026-11-10T00:00:00Z"))
  cloudWork("c1", { launchedAt: null, state: "ended", failure: "실패" })
  cloudWork("c2", { pr: 100, prBy: "mark", state: "ended" })
  assert.match((await make("262")).stdout, /impl=codex\/gpt-6\.1-sol review=claude\//)
})
test("있는 파일은 --force 없이 덮지 않는다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-11-10T00:00:00Z"))
  assert.equal((await make("262")).code, 0)
  writeFileSync(file(), "채운 배경")
  const again = await make("262")
  assert.equal(again.code, 1)
  assert.match(again.stdout, new RegExp(`^REVIEW-SPEC-EXISTS ${file()} 다음: .*--out`))
  assert.equal(readFileSync(file(), "utf8"), "채운 배경")
  assert.equal((await make("262", "--force")).code, 0)
  assert.equal(reviewPrOfSpec(readFileSync(file(), "utf8")), 262)
})
test("닫힌 PR 은 경고하고, PR 을 읽지 못하거나 번호가 틀리면 실패한다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-11-10T00:00:00Z"))
  memory = { state: { prs: { 262: { ...VIEW, state: "MERGED" } } } }
  assert.match((await make("262", "--out", join(specs, "spec-review-pr-262-2.md"))).stdout, /^REVIEW-SPEC-WARN PR #262 의 상태가 MERGED 다$/m)
  memory = { state: { prs: {} }, failures: { "pulls.viewJson": [{ kind: "exit", code: 1, stderr: "no pull requests found" }] } }
  const failed = await make("262", "--force")
  assert.equal(failed.code, 1)
  assert.match(failed.stdout, /^REVIEW-SPEC-FAIL PR #262 를 읽지 못했다/)
  const bad = await make("abc")
  assert.equal(bad.code, 2)
  assert.match(bad.stderr, /PR 번호 하나를 준다/)
})
test("지원하지 않는 제공자는 고르지 않고 틀에 모르는 자리표시가 있으면 만들지 않는다", async () => {
  assert.equal(reviewerFor("cursor"), null)
  const fill = { number: 1, title: "t", url: "u", specsDir: "/s", implementer: { agent: "claude", model: null, effort: null, dispatch: "-" }, reviewer: reviewerFor("claude")! }
  assert.throws(() => fillReviewSpec(`${readFileSync(TEMPLATE, "utf8")}\n{{새 자리표시}}\n`, fill), /채우지 못한 자리표시가 있다: 새 자리표시/)
  assert.deepEqual(implementerOf([row("x", "review/pr-5", "claude", "2026-11-10T00:00:00Z")], "review/pr-5"), { found: null, agents: [] })
})
test("틀에 「특히 볼 것」 절이 이미 있으면 하나만 둔다", async () => {
  const template = readFileSync(TEMPLATE, "utf8").replace("## 할 일", "## 특히 볼 것\n\n- {{채울 것: 이미 있는 자리}}\n\n## 할 일")
  const fill = { number: 1, title: "t", url: "u", specsDir: "/s", implementer: { agent: "codex", model: "m", effort: "high", dispatch: "d" }, reviewer: reviewerFor("codex")! }
  assert.equal(fillReviewSpec(template, fill).match(/^## 특히 볼 것$/gm)?.length, 1)
})

const branchOf = (name: string) => branchesOf(readFileSync(join(specs, name), "utf8"))[0]

// 커밋이 하나 있는 저장소의 ref 를 만든다. 로컬 브랜치와 원격 추적 브랜치를 흉내 낸다
function ref(name: string): void {
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "x")
  git("-C", repo, "update-ref", name, git("-C", repo, "rev-parse", "HEAD"))
}

test("같은 PR 의 두 번째와 세 번째 리뷰 지시서는 파일 이름의 꼬리로 서로 다른 브랜치를 쓴다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-11-10T00:00:00Z"))
  for (const name of ["spec-review-pr-262.md", "spec-review-pr-262-2.md", "spec-review-pr-262-3.md"]) {
    const r = await make("262", "--out", join(specs, name))
    assert.equal(r.code, 0, r.stdout + r.stderr)
  }
  assert.deepEqual(["spec-review-pr-262.md", "spec-review-pr-262-2.md", "spec-review-pr-262-3.md"].map(branchOf), ["review/pr-262", "review/pr-262-2", "review/pr-262-3"])
  // 리뷰 지시서 이름 규칙(lib/review/review.ts)이 읽는 브랜치 꼴이다
  assert.equal(reviewPrOfSpec(readFileSync(join(specs, "spec-review-pr-262-3.md"), "utf8")), 262)
})
test("첫 리뷰 지시서의 범위는 전체 diff 이고 꼬리가 있는 재리뷰 지시서는 앞 지적의 반영 여부와 그 뒤 바뀐 줄로 줄인다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-11-10T00:00:00Z"))
  for (const name of ["spec-review-pr-262.md", "spec-review-pr-262-2.md"]) assert.equal((await make("262", "--out", join(specs, name))).code, 0)
  const scope = (name: string) => /^## 범위\n\n([\s\S]*?)\n\n## /m.exec(readFileSync(join(specs, name), "utf8"))?.[1]
  assert.equal(scope("spec-review-pr-262.md"), "PR 의 전체 diff 를 본다.")
  assert.match(scope("spec-review-pr-262-2.md")!, /^재리뷰다\. 앞 리뷰의 지적이 반영됐는지와, 그 리뷰 뒤 바뀐 줄만 본다\./)
  assert.match(scope("spec-review-pr-262-2.md")!, /전체를 다시 보는 재리뷰는 코디네이터가 이 절을 바꿔 고를 때만 한다/)
  assert.equal(readFileSync(join(specs, "spec-review-pr-262-2.md"), "utf8").includes("{{리뷰 범위}}"), false)
})
test("꼬리 꼴이 아니거나 번호가 PR 과 다른 파일 이름은 기본 브랜치를 쓴다", async () => {
  assert.equal(reviewBranchFor(262, "/x/spec-review-pr-262.md"), "review/pr-262")
  assert.equal(reviewBranchFor(262, "/x/spec-review-pr-262-r2.md"), "review/pr-262-r2")
  assert.equal(reviewBranchFor(262, "/x/spec-review-pr-999-2.md"), "review/pr-262")
  assert.equal(reviewBranchFor(262, "/x/other.md"), "review/pr-262")
  assert.equal(reviewBranchFor(262, "/x/spec-review-pr-262-a..b.md"), "review/pr-262")
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-11-10T00:00:00Z"))
  assert.equal((await make("262", "--out", join(specs, "custom.md"))).code, 0)
  assert.equal(branchOf("custom.md"), "review/pr-262")
})
test("같은 이름의 리뷰 브랜치가 로컬이나 원격 추적에 있으면 만들지 않고 다른 꼬리를 안내한다", async () => {
  recordHistory(repo, row("d1", "fix/precommit", "claude", "2026-11-10T00:00:00Z"))
  ref("refs/heads/review/pr-262")
  const local = await make("262")
  assert.equal(local.code, 1, local.stdout)
  assert.match(local.stdout, /^REVIEW-SPEC-FAIL 리뷰 브랜치 review\/pr-262 가 이미 있다\(로컬 브랜치\).*spec-review-pr-262-<꼬리>\.md/m)
  assert.equal(existsSync(file()), false)
  // 꼬리를 바꾸면 만든다
  assert.equal((await make("262", "--out", join(specs, "spec-review-pr-262-2.md"))).code, 0)
  // 원격 추적 브랜치도 같다
  git("-C", repo, "remote", "add", "origin", "https://example.invalid/r.git")
  ref("refs/remotes/origin/review/pr-262-3")
  const remote = await make("262", "--out", join(specs, "spec-review-pr-262-3.md"))
  assert.equal(remote.code, 1, remote.stdout)
  assert.match(remote.stdout, /^REVIEW-SPEC-FAIL 리뷰 브랜치 review\/pr-262-3 가 이미 있다\(원격 추적 브랜치 origin\/review\/pr-262-3\)/m)
  // --force 는 같은 브랜치를 다시 쓰는 용도라 보지 않는다
  assert.equal((await make("262", "--force")).code, 0)
  assert.equal(branchOf("spec-review-pr-262.md"), "review/pr-262")
})

test("진입점은 orch spec review 를 review-spec.ts 로 받은 인자 그대로 부른다", async () => {
  const r = await throughEntry((start) => orch(["spec", "review", "262", "--repo", repo, "--force"], start), repo)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    // 진입점은 orch 루트의 지시서 폴더를 --specs-dir 로, 첫 위치 인자를 --pr 로 넘긴다
    [["spec/review-spec.ts", ["--specs-dir", join(repo, ".orch", "specs"), "--pr", "262", "--repo", repo, "--force"]]],
  )
})
