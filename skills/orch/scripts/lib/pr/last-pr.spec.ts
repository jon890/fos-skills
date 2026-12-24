// lib/pr/last-pr.ts 의 마지막 PR 판정. 프로세스를 띄우지 않는다.
// git 은 modules/testkit/git-memory.ts 의 MemoryGit(lib/proc.ts 의 withRun), GitHub 는 tests/fixtures/github-memory-model.ts 의 메모리 모델(lib/github/port.ts 의 withGitHub)이 답한다.
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import Module from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { branchRefs, holdsClose, judgeLastPr, readSpecFiles, specDeclaresFollowUp, taskNumberOf } from "./last-pr.ts"
import type { LastPrRules, LastPrVerdict, MergedPr } from "./last-pr.ts"
import { withRun } from "../proc.ts"
import type { RunOptions, RunResult } from "../proc.ts"
import { withGitHub } from "../github/port.ts"
import type { PrFacts } from "../github/types.ts"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }
let memory = new MemoryGit()

function git(repo: string, ...args: string[]): string {
  const done = memory.run(["-C", repo, ...args], { env: ENV })
  assert.equal(done.code, 0, done.stderr)
  return done.stdout.trim()
}

// 판정은 메모리 git 과 열린 PR 목록(prs)을 가진 메모리 GitHub 위에서 돈다
function judge(repo: string, pr: MergedPr, rules: LastPrRules, prs: Record<string, PrFacts> = {}): LastPrVerdict {
  const runner = (argv: string[], opts: RunOptions = {}): RunResult => {
    if (argv[0] !== "git") throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
    return memory.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
  }
  return withGitHub(new MemoryGitHub({ prs }), () => withRun(runner, () => judgeLastPr(repo, pr, rules)))
}

test("현재 PR 뒤 로컬 커밋과 같은 브랜치의 후속 PR 지시서는 마지막 PR 로 보지 않는다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "last-pr-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  memory = new MemoryGit()
  git(repo, "init", "-q", "-b", "main")
  writeFileSync(join(repo, "base"), "base\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "base")
  const head = git(repo, "rev-parse", "HEAD")
  git(repo, "update-ref", "refs/remotes/origin/main", head)
  git(repo, "checkout", "-q", "-b", "work")
  writeFileSync(join(repo, "local"), "later\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "local after PR")
  const specDir = join(repo, ".orch", "specs")
  mkdirSync(specDir, { recursive: true })
  writeFileSync(join(specDir, "spec-next.md"), "업무: PROJ-1\n브랜치: `work`\n다음 PR 에서 남은 구현을 한다.\n")
  const verdict = judge(
    repo,
    { number: "10", title: "PROJ-1 변경", branch: "work", head },
    {
      taskPattern: /(PROJ-\d+)/,
      specTaskPattern: /(PROJ-\d+)/,
      specsDir: specDir,
    },
  )
  assert.equal(verdict.last, false)
  assert.match(verdict.reason, /로컬 브랜치에 PR 뒤 커밋 1 개/)
  assert.ok(verdict.specs.includes("spec-next.md"))
})

function judgePhrase(t: { after: (fn: () => void) => void }, body: string, taskLine = true) {
  const repo = mkdtempSync(join(tmpdir(), "last-pr-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  memory = new MemoryGit()
  git(repo, "init", "-q", "-b", "main")
  writeFileSync(join(repo, "base"), "base\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "base")
  const head = git(repo, "rev-parse", "HEAD")
  git(repo, "update-ref", "refs/remotes/origin/main", head)
  git(repo, "checkout", "-q", "-b", "work")
  const specDir = join(repo, ".orch", "specs")
  mkdirSync(specDir, { recursive: true })
  const task = taskLine ? "업무: PROJ-1\n" : ""
  writeFileSync(join(specDir, "spec-next.md"), body.startsWith("---\n") ? body : `${task}브랜치: \`work\`\n${body}\n`)
  return judge(
    repo,
    { number: "10", title: "PROJ-1 변경", branch: "work", head },
    {
      taskPattern: /(PROJ-\d+)/,
      specTaskPattern: /(PROJ-\d+)/,
      specsDir: specDir,
    },
  )
}

test("YAML 판독 모듈이 없으면 마지막 PR 판정에 파일 경로와 모듈 이름을 남긴다", (t) => {
  const requireModule = Module.prototype.require
  t.mock.method(Module.prototype, "require", function (this: Module, id: string) {
    if (id === "zod") throw Object.assign(new Error("Cannot find module 'zod'\nRequire stack:"), { code: "MODULE_NOT_FOUND" })
    return requireModule.call(this, id)
  })
  const verdict = judgePhrase(t, "---\nversion: 1\n---\n")
  assert.equal(verdict.last, null)
  assert.equal(verdict.retry, true)
  assert.match(verdict.reason, /spec-next\.md: 지시서 판독에 필요한 모듈이 없다 \(MODULE_NOT_FOUND\): Cannot find module 'zod'/)
  assert.doesNotMatch(verdict.reason, /Require stack/)
})

test("지시서 폴더가 없거나 목록을 읽은 뒤 파일이 사라지면 건너뛴다", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "last-pr-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const missing = join(dir, "missing")
  assert.deepEqual(readSpecFiles(missing), { files: [], unreadable: [], unread: [] })
  const spec = join(dir, "spec-next.md")
  symlinkSync(missing, spec)
  assert.deepEqual(readSpecFiles(dir), { files: [], unreadable: [], unread: [] })
})

test("YAML 지시서를 읽지 못하면 마지막 PR인지 모른다고 보고한다", (t) => {
  const verdict = judgePhrase(t, "---\nversion: 1\n")
  assert.equal(verdict.last, null)
  assert.equal(verdict.retry, true)
  assert.match(verdict.reason, /spec-next\.md:1: 프론트매터/)
})

test("같은 브랜치 지시서를 남은 일로 보는 표현만 맞춘다", () => {
  const hits = [
    "## 참고: 뒤 PR",
    "참고: 뒤 PR",
    "- 참고: 뒤 PR",
    "* 참고: 뒤 PR",
    "### 참고: 뒤 PR",
    "이 지시서는 PR1 만 맡는다. 뒤 PR 은 코디네이터가 새 지시서로 띄운다.",
    "뒤  PR 은  코디네이터가 새  지시서로 띄운다",
    "설명\n## 참고: 뒤 PR\n- 뒤 작업",
    "다음 PR 에서 남는다",
    "남은 풀리퀘스트",
    "후속 PR",
  ]
  const misses = [
    "뒤 PR 이 충돌한다",
    "# 뒤 PR 이 남은 요청을 닫지 않는다",
    "뒤 PR 은 코디네이터가 나중에 띄운다",
    "뒤 PR 은 코디네이터가 새 지시서로 띄웁니다",
    "본문에 참고: 뒤 PR 이라고 적어도 절이 아니다",
    "## 참고: 뒤 PR 목록",
    "**참고: 뒤 PR**",
    "참고： 뒤 PR",
    "참고: 뒤 PR.",
    "참고로 뒤 PR 을 적는다",
  ]
  assert.deepEqual(
    hits.filter((text) => !specDeclaresFollowUp(text)),
    [],
  )
  assert.deepEqual(
    misses.filter((text) => specDeclaresFollowUp(text)),
    [],
  )
})

test("로컬 커밋이 없어도 알아보는 표현이 있으면 마지막 PR 로 보지 않는다", (t) => {
  const hits = [
    "## 참고: 뒤 PR",
    "참고: 뒤 PR",
    "- 참고: 뒤 PR",
    "이 지시서는 PR1 만 맡는다. 뒤 PR 은 코디네이터가 새 지시서로 띄운다.",
    "다음 PR 에서 남은 구현을 한다.",
    "남은 PR 에서 이어서 한다.",
    "후속 PR 에서 이어서 한다.",
  ]
  const stayed = hits.filter((body) => {
    const verdict = judgePhrase(t, body)
    return verdict.last !== false || !verdict.specs.includes("spec-next.md")
  })
  assert.deepEqual(stayed, [])
})

test("본문에 뒤 PR 이라는 말만 있으면 마지막 PR 로 닫는다", (t) => {
  const misses = [
    "뒤 PR 이 충돌하면 앞에서 고친다.",
    "# 뒤 PR 이 남은 요청을 닫지 않는다",
    "뒤 PR 은 코디네이터가 나중에 띄운다.",
    "본문에 참고: 뒤 PR 이라고 적어도 절이 아니다",
    "## 참고: 뒤 PR 목록",
    "**참고: 뒤 PR**",
  ]
  const closed = misses.filter((body) => {
    const verdict = judgePhrase(t, body)
    return verdict.last !== true || verdict.specs.length !== 0
  })
  assert.deepEqual(closed, [])
})

test("업무 번호 줄이 없는 참고 절은 남은 지시서로 세지 않는다", (t) => {
  const verdict = judgePhrase(t, "## 참고: 뒤 PR", false)
  assert.equal(verdict.last, true)
  assert.deepEqual(verdict.specs, [])
})

test("PR 제목에 업무 번호가 없으면 브랜치 이름, 그다음 보드 task-ref 에서 찾는다", () => {
  const pattern = /^#AI-프로젝트\/([0-9]+)/
  const pr = (title: string, branch: string, taskRef: string | null = null) => ({ number: "1", title, branch, taskRef })
  assert.deepEqual(taskNumberOf(pr("#AI-프로젝트/12 고침", "feature/AI-프로젝트/587-x"), pattern), { number: "12", from: "title" })
  assert.deepEqual(taskNumberOf(pr("(SHIP) 문구 정리", "feature/AI-프로젝트/587-wording"), pattern), { number: "587", from: "branch" })
  assert.deepEqual(taskNumberOf(pr("(SHIP) 문구 정리", "fix/retired-wording", "AI-프로젝트/590"), pattern), { number: "590", from: "task-ref" })
  assert.equal(taskNumberOf(pr("(SHIP) 문구 정리", "fix/retired-wording"), pattern), null)
  // 다른 말머리의 번호는 맞추지 않는다
  assert.equal(taskNumberOf(pr("(SHIP)", "feature/OTHER/587-x"), pattern), null)
  // 번호만 담는 규칙은 브랜치의 번호 조각으로도 맞는다
  assert.deepEqual(taskNumberOf(pr("정리", "feat/PROJ-1-x"), /(PROJ-\d+)/), null)
  assert.deepEqual(taskNumberOf(pr("정리", "feat/1234-x"), /^#?(\d+)/), { number: "1234", from: "branch" })
  assert.deepEqual(branchRefs("feature/AI-프로젝트/587-x"), ["AI-프로젝트/587", "587"])
})

test("제목에 업무 번호가 없어도 브랜치 이름으로 마지막 PR 을 판정한다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "last-pr-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  memory = new MemoryGit()
  const rules = { taskPattern: /^#AI-프로젝트\/([0-9]+)/, specTaskPattern: null, specsDir: null }
  const verdict = judge(repo, { number: "2198", title: "(SHIP) 어드민 문구 정리", branch: "feature/AI-프로젝트/587-wording" }, rules)
  assert.equal(verdict.last, true)
  assert.equal(verdict.number, "587")
  assert.match(verdict.reason, /업무 587\(브랜치 이름에서 찾음\)/)
  // 제목에 번호가 없는 같은 업무의 열린 PR 도 브랜치 이름으로 찾아 마지막으로 보지 않는다
  const open = {
    2199: { state: "OPEN", title: "(SHIP) 두 번째", headRefName: "feature/AI-프로젝트/587-second" },
    2200: { state: "OPEN", title: "(SHIP) 다른 일", headRefName: "feature/AI-프로젝트/600-x" },
  }
  const sibling = judge(repo, { number: "2198", title: "(SHIP) 첫 번째", branch: "feature/AI-프로젝트/587-first" }, rules, open)
  assert.equal(sibling.last, false)
  assert.deepEqual(sibling.prs, ["#2199"])
})

test("포크에서 온 같은 이름 브랜치의 머지된 PR 은 지시서를 끝낸 PR 로 보지 않는다", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "last-pr-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  memory = new MemoryGit()
  const specDir = join(repo, ".orch", "specs")
  mkdirSync(specDir, { recursive: true })
  writeFileSync(join(specDir, "spec-next.md"), "업무: PROJ-1\n브랜치: `fix/login`\n")
  const rules = { taskPattern: /(PROJ-\d+)/, specTaskPattern: /(PROJ-\d+)/, specsDir: specDir }
  const merged = (isCrossRepository: boolean) => ({ state: "MERGED", title: "로그인 고침", headRefName: "fix/login", isCrossRepository })
  const last = (prs: Record<string, PrFacts>) => judge(repo, { number: "10", title: "PROJ-1 변경", branch: "work" }, rules, prs)
  const fork = last({ 12: merged(true) })
  assert.equal(fork.last, false)
  assert.deepEqual(fork.specs, ["spec-next.md"])
  assert.equal(last({ 12: merged(true), 11: merged(false) }).last, true)
})

test("포크 PR 만 있던 브랜치에 지시서의 PR 이 머지되면 한 시간 뒤 판정에서 끝난 것으로 본다", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "last-pr-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  memory = new MemoryGit()
  const specDir = join(repo, ".orch", "specs")
  mkdirSync(specDir, { recursive: true })
  writeFileSync(join(specDir, "spec-next.md"), "업무: PROJ-1\n브랜치: `fix/login`\n")
  const rules = { taskPattern: /(PROJ-\d+)/, specTaskPattern: /(PROJ-\d+)/, specsDir: specDir }
  let merged = [{ number: 12, isCrossRepository: true }]
  const at = async (now: number) => {
    let last: boolean | null = null
    const runner = (argv: string[], opts: RunOptions): RunResult => {
      if (argv[0] === "git") return memory.run(argv.slice(1), { cwd: opts.cwd })
      if (argv[0] !== "gh") throw new Error(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`)
      return { code: 0, stdout: JSON.stringify(argv.includes("merged") ? merged : []), stderr: "", timedOut: false }
    }
    const judged = () => {
      last = judgeLastPr(repo, { number: "10", title: "PROJ-1 변경", branch: "work" }, rules).last
      return 0
    }
    const done = await inProcess(judged, {
      runner,
      now,
      env: { GH: "gh", ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(repo, "machine"), ORCH_GH_CACHE: "1", ORCH_GH_CACHE_TTL_SECONDS: undefined },
    })
    assert.equal(done.code, 0, done.stderr)
    return last
  }
  const start = Date.parse("2026-01-01T00:00:00Z")
  assert.equal(await at(start), false)
  merged = [{ number: 13, isCrossRepository: false }, ...merged]
  assert.equal(await at(start + 3_600_000), true)
})

test("항목 닫기는 구현과 후속 worker 만 붙잡고 리뷰와 검증은 붙잡지 않는다", () => {
  assert.deepEqual(
    ["impl", "follow", "review", "verify"].filter((role) => holdsClose({ role })),
    ["impl", "follow"],
  )
})
