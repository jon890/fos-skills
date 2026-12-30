import assert from "node:assert/strict"
import { beforeEach, afterEach } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { fakeRun } from "../../../../modules/testkit/fake-run.ts"
import { ownMark } from "../lib/spec/common-document.ts"
import { withRun, withRunAsync } from "../lib/proc.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { linkedWorktree, repoGit } from "../../tests/helpers/repo-git.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { watchCompletions } from "./completion-watch.ts"
import { mergeNotice } from "../core/merge-notice.ts"
import { forgetLaunch, recordLaunch } from "../lib/launch/launched.ts"
import { writeRecord } from "../lib/distribution/handoff-records.ts"
import { recordHistory } from "../lib/launch/launch-history.ts"
import { writePause } from "../lib/worker/pause.ts"
import { skipsPrReady, WORKER_ARTIFACT_GUIDE } from "../lib/spec/spec.ts"
import { noPrInstruction } from "../core/completion.ts"
import { prReadyCases } from "../../tests/fixtures/pr-ready-cases.ts"
import { loopFile, registerRun } from "../lib/coordinator/loop.ts"
import { launchedAt, launchHistory } from "../lib/launch/launch-history.ts"
import { sendOrcaRun, type SendOrcaRun } from "../../tests/helpers/send-orca-fake.ts"
import { MemoryGitHub, setMemoryReserve } from "../../tests/fixtures/github-memory-model.ts"
import { withGhCaller } from "../lib/github/gh-caller.ts"
import type { MemoryFailure } from "../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../lib/github/port.ts"
import type { PrFacts } from "../lib/github/types.ts"
// GitHub 는 메모리 모델(gh)이 답한다. 테스트는 githubHas 로 PR 사실을 꾸민다. ghBin 은 포트를 거치지 않은 gh 호출을 잡는 가짜다.
// orca, gh, git 은 모두 프로세스를 띄우지 않는 run 가짜(lib/proc.ts 의 withRun)가 답한다. git 은 저장소 위치만 답한다(tests/helpers/repo-git.ts)
type Fake = ReturnType<typeof fakeRun>
let repo: string, bin: Fake, send: SendOrcaRun, gh: MemoryGitHub, ghBin: Fake, refused: string[][]

// PR 번호마다 사실(headRefName, state, mergedAt 같은 pr view 의 칸). 목록 조회는 이 사실에서 state 와 head 로 고른다
const githubHas = (prs: Record<string, PrFacts>) => {
  gh = new MemoryGitHub({ prs })
}

// 모든 GitHub 호출이 이 글로 실패한다(옛 가짜 gh 가 모든 호출에 낸 실패)
class FailingGitHub extends MemoryGitHub {
  protected override failureOf(): MemoryFailure {
    return { kind: "exit", code: 1, stderr: "Could not resolve to a PullRequest" }
  }
}

// GitHub 연결이 끊겼다. 모든 조회가 실패한다
class OfflineGitHub extends MemoryGitHub {
  protected override failureOf(): MemoryFailure {
    return { kind: "exit", code: 1, stderr: "error connecting to api.github.com" }
  }
}

// 열린 PR 목록 조회만 실패한다. 나머지 조회는 prs 의 사실로 답한다
class OpenListFails extends MemoryGitHub {
  protected override failureOf(method: string, call: { args: string[] }): MemoryFailure | undefined {
    return method === "pulls.list" && call.args.includes("open") ? { kind: "exit", code: 1, stderr: "boom" } : undefined
  }
}

// 머지된 PR 목록 조회만 실패한다
class MergedListFails extends MemoryGitHub {
  protected override failureOf(method: string, call: { args: string[] }): MemoryFailure | undefined {
    return method === "pulls.list" && call.args.includes("merged") ? { kind: "exit", code: 1, stderr: "boom" } : undefined
  }
}

const refuse = (argv: string[]): RunResult => (refused.push(argv), { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false })

const runner = (argv: string[], opts: RunOptions = {}): RunResult =>
  send.runner((args, o) => (args[0] === "orca" ? bin.run(args, o) : args[0] === "gh" ? ghBin.run(args, o) : gitRunner(args, o)))(argv, opts)

// 폴더마다의 공용 git 폴더. repoGit 이 모르는 bare 저장소와, 등록이 사라져 git 이 읽지 못하는 워크트리(null)를 꾸민다
let commonDirs: Record<string, string | null> = {}

const gitRunner = (argv: string[], opts: RunOptions = {}): RunResult => {
  const dir = argv[0] === "git" && argv.includes("rev-parse") ? argv[argv.indexOf("-C") + 1] : ""
  const common = Object.entries(commonDirs).find(([path]) => existsSync(dir) && realpathSync(dir) === realpathSync(path))?.[1]
  if (common === undefined) return repoGit(fakePs(refuse))(argv, opts)
  if (common === null) return { code: 128, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false }
  // bare 저장소에는 작업 트리가 없어 --show-toplevel 이 실패한다
  const bare = realpathSync(dir) === realpathSync(common)
  if (argv.includes("--show-toplevel"))
    return bare ? { code: 128, stdout: "", stderr: "fatal: this operation must be run in a work tree\n", timedOut: false } : { code: 0, stdout: `${realpathSync(dir)}\n`, stderr: "", timedOut: false }
  return { code: 0, stdout: `${common}\n`, stderr: "", timedOut: false }
}

const watch = async (run = runner) => {
  try {
    return await withRun(run, () =>
      withRunAsync(
        async (argv, opts) => run(argv, opts),
        () => withGitHub(gh, () => watchCompletions(repo, "R", "main")),
      ),
    )
  } finally {
    assert.deepEqual(
      ghBin.calls().map((c) => c.argv.join(" ")),
      [],
      "포트를 거치지 않은 gh 호출",
    )
    assert.deepEqual(refused, [], "가짜가 모르는 명령")
  }
}

const saved = { ...process.env }
const envelope = (messages: unknown[]) => JSON.stringify({ ok: true, result: { messages } })
const done = (id: string, dispatch = id, at = "2026-11-10T00:01:00Z") => ({ id, type: "worker_done", run_id: "R", task_id: "task", dispatch_id: dispatch, from_handle: "worker", created_at: at })
beforeEach((t) => {
  repo = tempDir("completion-watch-", t)
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.GIT_CEILING_DIRECTORIES = repo
  bin = fakeRun({ orca: [] })
  refused = []
  commonDirs = {}
  // worker 에게 되돌리는 후속 지시는 진짜 send-to-worker 함수가 보낸다. 그 Orca 호출(dispatch 에 보내기, worker-show)은 덧씌우기가 받고
  // 코디네이터 알림은 bin 이 받는다. d1 을 되돌리면 d2, d2 를 되돌리면 d3 가 새 dispatch 다
  send = sendOrcaRun()
  dispatches()
  process.env.ORCA = "orca"
  process.env.ORCH_MACHINE_DIR = join(repo, "machine")
  // 메인 가드가 이 터미널의 Run 을 찾지 않게 한다
  delete process.env.ORCA_TERMINAL_HANDLE
  ghBin = fakeRun({ gh: [] })
  process.env.GH = "gh"
  gh = new MemoryGitHub()
  mkdirSync(join(repo, ".orch", "state", "done-seen"), { recursive: true })
  writeFileSync(join(repo, "spec-common.md"), `${ownMark()}\n`)
  writeFileSync(join(repo, ".orch", "state", "done-seen", "R.json"), JSON.stringify({ ids: ["old"], last: "2026-11-10T00:00:00Z", suspects: [], events: [] }))
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

function rules(dones: unknown[], statuses: unknown[] = [], inbox: unknown[] = [], failSend = false) {
  bin.setRules("orca", [
    { args: ["check", "worker_done"], stdout: envelope(dones) },
    { args: ["check", "status,question,merge_ready"], stdout: envelope(statuses) },
    { args: ["inbox"], stdout: envelope(inbox) },
    { args: ["send"], stdout: failSend ? "" : JSON.stringify({ ok: true, result: { message: { id: "notice" } } }), code: failSend ? 1 : 0 },
  ])
}

const notices = () => bin.calls().filter((c) => c.argv.includes("send"))
const state = () => JSON.parse(readFileSync(join(repo, ".orch", "state", "done-seen", "R.json"), "utf8"))
test("의심 완료는 dispatch 별 한 번 보내고 실패 전송은 다음 틱이 다시 시도한다", async () => {
  rules([done("d1")], [], [], true)
  await assert.rejects(watch(), /NOTICE-FAIL/)
  assert.deepEqual(state().ids, ["old"])
  rules([done("d1")])
  await watch()
  rules([done("d1"), done("d2", "d1", "2026-11-10T00:02:00Z")])
  await watch()
  assert.equal(notices().length, 2)
  assert.equal(state().ids.length, 3)
})
test("PR 없는 작업과 실패 보고는 의심 알림을 보내지 않는다", async () => {
  recordLaunch(repo, { dispatch: "none", terminal: "worker", worktree: repo, run: "R", completion: "none" })
  rules([done("none"), { ...done("failed"), outcome: "failed" }])
  await watch()
  assert.equal(notices().length, 0)
})
for (const sample of prReadyCases)
  for (const cleaned of [false, true])
    test(`${sample.name}의 준비 보고 없는 완료${cleaned ? "는 정리 뒤 영구 이력" : "는 띄우기 기록"}으로 알림 여부를 정한다`, async () => {
      const launch = { dispatch: "d", terminal: "worker", worktree: repo, run: "R", ...(skipsPrReady(sample.text) || noPrInstruction(sample.text) ? { completion: "none" as const } : {}) }
      recordLaunch(repo, launch)
      recordHistory(repo, { ...launch, at: "2026-11-10T00:00:10Z", title: null, row: null, retry_of: null })
      if (cleaned) forgetLaunch(repo, "d")
      rules([done("d")])
      await watch()
      assert.equal(notices().length, sample.skip ? 0 : 1)
      assert.deepEqual(state().suspects, sample.skip ? [] : ["d"])
      assert.ok(state().ids.includes("d"))
    })
test("최초 틱은 기존 보고를 본 것으로만 기록한다", async () => {
  process.env.ORCH_DIR = join(repo, "fresh")
  rules([done("past")])
  await watch()
  assert.equal(notices().length, 0)
})
test("100행에 밀린 완료를 inbox 에서 보충하고 도달 못 하면 seen 을 진행하지 않는다", async () => {
  const batch = Array.from({ length: 100 }, (_, i) => done(`d${i}`))
  rules(batch, [], batch)
  await assert.rejects(watch(), /일부를 읽지 못했다/)
  assert.deepEqual(state().ids, ["old"])
  rules(batch, [], [done("old", "old", "2026-11-10T00:00:00Z"), ...batch])
  await watch()
  assert.equal(state().ids.length, 101)
})
test("첫 틱은 완료 보고가 없거나 100건이어도 상태 파일에 본 보고와 마지막 보고의 시각을 적는다", async () => {
  for (const count of [0, 100]) {
    process.env.ORCH_DIR = join(repo, `fresh-${count}`)
    rules(Array.from({ length: count }, (_, i) => done(`d${i}`)))
    await watch()
    const first = JSON.parse(readFileSync(join(repo, `fresh-${count}`, "state", "done-seen", "R.json"), "utf8"))
    assert.equal(first.ids.length, count)
    if (count) assert.equal(first.last, "2026-11-10T00:01:00Z")
  }
  assert.equal(notices().length, 0)
})
test("100행에 밀린 완료를 찾을 때 비었거나 다른 종류와 다른 Run 의 옛 메시지만 있는 inbox 로는 seen 을 진행하지 않는다", async () => {
  const batch = Array.from({ length: 100 }, (_, i) => done(`d${i}`))
  const old = done("old", "old", "2026-11-10T00:00:00Z")
  for (const inbox of [[], [{ ...old, type: "status" }, ...batch], [{ ...old, run_id: "other" }, ...batch]]) {
    rules(batch, [], inbox)
    await assert.rejects(watch(), /일부를 읽지 못했다/)
    assert.deepEqual(state().ids, ["old"])
  }
  // Run 칸이 runId 로 온 옛 완료 보고도 이 Run 의 것으로 센다
  rules(batch, [], [{ ...old, run_id: undefined, runId: "R" }, ...batch])
  await watch()
  assert.equal(state().ids.length, 101)
})
test("보고를 끝내면 마지막 보고의 시각을 옮기고 늦게 온 앞선 보고로 되돌리지 않는다", async () => {
  rules([done("d1")])
  await watch()
  assert.equal(state().last, "2026-11-10T00:01:00Z")
  rules([done("d1"), done("late", "late", "2026-11-10T00:00:30Z")])
  await watch()
  assert.ok(state().ids.includes("late"))
  assert.equal(state().last, "2026-11-10T00:01:00Z")
})
test("알림이 실패한 보고를 다시 봐도 worker-done 이벤트는 한 번만 적고 실패 보고에는 내지 않는다", async () => {
  const failed = { ...done("failed", "failed", "2026-11-10T00:00:30Z"), outcome: "failed" }
  rules([failed, done("d1")], [], [], true)
  await assert.rejects(watch(), /NOTICE-FAIL/)
  assert.deepEqual(state().events, ["d1"])
  rules([failed, done("d1")])
  await watch()
  assert.deepEqual(state().events, ["d1"])
})
test("status 100행 뒤의 준비 상태는 inbox 에서 읽어 ready 이벤트와 보드 PR 연결에 쓴다", async () => {
  const sha = "a".repeat(40)
  const ready = { id: "ready", type: "status", run_id: "R", task_id: "task", dispatch_id: "d", from_handle: "worker", body: `준비됨 #7, head ${sha}`, created_at: "2026-11-10T00:00:30Z" }
  rules(
    [done("d")],
    Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, type: "status" })),
    [ready],
  )
  githubHas({ 7: { headRefName: "feat/x", headRefOid: sha, title: "제목", url: "url" } })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: "chosen.json" } }))
  writeFileSync(join(repo, "chosen.json"), JSON.stringify({ items: [{ id: "item", title: "작업", branch: "feat/x" }] }))
  await watch()
  assert.equal(notices().length, 0)
  assert.equal(JSON.parse(readFileSync(join(repo, "chosen.json"), "utf8")).items[0].pr, 7)
})

for (const sample of [
  { name: "이전 작업에서 준비한 PR의 머지 알림", accepted: true },
  { name: "같은 Task의 두 번째 조회가 실패하는 머지 알림", failRepeatedTaskRead: true, accepted: true },
  { name: "다른 서비스의 몫 때문에 한 번 쉬고 다시 읽은 머지 알림", held: true, accepted: true },
  { name: "열린 PR", state: "OPEN" },
  { name: "다른 머지 커밋", commit: "c".repeat(40) },
  { name: "다른 HEAD의 준비 보고", readyHead: "b".repeat(40) },
  { name: "다른 dispatch의 준비 보고", readyDispatch: "elsewhere" },
  { name: "머지 알림과 별개인 후속 지시", spec: "머지 뒤 다른 자료를 확인한다." },
  { name: "다른 Task 가 앞에 있는 Task 목록의 머지 알림", tasks: (spec: string) => [{ id: "other" }, { id: "task", spec }], accepted: true },
  { name: "다른 브랜치의 PR", branch: "feat/y" },
  { name: "읽지 못한 Task 목록", tasks: () => null },
  { name: "읽지 못한 PR", offline: true },
  { name: "다른 Run 의 후속 dispatch", show: { runId: "other" } },
  { name: "다른 Task 의 후속 dispatch", show: { taskId: "other" } },
  { name: "다른 dispatch 의 조회 결과", show: { id: "other" } },
  { name: "다른 Run 에서 띄운 이전 작업", run: "other" },
] as {
  name: string
  accepted?: boolean
  held?: boolean
  failRepeatedTaskRead?: boolean
  state?: string
  commit?: string
  readyHead?: string
  readyDispatch?: string
  spec?: string
  tasks?: (spec: string) => unknown[] | null
  branch?: string
  offline?: boolean
  show?: object
  run?: string
}[])
  test(`${sample.name} 뒤 완료 보고의 근거를 확인한다`, async (t) => {
    t.after(() => setMemoryReserve(null))
    const head = "a".repeat(40)
    const merge = "d".repeat(40)
    recordHistory(repo, { dispatch: "original", task: "original-task", run: sample.run ?? "R", branch: "feat/x", worktree: repo, at: "2026-11-10T00:00:10Z", title: null, row: null, retry_of: null })
    const ready = {
      id: "ready",
      type: "merge_ready",
      run_id: "R",
      from_handle: "old-terminal",
      created_at: "2026-11-10T00:00:30Z",
      payload: JSON.stringify({ taskId: "original-task", dispatchId: sample.readyDispatch ?? "original" }),
      body: `준비됨 #7, head ${sample.readyHead ?? head}`,
    }
    const completed = { ...done("followup"), outcome: "succeeded" }
    const spec = sample.spec ?? `${mergeNotice(7, merge)}\n\n할 일: 이 턴에서 실행한다.`
    if (sample.failRepeatedTaskRead) mkdirSync(join(repo, ".git"))
    const show = {
      dispatch: { id: "followup", runId: "R", taskId: "task", followUpOf: "original", ...sample.show },
      ...(sample.failRepeatedTaskRead ? { worker: { worktreeId: `repo::${repo}` } } : {}),
    }
    const result = (data: unknown) => JSON.stringify({ ok: true, result: data })
    const tasks = sample.tasks ? sample.tasks(spec) : [{ id: "task", spec }]
    bin.setRules("orca", [
      { args: ["check", "worker_done"], stdout: envelope([completed]) },
      { args: ["check", "status,question,merge_ready"], stdout: envelope([]) },
      { args: ["inbox"], stdout: envelope([ready]) },
      { args: ["worker-show", "followup"], stdout: result(show) },
      tasks ? { args: ["task-list"], stdout: result({ tasks }) } : { args: ["task-list"], stdout: "", code: 1 },
      { args: ["send"], stdout: result({ message: { id: "notice" } }) },
    ])
    githubHas({ 7: { headRefName: sample.branch ?? "feat/x", headRefOid: head, state: sample.state ?? "MERGED", mergeCommit: { oid: sample.commit ?? merge } } })
    if (sample.offline) gh = new OfflineGitHub()
    if (sample.held) {
      setMemoryReserve({ until: Date.now() + 40 * 60_000 })
      await assert.rejects(
        withGhCaller("loop checkReports", () => watch()),
        /GH-RESERVED /,
      )
      assert.equal(notices().length, 0)
      setMemoryReserve(null)
    }
    let taskReads = 0
    await watch((argv, opts) => {
      if (sample.failRepeatedTaskRead && argv.includes("task-list") && ++taskReads > 1) return { code: 1, stdout: "", stderr: "일시 조회 실패", timedOut: false }
      return runner(argv, opts)
    })
    if (sample.failRepeatedTaskRead) assert.equal(taskReads, 1)
    assert.deepEqual(state().suspects, sample.accepted ? [] : ["followup"])
    assert.equal(notices().length, sample.accepted ? 0 : 1)
    assert.ok(state().ids.includes("followup"))
  })
for (const [name, changes, accepted] of [
  ["원본이 PR 없는 조사면", {}, true],
  ["원본 경로에 공백이 있으면", { file: "작업 지시서.md" }, true],
  ["옛 형식의 원본 경로에 공백이 있으면", { file: "작업 지시서.md", legacy: true }, true],
  ["새 원본 경로에 유니코드 줄 구분자가 있으면", { file: "작업\u2028지시서.md" }, true],
  ["옛 원본 경로에 유니코드 줄 구분자가 있으면", { file: "작업\u2028지시서.md", legacy: true }, true],
  ["Task가 목록의 둘째 페이지에 있으면", { paged: true }, true],
  ["첫 페이지에서 Task를 찾았으면", { laterFails: true }, true],
  ["Task를 찾기 전에 조회가 실패하면", { paged: true, laterFails: true }, true],
  ["산출물 이름에 원본 경로 안내 문구가 있어도", { artifactLabel: true }, true],
  ["옛 원본 경로 뒤의 산출물 이름에 같은 문구가 있어도", { artifactLabel: true, legacy: true }, true],
  ["원본 파일명에 원본 경로 안내 문구가 있어도", { file: "작업 원본 지시서 경로(정리용): 개편.md" }, true],
  ["원본이 PR 필수 작업이면", { instruction: "허락: PR 생성." }, false],
  ["여러 줄 메모를 붙였으면", { note: " 첫 줄 메모\n둘째 줄 메모." }, true],
  ["메모에 예전 원본 경로를 인용해도 새 작업이 PR 필수면", { quoted: true, instruction: "허락: PR 생성." }, false],
  ["PR 없는 독립 검증에 별도 결과 보고가 없으면", { instruction: "worker 역할: 검증\n허락: PR 은 열지 않는다." }, false],
  ["리뷰 결과를 따로 보고하지 않았으면", { instruction: "리뷰 PR: #9\n허락: PR 은 열지 않는다." }, false],
  ["리뷰 진행 보고 뒤에 결과를 보냈으면", { instruction: "리뷰 PR: #9\n허락: PR 은 열지 않는다.", verdict: true }, true],
  ["원본이 없어졌으면", { missing: true }, false],
  ["원본 경로가 없으면", { unlinked: true }, false],
  ["완료 보고가 다른 작업을 가리키면", { dispatch: { taskId: "other-task" } }, false],
  ["앞 배정이 다른 Run에 속하면", { originalRun: "other-run" }, false],
  ["다른 워크트리에서 시작했으면", { worktree: "other-worktree" }, false],
] as const) {
  test(`시작 기록이 없는 후속 작업에서 ${name} 완료 보고를 판정한다`, async () => {
    const sample: {
      instruction?: string
      missing?: boolean
      unlinked?: boolean
      dispatch?: object
      originalRun?: string
      worktree?: string
      file?: string
      legacy?: boolean
      paged?: boolean
      laterFails?: boolean
      artifactLabel?: boolean
      note?: string
      quoted?: boolean
      verdict?: boolean
    } = changes
    const source = join(repo, sample.file ?? "spec-original.md")
    const copy = join(repo, "worker-specs", sample.file ?? "spec-copy.md")
    mkdirSync(join(repo, ".git"))
    if (!sample.missing) writeFileSync(source, `# 후속 작업\n${sample.instruction ?? "허락: PR 은 열지 않는다."}\n`)
    recordHistory(repo, {
      dispatch: "original",
      task: "original-task",
      run: sample.originalRun ?? "R",
      branch: "feat/previous",
      worktree: repo,
      at: "2026-11-10T00:00:10Z",
      title: null,
      row: null,
      retry_of: null,
    })
    const show = {
      dispatch: { id: "followup", runId: "R", taskId: "task", followUpOf: "original", ...sample.dispatch },
      worker: { worktreeId: `repo::${sample.worktree ? join(repo, sample.worktree) : repo}` },
    }
    const common = ` 공통 지시서는 ${repo}/spec-common.md 이다. 먼저 읽는다. 원본 지시서 경로(정리용): `
    const older = join(repo, "이전.md")
    if (sample.quoted) writeFileSync(older, "# 이전 작업\n허락: PR 은 열지 않는다.\n")
    const note = sample.quoted ? `${common}${older} 예전 지시를 인용했다.` : (sample.note ?? "")
    const artifact = sample.artifactLabel ? " 데이터를 `data/작업 원본 지시서 경로(정리용): 개편/`에 둔다." : ""
    const guide = sample.legacy && !artifact ? "" : ` ${WORKER_ARTIFACT_GUIDE}${artifact}`
    const original = sample.unlinked ? "" : `${common}${sample.legacy ? source : JSON.stringify(source)}${guide}`
    const spec = `지시서 ${copy} 를 끝까지 읽고 수행한다. 로컬 검증을 허락했다. 못 읽으면 escalation 으로 알린다.${note}${original}`
    const result = (data: unknown) => JSON.stringify({ ok: true, result: data })
    const completed = { ...done("followup"), subject: "완료: 조사 결과를 전달했다", outcome: "succeeded" }
    const reviewStatuses = [
      { ...completed, id: "progress", type: "status", subject: "검토 중", created_at: "2026-11-10T00:00:20Z" },
      { ...completed, id: "verdict", type: "status", subject: "완료: 리뷰 결과를 전달했다", created_at: "2026-11-10T00:00:30Z" },
    ]
    const taskRow = { id: "task", run_id: "R", spec }
    const taskRules = (fail: boolean) => [
      { args: ["check", "worker_done"], stdout: envelope([completed]) },
      { args: ["check", "status,question,merge_ready"], stdout: envelope(sample.verdict ? reviewStatuses : []) },
      { args: ["inbox"], stdout: envelope([]) },
      { args: ["worker-show", "followup"], stdout: result(show) },
      { args: ["task-list", "--cursor", "next"], stdout: fail ? "" : result({ tasks: [taskRow] }), code: fail ? 1 : 0 },
      {
        args: ["task-list"],
        stdout: result({ tasks: sample.paged ? [] : [taskRow], ...(sample.paged || sample.laterFails ? { page: { nextCursor: "next" } } : {}) }),
      },
      { args: ["send"], stdout: result({ message: { id: "notice" } }) },
    ]
    bin.setRules("orca", taskRules(sample.laterFails === true))
    if (sample.paged && sample.laterFails) {
      await assert.rejects(watch(), /task-list/)
      assert.equal(notices().length, 0)
      assert.ok(!state().ids.includes("followup"))
      bin.setRules("orca", taskRules(false))
    }
    await watch()
    if (sample.laterFails && !sample.paged) assert.equal(bin.calls().filter(({ argv }) => argv.includes("--cursor")).length, 0)
    assert.deepEqual(state().suspects, accepted ? [] : ["followup"])
    assert.equal(notices().length, accepted ? 0 : 1)
    assert.ok(state().ids.includes("followup"))
  })
}

test("띄우기 기록이 지워져도 영구 이력의 리뷰 지시서와 첫 판정 status 로 리뷰 worker 완료를 의심하지 않는다", async () => {
  const spec = join(repo, "spec-review.md")
  writeFileSync(spec, "# 리뷰\n\n리뷰 PR: #9\n")
  recordHistory(repo, { dispatch: "rv", terminal: "worker", worktree: repo, run: "R", spec, at: "2026-11-10T00:00:10Z", title: null, row: null, retry_of: null })
  const verdict = {
    id: "v",
    type: "status",
    run_id: "R",
    task_id: "task",
    dispatch_id: "rv",
    from_handle: "worker",
    subject: "리뷰 결과",
    body: "판정: 머지 가능, 차단 0건, 권장 3건",
    created_at: "2026-11-10T00:00:30Z",
  }
  const other = { ...verdict, id: "v2", dispatch_id: "unknown" }
  rules([done("rv"), done("unknown")], [verdict, other])
  await watch()
  assert.equal(notices().length, 0)
  assert.deepEqual(state().suspects, [])
})
test("판정 줄이 없는 리뷰 worker 의 완료는 앞선 완료 status 로 인정하고 첫 줄 완료 보고만으로는 인정하지 않는다", async () => {
  const spec = join(repo, "spec-review.md")
  writeFileSync(spec, "# 리뷰\n\n리뷰 PR: #9\n허락: PR 은 열지 않는다.\n")
  for (const dispatch of ["verified", "claimed"])
    recordHistory(repo, { dispatch, terminal: "worker", worktree: repo, run: "R", spec, at: "2026-11-10T00:00:10Z", title: null, row: null, retry_of: null })
  const verdict = { id: "v", type: "status", run_id: "R", task_id: "task", dispatch_id: "verified", from_handle: "worker", subject: "완료: 인수 기준을 확인했다", created_at: "2026-11-10T00:00:30Z" }
  rules([done("verified"), { ...done("claimed"), subject: "완료: 리뷰했다" }], [verdict])
  await watch()
  assert.deepEqual(state().suspects, ["claimed"])
  assert.equal(notices().length, 1)
})
test("지시서 경로가 없는 dispatch 의 첫 줄 완료 보고는 인정하지 않고 지시서를 읽지 못했다고 적지 않는다", async () => {
  recordLaunch(repo, { dispatch: "no-spec", terminal: "worker", worktree: repo, run: "R" })
  rules([{ ...done("no-spec"), subject: "완료: 끝냈다" }])
  await watch()
  assert.deepEqual(state().suspects, ["no-spec"])
  assert.doesNotMatch(notices()[0].argv.join(" "), /지시서를 읽지 못했다/)
})
test("지시서가 PR 없는 일로 정한 완료 보고는 첫 줄이 완료일 때 DONE-SUSPECT 에서 뺀다", async () => {
  const instructions = [
    "허락: PR 은 열지 않는다.\n## 완료 기준\n- 설계 결과를 전달한다.",
    "허락: 내보내기 결과를 다른 저장소에 만들고 이 저장소에서는 PR 은 열지 않는다.\n## 완료 기준\n- 결과를 확인한다.",
  ]
  const reports = instructions.map((text, i) => {
    const dispatch = `no-pr-${i}`
    const spec = join(repo, `${dispatch}.md`)
    writeFileSync(spec, text)
    const launch = { dispatch, terminal: "worker", worktree: repo, run: "R", spec }
    recordLaunch(repo, launch)
    recordHistory(repo, { ...launch, at: `2026-11-10T00:00:1${i}Z`, title: null, row: null, retry_of: null })
    return { ...done(dispatch, dispatch), subject: "완료: 결과를 전달했다" }
  })
  rules(reports)
  await watch()
  assert.equal(notices().length, 0)
  assert.deepEqual(state().suspects, [])
})
test("다른 저장소에 띄운 dispatch 는 완료 기준에 PR 이 없어도 첫 줄 완료 보고를 인정한다", async () => {
  const otherRepo = join(repo, "other-repo")
  mkdirSync(otherRepo)
  mkdirSync(join(repo, ".git"))
  mkdirSync(join(otherRepo, ".git"))
  const spec = join(repo, "export.md")
  writeFileSync(spec, "## 완료 기준\n- 내보낸 결과를 확인한다.")
  const launch = { dispatch: "export", terminal: "worker", worktree: otherRepo, run: "R", spec }
  recordLaunch(repo, launch)
  recordHistory(repo, { ...launch, at: "2026-11-10T00:00:10Z", title: null, row: null, retry_of: null })
  rules([{ ...done("export"), subject: "완료: 결과를 내보냈다" }])
  await watch()
  assert.equal(notices().length, 0)
  assert.deepEqual(state().suspects, [])
})
test("다른 저장소에 띄운 dispatch 의 근거 없는 완료는 worker 에게 되돌리지 않고 알린다", async () => {
  const sent = bounceSetup({ open: false })
  const otherRepo = join(repo, "other-repo")
  for (const dir of [repo, otherRepo]) mkdirSync(join(dir, ".git"), { recursive: true })
  recordLaunch(repo, { dispatch: "d1", terminal: "worker", worktree: otherRepo, run: "R", spec: join(repo, "spec-x.md"), branch: "feat/x" })
  bounceRules([{ ...done("d1"), subject: "결과를 내보냈다" }])
  await watch()
  assert.deepEqual(kinds(), ["DONE-SUSPECT"])
  assert.deepEqual(sent(), [])
})
test("이 저장소의 워크트리나 git 저장소가 아닌 폴더에 띄운 dispatch 는 첫 줄 완료 보고만으로 인정하지 않는다", async (t) => {
  mkdirSync(join(repo, ".git"))
  const linked = join(tempDir("completion-watch-linked-", t), "wt")
  linkedWorktree(repo, linked)
  const spec = join(repo, "export.md")
  writeFileSync(spec, "## 완료 기준\n- 결과를 확인한다.")
  recordLaunch(repo, { dispatch: "linked", terminal: "worker", worktree: linked, run: "R", spec })
  recordLaunch(repo, { dispatch: "plain", terminal: "worker", worktree: tempDir("completion-watch-plain-", t), run: "R", spec })
  rules([
    { ...done("linked"), subject: "완료: 끝냈다" },
    { ...done("plain"), subject: "완료: 끝냈다" },
  ])
  await watch()
  assert.deepEqual(state().suspects, ["linked", "plain"])
})
test("지시서를 읽지 못한 완료는 의심으로 남기고 원인을 알린다", async () => {
  const launch = { dispatch: "missing-spec", terminal: "worker", worktree: repo, run: "R", spec: join(repo, "missing.md") }
  recordLaunch(repo, launch)
  recordHistory(repo, { ...launch, at: "2026-11-10T00:00:10Z", title: null, row: null, retry_of: null })
  rules([done("missing-spec")])
  await watch()
  assert.equal(notices().length, 1)
  assert.match(notices()[0].argv.join(" "), /지시서를 읽지 못했다/)
  assert.deepEqual(state().suspects, ["missing-spec"])
})
test("같은 dispatch 의 의심 알림은 틱과 다시 시작을 지나도 상태 파일의 suspects 로 한 번만 보낸다", async () => {
  rules([done("d1")])
  await watch()
  for (let tick = 0; tick < 3; tick++) {
    rules([done("d1"), done(`again${tick}`, "d1", `2026-11-10T00:0${2 + tick}:00Z`)])
    await watch()
  }
  assert.equal(notices().length, 1)
  assert.deepEqual(state().suspects, ["d1"])
})
test("이 저장소가 띄우지 않은 dispatch 의 PR 조회가 실패하면 건너뛰고, 띄운 dispatch 의 실패는 다시 시도한다", async () => {
  const sha = "b".repeat(40)
  const ready = (dispatch: string) => ({
    id: `r-${dispatch}`,
    type: "status",
    run_id: "R",
    task_id: "task",
    dispatch_id: dispatch,
    from_handle: "worker",
    body: `준비됨 #414, head ${sha}`,
    created_at: "2026-11-10T00:00:30Z",
  })
  gh = new FailingGitHub()
  rules([done("foreign")], [ready("foreign")])
  await watch()
  assert.ok(state().ids.includes("foreign"))
  recordLaunch(repo, { dispatch: "mine", terminal: "worker", worktree: repo, run: "R" })
  rules([done("mine", "mine", "2026-11-10T00:02:00Z")], [ready("mine")])
  await assert.rejects(watch(), /Could not resolve|gh/)
  assert.ok(!state().ids.includes("mine"))
  assert.deepEqual(
    gh.calls.map((c) => [c.method, c.args[0]]),
    [
      ["pulls.viewJson", "414"],
      ["pulls.viewJson", "414"],
    ],
  )
})

test("PR 조회가 실패하는 완료 보고가 뒤 보고를 막지 않고, 실패한 보고는 다음 틱에 다시 본다", async () => {
  const ready = {
    id: "r",
    type: "status",
    run_id: "R",
    task_id: "task-s",
    dispatch_id: "stuck",
    from_handle: "worker",
    body: `준비됨 #414, head ${"b".repeat(40)}`,
    created_at: "2026-11-10T00:00:30Z",
  }
  gh = new FailingGitHub()
  recordLaunch(repo, { dispatch: "stuck", terminal: "worker", worktree: repo, run: "R" })
  rules([{ ...done("stuck"), task_id: "task-s" }, done("later", "d1", "2026-11-10T00:02:00Z")], [ready])
  for (let tick = 0; tick < 2; tick++) await assert.rejects(watch(), /Could not resolve/)
  assert.equal(notices().length, 1)
  assert.match(notices()[0].argv.join(" "), /DONE-SUSPECT/)
  assert.deepEqual(state().ids, ["old", "later"])
  // 100행 밖으로 밀린 실패 보고를 찾는 기준(last)은 실패한 보고를 지나가지 않는다
  assert.equal(state().last, "2026-11-10T00:00:00Z")
  assert.equal(gh.calls.length, 2)
})

test("GitHub 연결이 끊긴 틱은 뒤 보고를 끝낸 것으로 적지 않고 다음 틱이 다시 본다", async () => {
  const ready = (id: string, pr: number) => ({
    id: `r-${id}`,
    type: "status",
    run_id: "R",
    task_id: `task-${id}`,
    dispatch_id: id,
    from_handle: "worker",
    body: `준비됨 #${pr}, head ${"b".repeat(40)}`,
    created_at: "2026-11-10T00:00:30Z",
  })
  recordLaunch(repo, { dispatch: "stuck", terminal: "worker", worktree: repo, run: "R" })
  // later 는 이 저장소의 띄운 기록이 없다. 조회 실패를 남의 저장소 PR 로 보면 영영 건너뛴다
  rules(
    [
      { ...done("stuck"), task_id: "task-stuck" },
      { ...done("later", "later", "2026-11-10T00:02:00Z"), task_id: "task-later" },
    ],
    [ready("stuck", 414), ready("later", 415)],
  )
  gh = new OfflineGitHub()
  await assert.rejects(watch(), /error connecting/)
  assert.deepEqual(state().ids, ["old"])
  assert.deepEqual(notices(), [])
  githubHas(Object.fromEntries([414, 415].map((n) => [n, { headRefName: `feat/${n}`, headRefOid: "b".repeat(40), title: "t", url: "url", state: "MERGED" }])))
  await watch()
  assert.deepEqual(state().ids, ["old", "stuck", "later"])
})

for (const urlOnly of [false, true])
  test(`준비 보고의 PR 제목 번호를 연결하며 주소만 있는 칸은 지킨다: ${urlOnly}`, async () => {
    const sha = "a".repeat(40)
    rules(
      [done("d")],
      [{ id: "ready", type: "merge_ready", run_id: "R", task_id: "task", dispatch_id: "d", from_handle: "worker", body: `준비됨 #7, head ${sha}`, created_at: "2026-11-10T00:00:30Z" }],
    )
    githubHas({ 7: { headRefName: "feat/x", headRefOid: sha, title: "[P/458] 제목", url: "url" } })
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: "chosen.json", task_pattern: String.raw`\[([^\]]+)\]` } }))
    writeFileSync(join(repo, "chosen.json"), JSON.stringify({ items: [{ id: "item", status: "wait", branch: "feat/x", ...(urlOnly ? { task: "https://x/1" } : {}) }] }))
    await watch()
    const row = JSON.parse(readFileSync(join(repo, "chosen.json"), "utf8")).items[0]
    assert.equal(row.pr, 7)
    assert.equal(row["task-ref"], urlOnly ? undefined : "P/458")
  })

// 머지 전 완료 보고: PR 이 열린 채 온 worker_done 은 알리기 전에 같은 워크트리의 worker 에게 되돌린다
// 덧씌우기가 받는 dispatch. d1 의 상태와 보내기 실패를 정한다. 보내기가 거절되면 send-to-worker 가 launch-worker 로 다시 띄우므로 그 길은 실패하는 가짜로 막는다
function dispatches(status = "completed", sendFail = false): void {
  const ended = (next: string) => ({ status: "completed", run: "R", worktree: repo, handle: "worker", receipt: { delivery: "follow_up", dispatchId: next, taskId: `task${next.slice(1)}` } })
  send.set({ dispatches: { d1: { ...ended("d2"), status, sendFail }, d2: ended("d3"), d3: { status: "dispatched", run: "R", worktree: repo, handle: "worker3" } } })
  writeFileSync(join(repo, "launch.ts"), "process.exitCode = 1\n")
  process.env.LAUNCH_WORKER = join(repo, "launch.ts")
}

function bounceSetup(options: { open?: boolean; dispatch?: string; humanMerge?: boolean; requireReady?: boolean; sendFail?: boolean } = {}) {
  const dispatch = options.dispatch ?? "d1"
  const spec = join(repo, "spec-x.md")
  const permission = options.humanMerge ? " 머지는 사람이 한다." : ""
  const completion = options.requireReady ? "\n## 완료 기준\n- 준비됨 을 보낸다.\n" : ""
  const text = `# 작업\n\n브랜치: \`feat/x\`\n허락: PR 생성까지 허락했다.${permission}\nworker 선택: \`claude\` \`claude-sonnet-5-5\` effort \`high\`. 행: impl-planned. 이유: 이어 간다.\n${completion}`
  writeFileSync(spec, text)
  const launch = { dispatch, terminal: "worker", worktree: repo, run: "R", spec, branch: "feat/x", task: "task", ...(skipsPrReady(text) ? { completion: "none" as const } : {}) }
  recordLaunch(repo, launch)
  recordHistory(repo, { ...launch, at: "2026-11-10T00:00:10Z", title: null, row: null, retry_of: null })
  githubHas(options.open === false ? {} : { 7: { state: "OPEN", title: "제목", url: "https://x/7", headRefName: "feat/x" } })
  if (options.sendFail) dispatches("completed", true)
  return () => send.sent()
}

function bounceRules(dones: unknown[], statuses: unknown[] = [], status = "completed") {
  if (status !== "completed") dispatches(status)
  bin.setRules("orca", [
    { args: ["check", "worker_done"], stdout: envelope(dones) },
    { args: ["check", "status,question,merge_ready"], stdout: envelope(statuses) },
    { args: ["inbox"], stdout: envelope([]) },
    { args: ["worker-show"], stdout: JSON.stringify({ ok: true, result: { dispatch: { id: "d1", status } } }) },
    { args: ["send"], stdout: JSON.stringify({ ok: true, result: { message: { id: "notice" } } }) },
  ])
}

const kinds = () => notices().map((c) => c.argv[c.argv.indexOf("--subject") + 1].split(" ")[0])

test("사람이 머지할 열린 PR 의 완료 보고는 알림도 후속 작업도 만들지 않는다", async () => {
  const sent = bounceSetup({ humanMerge: true })
  bounceRules([done("d1")])
  await watch()
  assert.deepEqual(kinds(), [])
  assert.deepEqual(sent(), [])
  assert.deepEqual(state().suspects, [])
  assert.ok(state().ids.includes("d1"))
})

for (const reported of [true, false])
  test(`사람이 머지할 열린 PR 에 준비 보고가 필요하면 보고 여부를 확인한다 (${reported})`, async () => {
    const sent = bounceSetup({ humanMerge: true, requireReady: true })
    const sha = "c".repeat(40)
    githubHas({ 7: { headRefName: "feat/x", headRefOid: sha, title: "제목", url: "u", state: "OPEN" } })
    const ready = { id: "r1", type: "status", run_id: "R", task_id: "task", dispatch_id: "d1", from_handle: "worker", body: `준비됨 #7, head ${sha}`, created_at: "2026-11-10T00:00:30Z" }
    bounceRules([done("d1")], reported ? [ready] : [])
    await watch()
    assert.deepEqual(kinds(), reported ? [] : ["DONE-SUSPECT"])
    assert.deepEqual(sent(), [])
    assert.ok(state().ids.includes("d1"))
  })

test("PR 이 열린 채 온 근거 없는 완료는 worker 에게 되돌리고 DONE-SUSPECT 대신 DONE-RETURNED 를 알린다", async () => {
  const sent = bounceSetup()
  bounceRules([done("d1")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-RETURNED"])
  const [message] = sent()
  assert.deepEqual([message.to, message.run], ["dispatch:d1", "R"])
  assert.ok(message.body.includes(join(repo, "spec-x.md")), message.body)
  assert.match(message.body, /PR #7 이 아직 열려 있다.*머지될 때까지 이 worker 가 맡는다/)
  assert.deepEqual(state().returned, ["d1", "pr:7"])
  assert.deepEqual(state().suspects, [])
  assert.match(notices()[0].argv.join(" "), /새 dispatch d2/)
})
test("다른 서비스의 몫 때문에 PR 조회를 쉬면, 띄운 기록이 없는 완료 보고도 처리한 것으로 적지 않고 다음 틱에 다시 본다", async (t) => {
  t.after(() => setMemoryReserve(null))
  const sent = bounceSetup()
  forgetLaunch(repo, "d1")
  const sha = "c".repeat(40)
  const ready = { id: "r1", type: "status", run_id: "R", task_id: "task", dispatch_id: "d1", from_handle: "worker", body: `준비됨 #7, head ${sha}`, created_at: "2026-11-10T00:00:30Z" }
  githubHas({ 7: { headRefName: "feat/x", headRefOid: sha, title: "제목", url: "u", state: "MERGED" } })
  bounceRules([done("d1")], [ready])
  setMemoryReserve({ until: Date.now() + 40 * 60_000 })
  await assert.rejects(
    withGhCaller("loop checkReports", () => watch()),
    /GH-RESERVED /,
  )
  assert.ok(!(existsSync(join(repo, ".orch", "state", "done-seen.json")) && state().ids.includes("d1")))
  assert.deepEqual(sent(), [])
  setMemoryReserve(null)
  await withGhCaller("loop checkReports", () => watch())
  assert.ok(state().ids.includes("d1"))
})
test("다른 서비스의 몫 때문에 열린 PR 조회를 쉬면 근거 없는 완료를 되돌리지도 알리지도 않고, 다시 읽은 틱에 되돌린다", async (t) => {
  t.after(() => setMemoryReserve(null))
  const sent = bounceSetup({ open: false })
  bounceRules([done("d1")])
  setMemoryReserve({ until: Date.now() + 40 * 60_000 })
  await assert.rejects(
    withGhCaller("loop checkReports", () => watch()),
    /GH-RESERVED /,
  )
  assert.deepEqual([kinds(), sent()], [[], []])
  setMemoryReserve(null)
  await withGhCaller("loop checkReports", () => watch())
  assert.deepEqual(kinds(), ["DONE-RETURNED"])
  assert.equal(sent().length, 1)
})
test("같은 PR 은 한 번만 되돌리고 이어 맡은 worker 가 또 일찍 끝내면 DONE-SUSPECT 로 알린다", async () => {
  const sent = bounceSetup()
  bounceRules([done("d1")])
  await watch()
  bounceSetup({ dispatch: "d2" })
  bounceRules([done("d1"), { ...done("m2", "d2", "2026-11-10T00:03:00Z") }])
  await watch()
  assert.deepEqual(kinds(), ["DONE-RETURNED", "DONE-SUSPECT"])
  assert.match(notices()[1].argv.join(" "), /이미 한 번 되돌렸다/)
  assert.equal(sent().length, 1, "두 번째 완료는 보내지 않는다")
})
// 2026-12-04 fos-assistant purchase-pr5, verify-tools-pr2-3: PR 을 열기 전에 worker_done 을 보내 dispatch 가 닫혔다
test("PR 을 열기 전에 온 근거 없는 완료는 같은 워크트리의 worker 에게 되돌리고 DONE-RETURNED 를 알린다", async () => {
  const sent = bounceSetup({ open: false })
  bounceRules([done("d1")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-RETURNED"])
  const [message] = sent()
  assert.equal(message.to, "dispatch:d1")
  assert.ok(message.body.includes(join(repo, "spec-x.md")), message.body)
  assert.match(message.body, /worker_done 은 취소한다.*아직 PR 이 없어/)
  assert.deepEqual(
    launchHistory(repo)
      .filter((row) => row.retry_of === "d1")
      .map((row) => row.origin),
    ["returned"],
  )
  assert.deepEqual(state().returned, ["d1", "branch:feat/x"])
  assert.deepEqual(state().suspects, [])
  assert.match(notices()[0].argv.join(" "), /feat\/x 의 PR 을 열기 전에 완료 보고가 와.*새 dispatch d2/)
  assert.ok(!existsSync(join(repo, ".orch", "state", "continue-stops.json")), "멈춘 worker 이어 보내기 횟수는 세지 않는다")
})
for (const open of [true, false])
  test(`일시 중지한 worker 가 일찍 끝내면 되돌려 움직이지 않고 이유와 함께 한 번 알린다 (열린 PR: ${open})`, async () => {
    const sent = bounceSetup({ open })
    writePause({ dispatch: "d1", run: "R", repo, reason: "취약점 대응에만 집중", at: "2026-11-10T00:00:20Z" })
    bounceRules([done("d1")])
    await watch()
    assert.deepEqual(kinds(), ["DONE-SUSPECT"])
    assert.deepEqual(sent(), [], "멈춘 worker 에게 이어 하라고 보냈다")
    assert.match(notices()[0].argv.join(" "), /일시 중지: 취약점 대응에만 집중.*orch worker continue --dispatch d1/)
    await watch()
    assert.deepEqual(kinds(), ["DONE-SUSPECT"], "같은 dispatch 는 다시 알리지 않는다")
  })
for (const ready of [true, false])
  test(`일시 중지한 worker 의 PR 이 이미 머지됐으면 완료 보고를 알리지 않는다 (준비 보고: ${ready})`, async () => {
    const sha = "c".repeat(40)
    bounceSetup()
    githubHas({ 7: { headRefName: "feat/x", headRefOid: sha, title: "제목", url: "u", state: "MERGED", mergedAt: "2026-11-10T00:00:50Z" } })
    writePause({ dispatch: "d1", run: "R", repo, reason: "취약점 대응에만 집중", at: "2026-11-10T00:00:20Z" })
    bounceRules(
      [done("d1")],
      ready ? [{ id: "r1", type: "status", run_id: "R", task_id: "task", dispatch_id: "d1", from_handle: "worker", body: `준비됨 #7, head ${sha}`, created_at: "2026-11-10T00:00:30Z" }] : [],
    )
    await watch()
    assert.deepEqual(kinds(), [])
    assert.ok(state().ids.includes("d1"))
  })
test("한 번 되돌린 dispatch 의 완료 보고가 PR 을 연 뒤 또 와도 다시 되돌리지 않는다", async () => {
  const sent = bounceSetup({ open: false })
  bounceRules([done("d1")])
  await watch()
  githubHas({ 7: { state: "OPEN", title: "제목", url: "https://x/7", headRefName: "feat/x" } })
  bounceRules([done("d1"), done("m2", "d1", "2026-11-10T00:02:00Z")])
  await watch()
  assert.equal(sent().length, 1)
  assert.deepEqual(kinds(), ["DONE-RETURNED"])
  assert.ok(state().ids.includes("m2"))
})
test("준비 보고의 PR 이 아닌 PR 이 그 브랜치에 열려 있으면 그 PR 로 worker 에게 되돌리지 않는다", async () => {
  const sha = "c".repeat(40)
  const sent = bounceSetup()
  githubHas({ 7: { headRefName: "feat/y", headRefOid: sha, title: "제목", url: "u", state: "OPEN" }, 8: { headRefName: "feat/x", title: "다른 PR", url: "u", state: "OPEN" } })
  bounceRules([done("d1")], [{ id: "r1", type: "status", run_id: "R", task_id: "task", dispatch_id: "d1", from_handle: "worker", body: `준비됨 #7, head ${sha}`, created_at: "2026-11-10T00:00:30Z" }])
  await watch()
  assert.deepEqual(sent(), [])
})

// 항목의 브랜치만 적은 보드와 그 항목의 인계 준비 표시를 둔다
function preparing(): void {
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: "chosen.json" } }))
  writeFileSync(join(repo, "chosen.json"), JSON.stringify({ items: [{ id: "feat-x", title: "넘길 기능", status: "wait", branch: "feat/x" }] }))
  const peer = { id: "env-b", environment: "mac-b", coordinator: "term_b" }
  writeRecord(repo, {
    version: 1,
    id: "ho-20261207000000-abcd",
    role: "send",
    state: "preparing",
    issue: "",
    item: "feat-x",
    peer,
    branch: "feat/x",
    commit: "",
    summary: "",
    messages: [],
    updatedAt: "",
  })
}

for (const branchFrom of ["띄우기 기록", "준비 보고의 PR"])
  test(`인계 준비 중인 기능을 ${branchFrom} 브랜치로만 찾아도 되돌리지 않고, 알림이 실패하면 다음 틱이 다시 알린다`, async () => {
    const sha = "c".repeat(40)
    const sent = bounceSetup()
    githubHas({ 7: { headRefName: "feat/x", headRefOid: sha, title: "제목", url: "u", state: "OPEN" } })
    if (branchFrom !== "띄우기 기록") recordLaunch(repo, { dispatch: "d1", terminal: "worker", worktree: repo, run: "R", spec: join(repo, "spec-x.md") })
    preparing()
    const statuses =
      branchFrom === "띄우기 기록"
        ? []
        : [{ id: "r1", type: "status", run_id: "R", task_id: "task", dispatch_id: "d1", from_handle: "worker", body: `준비됨 #7, head ${sha}`, created_at: "2026-11-10T00:00:30Z" }]
    rules([done("d1")], statuses, [], true)
    await assert.rejects(watch(), /NOTICE-FAIL DONE-HANDOFF/)
    assert.deepEqual([state().suspects, state().ids], [[], ["old"]])
    bounceRules([done("d1")], statuses)
    await watch()
    assert.deepEqual(kinds(), ["DONE-HANDOFF", "DONE-HANDOFF"], "실패한 시도 하나와 성공 하나")
    assert.deepEqual(sent(), [])
    assert.deepEqual(state().suspects, ["d1"])
  })
test("되돌린 dispatch 의 보고가 인계 준비를 표시한 뒤 또 와도 인계 알림을 보내지 않는다", async () => {
  bounceSetup()
  bounceRules([done("d1")])
  await watch()
  preparing()
  bounceRules([done("d1"), done("m2", "d1", "2026-11-10T00:02:00Z")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-RETURNED"])
  assert.ok(state().ids.includes("m2"))
})
test("인계 준비 표시가 있는 기능의 완료 보고는 worker 에게 되돌리지 않고 한 번만 알린다", async () => {
  const sent = bounceSetup({ open: false })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: "chosen.json" } }))
  writeFileSync(
    join(repo, "chosen.json"),
    JSON.stringify({ items: [{ id: "feat-x", title: "넘길 기능", status: "wait", branch: "feat/x", workers: [{ role: "impl", dispatch: "d1", worktree: repo, branch: "feat/x", status: "done" }] }] }),
  )
  writeRecord(repo, {
    version: 1,
    id: "ho-20261207000000-abcd",
    role: "send",
    state: "preparing",
    issue: "",
    item: "feat-x",
    peer: { id: "env-b", environment: "mac-b", coordinator: "term_b" },
    branch: "feat/x",
    commit: "",
    summary: "",
    messages: [],
    updatedAt: "",
  })
  bounceRules([done("d1")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-HANDOFF"])
  assert.deepEqual(sent(), [], "같은 워크트리에 worker 를 다시 띄우지 않는다")
  assert.match(notices()[0].argv.join(" "), /d1 feat-x 은 인계 준비 중이라\(ho-20261207000000-abcd\) 되돌리지 않았다/)
  assert.deepEqual(state().returned ?? [], [])
  bounceRules([done("d1"), done("again", "d1", "2026-11-10T00:02:00Z")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-HANDOFF"], "같은 dispatch 는 다시 알리지 않는다")
  assert.deepEqual(sent(), [])
})
test("끝난 인계 기록만 있는 기능의 완료 보고는 지금처럼 되돌린다", async () => {
  const sent = bounceSetup({ open: false })
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: "chosen.json" } }))
  writeFileSync(join(repo, "chosen.json"), JSON.stringify({ items: [{ id: "feat-x", title: "기능", status: "wait", branch: "feat/x" }] }))
  writeRecord(repo, {
    version: 1,
    id: "ho-20261207000000-abcd",
    role: "send",
    state: "done",
    issue: "",
    item: "feat-x",
    peer: { id: "env-b", environment: "mac-b", coordinator: "term_b" },
    branch: "feat/x",
    commit: "",
    summary: "",
    messages: [],
    updatedAt: "",
  })
  bounceRules([done("d1")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-RETURNED"])
  assert.equal(sent().length, 1)
})
test("PR 없이 한 번 되돌린 브랜치의 worker 가 또 PR 없이 끝내면 이유와 수동 명령을 DONE-SUSPECT 로 알린다", async () => {
  const sent = bounceSetup({ open: false })
  bounceRules([done("d1")])
  await watch()
  bounceSetup({ open: false, dispatch: "d2" })
  bounceRules([done("d1"), done("m2", "d2", "2026-11-10T00:03:00Z")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-RETURNED", "DONE-SUSPECT"])
  assert.match(notices()[1].argv.join(" "), /이미 한 번 되돌렸다.*orch worker continue --dispatch d2/)
  assert.equal(sent().length, 1, "두 번째 완료는 보내지 않는다")
  assert.deepEqual(state().suspects, ["d2"])
})
test("PR 없이 되돌린 worker 가 PR 을 연 뒤 또 일찍 끝내면 그 PR 단계로 한 번 더 되돌린다", async () => {
  const sent = bounceSetup({ open: false })
  bounceRules([done("d1")])
  await watch()
  bounceSetup({ dispatch: "d2" })
  bounceRules([done("d1"), done("m2", "d2", "2026-11-10T00:03:00Z")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-RETURNED", "DONE-RETURNED"])
  assert.equal(sent().length, 2)
  assert.equal(sent()[1].to, "dispatch:d2")
  assert.match(sent()[1].body, /PR #7 이 아직 열려 있다/)
})
test("띄운 뒤 같은 브랜치의 PR 이 머지됐으면 PR 없는 완료를 되돌리지도 알리지도 않는다", async () => {
  const sent = bounceSetup({ open: false })
  githubHas({ 7: { headRefName: "feat/x", state: "MERGED", mergedAt: "2026-11-10T00:00:50Z" } })
  bounceRules([done("d1")])
  await watch()
  assert.deepEqual(kinds(), [])
  assert.deepEqual(sent(), [])
})
test("사람이 머지하는 지시서와 실패 보고는 PR 이 없어도 되돌리지 않는다", async () => {
  const sent = bounceSetup({ open: false, humanMerge: true })
  bounceRules([done("d1"), { ...done("f2", "d1", "2026-11-10T00:02:00Z"), outcome: "failed" }])
  await watch()
  assert.deepEqual(sent(), [])
  assert.ok(!kinds().includes("DONE-RETURNED"))
})
test("PR 을 열지 않는 지시서는 보고 첫 줄이 완료가 아니어도 되돌리지 않고 DONE-SUSPECT 만 알린다", async () => {
  const sent = bounceSetup({ open: false })
  writeFileSync(join(repo, "spec-x.md"), "# 작업\n\n브랜치: `feat/x`\n허락: PR 은 열지 않는다.\n")
  bounceRules([{ ...done("d1"), subject: "설계 결과를 전달했다" }])
  await watch()
  assert.deepEqual(kinds(), ["DONE-SUSPECT"])
  assert.deepEqual(sent(), [])
})
test("PR 없이 되돌리기 전송이 실패하면 이유와 orch worker continue 명령을 DONE-SUSPECT 에 적는다", async () => {
  bounceSetup({ open: false, sendFail: true })
  bounceRules([done("d1")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-SUSPECT"])
  assert.match(notices()[0].argv.join(" "), /이어 맡기지 못했다.*orch worker continue --dispatch d1/)
  assert.equal(state().returned, undefined)
})
test("아직 살아 있는 dispatch 는 되돌리지 않는다", async () => {
  const sent = bounceSetup()
  bounceRules([done("d1")], [], "running")
  await watch()
  assert.deepEqual(kinds(), ["DONE-SUSPECT"])
  assert.deepEqual(sent(), [])
})
test("보내기가 실패하면 이유와 orch worker continue 명령을 DONE-SUSPECT 에 적는다", async () => {
  bounceSetup({ sendFail: true })
  bounceRules([done("d1")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-SUSPECT"])
  assert.match(notices()[0].argv.join(" "), /이어 맡기지 못했다.*orch worker continue --dispatch d1/)
  assert.equal(state().returned, undefined)
  assert.deepEqual(state().suspects, ["d1"])
})
test("준비됨 뒤에도 PR 이 열려 있으면 되돌리고 머지된 PR 이면 그대로 둔다", async () => {
  const sha = "c".repeat(40)
  const ready = { id: "r1", type: "status", run_id: "R", task_id: "task", dispatch_id: "d1", from_handle: "worker", body: `준비됨 #7, head ${sha}`, created_at: "2026-11-10T00:00:30Z" }
  const sent = bounceSetup()
  for (const state of ["MERGED", "OPEN"]) {
    githubHas({ 7: { headRefName: "feat/x", headRefOid: sha, title: "제목", url: "u", state } })
    bounceRules([done(`done-${state}`, "d1", state === "MERGED" ? "2026-11-10T00:01:00Z" : "2026-11-10T00:02:00Z")], [ready])
    await watch()
    if (state === "MERGED") assert.deepEqual(sent(), [])
  }
  assert.equal(sent().length, 1)
  assert.deepEqual(kinds(), ["DONE-RETURNED"])
})
// #1883 이 찾은 세 재현과 그 이웃. 되돌리지 못한 채 알리지 않으면 열린 PR 을 맡은 worker 가 없는 것을 아무도 모른다
const HEAD = "c".repeat(40)

const readyFor = (dispatch: string) => ({
  id: `r-${dispatch}`,
  type: "status",
  run_id: "R",
  task_id: "task",
  dispatch_id: dispatch,
  from_handle: "worker",
  body: `준비됨 #7, head ${HEAD}`,
  created_at: "2026-11-10T00:00:30Z",
})

const openOn = (branch: string) => ({ headRefName: branch, headRefOid: HEAD, title: "제목", url: "u", state: "OPEN" })
for (const sample of [
  { name: "지시서 파일이 없으면", noSpec: true, reason: /지시서를 읽지 못했다/ },
  { name: "dispatch 가 아직 살아 있으면", status: "running", reason: /아직 살아 있다\(running\)/ },
  { name: "띄운 브랜치에 다른 PR 이 열려 있으면", prs: { 7: openOn("feat/y"), 8: { ...openOn("feat/x"), headRefOid: "d".repeat(40) } }, reason: /준비 보고의 PR #7 이 아니라 #8 이 열려 있다/ },
  { name: "준비 보고의 PR 이 다른 브랜치에 열려 있고 띄운 브랜치에는 없으면", prs: { 7: openOn("feat/y") }, reason: /PR #7\(feat\/y\) 이 열린 채.*feat\/x 의 열린 PR 이 없다/ },
] as { name: string; noSpec?: boolean; status?: string; prs?: Record<string, PrFacts>; reason: RegExp }[])
  test(`준비됨 뒤 PR 이 열린 채 온 완료를 되돌리지 못할 때 ${sample.name} 이유를 붙여 한 번 알린다`, async () => {
    const sent = bounceSetup()
    githubHas(sample.prs ?? { 7: openOn("feat/x") })
    if (sample.noSpec) rmSync(join(repo, "spec-x.md"))
    bounceRules([done("d1")], [readyFor("d1")], sample.status)
    await watch()
    assert.deepEqual(kinds(), ["DONE-SUSPECT"])
    assert.match(notices()[0].argv.join(" "), /이 열린 채 완료 보고가 왔다 \(되돌리지 못했다: /)
    assert.match(notices()[0].argv.join(" "), sample.reason)
    assert.deepEqual([state().suspects, state().returned], [["skip:d1"], undefined])
    // 다음 틱에도, 같은 dispatch 의 완료 보고가 또 와도 다시 알리지 않는다
    await watch()
    bounceRules([done("d1"), done("m2", "d1", "2026-11-10T00:02:00Z")], [readyFor("d1")], sample.status)
    await watch()
    assert.deepEqual(kinds(), ["DONE-SUSPECT"])
    assert.deepEqual(sent(), [])
    assert.ok(state().ids.includes("m2"))
  })
test("dispatch 가 살아 있어 되돌리지 못한 뒤, 끝난 dispatch 의 완료 보고가 또 오면 되돌린다", async () => {
  const sent = bounceSetup()
  githubHas({ 7: openOn("feat/x") })
  bounceRules([done("d1")], [readyFor("d1")], "running")
  await watch()
  assert.deepEqual([kinds(), sent()], [["DONE-SUSPECT"], []])
  dispatches("completed")
  bounceRules([done("d1"), done("m2", "d1", "2026-11-10T00:02:00Z")], [readyFor("d1")])
  await watch()
  assert.deepEqual(kinds(), ["DONE-SUSPECT", "DONE-RETURNED"])
  assert.equal(sent().length, 1)
})
test("되돌리지 못한 이유를 알리는 전송이 실패하면 본 것으로 적지 않고 다음 틱이 다시 알린다", async () => {
  bounceSetup()
  githubHas({ 7: openOn("feat/x") })
  rmSync(join(repo, "spec-x.md"))
  rules([done("d1")], [readyFor("d1")], [], true)
  await assert.rejects(watch(), /NOTICE-FAIL DONE-SUSPECT/)
  assert.deepEqual([state().ids, state().suspects], [["old"], []])
  rules([done("d1")], [readyFor("d1")])
  await watch()
  assert.deepEqual([state().ids, state().suspects], [["old", "d1"], ["skip:d1"]])
})

// PR 을 한 번 조회한 뒤에는 그 PR 이 머지돼 있다
class MergedAfterView extends MemoryGitHub {
  protected override failureOf(method: string): MemoryFailure | undefined {
    if (method === "pulls.list") this.state.prs[7] = { ...this.state.prs[7], state: "MERGED", mergedAt: "2026-11-10T00:01:10Z" }
    return undefined
  }
}

test("준비됨 뒤 온 완료를 되돌리기 전에 PR 이 머지되면 되돌리지도 알리지도 않는다", async () => {
  const sent = bounceSetup()
  gh = new MergedAfterView({ prs: { 7: openOn("feat/x") } })
  bounceRules([done("d1")], [readyFor("d1")])
  await watch()
  assert.equal(gh.state.prs[7].state, "MERGED", "PR 을 열린 것으로 조회한 뒤 머지됐다")
  assert.deepEqual([kinds(), sent(), state().suspects], [[], [], []])
  assert.ok(state().ids.includes("d1"))
})
test("준비됨을 보낸 리뷰 worker 의 완료는 그 PR 이 열려 있어도 알리지 않는다", async () => {
  const sent = bounceSetup()
  githubHas({ 7: openOn("feat/x") })
  writeFileSync(join(repo, "spec-x.md"), "# 리뷰\n\n리뷰 PR: #7\n")
  bounceRules([done("d1")], [readyFor("d1")])
  await watch()
  assert.deepEqual([kinds(), sent()], [[], []])
})
test("한 번 되돌린 PR 의 후속 worker 가 준비됨 뒤 또 일찍 끝내면 DONE-SUSPECT 로 알린다", async () => {
  const sha = "d".repeat(40)
  const ready = (dispatch: string) => ({
    id: `r-${dispatch}`,
    type: "status",
    run_id: "R",
    task_id: "task",
    dispatch_id: dispatch,
    from_handle: "worker",
    body: `준비됨 #7, head ${sha}`,
    created_at: "2026-11-10T00:00:30Z",
  })
  const sent = bounceSetup()
  const open = { 7: { headRefName: "feat/x", headRefOid: sha, title: "제목", url: "u", state: "OPEN" } }
  githubHas(open)
  bounceRules([done("d1")], [ready("d1")])
  await watch()
  bounceSetup({ dispatch: "d2" })
  githubHas(open)
  bounceRules([done("d1"), done("d2", "d2", "2026-11-10T00:03:00Z")], [ready("d1"), { ...ready("d2"), created_at: "2026-11-10T00:02:30Z" }])
  await watch()
  assert.deepEqual(kinds(), ["DONE-RETURNED", "DONE-SUSPECT"])
  assert.match(notices()[1].argv.join(" "), /PR 이 열린 채 완료 보고가 왔다.*이미 한 번 되돌렸다/)
  assert.equal(sent().length, 1)
})
test("DONE-RETURNED 전송이 실패하면 다시 되돌리지 않고 알림만 다음 틱에 다시 보낸다", async () => {
  const sent = bounceSetup()
  bounceRules([done("d1")])
  bin.setRules("orca", [
    { args: ["check", "worker_done"], stdout: envelope([done("d1")]) },
    { args: ["check", "status,question,merge_ready"], stdout: envelope([]) },
    { args: ["inbox"], stdout: envelope([]) },
    { args: ["worker-show"], stdout: JSON.stringify({ ok: true, result: { dispatch: { id: "d1", status: "completed" } } }) },
    { args: ["send"], stdout: "", code: 1 },
  ])
  await assert.rejects(watch(), /NOTICE-FAIL DONE-RETURNED/)
  assert.equal(sent().length, 1)
  assert.ok(!state().ids.includes("d1"))
  bounceRules([done("d1")])
  await watch()
  assert.equal(sent().length, 1, "두 번째 틱은 되돌리지 않는다")
  assert.ok(state().ids.includes("d1"))
  assert.deepEqual(state().returnNotes, {})
  assert.equal(kinds().filter((k) => k === "DONE-RETURNED").length, 2, "실패한 시도 하나와 성공 하나")
  assert.ok(!kinds().includes("DONE-SUSPECT"))
})

// 되돌리는 보내기는 Orca 에 닿았지만 결과를 읽지 못한다. 다시 보내면 같은 지시로 worker 가 둘이 된다
const lostSends: [string, () => RunResult][] = [
  ["시간을 넘겼으면", () => ({ code: 124, stdout: "", stderr: "", timedOut: true })],
  [
    "이미 반영됐을 수 있다는 답을 받았으면",
    () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code: "runtime_unavailable", message: "the request may already have taken effect" } }), stderr: "", timedOut: false }),
  ],
]
for (const open of [true, false])
  for (const [name, answer] of lostSends)
    test(`되돌리는 보내기가 ${name} 알림이 실패해도 다시 보내지 않고 알림만 다시 보낸다 (열린 PR: ${open})`, async () => {
      bounceSetup({ open })
      let sends = 0
      const real = send.runner
      send.runner = (inner) => (argv, opts) => {
        if (!argv.includes("send") || !argv.includes("dispatch:d1")) return real(inner)(argv, opts)
        sends++
        return answer()
      }
      const failNotice = () =>
        bin.setRules("orca", [
          { args: ["check", "worker_done"], stdout: envelope([done("d1")]) },
          { args: ["check", "status,question,merge_ready"], stdout: envelope([]) },
          { args: ["inbox"], stdout: envelope([]) },
          { args: ["worker-show"], stdout: JSON.stringify({ ok: true, result: { dispatch: { id: "d1", status: "completed" } } }) },
          { args: ["send"], stdout: "", code: 1 },
        ])
      failNotice()
      await assert.rejects(watch(), /NOTICE-FAIL DONE-SUSPECT/)
      const once = sends
      assert.ok(once > 0)
      await assert.rejects(watch(), /NOTICE-FAIL DONE-SUSPECT/)
      assert.equal(sends, once, "알림만 다시 보낸다")
      bounceRules([done("d1")])
      await watch()
      assert.equal(sends, once)
      const text = notices().at(-1)!.argv.join(" ")
      assert.match(text, /DONE-SUSPECT d1 .*갔는지 모른다.*받지 않았을 때만 orch worker continue --dispatch d1/)
      assert.ok(state().ids.includes("d1"))
      assert.deepEqual(state().returnNotes, {})
      assert.deepEqual([state().returned, state().suspects], [["d1", open ? "pr:7" : "branch:feat/x", "unsure:d1"], ["d1"]])
      // 같은 dispatch 의 완료 보고가 또 와도 보내지도 알리지도 않는다
      const count = notices().length
      bounceRules([done("d1"), done("m2", "d1", "2026-11-10T00:04:00Z")])
      await watch()
      assert.deepEqual([sends, notices().length], [once, count])
    })
test("거절된 되돌리기는 알림이 실패하면 다음 틱이 다시 보낸다", async () => {
  const sent = bounceSetup({ sendFail: true })
  bounceRules([done("d1")])
  bin.setRules("orca", [
    { args: ["check", "worker_done"], stdout: envelope([done("d1")]) },
    { args: ["check", "status,question,merge_ready"], stdout: envelope([]) },
    { args: ["inbox"], stdout: envelope([]) },
    { args: ["worker-show"], stdout: JSON.stringify({ ok: true, result: { dispatch: { id: "d1", status: "completed" } } }) },
    { args: ["send"], stdout: "", code: 1 },
  ])
  await assert.rejects(watch(), /NOTICE-FAIL DONE-SUSPECT/)
  assert.equal(state().returned, undefined)
  dispatches()
  bounceRules([done("d1")])
  await watch()
  assert.equal(sent().length, 1)
  assert.equal(kinds().at(-1), "DONE-RETURNED")
})

// 2026-11-19 오탐: 준비됨을 보내고 머지된 worker 에게 DONE-SUSPECT 가 두 번 갔다.
// 한 번은 띄우지 않은 저장소의 루프가, 한 번은 지시서를 지운 뒤 띄운 저장소의 루프가 보냈다
test("dispatch 없이 터미널에서 보낸 준비됨도 같은 Task 와 발신자면 근거로 보고 머지된 PR 은 알리지 않는다", async () => {
  const sha = "e".repeat(40)
  const ready = { id: "r346", type: "status", run_id: "R", from_handle: "worker", payload: { taskId: "task" }, body: `준비됨 #346, head ${sha}`, created_at: "2026-11-10T00:00:30Z" }
  githubHas({ 346: { headRefName: "fix/x", headRefOid: sha, title: "제목", url: "u", state: "MERGED" } })
  recordLaunch(repo, { dispatch: "d346", terminal: "worker", worktree: repo, run: "R", branch: "fix/x" })
  rules([done("d346")], [ready])
  await watch()
  assert.equal(notices().length, 0)
  assert.deepEqual(state().suspects, [])
})
test("지시서를 지운 뒤 온 근거 없는 완료도 띄우기 기록의 브랜치 PR 이 MERGED 면 알리지 않는다", async () => {
  const launch = { dispatch: "merged", terminal: "worker", worktree: join(repo, "gone"), run: "R", spec: join(repo, "removed.md"), branch: "fix/merged" }
  recordLaunch(repo, launch)
  recordHistory(repo, { ...launch, at: "2026-11-10T00:00:10Z", title: null, row: null, retry_of: null })
  forgetLaunch(repo, "merged")
  githubHas({ 785: { headRefName: "fix/merged", state: "MERGED", mergedAt: "2026-11-10T00:00:50Z" } })
  rules([done("merged")])
  await watch()
  assert.equal(notices().length, 0)
  assert.deepEqual(state().suspects, [])
  assert.ok(state().ids.includes("merged"))
})
test("같은 브랜치 이름의 옛 PR 이 띄우기 전에 머지됐으면 새 dispatch 의 근거 없는 완료를 알린다", async () => {
  recordHistory(repo, {
    dispatch: "reused",
    terminal: "worker",
    worktree: join(repo, "gone"),
    run: "R",
    spec: join(repo, "removed.md"),
    branch: "fix/reused",
    at: "2026-11-10T00:00:10Z",
    title: null,
    row: null,
    retry_of: null,
  })
  githubHas({ 1: { headRefName: "fix/reused", state: "MERGED", mergedAt: "2026-08-01T00:00:00Z" } })
  rules([done("reused")])
  await watch()
  assert.deepEqual(state().suspects, ["reused"])
})
test("띄우기 기록에 브랜치가 없으면 지시서의 브랜치로 머지를 확인하고, 그것도 없으면 다른 브랜치의 머지로 숨기지 않는다", async () => {
  const spec = join(repo, "spec-branch.md")
  writeFileSync(spec, "# 작업\n\n브랜치: `fix/from-spec`\n")
  for (const [dispatch, path] of [
    ["from-spec", spec],
    ["unknown", undefined],
  ] as const)
    recordHistory(repo, { dispatch, terminal: "worker", worktree: join(repo, "gone"), run: "R", ...(path ? { spec: path } : {}), at: "2026-11-10T00:00:10Z", title: null, row: null, retry_of: null })
  githubHas({ 1: { headRefName: "fix/from-spec", state: "MERGED", mergedAt: "2026-11-10T00:00:50Z" } })
  rules([done("from-spec")])
  await watch()
  assert.deepEqual(state().suspects, [])
  // 머리 브랜치 없이 PR 목록을 조회하면 저장소의 모든 PR 이 와서 남의 머지로 숨긴다
  const before = gh.calls.length
  rules([done("from-spec"), done("unknown")])
  await watch()
  assert.deepEqual(gh.calls.slice(before), [])
  assert.deepEqual(state().suspects, ["unknown"])
})
test("머지된 PR 목록을 읽지 못하면 근거 없는 완료를 숨기지 않고 알린다", async () => {
  recordOnly("unread", "2026-11-10T00:00:10Z")
  gh = new MergedListFails({ prs: gh.state.prs })
  rules([done("unread")])
  await watch()
  assert.deepEqual(state().suspects, ["unread"])
})
test("앞 dispatch 의 이력이 없거나 서로를 가리켜도 읽은 이력의 띄운 시각을 낸다", () => {
  const row = (dispatch: string, retry_of: string, at: string) => ({ dispatch, terminal: "worker", worktree: "/w", at, title: null, row: null, retry_of, origin: "returned" as const })
  assert.equal(launchedAt(new Map([["b", row("b", "a", "2026-11-10T00:00:40Z")]]), "b"), "2026-11-10T00:00:40Z")
  // 끝없이 돌면 테스트가 멈추므로 읽는 횟수를 막는다
  class Limited extends Map<string, ReturnType<typeof row>> {
    reads = 0
    override get(key: string) {
      assert.ok(++this.reads < 10, "이력을 끝없이 거슬러 읽는다")
      return super.get(key)
    }
  }
  const loop = new Limited([
    ["a", row("a", "b", "2026-11-10T00:00:10Z")],
    ["b", row("b", "a", "2026-11-10T00:00:40Z")],
  ])
  assert.equal(launchedAt(loop, "b"), "2026-11-10T00:00:10Z")
})

// 2026-11-29 #687, #689: 머지 직전 worker_done 을 되돌리는 사이에 PR 이 머지돼 mergedAt 이 되돌린 dispatch 의 띄운 시각보다 앞섰다
// open 이면 같은 브랜치에 열린 PR(#6)이 남아 있다
function returnedSetup(name: string, origin: "returned" | null, mergedAt: string, open = false) {
  const base = { terminal: "worker", worktree: join(repo, "gone"), run: "R", spec: join(repo, "removed.md"), branch: `fix/${name}`, title: null, row: null }
  recordHistory(repo, { ...base, dispatch: `${name}-orig`, at: "2026-11-10T00:00:10Z", retry_of: null })
  recordHistory(repo, { ...base, dispatch: name, at: "2026-11-10T00:00:40Z", retry_of: `${name}-orig`, ...(origin ? { origin } : {}) })
  const file = join(repo, ".orch", "state", "done-seen", "R.json")
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), returned: [`${name}-orig`, "pr:5"] }))
  githubHas({ 5: { headRefName: `fix/${name}`, state: "MERGED", mergedAt }, ...(open ? { 6: { headRefName: `fix/${name}`, state: "OPEN", title: "t", url: "u" } } : {}) })
}

test("되돌리는 사이에 머지된 PR 은 되돌린 dispatch 의 근거 없는 완료를 알리지 않는다", async () => {
  returnedSetup("back", "returned", "2026-11-10T00:00:30Z")
  rules([done("back")])
  await watch()
  assert.equal(notices().length, 0)
  assert.deepEqual(state().suspects, [])
  assert.ok(state().ids.includes("back"))
})
test("되돌린 dispatch 라도 PR 이 아직 열려 있으면 근거 없는 완료를 알린다", async () => {
  returnedSetup("still", "returned", "2026-11-10T00:00:30Z", true)
  rules([done("still")])
  await watch()
  assert.deepEqual(state().suspects, ["still"])
})
test("이어 맡기기가 아닌 다시 띄우기는 처음 dispatch 의 시각을 쓰지 않는다", async () => {
  returnedSetup("retry", null, "2026-11-10T00:00:30Z")
  rules([done("retry")])
  await watch()
  assert.deepEqual(state().suspects, ["retry"])
})

// 영구 이력이 빠진 dispatch 는 띄운 기록 파일을 쓴 시각을 띄운 시각으로 쓴다(2026-12-07 nhncloud-cli ctx_8a47fd2b4553)
function recordOnly(name: string, recordedAt: string) {
  recordLaunch(repo, { dispatch: name, terminal: "worker", worktree: join(repo, "gone"), run: "R", spec: join(repo, "removed.md"), branch: `fix/${name}` })
  const at = new Date(recordedAt)
  utimesSync(join(repo, ".orch", "state", "launched-workers", `${name}.json`), at, at)
  githubHas({ 9: { headRefName: `fix/${name}`, state: "MERGED", mergedAt: "2026-11-10T00:00:50Z" } })
}

test("영구 이력 없이 띄운 기록만 있는 dispatch 도 기록 뒤에 머지된 PR 이면 근거 없는 완료를 알리지 않는다", async () => {
  recordOnly("record-only", "2026-11-10T00:00:10Z")
  rules([done("record-only")])
  await watch()
  assert.equal(notices().length, 0)
  assert.deepEqual(state().suspects, [])
  assert.ok(state().ids.includes("record-only"))
})
test("띄운 기록보다 먼저 머지된 같은 브랜치의 PR 은 영구 이력이 없어도 근거 없는 완료를 알린다", async () => {
  recordOnly("record-late", "2026-11-10T00:01:00Z")
  rules([done("record-late")])
  await watch()
  assert.deepEqual(state().suspects, ["record-late"])
})
test("같은 브랜치에 열린 PR 이 남았거나 PR 조회가 실패하면 머지된 PR 이 있어도 알린다", async () => {
  const merged = (branch: string) => ({ 1: { headRefName: branch, state: "MERGED", mergedAt: "2026-11-10T00:00:50Z" } })
  // 0 은 같은 브랜치에 열린 PR #2 가 남은 경우, 1 은 열린 PR 목록 조회가 실패하는 경우다
  const worlds = (branch: string) => [
    () => githubHas({ ...merged(branch), 2: { headRefName: branch, state: "OPEN", title: "t", url: "u" } }),
    () => {
      gh = new OpenListFails({ prs: merged(branch) })
    },
  ]
  for (const i of [0, 1]) {
    const dispatch = `still-${i}`
    recordHistory(repo, {
      dispatch,
      terminal: "worker",
      worktree: join(repo, "gone"),
      run: "R",
      spec: join(repo, "removed.md"),
      branch: `fix/${dispatch}`,
      at: "2026-11-10T00:00:10Z",
      title: null,
      row: null,
      retry_of: null,
    })
    worlds(`fix/${dispatch}`)[i]()
    rules([done(dispatch, dispatch, `2026-11-10T00:0${i + 1}:00Z`)])
    await watch()
  }
  assert.equal(notices().length, 2)
  assert.deepEqual(state().suspects, ["still-0", "still-1"])
})

// 다른 저장소의 루프 상태는 그 저장소의 .orch 에 있다. ORCH_DIR 을 상대 경로로 두어 저장소마다 따로 읽게 한다
// unregistered 는 루프가 살아 있지만 이 Run 을 보지 않는다. other 를 주면 worker 의 워크트리가 그 저장소다
function foreignSetup(
  t: Parameters<Parameters<typeof test>[1]>[0],
  dispatch: string,
  loop: "live" | "dead" | "none" | "unregistered",
  deleted = false,
  other = tempDir("completion-watch-other-", t),
  statuses: unknown[] = [],
) {
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(join(other, ".git"), { recursive: true })
  process.env.ORCH_DIR = ".orch"
  if (loop !== "none") {
    if (loop !== "unregistered") registerRun(other, "R", null)
    const at = new Date(Date.now() - (loop === "dead" ? 3_600_000 : 10_000)).toISOString()
    mkdirSync(dirname(String(loopFile(other))), { recursive: true })
    writeFileSync(String(loopFile(other)), JSON.stringify({ pid: process.pid, run: "R", repo: other, tick_sec: 300, started_at: at, alive_at: at, last_tick: at, ticks: 1, errors: {} }))
  }
  bin.setRules("orca", [
    { args: ["check", "worker_done"], stdout: envelope([done(`${dispatch}-done`, dispatch)]) },
    { args: ["check", "status,question,merge_ready"], stdout: envelope(statuses) },
    { args: ["inbox"], stdout: envelope([]) },
    {
      args: ["worker-show"],
      stdout: JSON.stringify({
        ok: true,
        result: { dispatch: { id: dispatch, status: "completed" }, worker: { worktreeId: deleted ? `other-id::${join(other, "worktrees", "gone")}` : `repo::${other}` } },
      }),
    },
    {
      args: ["repo", "list"],
      stdout: JSON.stringify({
        ok: true,
        result: {
          repos: [
            { id: "mine-id", path: repo },
            { id: "other-id", path: other },
          ],
        },
      }),
    },
    { args: ["send"], stdout: JSON.stringify({ ok: true, result: { message: { id: "notice" } } }) },
  ])
}

test("띄우기 기록이 없고 Orca 의 worker 워크트리가 이 Run 을 보는 루프가 있는 다른 저장소면 그 루프에 맡기고 알리지 않는다", async (t) => {
  foreignSetup(t, "foreign", "live")
  await watch()
  assert.equal(notices().length, 0)
  assert.deepEqual(state().suspects, [])
  assert.ok(state().ids.includes("foreign-done"))
})
test("finish 가 다른 저장소의 워크트리를 지웠어도 Orca 저장소 id 로 그 저장소를 찾아 그 루프에 맡긴다", async (t) => {
  foreignSetup(t, "foreign-gone", "live", true)
  await watch()
  assert.equal(notices().length, 0)
  assert.ok(state().ids.includes("foreign-gone-done"))
})
test("다른 저장소에 이 Run 을 보는 루프가 없거나 죽었으면 이 루프가 알린다", async (t) => {
  for (const loop of ["none", "dead", "unregistered"] as const) {
    foreignSetup(t, `foreign-${loop}`, loop)
    await watch()
    assert.ok(state().suspects.includes(`foreign-${loop}`), loop)
  }
})
test("이 저장소의 워크트리에서 온 근거 없는 완료는 이 저장소의 루프가 살아 있어도 다른 루프에 맡기지 않고 알린다", async (t) => {
  foreignSetup(t, "own", "live", false, repo)
  await watch()
  assert.deepEqual(state().suspects, ["own"])
})
test("이 저장소가 다른 저장소에 띄운 dispatch 는 그 저장소에 루프가 살아 있어도 이 루프가 알린다", async (t) => {
  const other = tempDir("completion-watch-other-", t)
  foreignSetup(t, "launched", "live", false, other)
  recordLaunch(repo, { dispatch: "launched", terminal: "worker", worktree: other, run: "R" })
  await watch()
  assert.deepEqual(state().suspects, ["launched"])
})
test("띄우기 기록이 없어도 Orca 의 워크트리가 이 저장소의 git 워크트리이거나 지워져 저장소를 알 수 없으면 그대로 알린다", async (t) => {
  mkdirSync(join(repo, ".git"))
  // 저장소 폴더 밖에 만든 워크트리. 경로 접두사가 아니라 git 이 알려 주는 주 checkout 으로 이 저장소의 것임을 안다
  const linked = join(tempDir("completion-watch-linked-", t), "wt")
  linkedWorktree(repo, linked)
  for (const [dispatch, worktree] of [
    ["linked", linked],
    ["here", join(repo, "worktrees", "gone")],
  ]) {
    bin.setRules("orca", [
      { args: ["check", "worker_done"], stdout: envelope([done(dispatch)]) },
      { args: ["check", "status,question,merge_ready"], stdout: envelope([]) },
      { args: ["inbox"], stdout: envelope([]) },
      { args: ["worker-show"], stdout: JSON.stringify({ ok: true, result: { dispatch: { id: dispatch, status: "completed" }, worker: { worktreeId: `repo::${worktree}` } } }) },
      { args: ["send"], stdout: JSON.stringify({ ok: true, result: { message: { id: "notice" } } }) },
    ])
    await watch()
  }
  assert.deepEqual(state().suspects, ["linked", "here"])
})
// 준비 보고의 #7 은 다른 저장소의 PR 이고, 이 저장소에도 번호가 같은 PR 이 열려 있다
for (const sample of [
  { name: "띄우기 기록이 없고 그 저장소에 루프가 있어도", loop: "live" },
  { name: "띄우기 기록이 없고 그 저장소에 루프가 없어도", loop: "none" },
  { name: "이 저장소가 띄웠고 워크트리가 남아 있어도", loop: "none", launched: true },
  { name: "이 저장소가 띄웠고 워크트리가 지워졌어도", loop: "none", launched: true, deleted: true },
  { name: "이 저장소가 띄웠고 워크트리가 git 없이 폴더만 남았어도", loop: "none", launched: true, deleted: true, folder: true },
] as { name: string; loop: "live" | "none"; launched?: boolean; deleted?: boolean; folder?: boolean }[])
  test(`준비됨 뒤 온 다른 저장소의 완료는 ${sample.name} 번호가 같은 이 저장소의 열린 PR 로 알리지 않는다`, async (t) => {
    const other = tempDir("completion-watch-other-", t)
    foreignSetup(t, "elsewhere", sample.loop, sample.deleted, other, [readyFor("elsewhere")])
    // 저장소 밖에 둬야 폴더의 git 이 바깥 저장소를 찾지 않는다
    const worktree = sample.folder ? tempDir("completion-watch-left-", t) : sample.deleted ? join(other, "worktrees", "gone") : other
    if (sample.launched) recordLaunch(repo, { dispatch: "elsewhere", terminal: "worker", worktree, run: "R", branch: "feat/z" })
    githubHas({ 7: openOn("feat/x") })
    await watch()
    assert.deepEqual([kinds(), state().suspects], [[], []])
    assert.ok(state().ids.includes("elsewhere-done"))
  })
for (const launched of [true, false])
  test(`준비됨 뒤 PR 이 열린 채 온 이 저장소의 완료는 워크트리가 지워졌어도 되돌리지 못한 이유를 알린다 (띄우기 기록: ${launched})`, async (t) => {
    // Orca 저장소 id 로 찾은 저장소가 이 저장소다
    foreignSetup(t, "own", "none", true, repo, [readyFor("own")])
    if (launched) recordLaunch(repo, { dispatch: "own", terminal: "worker", worktree: join(repo, "worktrees", "gone"), run: "R", spec: join(repo, "removed.md"), branch: "feat/x" })
    githubHas({ 7: openOn("feat/x") })
    await watch()
    assert.deepEqual([kinds(), state().suspects], [["DONE-SUSPECT"], ["skip:own"]])
    assert.match(notices()[0].argv.join(" "), launched ? /되돌리지 못했다: 지시서를 읽지 못했다/ : /되돌리지 못했다: 띄우기 기록과 이력에 이 dispatch 가 없다/)
  })
// 준비됨 뒤 PR 이 열린 채 온 완료의 워크트리를 git 으로 읽지 못한다. 이 저장소에는 영구 이력만 있다.
// outer 면 폴더 바깥에 상관없는 git 저장소가 있다. broken 이면 `.git` 파일은 남았지만 주 저장소의 등록이 사라졌다.
// maker 면 워크트리가 make-worktree 가 만드는 자리에 있고, 그 주 checkout 이 이 저장소(mine)이거나 다른 저장소(other)다.
// owner 는 Orca 저장소 id 가 가리키는 저장소다. my-bare 는 이 저장소가 워크트리로 딸린 bare 저장소다
// 첫 줄이 `완료:` 면 PR 없는 일인지부터 정하므로 다른 길을 지난다
const unreadable = [
  { name: "Orca 에서 저장소를 찾지 못하면 알린다", reported: true },
  { name: "Orca 에서 저장소를 찾지 못하고 바깥에 상관없는 저장소가 있어도 알린다", outer: true, reported: true },
  { name: "바깥에 상관없는 저장소가 있어도 Orca 가 이 저장소라고 하면 알린다", outer: true, owner: "mine", reported: true },
  { name: "Orca 에서 저장소를 찾지 못하고 `.git` 파일만 남았으면 알린다", broken: true, reported: true },
  { name: "Orca 가 이 저장소가 딸린 bare 저장소라고 하면 알린다", owner: "my-bare", reported: true },
  { name: "Orca 가 bare 인 다른 저장소라고 하면 알리지 않는다", owner: "bare", reported: false },
  { name: "바깥에 상관없는 저장소가 있고 Orca 가 bare 인 다른 저장소라고 하면 알리지 않는다", outer: true, owner: "bare", reported: false },
  { name: "Orca 에서 저장소를 찾지 못해도 다른 저장소의 워크트리 자리면 알리지 않는다", maker: "other", reported: false },
  { name: "Orca 에서 저장소를 찾지 못하고 이 저장소의 워크트리 자리면 알린다", maker: "mine", reported: true },
  { name: "이름에 / 가 든 다른 저장소의 워크트리 자리면 알리지 않는다", maker: "other", wt: "feat/wt", reported: false },
  { name: "이름에 / 가 든 이 저장소의 워크트리 자리면 알린다", maker: "mine", wt: "feat/wt", reported: true },
] as { name: string; maker?: "mine" | "other"; wt?: string; outer?: boolean; broken?: boolean; owner?: "mine" | "my-bare" | "bare"; reported: boolean }[]
for (const sample of unreadable.flatMap((one) => [
  { ...one, subject: "끝냈다" },
  { ...one, subject: "완료: 끝냈다" },
]))
  test(`준비됨 뒤 PR 이 열린 채 온 완료(${sample.subject})의 워크트리를 읽지 못할 때 ${sample.name}`, async (t) => {
    mkdirSync(join(repo, ".git"))
    const around = tempDir("completion-watch-left-", t)
    if (sample.outer) mkdirSync(join(around, ".git"))
    const main = sample.maker === "mine" ? repo : around
    if (sample.maker) mkdirSync(join(main, ".git"), { recursive: true })
    const left = sample.maker ? join(main, "worktrees", basename(main), sample.wt ?? "wt") : join(around, "wt")
    mkdirSync(left, { recursive: true })
    if (sample.broken) {
      writeFileSync(join(left, ".git"), "gitdir: /gone\n")
      commonDirs[left] = null
    }
    const bare = tempDir("completion-watch-bare-", t)
    if (sample.owner?.endsWith("bare")) commonDirs[bare] = bare
    if (sample.owner === "my-bare") commonDirs[repo] = bare
    recordHistory(repo, {
      dispatch: "left",
      terminal: "worker",
      worktree: left,
      run: "R",
      spec: join(repo, "removed.md"),
      branch: "feat/x",
      at: "2026-11-10T00:00:10Z",
      title: null,
      row: null,
      retry_of: null,
    })
    const repos = sample.owner ? [{ id: "owner-id", path: sample.owner === "mine" ? repo : bare }] : null
    bin.setRules("orca", [
      { args: ["check", "worker_done"], stdout: envelope([{ ...done("left"), subject: sample.subject }]) },
      { args: ["check", "status,question,merge_ready"], stdout: envelope([readyFor("left")]) },
      { args: ["worker-show"], stdout: JSON.stringify({ ok: true, result: { dispatch: { id: "left", status: "completed" }, worker: { worktreeId: `owner-id::${left}` } } }) },
      repos ? { args: ["repo", "list"], stdout: JSON.stringify({ ok: true, result: { repos } }) } : { args: ["repo", "list"], stdout: "", code: 1 },
      { args: ["send"], stdout: JSON.stringify({ ok: true, result: { message: { id: "notice" } } }) },
    ])
    githubHas({ 7: openOn("feat/x") })
    await watch()
    assert.deepEqual([kinds(), state().suspects], sample.reported ? [["DONE-SUSPECT"], ["skip:left"]] : [[], []])
    assert.ok(state().ids.includes("left"))
  })
test("한 bare 저장소에 딸린 워크트리에 띄운 일이 준비됨 뒤 PR 이 열린 채 첫 줄 완료로 끝나도 되돌리지 못한 이유를 알린다", async (t) => {
  const bare = tempDir("completion-watch-bare-", t)
  const linked = tempDir("completion-watch-linked-", t)
  for (const dir of [bare, repo, linked]) commonDirs[dir] = bare
  recordLaunch(repo, { dispatch: "d1", terminal: "worker", worktree: linked, run: "R", spec: join(repo, "removed.md"), branch: "feat/x" })
  rules([{ ...done("d1"), subject: "완료: 끝냈다" }], [readyFor("d1")])
  githubHas({ 7: openOn("feat/x") })
  await watch()
  assert.deepEqual([kinds(), state().suspects], [["DONE-SUSPECT"], ["skip:d1"]])
  assert.match(notices()[0].argv.join(" "), /되돌리지 못했다: 지시서를 읽지 못했다/)
})
test("Orca 의 worker 조회가 실패해도 남아 있는 다른 저장소의 워크트리로 띄운 일은 번호가 같은 이 저장소의 열린 PR 로 알리지 않는다", async (t) => {
  mkdirSync(join(repo, ".git"))
  const other = tempDir("completion-watch-other-", t)
  mkdirSync(join(other, ".git"))
  recordLaunch(repo, { dispatch: "elsewhere", terminal: "worker", worktree: other, run: "R", branch: "feat/z" })
  rules([done("elsewhere")], [readyFor("elsewhere")])
  githubHas({ 7: openOn("feat/x") })
  await watch()
  assert.deepEqual([kinds(), state().suspects], [[], []])
})
