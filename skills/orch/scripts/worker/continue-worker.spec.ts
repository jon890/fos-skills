// orch worker continue: 머지 전에 worker_done 을 보낸 worker 와 보고 없이 턴을 끝낸 worker 를 같은 워크트리에서 이어 맡기는 명령을
// 가짜 orca, gh 로 본다. 후속 지시는 진짜 send-to-worker 함수가 보내고, 그 Orca 호출은 send-orca-fake 의 run 가짜가 받는다.
// 프로세스를 띄우지 않는다. main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts) orca, gh 는 run 가짜(modules/testkit/fake-run.ts)가 답한다.
// git 은 저장소 밖으로 답한다(임시 폴더에 .git 이 없다). 그 밖의 명령(거절된 다시 띄우기의 launch-worker)은 in-process.ts 가 거절로 남긴다.
// 진입점(bin/orch.ts)이 `orch worker continue` 를 continue-worker.ts 로 푸는지 함수로 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { fakeRun } from "../../../../modules/testkit/fake-run.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import type { RunOptions, Runner } from "../lib/proc.ts"
import { ownMark } from "../lib/spec/common-document.ts"
import { main as continueMain } from "./continue-worker.ts"
import { continueNote, STOP_LIMIT, stoppedNote } from "../lib/worker/continue-worker.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { launchHistory, recordHistory } from "../lib/launch/launch-history.ts"
import { bodyOf, sendOrcaRun, type SendOrcaRun } from "../../tests/helpers/send-orca-fake.ts"

let repo: string, bins: ReturnType<typeof fakeRun>, send: SendOrcaRun, env: Record<string, string | undefined>
const saved = { ...process.env }
const inheritedHome = homedir()
const result = (value: unknown) => JSON.stringify({ ok: true, result: value })
const PR = [{ number: 7, title: "제목", url: "https://x/7", headRefName: "feat/x" }]

type Stage = { activity?: string; backgroundWait?: unknown }

function setup(
  options: { status?: string; stage?: Stage; prs?: unknown[]; merged?: unknown[]; spec?: string; completion?: "none"; sendFail?: boolean; branch?: false; at?: string; showRun?: string } = {},
) {
  const spec = join(repo, "spec-x.md")
  writeFileSync(join(repo, "spec-common.md"), `${ownMark()}\n`)
  if (options.at) {
    process.env.ORCH_DIR = join(repo, ".orch")
    recordHistory(repo, { dispatch: "d1", terminal: "worker", worktree: repo, run: "R", spec, branch: "feat/x", at: options.at, title: null, row: null, retry_of: null })
  }
  writeFileSync(spec, options.spec ?? "# 작업\n\n브랜치: `feat/x`\n허락: PR 생성까지 허락했다.\nworker 선택: `claude` `claude-sonnet-5-5` effort `high`. 행: impl-planned. 이유: 이어 간다.\n")
  recordLaunch(repo, {
    dispatch: "d1",
    terminal: "worker",
    worktree: repo,
    run: "R",
    spec,
    ...(options.branch === false ? {} : { branch: "feat/x" }),
    ...(options.completion ? { completion: options.completion } : {}),
  })
  const projection = options.stage ? { projection: { stage: options.stage } } : {}
  bins.setRules("orca", [
    { args: ["worker-show"], stdout: result({ dispatch: { id: "d1", runId: options.showRun ?? "R", status: options.status ?? "completed" }, worker: { worktreeId: repo }, ...projection }) },
    // 앞서 보낸 후속 지시의 dispatch 는 끝난 것으로 답한다. 살아 있는 동안은 마지막 테스트가 본다
    { args: ["dispatch-show", "--task", "task2"], stdout: result({ dispatch: { id: "d2", status: "completed" } }) },
  ])
  bins.setRules("gh", [
    { args: ["merged"], stdout: JSON.stringify(options.merged ?? []) },
    { args: ["list"], stdout: JSON.stringify(options.prs ?? PR) },
  ])
  // d1 의 worker-show 는 위 규칙이 받는다. 끝난 dispatch 의 후속 지시는 새 dispatch d2 와 Task task2 영수증을 받는다
  send.set({
    dispatches: {
      d1: { show: false, sendFail: options.sendFail, ...(["dispatched", "running"].includes(options.status ?? "") ? {} : { receipt: { delivery: "follow_up", dispatchId: "d2", taskId: "task2" } }) },
      d2: { status: "dispatched", run: "R", worktree: repo, handle: "term2" },
    },
  })
}

// orca 는 덧씌우기가 먼저 받고 나머지는 규칙이 받는다. gh 도 규칙이 받는다. git 은 저장소 위치만 답한다(이 폴더는 저장소 밖이다)
const runner = (argv: string[], opts: RunOptions, refuse: Runner) => send.runner((args, o) => (args[0] === "orca" || args[0] === "gh" ? bins.run(args, o) : repoGit(refuse)(args, o)))(argv, opts)
const run = (...args: string[]) => runIn(repo, ...args)

async function runIn(cwd: string, ...args: string[]) {
  // lib/proc.ts 를 거치지 않는 git(modules/kit/git-exec.ts)도 띄우지 않는다. 보드 위치를 찾는 최상위 조회는 임시 폴더로 답해
  // 사용자 홈의 보드를 읽지 않게 하고, 그 밖의 호출은 기록해 아래에서 실패로 본다
  const direct: string[][] = []
  const gitExec = (argv: string[]) =>
    argv.join(" ") === "rev-parse --show-toplevel" ? { code: 0, stdout: `${repo}\n`, stderr: "" } : (direct.push(argv), { code: 128, stdout: "", stderr: "not a git repository" })
  const done = await inProcess(() => withGitExec(gitExec, () => continueMain(args)), { cwd, env, runner })
  assert.deepEqual(direct, [], "git-exec 로 부른 git")
  // 거절된 후속 지시를 다시 띄우는 launch-worker 만 거절로 남는다. 그 밖의 명령은 가짜가 받아야 한다
  assert.deepEqual(
    done.spawned.filter((argv) => !argv.some((a) => a.endsWith("launch-worker.ts"))),
    [],
  )
  return { code: done.code, stdout: done.stdout.trim(), stderr: done.stderr }
}

const sent = () => send.sent()
// 후속 지시가 남긴 이력 줄(앞 dispatch d1 을 이어 받은 것)
const followed = () => launchHistory(repo).filter((row) => row.retry_of === "d1")

beforeEach((t) => {
  repo = tempDir("continue-worker-", t)
  bins = fakeRun({ orca: [], gh: [] })
  send = sendOrcaRun()
  // 메인 가드가 이 터미널의 Run 을 찾지 않게 ORCA_TERMINAL_HANDLE 을 지운다
  env = { ORCH_DIR: join(repo, ".orch"), GIT_CEILING_DIRECTORIES: repo, ORCA: "orca", GH: "gh", ORCH_GH_CACHE: "0", ORCH_MACHINE_DIR: join(repo, "machine"), ORCA_TERMINAL_HANDLE: undefined }
  // 후속 지시가 거절되면 send-to-worker 가 launch-worker 로 다시 띄운다. 그 실행은 in-process.ts 가 거절해 실패로 끝난다
  env.LAUNCH_WORKER = join(repo, "launch-worker.ts")
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

test("Git 저장소 밖에서 후속 지시를 보내면 테스트 전용 홈 보드에만 작업을 등록한다", async () => {
  assert.notEqual(homedir(), inheritedHome)
  const dir = join(homedir(), ".orch")
  mkdirSync(dir)
  const file = join(dir, "board.json")
  writeFileSync(file, '{"items":[]}')
  setup()
  const result = await run("--dispatch", "d1")
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].workers[0].dispatch, "d2")
})

test("열린 PR 이 있고 dispatch 가 끝났으면 지시서와 이유를 후속 지시로 보내고 CONTINUED 를 낸다", async () => {
  setup()
  const r = await run("--dispatch", "d1")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.equal(r.stdout, "CONTINUED d1 d2 task2 pr=#7")
  const [message] = sent()
  assert.deepEqual([message.kind, message.to, message.subject, message.run], ["send", "dispatch:d1", "작업", "R"])
  assert.ok(message.body.includes(join(repo, "spec-x.md")), message.body)
  assert.ok(message.body.includes(continueNote(7)), message.body)
  assert.deepEqual(
    followed().map((row) => [row.dispatch, row.origin]),
    [["d2", "returned"]],
  )
  assert.match(continueNote(7), /PR #7 이 아직 열려 있다.*머지될 때까지 이 worker 가 맡는다/)
  assert.match(continueNote(7), /orch worker report --ready 7/)
})
test("--run 을 주면 dispatch 의 Run 을 모를 때 그 Run 으로 보낸다", async () => {
  setup({ showRun: "" })
  assert.equal((await run("--dispatch", "d1", "--run", "R2")).code, 0)
  assert.equal(sent()[0].run, "R2")
})
for (const [name, options, reason] of [
  ["열린 PR 이 없고 띄운 시각을 모르는데 머지된 PR 이 있으면", { prs: [], merged: [{ number: 6, headRefName: "feat/x", mergedAt: "2026-11-01T00:00:00Z" }] }, /이미 머지됐다/],
  ["열린 PR 이 없고 띄운 뒤 머지된 PR 이 있으면", { prs: [], at: "2026-11-27T00:00:00Z", merged: [{ number: 6, headRefName: "feat/x", mergedAt: "2026-11-27T01:00:00Z" }] }, /이미 머지됐다/],
  ["dispatch 가 아직 살아 있으면", { status: "running" }, /아직 살아 있다/],
  ["살아 있는 dispatch 가 작업 중이면", { status: "dispatched", stage: { activity: "working" } }, /아직 살아 있다/],
  ["턴을 끝냈어도 백그라운드 작업을 기다리면", { status: "dispatched", stage: { activity: "done", backgroundWait: { since: 1 } } }, /아직 살아 있다/],
  ["리뷰 worker 면", { spec: "# 리뷰\n\n리뷰 PR: #9\n브랜치: `review/pr-9`\n" }, /리뷰 worker/],
  ["PR 없는 작업이면", { completion: "none" as const }, /PR 없는 작업/],
  ["브랜치를 모르면", { spec: "# 작업\n허락: x\n", branch: false as const }, /브랜치를 모른다/],
] as const)
  test(`${name} CONTINUE-SKIP 이고 보내지 않는다`, async () => {
    setup(options)
    const r = await run("--dispatch", "d1")
    assert.equal(r.code, 3, r.stdout + r.stderr)
    assert.match(r.stdout, /^CONTINUE-SKIP d1 /)
    assert.match(r.stdout, reason)
    assert.deepEqual(sent(), [])
  })
test("send-to-worker 가 실패하면 CONTINUE-FAIL 과 1 이다", async () => {
  setup({ sendFail: true })
  const r = await run("--dispatch", "d1")
  assert.equal(r.code, 1)
  assert.match(r.stdout, /^CONTINUE-FAIL d1 send-to-worker 가 종료 코드 1/)
})
test("기록에 없는 dispatch 는 CONTINUE-SKIP 이고 --dispatch 가 없으면 사용법 오류 2 다", async () => {
  setup()
  const missing = await run("--dispatch", "nope")
  assert.equal(missing.code, 3)
  assert.match(missing.stdout, /이 dispatch 가 없다/)
  const usage = await run()
  assert.equal(usage.code, 2)
  assert.match(usage.stderr, /--dispatch 가 필요하다/)
})
test("띄운 기록은 있는데 worker 의 저장소를 확인하지 못하면 없는 dispatch 라고 하지 않고 실패로 알린다", async () => {
  setup()
  bins.setRules("orca", [{ args: ["worker-show"], code: 1, stdout: JSON.stringify({ ok: false, error: { code: "runtime_unavailable", message: "fake" } }) }])
  const r = await run("--dispatch", "d1")
  assert.equal(r.code, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /^MAIN-TARGET-UNKNOWN /)
  assert.deepEqual([r.stdout, sent()], ["", []])
})
test("다른 폴더에서 --repo 를 주면 그 저장소의 기록으로 이어 맡긴다", async () => {
  setup()
  env.ORCH_DIR = undefined
  const elsewhere = join(repo, "elsewhere")
  mkdirSync(elsewhere)
  bins.setRules("orca", [
    { args: ["worker-show"], stdout: result({ dispatch: { id: "d1", runId: "R", status: "completed" }, worker: { worktreeId: join(repo, "gone") } }) },
    { args: ["dispatch-show"], stdout: result({ dispatch: null }) },
  ])
  const missing = await runIn(elsewhere, "--dispatch", "d1")
  assert.equal(missing.code, 3, missing.stdout + missing.stderr)
  const r = await runIn(elsewhere, "--dispatch", "d1", "--repo", repo)
  assert.equal(r.stdout, "CONTINUED d1 d2 task2 pr=#7", r.stderr)
  assert.equal(sent().length, 1)
})
test("메인을 우회하는 이유가 비었으면 이어 맡기지 않고, --help 는 사용법만 낸다", async () => {
  setup()
  const refused = await run("--dispatch", "d1", "--not-main", " ")
  assert.equal(refused.code, 2, refused.stdout + refused.stderr)
  assert.equal(refused.stdout, "")
  assert.equal((await run("--help")).code, 0)
  assert.deepEqual(sent(), [])
})
test("PR 을 열기 전에 끝난 dispatch 는 남은 할 일을 후속 지시로 보내고 횟수를 적는다", async () => {
  setup({ prs: [] })
  const r = await run("--dispatch", "d1")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.equal(r.stdout, `CONTINUED d1 d2 task2 pr=- tries=1/${STOP_LIMIT}`)
  assert.ok(sent()[0].body.includes(stoppedNote(null)), sent()[0].body)
  assert.deepEqual(
    followed().map((row) => [row.dispatch, row.origin]),
    [["d2", "stopped"]],
  )
  assert.match(stoppedNote(null), /^앞 턴이 보고 없이 끝났다\. 이 턴에서 바로 지시서의 남은 할 일을 이어 한다.*아직 PR 이 없다/)
})
test("살아 있지만 턴을 끝낸 dispatch 에는 본문만 보낸다", async () => {
  setup({ prs: [], status: "dispatched", stage: { activity: "done" } })
  const r = await run("--dispatch", "d1")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.equal(r.stdout, `CONTINUED d1 d1 - pr=- tries=1/${STOP_LIMIT}`)
  assert.deepEqual(
    sent().map((m) => [m.kind, m.to, bodyOf(m), m.run]),
    [["send", "dispatch:d1", stoppedNote(null), "R"]],
  )
})
test("열린 PR 이 있고 턴을 끝낸 살아 있는 dispatch 에는 머지까지 맡으라고 보낸다", async () => {
  setup({ status: "dispatched", stage: { activity: "done" } })
  const r = await run("--dispatch", "d1")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.equal(r.stdout, `CONTINUED d1 d1 - pr=#7 tries=1/${STOP_LIMIT}`)
  assert.deepEqual([sent()[0].kind, sent()[0].to], ["send", "dispatch:d1"])
  assert.match(bodyOf(sent()[0]), /PR #7 이 열려 있다\. 머지될 때까지 맡고/)
})
test("같은 브랜치와 단계에 상한만큼 보냈으면 더 보내지 않고, PR 이 열리면 다시 센다", async () => {
  setup({ prs: [] })
  for (let i = 0; i < STOP_LIMIT; i++) assert.equal((await run("--dispatch", "d1")).code, 0)
  const over = await run("--dispatch", "d1")
  assert.equal(over.code, 3, over.stdout)
  assert.match(over.stdout, new RegExp(`^CONTINUE-SKIP d1 feat/x 에 이미 ${STOP_LIMIT}번 이어 보냈다`))
  assert.equal(sent().length, STOP_LIMIT)
  setup({ status: "dispatched", stage: { activity: "done" } })
  assert.equal((await run("--dispatch", "d1")).stdout, `CONTINUED d1 d1 - pr=#7 tries=1/${STOP_LIMIT}`)
})
test("보내기가 실패하면 횟수를 올리지 않는다", async () => {
  setup({ prs: [], sendFail: true })
  assert.equal((await run("--dispatch", "d1")).code, 1)
  setup({ prs: [] })
  assert.match((await run("--dispatch", "d1")).stdout, /tries=1\//)
})
test("같은 브랜치 이름의 PR 이 이 worker 를 띄우기 전에 머지됐으면 PR 없는 대상으로 이어 보낸다", async () => {
  setup({ prs: [], at: "2026-11-27T00:00:00Z", merged: [{ number: 6, headRefName: "feat/x", mergedAt: "2026-11-20T00:00:00Z" }] })
  const r = await run("--dispatch", "d1")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.equal(r.stdout, `CONTINUED d1 d2 task2 pr=- tries=1/${STOP_LIMIT}`)
})
test("orch worker continue 는 continue-worker.ts 를 dispatch 와 저장소로 부른다", async () => {
  const r = await throughEntry((start) => orch(["worker", "continue", "--dispatch", "d1", "--repo", repo], start), repo)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["worker/continue-worker.ts", ["--dispatch", "d1", "--repo", repo]]],
  )
})

test("이어 맡은 dispatch 가 살아 있는 동안 같은 dispatch 를 다시 이어 맡겨도 지시를 두 번 보내지 않는다", async () => {
  setup()
  assert.equal((await run("--dispatch", "d1")).code, 0)
  bins.setRules("orca", [
    { args: ["worker-show"], stdout: result({ dispatch: { id: "d1", runId: "R", status: "completed" }, worker: { worktreeId: repo } }) },
    { args: ["dispatch-show", "--task", "task2"], stdout: result({ dispatch: { id: "d2", status: "dispatched" } }) },
  ])
  const again = await run("--dispatch", "d1")
  assert.notEqual(again.code, 0, again.stdout)
  assert.match(again.stdout + again.stderr, /d2/)
  assert.equal(sent().length, 1)
})

test("후속 지시를 보낸 뒤 기록하다가 시한이 지나도 보낸 것으로 알린다", async (t) => {
  setup({ prs: [] })
  const now = performance.now.bind(performance)
  t.mock.method(performance, "now", () => now() + (sent().length > 0 ? 3_600_000 : 0))
  const r = await run("--dispatch", "d1")
  assert.equal(sent().length, 1)
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.equal(r.stdout, `CONTINUED d1 d2 task2 pr=- tries=1/${STOP_LIMIT}`)
})
