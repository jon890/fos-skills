import { github, withGitHub } from "../../lib/github/port.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
// refresh.ts 가 worker 에게 보낸 합치기의 결과를 어떻게 적는지 본다. 판정과 자리, update-branch 는 loop/orch-loop-refresh.spec.ts 가 본다.
// 단계 함수를 직접 부른다. git 은 메모리 저장소, Orca 는 send-orca-fake 가 답하고 보내기는 진짜 sendToWorker 다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import { noticeHead } from "../../../tests/helpers/notice-head.ts"
import { sendOrca } from "../../../tests/helpers/send-orca-fake.ts"
import { registerRun } from "../../lib/coordinator/loop.ts"
import { withGhTick } from "../../lib/github/gh-tick.ts"
import { RunDeadline } from "../../lib/proc.ts"
import type { RunOptions, RunResult, Runner } from "../../lib/proc.ts"
import { context } from "./context.ts"
import type { StepContext, StepState } from "./context.ts"
import { refreshPrs } from "./refresh.ts"

const FILE = "contracts/version.txt"
// base 와 PR #8 이 함께 바꾼 파일. worker 판단 파일이 아니라 update-branch 대상이다
const SHARED = "src/shared.txt"

// PR #7 의 worker d1 이 살아 있고, 그 PR 과 base 가 worker 판단 파일을 모두 바꾼 저장소
function setup(t: TestContext) {
  const port = new MemoryGitHub()
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "loop-refresh-step-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = join(tmp, "repo")
  const git = new MemoryGit()
  memoryLoopRepo(git, repo, { [FILE]: "1\n2\n3\n", [SHARED]: "1\n" })
  const path = join(tmp, "wt")
  const commit = (cwd: string, text: string, file = FILE) => {
    writeFileSync(join(cwd, file), text)
    must(git, ["add", "-A"], cwd)
    must(git, ["commit", "-q", "-m", "change"], cwd)
    return must(git, ["rev-parse", "HEAD"], cwd).trim()
  }
  must(git, ["worktree", "add", "-q", "-b", "feat", path, "origin/main"], repo)
  const head = commit(path, "1a\n2\n3\n")
  must(git, ["worktree", "add", "-q", "-b", "feat-8", join(tmp, "wt-8"), "origin/main"], repo)
  const head8 = commit(join(tmp, "wt-8"), "8\n", SHARED)
  commit(repo, "base\n", SHARED)
  const baseSha = commit(repo, "1\n2\n3c\n")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(
    join(repo, ".orch", "config.json"),
    JSON.stringify({ pipeline: { refresh_slots: 3, refresh_worker_paths: ["^contracts/version"] }, queue: { required: ["test"], require_up_to_date: true, up_to_date_when: "overlap" } }),
  )
  const worker = { status: "running", run: "r", worktree: path }
  const fake = sendOrca(tmp, null, { dispatches: { d1: worker } })
  // 보내기의 응답 result 를 바꾼다. 없으면 메시지 id 를 낸다
  const receipt = (value?: unknown) => fake.set({ dispatches: { d1: { ...worker, receipt: value } } })
  // Orca 가 보내기를 오류 코드로 거절한다
  const reject = () => fake.set({ dispatches: { d1: { ...worker, sendFail: true } } })
  const row = { dispatchId: "d1", dispatchStatus: "running", resource: { worktreeId: `repo::${path}` } }
  const reply = (result: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
  // early 면 보내기 전의 조회에서 전체 시한이 끝난다. timeout 이면 Orca 가 메시지를 받은 뒤 보내기의 시간 한도가 지난다. hang 이면 응답하지 않아 그 명령 하나의 한도(60초)에 걸린다.
  // garbled 면 메시지를 받은 뒤 읽을 수 없는 응답을 낸다. noticeFail 이면 코디네이터에게 보내는 알림이 실패한다. recordFail 이면 그 알림이 간 뒤 refresh.json 을 쓸 수 없게 된다. offline 이면 gh 가 GitHub 에 연결하지 못한다
  const net = { early: false, timeout: false, hang: false, garbled: false, noticeFail: false, recordFail: false, offline: false }
  const notices: string[] = []
  // 임시 파일 자리에 폴더를 두어 refresh.json 의 쓰기만 실패하게 한다
  const blocked = join(repo, ".orch", "state", `refresh.json.${process.pid}.tmp`)
  const blockRecord = () => mkdirSync(blocked, { recursive: true })
  const freeRecord = () => rmSync(blocked, { recursive: true })
  // 루프 부모가 틱 사이에 들고 있다가 loop.json 으로 넘기는 errors
  let previous: Record<string, string | null> = {}
  const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (basename(argv[0]) === "git") return git.run(argv.slice(1), { cwd: opts.cwd })
    if (argv[0] === "ps") return { code: 0, stdout: "", stderr: "", timedOut: false }
    if (net.offline && basename(argv[0]) === "gh") return { code: 1, stdout: "", stderr: "error connecting to api.github.com\n", timedOut: false }
    if (argv[0] !== fake.orca) return refuse(argv, opts)
    if (argv[2] === "send" && argv.includes("--payload")) {
      if (net.noticeFail) return { code: 1, stdout: "", stderr: "offline", timedOut: false }
      const opt = (name: string) => argv[argv.indexOf(name) + 1]
      notices.push(`${(JSON.parse(opt("--payload")) as { kind: string }).kind} ${noticeHead(opt("--body"))}`)
      if (net.recordFail) blockRecord()
      return reply({ message: { id: "msg_notice" } })
    }
    if (argv[2] === "worker-list") return reply({ workers: [row], page: {} })
    if (net.early && argv[2] === "worker-show") throw new RunDeadline()
    const done = fake.answer(argv.slice(1))
    if (net.timeout && argv[2] === "send") throw new RunDeadline()
    if (net.hang && argv[2] === "send") return { code: 124, stdout: "", stderr: "", timedOut: true }
    if (net.garbled && argv[2] === "send") return { code: 1, stdout: "gateway closed", stderr: "", timedOut: false }
    return done ?? reply({})
  }
  const pr = { number: 7, title: "PR 7", body: "", branch: "feat", head, author: "me", draft: false, base: "main", url: "https://github.com/o/r/pull/7", host: "github.com", slug: "o/r", rollup: [] }
  const listed = { number: 7, title: "PR 7", headRefName: "feat", headRefOid: head, isCrossRepository: false, isDraft: false, author: { login: "me" }, url: pr.url }
  const pr8 = { ...pr, number: 8, title: "PR 8", branch: "feat-8", head: head8, url: "https://github.com/o/r/pull/8" }
  const listed8 = { ...listed, number: 8, title: "PR 8", headRefName: "feat-8", headRefOid: head8, url: pr8.url }
  // two 면 update-branch 대상인 PR #8 도 열려 있다. unread 면 이번 틱에 열린 PR 을 읽지 못했다
  const tick = async (guarded = false, { two = false, unread = false } = {}) => {
    const result = await inProcess(
      async () => {
        if (guarded) registerRun(repo, "run_main", null)
        const runs = [{ run: "r", specsDir: null }]
        const ctx = { ...context(repo, "r", undefined), primary: null, previous, runs, lookup: { runs, rows: new Map() } } as unknown as StepContext
        const state = {
          prs: unread ? { ok: false } : { ok: true, mine: two ? [pr, pr8] : [pr] },
          ci: { 7: { head, state: "passed" }, 8: { head: head8, state: "passed" } },
          conflictBase: "main",
          found: { ok: true, baseSha, found: [], clean: two ? [listed, listed8] : [listed] },
        } as unknown as StepState
        const { errors } = await withGitHub({ ...github(), writeDecision: port.writeDecision }, () => withGhTick(() => refreshPrs(ctx, state)))
        previous = { ...previous, ...errors }
        return 0
      },
      { runner, env: { ORCA: fake.orca, PS: "ps", GH: "/fake/gh", ORCH_DIR: undefined, ORCH_MACHINE_DIR: join(tmp, "machine"), ORCA_TERMINAL_HANDLE: guarded ? "term_other" : undefined } },
    )
    assert.equal(result.code, 0, result.stderr)
    return result.stdout
  }
  const record = (): { value?: string } | undefined => {
    const file = join(repo, ".orch", "state", "refresh.json")
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, { value?: string }>)["7"] : undefined
  }
  const open = () => rmSync(join(repo, ".orch", "state", "loop-runs"), { recursive: true })
  return { port, pr, tick, fake, net, record, open, receipt, reject, notices, blockRecord, freeRecord, told: () => previous["told:refresh"] }
}

// 합치기가 갔는지 모른다고 코디네이터에게 내는 알림
const unsure = (why: string) => `CONFLICT-STALLED #7 의 합치기가 d1 에 갔는지 모른다(${why}). 다시 보내지 않는다. worker 화면을 확인한 뒤 필요할 때만 전한다`

test("메인 가드가 보내기 전에 거절하면(종료 코드 1) 보냈다고 적지 않고 다음 틱이 다시 보낸다", async (t) => {
  const { tick, fake, record, open } = setup(t)
  const first = await tick(true)
  assert.match(first, /WATCH-ERROR refresh: #7 를 d1 에 보내지 못했다\(send-to-worker 종료 코드 1\)/)
  assert.doesNotMatch(first, /REFRESH-WORKER/)
  assert.deepEqual([fake.sent().length, record()], [0, undefined])
  open()
  assert.match(await tick(), /REFRESH-WORKER #7 d1 에 합치기를 보냈다: /)
  assert.equal(fake.sent().length, 1)
  assert.equal(record()?.value, "d1")
})

test("보내다가 시간이 초과되면 보냈다고 적지 않고 갔는지 모른다고 알리며, 같은 base 에는 다시 보내지 않는다", async (t) => {
  const { tick, fake, net, record, notices } = setup(t)
  net.timeout = true
  const first = await tick()
  assert.match(first, /REFRESH-WORKER #7 d1 에 합치기가 갔는지 모른다\(시간 초과\)/)
  assert.deepEqual(notices, [unsure("시간 초과")])
  assert.doesNotMatch(first, /보냈다|WATCH-ERROR/)
  assert.equal(record()?.value, "d1")
  net.timeout = false
  await tick()
  assert.equal(fake.sent().length, 1)
})

test("Orca 가 받았지만 메시지 id 가 없으면(종료 코드 5) 갔는지 모른다고 알리며, 같은 base 에는 다시 보내지 않는다", async (t) => {
  const { tick, fake, record, receipt, notices } = setup(t)
  receipt({})
  const first = await tick()
  assert.match(first, /REFRESH-WORKER #7 d1 에 합치기가 갔는지 모른다\(영수증 확인 실패, 종료 코드 5\)/)
  assert.deepEqual(notices, [unsure("영수증 확인 실패, 종료 코드 5")])
  assert.doesNotMatch(first, /보내지 못했다/)
  assert.equal(record()?.value, "d1")
  receipt()
  await tick()
  assert.equal(fake.sent().length, 1)
})

test("Orca 의 보내기 명령이 60초를 넘기면 갔는지 모른다고 알리며, 같은 base 에는 다시 보내지 않는다", async (t) => {
  const { tick, fake, net, record, notices } = setup(t)
  net.hang = true
  const first = await tick()
  assert.match(first, /REFRESH-WORKER #7 d1 에 합치기가 갔는지 모른다\(종료 코드 4\)/)
  assert.deepEqual(notices, [unsure("종료 코드 4")])
  assert.equal(record()?.value, "d1")
  net.hang = false
  await tick()
  assert.equal(fake.sent().length, 1)
})

test("Orca 가 보내기를 거절하면(종료 코드 5) 보냈다고 적지 않고 다음 틱이 다시 보낸다", async (t) => {
  const { tick, fake, record, receipt, reject } = setup(t)
  reject()
  assert.match(await tick(), /WATCH-ERROR refresh: #7 를 d1 에 보내지 못했다\(send-to-worker 종료 코드 5\)/)
  assert.deepEqual([fake.sent().length, record()], [0, undefined])
  receipt()
  await tick()
  assert.equal(fake.sent().length, 1)
  assert.equal(record()?.value, "d1")
})

test("보내기의 응답을 읽지 못하면(종료 코드 5) 갔는지 모른다고 알리며, 같은 base 에는 다시 보내지 않는다", async (t) => {
  const { tick, fake, net, notices } = setup(t)
  net.garbled = true
  await tick()
  assert.deepEqual(notices, [unsure("보내기 응답을 읽지 못함, 종료 코드 5")])
  net.garbled = false
  await tick()
  assert.equal(fake.sent().length, 1)
  assert.equal(notices.length, 1)
})

test("같은 틱에 GitHub 연결이 끊겨도 합치기가 갔는지 모른다는 알림은 가려지지 않는다", async (t) => {
  const { tick, net, notices } = setup(t)
  net.hang = true
  net.offline = true
  const out = await tick(false, { two: true })
  assert.match(out, /WATCH-ERROR refresh: #8 update-branch 실패: .*error connecting to/)
  assert.deepEqual(notices, [unsure("종료 코드 4")])
})

test("갔는지 모른다는 알림을 보내지 못하면, worker 에게 다시 보내지 않고 PR 을 읽지 못한 틱에도 그 알림만 다시 보낸다", async (t) => {
  const { tick, fake, net, record, notices } = setup(t)
  net.hang = true
  net.noticeFail = true
  await tick()
  await tick()
  assert.deepEqual(notices, [])
  net.hang = false
  net.noticeFail = false
  await tick(false, { unread: true })
  await tick()
  assert.deepEqual(notices, [unsure("종료 코드 4")])
  assert.equal(fake.sent().length, 1)
  assert.equal(record()?.value, "d1")
})

test("refresh.json 을 쓰지 못해도 합치기가 갔는지 모른다는 알림은 한 번 가고, 같은 틱의 GitHub 연결 오류에 가려지지 않는다", async (t) => {
  const { tick, fake, net, notices, blockRecord } = setup(t)
  net.hang = true
  net.offline = true
  blockRecord()
  const out = await tick(false, { two: true })
  assert.match(out, /WATCH-ERROR refresh: .*refresh\.json 을 쓰지 못했다: /)
  assert.match(out, /#8 update-branch 실패: .*error connecting to/)
  assert.deepEqual(notices, [unsure("종료 코드 4")])
  assert.equal(fake.sent().length, 1)
})

test("앞 틱에 못 보낸 알림을 보낸 뒤 그 표시를 지우지 못해도 같은 틱에 두 번 알리지 않는다", async (t) => {
  const { tick, fake, net, notices } = setup(t)
  net.hang = true
  net.noticeFail = true
  await tick()
  assert.deepEqual(notices, [])
  net.noticeFail = false
  net.recordFail = true
  await tick()
  assert.deepEqual(notices, [unsure("종료 코드 4")])
  assert.equal(fake.sent().length, 1)
})

test("표시를 적은 뒤부터 기록 쓰기가 계속 실패해도 같은 알림은 한 번만 가고, 쓸 수 있게 되면 표시를 지운다", async (t) => {
  const { tick, fake, net, record, notices, freeRecord, told } = setup(t)
  net.hang = true
  net.recordFail = true
  await tick()
  await tick()
  await tick()
  assert.deepEqual(notices, [unsure("종료 코드 4")])
  assert.match(record()!.value!, /^d1 unsure /, "파일에는 표시가 남아 있다")
  freeRecord()
  net.recordFail = false
  await tick()
  await tick()
  assert.equal(record()?.value, "d1")
  assert.equal(told(), null)
  assert.equal(notices.length, 1)
  assert.equal(fake.sent().length, 1)
})

test("표시부터 쓰지 못해도 다음 틱에 worker 에게 다시 보내거나 다시 알리지 않는다", async (t) => {
  const { tick, fake, net, notices, blockRecord, freeRecord, record } = setup(t)
  net.hang = true
  blockRecord()
  await tick()
  await tick()
  assert.equal(fake.sent().length, 1)
  assert.deepEqual(notices, [unsure("종료 코드 4")])
  freeRecord()
  await tick()
  assert.equal(record()?.value, "d1")
})

test("보내기를 시작하기 전에 전체 시한이 끝났으면 적지도 알리지도 않고 다음 틱이 다시 보낸다", async (t) => {
  const { tick, fake, net, record, notices } = setup(t)
  net.early = true
  assert.match(await tick(), /WATCH-ERROR refresh: #7 를 d1 에 보내지 못했다\(send-to-worker 종료 코드 124\)/)
  assert.deepEqual([fake.sent().length, record(), notices], [0, undefined, []])
  net.early = false
  await tick()
  assert.equal(fake.sent().length, 1)
})

test("기록을 쓸 수 없는 동안에도 보낸 합치기는 틱마다 다시 보내지 않고, 쓸 수 있게 되면 기록한다", async (t) => {
  const { tick, fake, notices, blockRecord, freeRecord, record, told } = setup(t)
  blockRecord()
  await tick()
  await tick()
  await tick()
  assert.deepEqual([fake.sent().length, notices], [1, []])
  freeRecord()
  await tick()
  await tick()
  assert.equal(record()?.value, "d1")
  assert.equal(told(), null)
  assert.equal(fake.sent().length, 1)
})

test("점검 전용 공개 지식 PR은 게시 모듈에 합치기를 청하기 전에 보류한다", async (t) => {
  const { port, pr, tick } = setup(t)
  pr.branch = "knowledge-public/test"
  port.state.prs["7"] = { labels: [{ name: "orch:review-only" }] }
  assert.match(await tick(), /보호 켜짐/)
})
