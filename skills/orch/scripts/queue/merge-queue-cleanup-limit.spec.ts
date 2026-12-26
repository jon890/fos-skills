// 머지한 뒤의 정리(원격 브랜치 삭제, after-merge 입력의 머지 커밋)가 GitHub API 한도에 걸리면 기다렸다 이어 하는지 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답하고 대기는 MERGE_QUEUE_SLEEP_SCALE=0 이라 실제로 자지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { testReport } from "../../tests/helpers/in-process.ts"
import { queueIn, shell } from "../../tests/helpers/queue-world.ts"
import type { HookFake } from "../../tests/helpers/queue-world.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { withHookExec } from "../lib/coordinator/events.ts"
import { withGitHub } from "../lib/github/port.ts"
import { withRun } from "../lib/proc.ts"
import { shQuote, shSplit } from "../lib/py.ts"
import { LIMIT_WAITS, LimitWaits } from "./steps/limit.ts"
import { afterMerge } from "./steps/merge.ts"
import { StepState } from "./steps/model.ts"
import type { Pr, StepContext } from "./steps/model.ts"
import { parseArgs } from "./steps/options.ts"

type Json = Record<string, unknown>
type AfterMergeInput = { merge_commit: string | null; remote_branch_deleted: boolean; retargeted: number[] }
const HEAD = "a".repeat(40)
const MERGE = "c".repeat(40)
const passed = [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }]
const soon = () => Math.floor(Date.now() / 1000) * 1000 + 20 * 60_000
const stacked = { number: 5, author: { login: "me" }, url: "https://git.example.com/owner/repo/pull/5" }
const times = (count: number, limit: Json) => Array.from({ length: count }, () => ({ ...limit }))
// 원격이 삭제를 거절하는 git
const REFUSING_GIT = `if (process.argv.includes('--delete')) process.exit(1)\n${FAKE_GIT}`

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "queue-cleanup-limit-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, ".orch", "hooks"), { recursive: true })
  writeFileSync(join(dir, ".orch", "config.json"), "{}")
  writeFileSync(join(dir, ".orch", "hooks", "after-merge.ts"), "")
  const stateFile = join(dir, "state.json")
  const logFile = join(dir, "calls.txt")
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_STATE: stateFile, FAKE_LOG: logFile, FAKE_REMOTE_HEAD: HEAD, MERGE_QUEUE_FAKE_GIT: "1", MERGE_QUEUE_SLEEP_SCALE: "0", ORCH_GH_CACHE: "0" }
  delete env.ORCH_DIR
  delete env.GH
  const inputs: AfterMergeInput[] = []
  const hook: HookFake = (input) => {
    inputs.push(JSON.parse(input) as AfterMergeInput)
    return { code: 0 }
  }
  const pr = (over: Json = {}): Json => ({
    state: "OPEN",
    headRefOid: HEAD,
    headRefName: "feat",
    baseRefName: "main",
    url: "https://git.example.com/owner/repo/pull/1",
    isCrossRepository: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: passed,
    mergeCommit: { oid: MERGE },
    ...over,
  })
  const calls = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n") : [])
  return {
    dir,
    env,
    pr,
    hook,
    inputs,
    write: (state: Json) => writeFileSync(stateFile, JSON.stringify(state)),
    calls,
    pushes: () => calls().filter((line) => line.startsWith("git push ")),
    run: (items: string[], git?: string) =>
      queueIn(
        ["--repo", dir, "--threads-cmd", "echo 0", "--no-sweep", ...items],
        git ? { ...env, MERGE_QUEUE_FAKE_GIT: "" } : env,
        { git: git ?? FAKE_GIT, bash: shell() },
        { hooks: { "after-merge.ts": hook } },
      ),
  }
}

const waits = (stdout: string) => stdout.match(/API-WAIT /g)?.length ?? 0

// 머지한 PR 은 한도 때문에 보류나 실패가 되지 않는다
function assertMerged(r: { code: number | null; stdout: string; stderr: string }): void {
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.doesNotMatch(r.stdout, /^STOP |^QUEUE-HELD/m)
  assert.match(r.stdout, /^QUEUE-DONE$/m)
}

const LEASED = `git push -q --force-with-lease=refs/heads/feat:${HEAD} origin --delete refs/heads/feat`

describe("원격 브랜치 삭제 앞의 조회가 한도에 걸린다", () => {
  test("열린 PR 조회가 거절되면 풀린 뒤 이어서 원격 브랜치를 지운다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), limits: [{ at: "pulls.list", reset_at: soon() }] })
    const r = await c.run(["1"])
    assertMerged(r)
    assert.match(r.stdout, /API-WAIT 1 GitHub API 한도\(graphql\)로 원격 브랜치를 정리하지 못했다\..*\(1\/3\)/)
    // 기다리다 큐가 끝나도 직접 할 일이 남아 있다
    assert.match(r.stdout, /원격 브랜치 feat 정리를 이어 한다[\s\S]*gh pr list --repo git\.example\.com\/owner\/repo --state open --base feat[\s\S]*API-RESUME 1/)
    // 기다린 뒤에는 머지한 HEAD 그대로일 때만 지운다
    assert.deepEqual(c.pushes(), [LEASED])
    assert.equal(c.inputs[0].remote_branch_deleted, true)
  })

  test("쌓인 PR 의 작성자 조회가 거절되면 풀린 뒤 base 를 옮기고 지운다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), _based: [stacked], limits: [{ at: "repos.currentUser", reset_at: soon() }] })
    const r = await c.run(["1"])
    assertMerged(r)
    assert.equal(waits(r.stdout), 1)
    assert.deepEqual(c.inputs[0].retargeted, [5])
    assert.equal(c.inputs[0].remote_branch_deleted, true)
  })

  test("base 를 옮긴 뒤의 다시 조회가 거절되면 옮긴 PR 번호를 이어 두고 지운다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), _based: [stacked], limits: [{ at: "pulls.list", skip: 1, reset_at: soon() }] })
    const r = await c.run(["1"])
    assertMerged(r)
    assert.equal(waits(r.stdout), 1)
    assert.deepEqual(c.inputs[0].retargeted, [5])
    assert.equal(c.inputs[0].remote_branch_deleted, true)
  })

  test("기다린 뒤 원격이 삭제를 거절하면 브랜치를 남기고 알린다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), limits: [{ at: "pulls.list", reset_at: soon() }] })
    const r = await c.run(["1"], REFUSING_GIT)
    assertMerged(r)
    assert.match(r.stdout, /^경고: 1 원격 브랜치 feat 를 지우지 못했다\. 기다리는 동안 새 커밋이 올라왔거나/m)
    assert.equal(c.inputs[0].remote_branch_deleted, false)
  })

  test("끝내 풀리지 않으면 브랜치를 남기고 직접 할 명령을 알린 뒤 다음 PR 을 머지한다", async (t) => {
    const c = setup(t)
    const other = c.pr({ headRefName: "next", url: "https://git.example.com/owner/repo/pull/2" })
    c.write({ 1: c.pr(), 2: other, limits: [...times(LIMIT_WAITS + 1, { at: "pulls.list", secondary: true }), { at: "pulls.view mergeCommit", secondary: true }] })
    const r = await c.run(["1", "2"])
    assertMerged(r)
    // 머지 뒤의 대기는 브랜치 정리와 머지 커밋 조회를 합쳐 PR 마다 LIMIT_WAITS 번이다
    assert.equal(waits(r.stdout), LIMIT_WAITS)
    assert.match(r.stdout, /^경고: 1 머지는 끝났지만 원격 브랜치 feat 를 정리하지 못하고 남긴다: GitHub API 한도로 원격 브랜치를 정리하지 못했다\. 3번 기다렸지만/m)
    assert.ok(r.stdout.includes(`git push --force-with-lease=refs/heads/feat:${HEAD} origin --delete refs/heads/feat`), r.stdout)
    assert.deepEqual(
      c.inputs.map((input) => [input.remote_branch_deleted, input.merge_commit]),
      [
        [false, null],
        [true, MERGE],
      ],
    )
    assert.deepEqual(c.pushes(), [`git push -q --force-with-lease=refs/heads/next:${HEAD} origin --delete refs/heads/next`])
  })
})

describe("출력에 남기는 안내", () => {
  // 셸에 붙인 낱말의 뜻을 프로세스 없이 본다. bash 는 shSplit 과 같게 나누고, zsh 는 거기에 더해 = 로 시작하는 맨 낱말을 명령 경로로 바꾼다
  const zshExpands = (command: string) => /(?:^|\s)=/.test(command)

  test("직접 할 명령의 브랜치 이름은 bash 와 zsh 에서 같은 인자가 된다", async (t) => {
    for (const [branch, base] of [
      ["=ls", "=main"],
      ["it's", "a'b"],
      ["a;$(b)", "x y"],
    ]) {
      const c = setup(t)
      c.write({ 1: c.pr({ headRefName: branch, baseRefName: base }), limits: times(LIMIT_WAITS + 1, { at: "pulls.list", secondary: true }) })
      const r = await c.run(["1"])
      const command = (no: number) => new RegExp(`직접 ${no}\\. [^\`]*\`([^\`]*)\``).exec(r.stdout)?.[1] ?? assert.fail(r.stdout + r.stderr)
      const [list, edit, push] = [command(1), command(2), command(3)]
      for (const text of [list, edit, push]) assert.equal(zshExpands(text), false, text)
      const repo = ["--repo", "git.example.com/owner/repo"]
      assert.deepEqual(shSplit(list), ["gh", "pr", "list", ...repo, "--state", "open", "--base", branch, "--json", "number,author,url"])
      assert.deepEqual(shSplit(edit), ["gh", "pr", "edit", "<번호>", ...repo, "--base", base])
      assert.deepEqual(shSplit(push), ["git", "push", `--force-with-lease=refs/heads/${branch}:${HEAD}`, "origin", "--delete", `refs/heads/${branch}`])
    }
  })

  test("안내에 쓰는 인용은 빈 값도 인자 하나로 남긴다", () => {
    for (const value of ["", "=ls", "it's", "'"]) {
      assert.deepEqual(shSplit(`a ${shQuote(value)} b`), ["a", value, "b"])
      assert.equal(zshExpands(shQuote(value)), false, value)
    }
  })

  test("짧은 출력에도 직접 할 명령과 돌지 않는 핸들러가 남는다", async (t) => {
    const c = setup(t)
    c.env.ORCH_OUTPUT = "short"
    c.write({ 1: c.pr(), limits: times(LIMIT_WAITS + 1, { at: "pulls.list", secondary: true }) })
    const r = await c.run(["1"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const commands = [/^WARN 1 직접 1\. .*`gh pr list /gm, /^WARN 1 직접 2\. .*`gh pr edit /gm, /^WARN 1 직접 3\. .*`git push /gm]
    // 처음 기다리기 전과 포기한 뒤에 한 번씩 낸다
    for (const command of commands) assert.equal(r.stdout.match(command)?.length, 2, r.stdout)
    assert.match(r.stdout, /^WARN 1 그 전에 큐가 끝나면 after-merge 핸들러도 돌지 않는다\. 머지 커밋은 `gh pr view 1 /m)
  })

  test("앞 단계가 대기를 다 쓰면 다음 조회는 이어 한다고 알리지 않는다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), limits: [...times(LIMIT_WAITS, { at: "pulls.list", secondary: true }), { at: "pulls.view mergeCommit", secondary: true }] })
    const r = await c.run(["1"])
    assertMerged(r)
    assert.equal(c.inputs[0].remote_branch_deleted, true)
    assert.equal(c.inputs[0].merge_commit, null)
    assert.doesNotMatch(r.stdout, /한도가 풀리면 after-merge 를 낸다/)
  })
})

describe("머지 커밋 조회가 한도에 걸린다", () => {
  test("풀린 뒤 읽은 머지 커밋을 after-merge 에 넘긴다", async (t) => {
    const c = setup(t)
    // 조회의 재시도 횟수만큼 거절한다. 기다리지 않으면 머지 커밋이 빈 값이 된다
    c.write({ 1: c.pr(), limits: times(3, { at: "pulls.view mergeCommit", reset_at: soon() }) })
    const r = await c.run(["--keep-branch", "1"])
    assertMerged(r)
    assert.match(r.stdout, /API-WAIT 1 GitHub API 한도\(graphql\)로 머지 커밋을 조회하지 못했다/)
    assert.equal(c.inputs.length, 1)
    assert.equal(c.inputs[0].merge_commit, MERGE)
  })

  test("끝내 읽지 못하면 빈 값으로 after-merge 를 내고 읽는 명령을 알린다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr(), limits: times(LIMIT_WAITS + 1, { at: "pulls.view mergeCommit", secondary: true }) })
    const r = await c.run(["--keep-branch", "1"])
    assertMerged(r)
    assert.match(r.stdout, /^경고: 1 머지 커밋을 읽지 못해 after-merge 에 빈 값으로 넘긴다: .*`gh pr view 1 --repo git\.example\.com\/owner\/repo --json mergeCommit/m)
    assert.equal(c.inputs[0].merge_commit, null)
  })

  test("기다리는 동안 머지한 PR 은 큐가 끝나면 빠지는 PR 로 적지 않는다", async (t) => {
    const c = setup(t)
    mkdirSync(join(c.dir, ".git"))
    const state = new StepState(parseArgs(["1", "2"]))
    state.repoDir = c.dir
    state.restRepo = null
    state.remaining = [1, 2]
    state.hooks = new Set(["after-merge"])
    state.pr = {
      n: "1",
      title: "",
      branch: "feat",
      base: "main",
      ph: HEAD,
      author: "me",
      draft: false,
      url: "https://git.example.com/owner/repo/pull/1",
      apiHost: "git.example.com",
      owner: "owner",
      repo: "repo",
    } as Pr
    let waiting: number[] = []
    const stepContext: StepContext = { script: "", here: "", sleepScale: 0, slept: () => void (waiting = state.waiting.map(({ pr }) => pr)) }
    const github = new MemoryGitHub({ prs: { 1: c.pr({ state: "MERGED" }) } })
    github.failNext("pulls.view", { kind: "rateLimit", resetAt: soon() })
    // 테스트 결과 보고도 stdout 으로 나가므로 그대로 흘려보낸다
    const write = process.stdout.write
    t.mock.method(process.stdout, "write", (data: string | Uint8Array) => (testReport(data) ? write.call(process.stdout, data) : true))
    const git = repoGit((argv) => assert.fail(`테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}`))
    const hooks = async () => ({ ...(await c.hook("{}", {}, c.dir)), stdout: "", stderr: "" })
    await withRun(git, () =>
      withGitHub(github, () => withHookExec(hooks, () => afterMerge(stepContext, state, { retargeted: [], deleted: true }, { limits: new LimitWaits(stepContext, state, "1", true), waited: 0 }))),
    )
    assert.deepEqual(waiting, [2])
    assert.deepEqual(state.remaining, [1, 2])
  })
})

describe("한도에 걸리지 않은 머지", () => {
  test("GitHub 조회가 늘지 않고 지금처럼 브랜치를 지운다", async (t) => {
    const c = setup(t)
    c.write({ 1: c.pr() })
    const r = await c.run(["1"])
    assertMerged(r)
    assert.equal(waits(r.stdout), 0)
    assert.doesNotMatch(r.stdout, /^경고: |gh pr /m)
    assert.equal(c.calls().filter((line) => line.startsWith("pulls.list ")).length, 1)
    assert.equal(c.calls().filter((line) => line.startsWith("pulls.view 1 mergeCommit ")).length, 1)
    assert.deepEqual(c.pushes(), [LEASED])
  })
})
