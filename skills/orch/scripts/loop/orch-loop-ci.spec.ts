// CI 감시를 루프 함수로 실행한다. GitHub와 git은 메모리 모델이 답하고, Orca와 핸들러는 받은 요청을 기록한다.

import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { fakeBin } from "../../tests/fixtures/fake-bin.ts"
import type { FakeBin } from "../../tests/fixtures/fake-bin.ts"
import { memoryCalls, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import type { MemorySpec } from "../../tests/fixtures/github-spec.ts"
import { setMemoryReserve } from "../../tests/fixtures/github-memory-model.ts"
import type { MemoryFailure, MemoryGitHub, MemoryMethod, MemoryState } from "../../tests/fixtures/github-memory-model.ts"
import { POLICY, REPO_CONFIG } from "../../tests/fixtures/multi-mac.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { CODEX_APPROVAL, CODEX_LIMIT_REQUEST } from "../../tests/fixtures/worker-screens.ts"
import { withoutFollowUpTurn } from "../core/follow-up-turn.ts"
import { withLocker } from "../lib/flock.ts"
import { claimFile, releaseClaim, takeClaim } from "../lib/queue/pr-claim.ts"
import { markFinishStarted, markWaitFailed } from "../lib/queue/finish-marks.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { RunDeadline, withRun } from "../lib/proc.ts"
import { github as githubPort } from "../lib/github/port.ts"
import { throwOnGhReserve } from "../lib/github/gh-call.ts"
import { withOutside } from "../lib/github/outside.ts"
import { writeRecord } from "../lib/distribution/handoff-records.ts"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"

import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { inProcessTick } from "../../tests/helpers/loop-inproc.ts"
import { memoryLoopRepo, must, tickCall } from "../../tests/helpers/loop-tick.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { runBody } from "../../tests/fixtures/node-body.ts"
import type { TickOptions } from "../../tests/helpers/loop-tick.ts"
import type { TickRunner } from "./lifecycle.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"

const HEAD_A = "a".repeat(40)
const HEAD_B = "b".repeat(40)

// 질문 조회와 worker-list 에 답하는 가짜 orca. worker-list 는 orca.json 의 workers 를 낸다. workers_by_run 이 있으면 --run 의 Run 의 목록이다. 확장자 없는 실행 파일이라 타입 문법을 쓰지 않는다
// worker 에게 보내는 일은 진짜 send-to-worker 함수가 한다. worker-show 는 같은 목록의 행으로 답하고(workers_by_run 이면 그 Run 이 dispatch 의 Run 이다),
// dispatch 에 보낸 send 는 send.jsonl 에 받는 곳, 본문, Run 을 적는다. send.json 의 fail 이 켜져 있으면 거절하고, unsure 면 이미 반영됐을 수 있다고 답한다(unsure-sends.jsonl). notice_fail 이면 Run 에 보내는 알림을 거절한다
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const dir = process.env.FAKE_DIR
const argv = process.argv.slice(2)
fs.appendFileSync(dir + '/orca-calls.jsonl', JSON.stringify(argv) + '\\n')
const st = JSON.parse(fs.readFileSync(dir + '/orca.json', 'utf8'))
const reply = (result) => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n')
const sub = argv[1]
const run = argv.includes('--run') ? argv[argv.indexOf('--run') + 1] : null
const opt = (name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : null
if (sub === 'send' && (opt('--to') || '').startsWith('dispatch:')) {
  const sendState = fs.existsSync(dir + '/send.json') ? JSON.parse(fs.readFileSync(dir + '/send.json', 'utf8')) : {}
  if (sendState.unsure) {
    fs.appendFileSync(dir + '/unsure-sends.jsonl', JSON.stringify(opt('--body')) + '\\n')
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'runtime_unavailable', message: 'connection closed. The orchestration mutation may already have taken effect; do not assume it failed.' } }) + '\\n'); process.exit(1)
  }
  if (sendState.fail) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'send_failed', message: 'fake send failed' } }) + '\\n'); process.exit(1) }
  fs.appendFileSync(dir + '/send.jsonl', JSON.stringify({ to: opt('--to'), body: opt('--body'), run }) + '\\n')
  reply({ message: { id: 'msg_sent' } }); process.exit(0)
}
if (sub === 'send') {
  const noticeState = fs.existsSync(dir + '/send.json') ? JSON.parse(fs.readFileSync(dir + '/send.json', 'utf8')) : {}
  if (noticeState.notice_fail) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'send_failed', message: 'offline' } }) + '\\n'); process.exit(1) }
  reply({ message: { id: 'notice' } }); process.exit(0) }
if (sub === 'worker-show') {
  const id = opt('--dispatch')
  const rows = [...(st.workers || []).map((row) => [row, '']), ...Object.entries(st.workers_by_run || {}).flatMap(([r, list]) => list.map((row) => [row, r]))]
  const found = rows.find(([row]) => row.dispatchId === id)
  if (!found) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'dispatch_not_found', message: id } }) + '\\n'); process.exit(1) }
  reply({ dispatch: { id, status: found[0].dispatchStatus, runId: found[1] }, worker: { worktreeId: found[0].resource.worktreeId, agentTerminalHandle: found[0].agentTerminalHandle || '' } })
  process.exit(0)
}
if (argv[0] === 'terminal' && sub === 'read') reply({ terminal: { tail: (st.screen || '').split('\\n') } })
else if (sub === 'worker-list' && st.list_fails) { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'runtime_unavailable', message: 'offline' } }) + '\\n'); process.exit(1) }
else if (sub === 'worker-list') reply({ workers: (st.workers_by_run && run ? st.workers_by_run[run] : st.workers) || [], page: {} })
else if (sub === 'check' || sub === 'inbox') reply({ messages: [] })
else if (argv[0] === 'repo' && sub === 'list') reply({ repos: [] })
else reply({})
`

type Json = Record<string, unknown>

let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let gh: FakeBin
let git: MemoryGit
let offlineAfterSend: MemoryMethod | null
// worker 에게 보내는 전체 시한이 끝나는 자리. send 면 Orca 가 메시지를 받은 뒤다
let deadlineAt: "worker-show" | "send" | null

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-ci-")))
  repo = join(tmp, "repo")
  mkdirSync(join(tmp, "received"), { recursive: true })
  git = new MemoryGit()
  offlineAfterSend = null
  deadlineAt = null
  gh = fakeBin(tmp, "gh", [])
  env = {
    ...process.env,
    ORCA: join(tmp, "orca"),
    GH: gh.path,
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    CLEANUP_SWEEP: join(tmp, "sweep.ts"),
    FAKE_DIR: tmp,
    ORCH_MACHINE_DIR: join(tmp, "machine"),
  }
  delete env.ORCH_DIR
  env.ORCH_LOOP_ALIVE_SEC = undefined
  // 메인 가드가 이 터미널의 Run 을 찾지 않게 한다
  delete env.ORCA_TERMINAL_HANDLE
  delete env.NODE_OPTIONS
  memoryLoopRepo(git, repo)
  writeFileSync(join(tmp, "orca.json"), JSON.stringify({}))
  hook("ci-passed")
  hook("ci-failed")
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function orchFile(...parts: string[]): string {
  return join(repo, ".orch", ...parts)
}

function hook(event: string): void {
  write(orchFile("hooks", `${event}.ts`), "")
}

function config(value: Json): void {
  write(orchFile("config.json"), JSON.stringify(value))
}

function check(name: string, conclusion: string | null, status = "COMPLETED"): Json {
  return { __typename: "CheckRun", name, status, conclusion, detailsUrl: `https://ci.example.com/${name}` }
}

function pr(number: number, rollup: Json[], extra: Json = {}): Json {
  return {
    number,
    author: { login: "me" },
    url: `https://github.com/o/r/pull/${number}`,
    title: `PR ${number}`,
    headRefName: `feat-${number}`,
    headRefOid: HEAD_A,
    isDraft: false,
    baseRefName: "main",
    statusCheckRollup: rollup,
    ...extra,
  }
}

// 이번 실행의 GitHub 메모리 모델 명세. rules 는 main 의 필수 체크(기본은 test 하나)나 규칙 조회의 실패다.
// 같은 base 의 열린 PR 조회는 빈 목록, 나머지 pr list 는 rows 로 답한다. extra 는 PR 사실과 check run 같은 상태와 메서드 실패를 더한다
type Extra = { state?: Partial<MemoryState>; failures?: MemorySpec["failures"] }

function github(rows: Json[], rules: string[] | "plan-limited" | MemoryFailure = ["test"], listCode = 0, extra: Extra = {}): void {
  const failed = !Array.isArray(rules) && rules !== "plan-limited"
  writeMemorySpec(env.GITHUB_MEMORY!, {
    state: { user: "me", requiredChecks: failed ? {} : { main: rules }, ...extra.state },
    failures: { ...(failed ? { "repos.requiredChecks": [rules] } : {}), ...extra.failures },
    lists: [{ query: { base: "main" }, rows: [] }, listCode ? { query: {}, failure: { kind: "exit", code: listCode, stderr: "gh offline\n" } } : { query: {}, rows: rows as never }],
  })
}

// 지금까지 부른 포트 호출 가운데 그 메서드의 호출
function portCalls(method: string): { method: string; args: unknown[] }[] {
  return memoryCalls(env.GITHUB_MEMORY_CALLS!).filter((call) => call.method === method)
}

async function loop(args: string[], tick?: TickRunner): Promise<void> {
  const hook: TickOptions["hook"] = async (argv, opts) => {
    const event = basename(argv.at(-1) ?? "", ".ts")
    assert.ok(["ci-passed", "ci-failed"].includes(event), event)
    appendFileSync(join(tmp, "received", `${event}.jsonl`), opts.input + "\n")
    return { code: 0, stdout: "", stderr: "" }
  }
  const result = await withLocker(
    async (_file, action) => action(),
    () =>
      tickCall(git, ["--repo", repo, ...args], {
        env,
        cwd: tmp,
        tick,
        hook,
        orca: (args) => {
          // worker 에게 보낸 뒤의 첫 GitHub 조회가 연결 실패로 끝난다
          if (offlineAfterSend && args[1] === "send" && args.some((arg) => arg.startsWith("dispatch:"))) (githubPort() as MemoryGitHub).failNext(offlineAfterSend, { kind: "offline" })
          if (deadlineAt === "worker-show" && args[1] === "worker-show") throw new RunDeadline()
          const done = runBody(FAKE_ORCA, [env.ORCA!, ...args])
          if (deadlineAt === "send" && args[1] === "send" && args.some((arg) => arg.startsWith("dispatch:"))) throw new RunDeadline()
          return done
        },
        extra: (argv, opts) => (argv[0] === gh.path ? runBody(readFileSync(gh.path, "utf8"), argv, opts) : undefined),
      }),
  )
  assert.deepEqual(result.spawned, [], result.stdout + result.stderr)
  assert.equal(result.code, 0, result.stdout + result.stderr)
}

function once(tick?: TickRunner): Promise<void> {
  return loop(["--run", "r", "--foreground", "--once"], tick)
}

function jsonl(file: string): Json[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Json)
    : []
}

// 알림 파일 전부. GitHub 연결 장애 기록은 알림 파일과 같은 폴더에 있어, 장애를 만드는 테스트는 run 을 준다. Run 이 없는 루프의 파일과 Run 마다의 파일(state/loop-events/<Run>.jsonl)을 합친다
function events(run?: string): Json[] {
  const sent = jsonl(join(tmp, "orca-calls.jsonl")).flatMap((args: any) => {
    if (args[1] !== "send" || !args.includes("--payload")) return []
    return [{ ...JSON.parse(args[args.indexOf("--payload") + 1]), text: noticeHead(args[args.indexOf("--body") + 1]) }]
  })
  return [...sent, ...queuedNotices(orchFile(), run)]
}

function received(event: string): Json[] {
  return jsonl(join(tmp, "received", `${event}.jsonl`))
}

// worker 에게 보낸 것. 본문 끝에 send-to-worker 가 붙인 후속 턴 줄은 뗀다
function sends(): { dispatch: string; body: string; run: string }[] {
  return (jsonl(join(tmp, "send.jsonl")) as { to: string; body: string; run: string }[]).map((row) => ({
    dispatch: row.to.replace(/^dispatch:/, ""),
    body: withoutFollowUpTurn(row.body),
    run: row.run,
  }))
}

function loopCi(): Json {
  const state = JSON.parse(readFileSync(orchFile("state", "loop.json"), "utf8")) as Json
  return (state.ci ?? {}) as Json
}

function ruleCalls(): number {
  return portCalls("repos.requiredChecks").length
}

// 브랜치 feat-<n> 의 워크트리를 만들고 그 워크트리의 worker-list 행을 가짜 orca 에 둔다
function worker(number: number, status: string): string {
  const path = join(tmp, `wt-${number}`)
  must(git, ["worktree", "add", "-q", "-b", `feat-${number}`, path], repo)
  writeFileSync(join(tmp, "orca.json"), JSON.stringify({ workers: [{ resource: { worktreeId: `wt::${path}` }, dispatchId: "d1", dispatchStatus: status, taskId: "t1" }] }))
  return path
}

// worker 의 터미널 화면을 정한다. extra 는 worker 의 상태(status)와 worker-list 의 실패(list_fails)다
function screen(text: string, extra: { status?: string; list_fails?: boolean } = {}): void {
  const file = join(tmp, "orca.json")
  const state = JSON.parse(readFileSync(file, "utf8")) as { workers: Json[] }
  const workers = state.workers.map((row) => ({ ...row, agentTerminalHandle: "tA", ...(extra.status ? { dispatchStatus: extra.status } : {}) }))
  writeFileSync(file, JSON.stringify({ workers, screen: text, list_fails: extra.list_fails === true }))
}

test("클라우드 PR 의 첫 CI 실패는 실제 틱에서 CI-FAILED 없이 CLOUD-PR-CI 하나로 알린다", async () => {
  const row = cloudRow("c", repo, { state: "running", branch: "feat-1", startedAt: Date.now() - 60_000, launchedAt: Date.now() - 60_000, notified: { start: true } })
  write(orchFile("state", "cloud-sessions.json"), JSON.stringify([row]))
  github([pr(1, [check("test", "FAILURE")], { body: "<!-- orch-cloud c -->", createdAt: new Date().toISOString() })])
  await once()
  await once()
  assert.deepEqual(
    events().flatMap((event) => (["CI-FAILED", "CLOUD-PR-CI"].includes(String(event.kind)) ? [event.kind] : [])),
    ["CLOUD-PR-CI"],
  )
})

describe("한도 화면이나 선택 창에 있는 worker", () => {
  test("CI 실패를 보내지 못하면 CI-FAILED 는 한 번만 알리고, 창이 닫힌 틱에 실패를 한 번 보낸다", async () => {
    worker(1, "running")
    screen(CODEX_LIMIT_REQUEST)
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    await once()
    assert.deepEqual(sends(), [])
    const failed = () => events().filter((event) => event.kind === "CI-FAILED")
    assert.deepEqual(
      failed().map((event) => event.text),
      ["test: 보내지 못했다(종료 코드 6)"],
    )
    assert.equal(received("ci-failed").length, 1)
    screen("› Ask Codex to do anything")
    await once()
    await once()
    assert.equal(sends().length, 1)
    assert.match(sends()[0].body, /^PR #1 의 체크가 실패했다/)
    assert.equal(failed().length, 1)
  })

  const INPUT = "› Ask Codex to do anything"
  const failures = () => events().flatMap((event) => (event.kind === "CI-FAILED" ? [event.text] : []))
  // 선택 창에 막힌 틱을 한 번 돈다
  const blockedTick = async () => {
    worker(1, "running")
    screen(CODEX_APPROVAL)
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    assert.deepEqual(failures(), ["test: 보내지 못했다(종료 코드 6)"])
  }
  const shaky: Array<[string, () => void]> = [
    ["전송이 실패해도", () => writeFileSync(join(tmp, "send.json"), JSON.stringify({ fail: true }))],
    ["worker 목록을 읽지 못해도", () => screen(INPUT, { list_fails: true })],
  ]
  for (const [label, breaks] of shaky) {
    test(`선택 창에 막힌 CI 실패를 다시 보내는 틱에 ${label} 표시를 지우지 않고, 정상으로 돌아온 틱에 한 번 보낸다`, async () => {
      await blockedTick()
      screen(INPUT)
      breaks()
      await once()
      await once()
      assert.deepEqual(sends(), [])
      assert.equal(failures().length, 1, "틱마다 다시 알리지 않는다")
      writeFileSync(join(tmp, "send.json"), JSON.stringify({}))
      screen(INPUT)
      await once()
      await once()
      assert.equal(sends().length, 1)
      assert.equal(failures().length, 1)
      assert.equal(received("ci-failed").length, 1)
    })
  }

  test("선택 창에 막힌 worker 가 끝나면 다시 보내기를 그만두고 CI-FAILED 로 새 결과를 한 번 알린다", async () => {
    await blockedTick()
    screen(INPUT, { status: "completed" })
    await once()
    await once()
    assert.deepEqual(sends(), [])
    assert.deepEqual(failures(), ["test: 보내지 못했다(종료 코드 6)", "test: 살아 있는 dispatch 없음"])
    assert.equal(received("ci-failed").length, 1)
  })

  test("선택 창에 막힌 사이 남은 실패가 취소뿐이면 다시 보내기를 그만두고 CI-FAILED 로 한 번 알린다", async () => {
    await blockedTick()
    github([pr(1, [check("test", "CANCELLED")])])
    await once()
    await once()
    assert.deepEqual(sends(), [])
    assert.deepEqual(failures(), ["test: 보내지 못했다(종료 코드 6)", "#1 test: 취소만 있음"])
  })

  test("선택 창이 닫힌 첫 틱에 실패를 한 번 보내고 CI-FAILED 는 되풀이하지 않는다", async () => {
    await blockedTick()
    screen(INPUT)
    await once()
    await once()
    assert.equal(sends().length, 1)
    assert.equal(failures().length, 1)
  })

  const UNSURE = "d1 에 갔는지 모른다(종료 코드 4). worker 화면을 확인한 뒤 필요할 때만 전한다"
  const sendState = (state: Json) => writeFileSync(join(tmp, "send.json"), JSON.stringify(state))
  const unsureSends = () => jsonl(join(tmp, "unsure-sends.jsonl")).length

  test("막혔던 CI 실패를 다시 보냈는데 갔는지 모르면 다시 보내지 않고 CI-FAILED 로 한 번 알린다", async () => {
    await blockedTick()
    screen(INPUT)
    sendState({ unsure: true })
    await once()
    await once()
    assert.equal(unsureSends(), 1)
    sendState({})
    await once()
    assert.deepEqual(sends(), [])
    assert.deepEqual(failures(), ["test: 보내지 못했다(종료 코드 6)", `test: ${UNSURE}`])
    assert.equal(received("ci-failed").length, 1)
  })

  test("처음 보낸 CI 실패가 갔는지 모르면 갔을 수 있다고 적고 다시 보내지 않는다", async () => {
    worker(1, "running")
    screen(INPUT)
    github([pr(1, [check("test", "FAILURE")])])
    sendState({ unsure: true })
    await once()
    await once()
    assert.equal(unsureSends(), 1)
    assert.deepEqual(failures(), [`test: ${UNSURE}`])
    assert.equal(received("ci-failed").length, 1)
  })

  test("갔는지 모른다는 알림을 보내지 못해도 worker 에게 다시 보내지 않고 모아 보낼 알림에 남긴다", async () => {
    await blockedTick()
    screen(INPUT)
    sendState({ unsure: true, notice_fail: true })
    await once()
    await once()
    assert.equal(unsureSends(), 1)
    assert.ok(
      queuedNotices(orchFile()).some((row) => row.kind === "CI-FAILED" && String(row.text).includes(UNSURE)),
      JSON.stringify(queuedNotices(orchFile())),
    )
  })

  // 다른 프로세스가 알림 기록의 잠금을 틱이 끝날 때까지 잡고 있다. 기다리는 시간은 시계만 옮긴다
  test("갔는지 모른다는 알림을 보내지도 쌓지도 못하면 이번 틱의 판정과 표시를 남기고, 다음 틱에 알림만 다시 보낸다", async (t) => {
    await blockedTick()
    screen(INPUT)
    github([pr(2, [check("test", "SUCCESS")]), pr(1, [check("test", "FAILURE")])])
    sendState({ unsure: true, notice_fail: true })
    const lock = orchFile("state", "notice-digest", "r.json.lock")
    const lockedTick = async () => {
      write(lock, "other")
      const later = new Date(Date.now() + 3_600_000)
      utimesSync(lock, later, later)
      const now = Date.now
      let waited = 0
      t.mock.method(Date, "now", () => now() + waited)
      t.mock.method(Atomics, "wait", (_array: Int32Array, _index: number, _value: number, ms: number) => {
        waited += ms
        return "timed-out"
      })
      await once()
      t.mock.restoreAll()
      assert.ok(waited > 4000, `잠금을 기다리지 않았다(${waited}ms)`)
    }
    await lockedTick()
    const ci = loopCi() as Record<string, Json>
    assert.equal(ci["2"]?.state, "passed", "앞서 판정한 PR 의 결과가 남는다")
    assert.deepEqual([ci["1"]?.state, ci["1"]?.unsent, ci["1"]?.unsure], ["failed", undefined, { run: "r", text: `test: ${UNSURE}` }])
    await lockedTick()
    assert.deepEqual((loopCi() as Record<string, Json>)["1"]?.unsure, { run: "r", text: `test: ${UNSURE}` }, "또 실패하면 표시를 그대로 둔다")
    rmSync(lock, { force: true })
    sendState({})
    const before = failures().length
    await once()
    await once()
    assert.deepEqual(failures().slice(before), [`test: ${UNSURE}`])
    assert.equal((loopCi() as Record<string, Json>)["1"]?.unsure, undefined)
    assert.equal(unsureSends(), 1)
    assert.deepEqual(sends(), [])
    assert.equal(received("ci-passed").length, 1)
    assert.equal(received("ci-failed").length, 1)
  })

  test("막혔던 CI 실패를 다시 보내다 전체 시한이 끝나면 다시 보내지 않고, 보내기 전에 끝난 것이 확실할 때만 다음 틱에 다시 보낸다", async () => {
    await blockedTick()
    screen(INPUT)
    deadlineAt = "worker-show"
    await once()
    assert.equal((loopCi() as Record<string, Json>)["1"]?.unsent, true)
    deadlineAt = "send"
    await once()
    deadlineAt = null
    await once()
    assert.equal(sends().length, 1, "시한이 끝난 보내기 하나만 갔다")
    assert.deepEqual(failures().slice(1), [`test: ${UNSURE.replace("종료 코드 4", "시간 초과")}`])
  })

  test("막혔던 머지 알림을 다시 보냈는데 갔는지 모르면 다시 보내지 않고 한 번 알린다", async () => {
    worker(1, "running")
    screen(CODEX_APPROVAL)
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    github([], ["test"], 0, { state: { prs: { 1: { state: "MERGED", headRefName: "feat-1", mergeCommit: { oid: "c0ffee" } } } } })
    await once()
    screen(INPUT)
    sendState({ unsure: true })
    await once()
    await once()
    assert.equal(unsureSends(), 1)
    assert.deepEqual(
      events().flatMap((event) => (String(event.text).includes("갔는지 모른다") ? [event.text] : [])),
      ["#1 d1 에 머지 알림이 갔는지 모른다(종료 코드 4). worker 화면을 확인한 뒤 필요할 때만 전한다"],
    )
  })

  test("머지 알림의 재전송이 4 로 끝난 틱에 다음 PR 의 조회가 GitHub 연결 실패로 끝나도 갔는지 모른다고 알린다", async () => {
    worker(1, "running")
    screen(CODEX_APPROVAL)
    github([pr(1, [check("test", "SUCCESS")]), pr(2, [check("test", "SUCCESS")])])
    await once()
    // #1 의 알림은 선택 창에 막혀 기다리고 #2 도 목록에서 빠졌다
    const prs = { 1: { state: "MERGED", headRefName: "feat-1", mergeCommit: { oid: "c0ffee" } }, 2: { state: "OPEN", headRefName: "feat-2" } }
    github([], ["test"], 0, { state: { prs } })
    await once()
    screen(INPUT)
    sendState({ unsure: true })
    offlineAfterSend = "pulls.viewJson"
    await once()
    offlineAfterSend = null
    assert.ok(
      events("r").some((event) => event.kind === "NETWORK-DOWN"),
      "연결 장애가 재현되지 않았다",
    )
    const told = () => events("r").filter((event) => String(event.text).includes("머지 알림이 갔는지 모른다"))
    assert.equal(told().length, 1)
    assert.equal(told()[0].kind, "MERGED-UNSURE")
    await once()
    await once()
    assert.equal(told().length, 1)
    assert.equal(unsureSends(), 1)
  })

  test("CI 실패가 갔는지 모른다는 알림도 보내지 못한 틱에 다음 PR 의 조회가 GitHub 연결 실패로 끝나도 그 알림을 잃지 않는다", async () => {
    await blockedTick()
    screen(INPUT)
    github([pr(1, [check("test", "FAILURE")]), pr(2, [check("test", "SUCCESS")], { baseRefName: "develop" })])
    sendState({ unsure: true, notice_fail: true })
    offlineAfterSend = "repos.requiredChecks"
    await once()
    offlineAfterSend = null
    const kinds = queuedNotices(orchFile(), "r").map((row) => row.kind)
    assert.ok(kinds.includes("NETWORK-DOWN"), "연결 장애가 재현되지 않았다")
    assert.equal(kinds.filter((kind) => kind === "CI-FAILED").length, 1)
    await once()
    assert.equal(unsureSends(), 1)
  })

  test("머지 알림을 보내지 못하면 다음 틱에 다시 보고, 창이 닫히면 한 번 보낸다", async () => {
    worker(1, "running")
    screen(CODEX_LIMIT_REQUEST)
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    github([], ["test"], 0, { state: { prs: { 1: { state: "MERGED", headRefName: "feat-1", mergeCommit: { oid: "c0ffee" } } } } })
    await once()
    await once()
    assert.deepEqual(sends(), [])
    screen("› Ask Codex to do anything")
    await once()
    await once()
    assert.equal(sends().length, 1)
    assert.match(sends()[0].body, /^PR #1 이 MERGED 됐다/)
  })
})

describe("여러 Run", () => {
  test("실패한 PR 의 worker 를 띄운 Run 이 주 Run 이 아니면 그 Run 으로 보내고 CI-FAILED 는 그 Run 의 알림 파일에만 쓴다", async () => {
    const path = worker(1, "running")
    const row = { resource: { worktreeId: `wt::${path}` }, dispatchId: "d1", dispatchStatus: "running", taskId: "t1" }
    writeFileSync(join(tmp, "orca.json"), JSON.stringify({ workers_by_run: { r: [], B: [row] } }))
    mkdirSync(orchFile("state", "loop-runs"), { recursive: true })
    writeFileSync(orchFile("state", "loop-runs", "r.json"), JSON.stringify({ run: "r", specs_dir: null, registered_at: "2026-01-01T00:00:00Z" }))
    writeFileSync(orchFile("state", "loop-runs", "B.json"), JSON.stringify({ run: "B", specs_dir: null, registered_at: "2026-01-02T00:00:00Z" }))
    github([pr(1, [check("test", "FAILURE")])])
    // 새로 뜬 루프는 앞 루프의 등록을 지우므로 등록된 Run 을 맡는 틱 자식을 바로 돌린다
    await loop(["--tick", "--tick-number", "1"])
    const [sent] = sends()
    assert.deepEqual([sent.dispatch, sent.run], ["d1", "B"])
    assert.deepEqual(
      events().map((line) => line.text),
      ["test: 보냈다 d1"],
    )
    assert.equal(existsSync(orchFile("state", "loop-events", "r.jsonl")), false)
    assert.equal(received("ci-failed")[0].run, "B")
  })
})

describe("알림 한 번", () => {
  test("상대 맥 PR 의 CI 실패 상태는 남기고 worker 메시지와 알림과 이벤트는 보내지 않는다", async () => {
    worker(1, "running")
    write(orchFile("peer-boundary.json"), JSON.stringify(REPO_CONFIG))
    github([pr(1, [check("test", "FAILURE")])])
    await once()

    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "failed", peerSkipped: true } })
    assert.deepEqual(sends(), [])
    assert.deepEqual(
      events().filter((event) => event.kind === "CI-FAILED"),
      [],
    )
    assert.deepEqual(received("ci-failed"), [])
  })

  test("실패한 상대 맥 PR을 인계받으면 같은 HEAD의 실패를 한 번 알린다", async () => {
    worker(1, "running")
    write(orchFile("peer-boundary.json"), JSON.stringify(REPO_CONFIG))
    github([pr(1, [check("test", "FAILURE")])])
    await once()

    withGitExec(
      (args, opts) => git.run(args, opts),
      () =>
        writeRecord(repo, {
          version: 1,
          id: "ho-20261208000000-in",
          role: "receive",
          state: "claimed",
          issue: "https://github.com/o/r/issues/10",
          item: "item",
          peer: REPO_CONFIG.peers[0],
          branch: "feat-1",
          commit: HEAD_A,
          summary: "",
          messages: [],
          updatedAt: "",
        }),
    )
    await once()
    await once()

    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "failed" } })
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events()
        .filter((event) => event.kind === "CI-FAILED")
        .map((event) => event.pr),
      [1],
    )
    assert.equal(received("ci-failed").length, 1)
  })

  test("담당 범위를 읽지 못한 PR 이 있어도 다른 PR 의 판정은 남아 같은 실패를 다시 알리지 않는다", async () => {
    worker(1, "running")
    write(orchFile("peer-boundary.json"), JSON.stringify(REPO_CONFIG))
    const policy = join(tmp, "machine-policy.json")
    write(policy, JSON.stringify({ ...POLICY, self: { id: "local", name: "local-mac" } }))
    env.ORCH_MULTI_MAC_POLICY = policy
    write(orchFile("state", "launched-workers", "d1.json"), JSON.stringify({ dispatch: "d1", worktree: join(tmp, "wt-1"), branch: "feat-1" }))
    write(orchFile("board.json"), JSON.stringify({ items: [{ id: "x", status: "doing", branch: "feat-2", issue: "https://github.com/o/r/issues/15" }] }))
    const rows = [pr(1, [check("test", "FAILURE")]), pr(2, [check("test", "FAILURE")]), pr(3, [check("test", "SUCCESS")])]
    const gone = { kind: "exit" as const, code: 1, stderr: "HTTP 410: This issue was deleted" }
    for (let i = 0; i < 3; i++) {
      github(rows, ["test"], 0, { failures: { "issues.comments": Array(9).fill(gone) } })
      await once()
    }
    assert.equal(sends().length, 1)
    assert.equal(received("ci-failed").length, 1)
    assert.deepEqual(
      events()
        .filter((e) => e.kind === "CI-FAILED")
        .map((e) => e.pr),
      [1],
    )
    assert.deepEqual(Object.keys(loopCi()), ["1", "3"])
    assert.ok(events().some((e) => e.kind === "WATCH-ERROR" && String(e.text).startsWith("ci: #2 ")))
  })

  test("담당 설정이 깨졌으면 실패한 PR 이 늘어도 ci 오류를 다시 알리지 않는다", async () => {
    write(orchFile("peer-boundary.json"), "{")
    for (const numbers of [[1], [1, 2]]) {
      github(numbers.map((n) => pr(n, [check("test", "FAILURE")])))
      await once()
    }
    assert.equal(events().filter((e) => e.kind === "WATCH-ERROR" && String(e.text).startsWith("ci: ")).length, 1)
  })

  test("보드 설정이 틀려 담당 범위를 읽지 못하면 실패한 PR 이 늘어도 ci 오류를 다시 알리지 않는다", async () => {
    write(orchFile("peer-boundary.json"), JSON.stringify(REPO_CONFIG))
    write(orchFile("config.json"), JSON.stringify({ finish: { board: 5 } }))
    const policy = join(tmp, "machine-policy.json")
    write(policy, JSON.stringify({ ...POLICY, self: { id: "local", name: "local-mac" } }))
    env.ORCH_MULTI_MAC_POLICY = policy
    for (const numbers of [[1], [1, 2]]) {
      github(numbers.map((n) => pr(n, [check("test", "FAILURE")])))
      await once()
    }
    const told = events().filter((e) => e.kind === "WATCH-ERROR" && String(e.text).startsWith("ci: "))
    assert.equal(told.length, 1)
    assert.match(String(told[0].text), /finish\.board/)
  })

  test("같은 HEAD 의 실패를 두 틱 연속 보면 ci-failed 와 CI-FAILED 는 한 번이다", async () => {
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    await once()
    assert.equal(received("ci-failed").length, 1)
    assert.deepEqual(
      events().map((line) => [line.kind, line.pr]),
      [["CI-FAILED", 1]],
    )
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "failed" } })
  })

  test("틱 자식이 결과 줄을 낸 뒤 3 으로 끝나도 ci 가 남고 다음 틱이 같은 실패를 다시 알리지 않는다", async () => {
    github([pr(1, [check("test", "FAILURE")])])
    await once(async (args, opts) => ({ ...(await inProcessTick(args, opts)), code: 3 }))
    const first = JSON.parse(readFileSync(orchFile("state", "loop.json"), "utf8")) as Json
    assert.deepEqual(first.ci, { 1: { head: HEAD_A, state: "failed" } })
    assert.equal((first.errors as Json)["tick@r"], "종료 코드 3")
    assert.ok(!Number.isNaN(Date.parse(String(first.last_tick))), String(first.last_tick))
    await once()
    assert.equal(received("ci-failed").length, 1)
    assert.deepEqual(
      events().map((line) => [line.kind, line.text]),
      [
        ["CI-FAILED", "test: 살아 있는 dispatch 없음"],
        ["WATCH-ERROR", "tick: 종료 코드 3"],
      ],
    )
    assert.equal(((JSON.parse(readFileSync(orchFile("state", "loop.json"), "utf8")) as Json).errors as Json)["tick@r"], null)
  })

  test("실패한 PR 에 새 HEAD 가 와서 다시 실패하면 한 번 더 알린다", async () => {
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    github([pr(1, [check("test", "FAILURE")], { headRefOid: HEAD_B })])
    await once()
    assert.equal(received("ci-failed").length, 2)
    assert.equal(events().filter((line) => line.kind === "CI-FAILED").length, 2)
    assert.deepEqual(loopCi(), { 1: { head: HEAD_B, state: "failed" } })
  })

  test("필수 체크가 모두 통과하면 ci-passed 한 번이고 알림 파일에 줄이 없다. 입력은 pr, checks, required 다", async () => {
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    await once()
    const inputs = received("ci-passed")
    assert.equal(inputs.length, 1)
    assert.deepEqual(inputs[0].pr, { number: 1, title: "PR 1", branch: "feat-1", head: HEAD_A, author: "me", draft: false, url: "https://github.com/o/r/pull/1" })
    assert.deepEqual(inputs[0].required, ["test"])
    assert.deepEqual(inputs[0].checks, [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS", url: "https://ci.example.com/test" }])
    assert.equal(inputs[0].base, "main")
    assert.deepEqual(received("ci-failed"), [])
    assert.deepEqual(events(), [])
  })

  test("같은 HEAD 에서 실패한 체크를 다시 돌려 통과하면 ci-passed 를 낸다", async () => {
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    assert.equal(received("ci-failed").length, 1)
    assert.equal(received("ci-passed").length, 1)
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "passed" } })
  })

  test("체크가 하나도 없는 PR 은 저장소 설정을 켰을 때 ci-passed 를 낸다", async () => {
    github([pr(1, [])], [])
    await once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "pending" } })
    assert.deepEqual(received("ci-passed"), [])

    config({ queue: { allow_no_checks: true } })
    await once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "passed" } })
    assert.deepEqual(
      received("ci-passed").map(({ checks, required }) => [checks, required]),
      [[[], []]],
    )
  })

  test("필수가 아닌 체크가 실패하면 ci-failed 이고 CI-FAILED 에 그 체크 이름이 있다", async () => {
    github([pr(1, [check("test", "SUCCESS"), check("extra", "FAILURE")])])
    await once()
    assert.deepEqual(received("ci-passed"), [])
    const inputs = received("ci-failed")
    assert.equal(inputs.length, 1)
    assert.deepEqual(inputs[0].required, ["test"])
    assert.deepEqual(
      events().map((line) => [line.kind, line.text]),
      [["CI-FAILED", "extra: 살아 있는 dispatch 없음"]],
    )
  })

  test("필수 체크 하나가 아직 나타나지 않았으면 이벤트가 없다", async () => {
    github([pr(1, [check("test", "SUCCESS")])], ["lint", "test"])
    await once()
    assert.deepEqual(received("ci-passed"), [])
    assert.deepEqual(received("ci-failed"), [])
    assert.deepEqual(events(), [])
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "pending" } })
  })

  test("닫힌 PR 의 항목은 빠진다", async () => {
    github([pr(1, [check("test", "FAILURE")]), pr(2, [check("test", "SUCCESS")])])
    await once()
    github([pr(2, [check("test", "SUCCESS")])])
    await once()
    assert.deepEqual(loopCi(), { 2: { head: HEAD_A, state: "passed" } })
  })
})

describe("리뷰 계정 한도", () => {
  // 같은 서버 프로세스가 끝난 job 의 한도 판정을 기억하므로 테스트마다 다른 job 번호를 쓴다
  function reviewCheck(job: number, name = "claude-review"): Json {
    return { __typename: "CheckRun", name, status: "COMPLETED", conclusion: "FAILURE", detailsUrl: `https://github.com/o/r/actions/runs/9/job/${job}` }
  }
  const summary = (job: number, text: string): Json => ({ [job]: { output: { title: "Review", summary: text } } })
  // check run 요약들을 메모리 모델 상태로 묶는다
  const runs = (...found: Json[]): Extra => ({ state: { checkRuns: Object.assign({}, ...found) } })
  const QUOTA = "You've hit your weekly limit · resets 6am"

  test("리뷰 체크가 한도로만 실패하면 worker 에게 고치라고 보내지 않고 한도와 초기화 시각을 알린다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS"), reviewCheck(101)])], undefined, 0, runs(summary(101, QUOTA)))
    await once()
    assert.deepEqual(sends(), [])
    assert.deepEqual(
      events().map((line) => [line.kind, line.text]),
      [["CI-FAILED", "claude-review: 리뷰 계정 한도로 실패했다(초기화 6am). 고칠 실패가 아니다"]],
    )
    assert.equal(received("ci-failed").length, 1)
  })

  test("다른 서비스의 몫 때문에 한도 판정의 조회를 쉬면 worker 에게 고치라고 보내지 않고, 다시 읽은 틱에 한도로 알린다", async (t) => {
    t.after(() => setMemoryReserve(null))
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS"), reviewCheck(191)])], undefined, 0, runs(summary(191, QUOTA)))
    setMemoryReserve({ until: Date.now() + 40 * 60_000, only: (method) => method === "checks.checkRun" || method === "checks.jobLog" })
    await once()
    assert.deepEqual([sends(), events(), received("ci-failed")], [[], [], []])
    setMemoryReserve(null)
    await once()
    assert.deepEqual(sends(), [])
    assert.match(String(events()[0].text), /^claude-review: 리뷰 계정 한도로 실패했다/)
  })

  test("알려진 리뷰 장애로 다른 PR 과 새 HEAD 가 또 한도로 실패하면 다시 알리지 않는다", async () => {
    github([pr(1, [reviewCheck(111)])], undefined, 0, runs(summary(111, QUOTA)))
    await once()
    github([pr(1, [reviewCheck(112)], { headRefOid: HEAD_B }), pr(2, [reviewCheck(113)])], undefined, 0, runs(summary(112, QUOTA), summary(113, QUOTA)))
    await once()
    assert.deepEqual(
      events().map((line) => [line.kind, line.pr]),
      [["CI-FAILED", 1]],
    )
    assert.equal(received("ci-failed").length, 3)
    assert.equal((JSON.parse(readFileSync(orchFile("state", "review-outage.json"), "utf8")) as Json).key, "6am")
  })

  test("취소만 있던 커밋에서 뒤에 알려진 리뷰 한도로 실패해도 ci-failed 이벤트를 낸다", async () => {
    github([pr(1, [reviewCheck(114)])], undefined, 0, runs(summary(114, QUOTA)))
    await once()
    github([pr(2, [check("test", "CANCELLED")])])
    await once()
    github([pr(2, [reviewCheck(115)])], undefined, 0, runs(summary(115, QUOTA)))
    await once()
    assert.equal(received("ci-failed").length, 3)
    assert.deepEqual(
      events().flatMap((line) => (line.kind === "CI-FAILED" ? [line.text] : [])),
      ["claude-review: 리뷰 계정 한도로 실패했다(초기화 6am). 고칠 실패가 아니다", "#2 test: 취소만 있음"],
      "알려진 한도는 다시 알리지 않는다",
    )
  })

  test("초기화 시각이 다르거나 기록이 오래되면 새 리뷰 장애로 다시 알린다", async () => {
    github([pr(1, [reviewCheck(121)])], undefined, 0, runs(summary(121, QUOTA)))
    await once()
    github([pr(1, [reviewCheck(122)], { headRefOid: HEAD_B })], undefined, 0, runs(summary(122, "You've hit your weekly limit · resets 9am")))
    await once()
    const file = orchFile("state", "review-outage.json")
    writeFileSync(file, JSON.stringify({ key: "9am", at: new Date(Date.now() - 13 * 3600 * 1000).toISOString() }))
    github([pr(1, [reviewCheck(123)])], undefined, 0, runs(summary(123, "You've hit your weekly limit · resets 9am")))
    await once()
    assert.deepEqual(
      events().map((line) => line.text),
      [
        "claude-review: 리뷰 계정 한도로 실패했다(초기화 6am). 고칠 실패가 아니다",
        "claude-review: 리뷰 계정 한도로 실패했다(초기화 9am). 고칠 실패가 아니다",
        "claude-review: 리뷰 계정 한도로 실패했다(초기화 9am). 고칠 실패가 아니다",
      ],
    )
  })

  test("한도 실패만 있던 HEAD 에서 뒤에 다른 체크가 실패하면 그 실패를 worker 에게 보낸다", async () => {
    worker(1, "running")
    const rules = runs(summary(131, QUOTA))
    github([pr(1, [check("test", null, "IN_PROGRESS"), reviewCheck(131)])], undefined, 0, rules)
    await once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "failed", required: "pending", quotaOnly: true } })
    assert.deepEqual(sends(), [])
    // 한도 실패만 그대로인 틱은 다시 알리지 않는다
    await once()
    assert.equal(events().length, 1)
    github([pr(1, [check("test", "FAILURE"), reviewCheck(131)])], undefined, 0, rules)
    await once()
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events().map((line) => line.text),
      ["claude-review: 리뷰 계정 한도로 실패했다(초기화 6am). 고칠 실패가 아니다", "test, claude-review: 보냈다 d1; 리뷰 계정 한도: claude-review(초기화 6am)"],
    )
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "failed" } })
    // 고칠 실패를 알린 뒤 같은 HEAD 는 다시 알리지 않는다
    await once()
    assert.equal(sends().length, 1)
  })

  test("한도 실패와 다른 실패가 섞이면 다른 실패만 worker 에게 보내고 알림 끝에 한도를 붙인다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "FAILURE"), reviewCheck(102)])], undefined, 0, runs(summary(102, QUOTA)))
    await once()
    const [{ body }] = sends()
    assert.match(body, /체크가 실패했다: test https:\/\/ci\.example\.com\/test\. 실패를 고치고/)
    assert.match(body, /리뷰 계정 한도로 실패한 체크\(claude-review\)는 고치지 않는다\(초기화 6am\)\.$/)
    assert.deepEqual(
      events().map((line) => line.text),
      ["test, claude-review: 보냈다 d1; 리뷰 계정 한도: claude-review(초기화 6am)"],
    )
  })

  test("한도 문구가 없는 리뷰 체크 실패는 지금처럼 worker 에게 고치라고 보낸다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS"), reviewCheck(103)])], undefined, 0, runs(summary(103, "Review found blocking issues")))
    await once()
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events().map((line) => line.text),
      ["claude-review: 보냈다 d1"],
    )
  })

  test("리뷰 체크 설정이 있으면 이름에 review 가 들어도 설정 밖 체크는 한도로 보지 않는다", async () => {
    config({ queue: { auto_review: { review_checks: ["ai-check"] } } })
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS"), reviewCheck(104)])], undefined, 0, runs(summary(104, QUOTA)))
    await once()
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events().map((line) => line.text),
      ["claude-review: 보냈다 d1"],
    )
  })
})

describe("필수 체크 이름", () => {
  test("queue.required 와 다른 queue 키가 있으면 규칙 API 를 부르지 않고 그 이름으로 판정한다", async () => {
    config({ queue: { required: ["lint"], method: "squash", docs_glob: "docs/**" } })
    // 규칙 API 는 test 를 필수로 내지만 부르지 않으므로, 나타나지 않은 test 를 기다리지 않는다
    github([pr(1, [check("lint", "SUCCESS")])])
    await once()
    assert.equal(ruleCalls(), 0)
    assert.equal(received("ci-passed").length, 1)
    assert.deepEqual(received("ci-passed")[0].required, ["lint"])
    assert.deepEqual(received("ci-failed"), [])
  })

  test("규칙이 플랜 제한(403)이면 나타난 체크 전부로 판정한다", async () => {
    github([pr(1, [check("test", "SUCCESS"), check("lint", "FAILURE")])], "plan-limited")
    await once()
    const inputs = received("ci-failed")
    assert.equal(inputs.length, 1)
    assert.deepEqual(inputs[0].required, [])
    assert.deepEqual(
      (inputs[0].checks as Json[]).map((c) => c.name),
      ["test", "lint"],
    )
    assert.ok(!events().some((line) => line.kind === "WATCH-ERROR"), JSON.stringify(events()))
  })

  test("옛 queue.skipped_is_missing 설정이 있어도 SKIPPED 필수 체크는 ci-passed 를 낸다", async () => {
    config({ queue: { skipped_is_missing: true } })
    github([pr(1, [check("test", "SKIPPED")])])
    await once()
    const inputs = received("ci-passed")
    assert.equal(inputs.length, 1)
    assert.deepEqual(inputs[0].required, ["test"])
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "passed" } })
  })

  test("규칙을 읽지 못한 base 의 PR 은 이전 값을 그대로 옮겨, 다시 읽은 틱에 같은 HEAD 의 실패를 다시 알리지 않는다", async () => {
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    github([pr(1, [check("test", "FAILURE")])], { kind: "exit", code: 1, stderr: "HTTP 502: Bad Gateway\n" })
    await once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "failed" } })
    const errors = events().filter((line) => line.kind === "WATCH-ERROR")
    assert.equal(errors.length, 1, JSON.stringify(events()))
    assert.match(String(errors[0].text), /^ci: main 의 필수 체크 규칙을 읽지 못했다: .*HTTP 502/)
    // 열린 PR 을 읽지 못한 틱도 이전 값을 둔다
    github([], ["test"], 1)
    await once()
    assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "failed" } })
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    assert.equal(received("ci-failed").length, 1)
    assert.equal(events().filter((line) => line.kind === "CI-FAILED").length, 1)
  })
})

describe("Draft PR 감시", () => {
  test("내 Draft PR 의 CI 실패와 같은 HEAD 의 재실행 성공을 알린다", async () => {
    worker(1, "running")
    const other = pr(2, [check("test", "FAILURE")], { author: { login: "other" } })
    github([pr(1, [check("test", "FAILURE")], { isDraft: true }), other])
    await once()
    assert.deepEqual(
      received("ci-failed").map(({ pr }) => [(pr as Json).number, (pr as Json).draft]),
      [[1, true]],
    )
    assert.deepEqual(
      events().map(({ kind }) => kind),
      ["CI-FAILED"],
    )
    assert.equal(sends().length, 1)

    github([pr(1, [check("test", "SUCCESS")], { isDraft: true }), other])
    await once()
    assert.deepEqual(
      received("ci-passed").map(({ pr }) => [(pr as Json).number, (pr as Json).draft]),
      [[1, true]],
    )
    assert.equal(received("ci-failed").length, 1)
  })
})

describe("worker 에게 보내기", () => {
  test("실패한 PR 의 브랜치 워크트리에 살아 있는 dispatch 가 있으면 실패한 체크 이름과 URL 을 본문으로 보낸다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    const calls = sends()
    assert.equal(calls.length, 1, JSON.stringify(calls))
    const [sent] = calls
    assert.equal(sent.dispatch, "d1")
    assert.match(sent.body, /^PR #1 의 체크가 실패했다: test https:\/\/ci\.example\.com\/test\./)
    assert.equal(sent.run, "r")
    assert.deepEqual(
      events().map((line) => line.text),
      ["test: 보냈다 d1"],
    )
    assert.equal(received("ci-failed").length, 1)
  })

  test("Orca 가 보내기를 거절해 send-to-worker 가 5 로 끝나면 CI-FAILED 에 보내지 못했다고 적는다", async () => {
    worker(1, "running")
    writeFileSync(join(tmp, "send.json"), JSON.stringify({ fail: true }))
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    assert.deepEqual(
      events().map((line) => line.text),
      ["test: 보내지 못했다(종료 코드 5)"],
    )
  })

  test("그 dispatch 가 끝났으면 보내지 않고 CI-FAILED 에 살아 있는 dispatch 없음이다", async () => {
    worker(1, "completed")
    github([pr(1, [check("test", "FAILURE")])])
    await once()
    assert.deepEqual(sends(), [])
    assert.deepEqual(
      events().map((line) => [line.kind, line.text]),
      [["CI-FAILED", "test: 살아 있는 dispatch 없음"]],
    )
    assert.equal(received("ci-failed").length, 1)
  })

  // 사용자 결정 2026-11-24: 리뷰 체크의 실패는 리뷰가 반영할 곳을 찾은 것이라 다른 체크처럼 worker 에게 보낸다
  test("리뷰 체크(review_checks)만 실패해도 worker 에게 보낸다", async () => {
    config({ queue: { required: ["test"], auto_review: { review_checks: ["claude-review"] } } })
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS"), check("claude-review", "FAILURE")])])
    await once()
    assert.equal(sends().length, 1)
    assert.deepEqual(
      events().map((line) => line.text),
      ["claude-review: 보냈다 d1"],
    )
  })

  describe("폐기한 머지 보류 검사", () => {
    const holdBody = "## 확인\n- **머지 보류:** 독립 검증 대기"
    const rollup = [check("test", "SUCCESS"), check("merge-hold", "FAILURE")]

    beforeEach(() => {
      config({ queue: { hold_check: "merge-hold" } })
      worker(1, "running")
    })

    for (const isDraft of [false, true]) {
      test(`${isDraft ? "Draft" : "Ready"} PR 에 옛 설정과 본문 줄이 있어도 검사 실패를 알린다`, async () => {
        github([pr(1, rollup, { isDraft })], undefined, 0, { state: { prs: { 1: { body: holdBody, headRefOid: HEAD_A } } } })
        await once()
        await once()
        assert.equal(portCalls("pulls.viewJson").filter((call) => call.args[1] === "body,headRefOid").length, 0)
        assert.deepEqual(loopCi()["1"], { head: HEAD_A, state: "failed", required: "passed" })
        assert.equal(received("ci-failed").length, 1)
        assert.equal(sends().length, 1)
        assert.match(sends()[0].body, /merge-hold/)
        assert.deepEqual(
          events().map((line) => line.kind),
          ["CI-FAILED"],
        )
      })
    }

    test("옛 상태에 알림을 생략한 실패가 남아 있으면 같은 HEAD 에서 한 번 알린다", async () => {
      github([pr(1, rollup)])
      const file = orchFile("state", "loop.json")
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify({ ci: { 1: { head: HEAD_A, state: "failed", required: "passed", holdOnly: true } } }))
      await once()
      await once()
      assert.deepEqual(loopCi()["1"], { head: HEAD_A, state: "failed", required: "passed" })
      assert.equal(received("ci-failed").length, 0)
      assert.equal(sends().length, 1)
      assert.match(sends()[0].body, /merge-hold/)
      assert.deepEqual(
        events().map((line) => line.kind),
        ["CI-FAILED"],
      )
    })
  })

  describe("취소된 체크", () => {
    // 같은 워크플로의 실행. startedAt 이 늦을수록 새 실행이다
    const attempt = (conclusion: string | null, startedAt: string, status = "COMPLETED"): Json => ({
      ...check("test", conclusion, status),
      workflowName: "CI",
      startedAt,
    })
    const OLD = "2026-10-30T01:00:00Z"
    const NEW = "2026-10-30T02:00:00Z"

    test("실패한 체크가 취소뿐이면 worker 에게도 메인에게도 바로 보내지 않고, 취소만 있음을 모아 보낼 알림에 한 번 쌓는다", async () => {
      worker(1, "running")
      github([pr(1, [attempt("CANCELLED", OLD)])])
      await once()
      await once()
      assert.deepEqual(sends(), [])
      assert.deepEqual(
        events().map((line) => [line.kind, line.text, line.queued]),
        [["CI-FAILED", "#1 test: 취소만 있음", true]],
      )
      assert.equal(received("ci-failed").length, 1)
    })

    test("실행 목록 조회를 다른 서비스의 몫 때문에 쉬면 취소를 실패로 알리지 않고, 다시 읽은 틱에 알린다", async (t) => {
      t.after(() => setMemoryReserve(null))
      worker(1, "running")
      github([pr(1, [{ ...attempt("CANCELLED", OLD), detailsUrl: "https://github.com/owner/repo/actions/runs/11/job/22" }])])
      setMemoryReserve({ until: Date.now() + 40 * 60_000, only: (method) => method === "checks.headRuns" })
      await once()
      assert.deepEqual(events(), [])
      assert.equal(received("ci-failed").length, 0)
      setMemoryReserve(null)
      await once()
      assert.equal(received("ci-failed").length, 1)
    })

    test("취소만 있던 커밋에서 뒤에 다른 체크가 실패하면 그 실패를 worker 에게 보내고 메인에게 바로 알린다", async () => {
      worker(1, "running")
      github([pr(1, [attempt("CANCELLED", OLD), check("lint", null, "IN_PROGRESS")])])
      await once()
      github([pr(1, [attempt("CANCELLED", OLD), check("lint", "FAILURE")])])
      await once()
      await once()
      assert.equal(sends().length, 1)
      assert.match(sends()[0].body, /lint/)
      assert.deepEqual(
        events().flatMap((line) => (line.queued ? [] : [[line.kind, line.text]])),
        [["CI-FAILED", "test, lint: 보냈다 d1"]],
      )
      assert.equal(received("ci-failed").length, 2, "취소와 진짜 실패를 한 번씩 낸다")
      assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "failed" } })
    })

    test("취소와 실제 실패가 섞이면 worker 에게 보낸다", async () => {
      worker(1, "running")
      github([pr(1, [attempt("CANCELLED", OLD), { ...check("lint", "FAILURE") }])])
      await once()
      assert.equal(sends().length, 1)
      assert.match(sends()[0].body, /lint/)
      assert.deepEqual(
        events().map((line) => [line.kind, line.queued]),
        [["CI-FAILED", undefined]],
        "모으지 않고 바로 보낸다",
      )
    })

    test("이전 실행이 취소이고 최신 실행이 진행 중이면 알림도 보내기도 없다", async () => {
      worker(1, "running")
      github([pr(1, [attempt("CANCELLED", OLD), attempt(null, NEW, "IN_PROGRESS")])])
      await once()
      assert.deepEqual(sends(), [])
      assert.deepEqual(events(), [])
      assert.deepEqual(received("ci-failed"), [])
      assert.deepEqual(loopCi(), { 1: { head: HEAD_A, state: "pending" } })
    })

    test("이전 실행이 취소이고 최신 실행이 성공이면 ci-passed 이고 보내기가 없다", async () => {
      worker(1, "running")
      github([pr(1, [attempt("CANCELLED", OLD), attempt("SUCCESS", NEW)])])
      await once()
      assert.deepEqual(sends(), [])
      assert.deepEqual(events(), [])
      assert.equal(received("ci-passed").length, 1)
    })
  })
})

describe("머지 알림", () => {
  function merged(number: number, opts: { state?: string } = {}): void {
    github([], ["test"], 0, { state: { prs: { [number]: { state: opts.state ?? "MERGED", headRefName: `feat-${number}`, mergeCommit: { oid: "c0ffee" } } } } })
  }

  test("앞 틱에 본 내 PR 이 MERGED 로 닫히면 그 브랜치의 살아 있는 dispatch 에 한 번 알린다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    assert.deepEqual(sends(), [])
    merged(1)
    await once()
    assert.deepEqual(sends(), [
      {
        dispatch: "d1",
        body: "PR #1 이 MERGED 됐다(머지 커밋 c0ffee). gh pr view 로 확인한다. 지시서의 완료 기준에 머지 뒤에 할 일이 남았으면 그 일을 마친 뒤에, 없으면 바로 worker_done 을 보내고 끝낸다.",
        run: "r",
      },
    ])
    const notified = JSON.parse(readFileSync(orchFile("state", "merged-notified.json"), "utf8")) as Json
    assert.match(String(notified["1"]), /^MERGED d1 종료 코드 0 /)
    await once()
    assert.equal(sends().length, 1)
  })

  test("워크트리 목록을 읽지 못한 틱에는 머지 알림을 미루고 다음 틱에 한 번 보낸다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    merged(1)
    const run = git.run.bind(git)
    git.run = (args, opts) => (args.includes("worktree") && args.includes("list") ? { code: 128, stdout: "", stderr: "fake" } : run(args, opts))
    await once()
    assert.deepEqual(sends(), [])
    git.run = run
    await once()
    await once()
    assert.equal(sends().length, 1)
    assert.match(sends()[0].body, /^PR #1 이 MERGED 됐다/)
  })

  test("worker 목록을 읽지 못한 틱에 머지된 PR 의 알림은 다음 틱에 한 번 보낸다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    merged(1)
    screen("› Ask Codex to do anything", { list_fails: true })
    await once()
    assert.deepEqual(sends(), [])
    screen("› Ask Codex to do anything")
    await once()
    await once()
    assert.equal(sends().length, 1)
  })

  test("선택 창에 막혔던 머지 알림은 다시 보내다 전송이 실패해도 잃지 않고 다음 틱에 한 번 보낸다", async () => {
    worker(1, "running")
    screen(CODEX_APPROVAL)
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    merged(1)
    await once()
    screen("› Ask Codex to do anything")
    writeFileSync(join(tmp, "send.json"), JSON.stringify({ fail: true }))
    await once()
    assert.deepEqual(sends(), [])
    writeFileSync(join(tmp, "send.json"), JSON.stringify({}))
    await once()
    await once()
    assert.equal(sends().length, 1)
    assert.match(sends()[0].body, /^PR #1 이 MERGED 됐다/)
  })

  for (const state of ["CLOSED", "OPEN"])
    test(`목록에서 빠질 때 ${state} 이던 PR 이 다시 열린 뒤 머지되면 알린다`, async () => {
      worker(1, "running")
      const open = [pr(1, [check("test", "SUCCESS")])]
      github(open)
      await once()
      merged(1, { state })
      await once()
      github(open)
      await once()
      assert.deepEqual(sends(), [])
      merged(1)
      await once()
      await once()
      assert.equal(sends().length, 1)
      assert.match(sends()[0].body, /^PR #1 이 MERGED 됐다/)
    })

  test("머지를 알린 PR 이 묵은 열린 목록에 한 번 다시 나와도 머지 알림을 두 번 보내지 않는다", async () => {
    worker(1, "running")
    const open = [pr(1, [check("test", "SUCCESS")])]
    for (let i = 0; i < 2; i++) {
      github(open)
      await once()
      merged(1)
      await once()
    }
    assert.equal(sends().length, 1)
  })

  test("CI 를 읽다 GitHub 연결이 끊긴 틱에 머지된 PR 의 알림은 다음 틱에 한 번 보낸다", async () => {
    worker(1, "running")
    const left = pr(2, [check("test", "SUCCESS")])
    const state = { prs: { 1: { state: "MERGED", headRefName: "feat-1", mergeCommit: { oid: "c0ffee" } } } }
    github([pr(1, [check("test", "SUCCESS")]), left])
    await once()
    github([left], { kind: "offline" }, 0, { state })
    await once()
    assert.deepEqual(sends(), [])
    github([left], ["test"], 0, { state })
    await once()
    await once()
    assert.equal(sends().length, 1)
    assert.match(sends()[0].body, /^PR #1 이 MERGED 됐다/)
  })

  test("PR 이 열린 목록에서 빠진 때에 실행권이 남아 있으면 기다렸다가 실패한 뒤 한 번만 알린다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    const runner = repoGit((args) => {
      assert.equal(args[0], "ps")
      return { code: 0, stdout: "Mon Dec 15 10:00:00 2026 node finish-pr", stderr: "", timedOut: false }
    })
    const taken = withRun(runner, () => {
      markWaitFailed(repo, 1, markFinishStarted(repo, 1))
      return takeClaim(claimFile(repo, "finish", 1))
    })
    assert.equal(taken.kind, "taken")
    merged(1)
    await once()
    assert.deepEqual(sends(), [])
    withRun(runner, () => releaseClaim(taken.claim))
    await once()
    await once()
    assert.equal(sends().length, 1)
  })

  test("큐 대기가 끝난 뒤 늦게 머지되면 살아 있는 worker 에게 한 번만 알린다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    withRun(
      repoGit((args) => assert.fail(args.join(" "))),
      () => markWaitFailed(repo, 1, markFinishStarted(repo, 1)),
    )
    merged(1)
    await once()
    await once()
    assert.equal(sends().length, 1)
    assert.match(sends()[0].body, /^PR #1 이 MERGED 됐다/)
  })

  test("마무리가 돈 PR 과 머지 없이 닫힌 PR 에는 알리지 않는다", async () => {
    worker(1, "running")
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    write(orchFile("state", "finish-started", "1"), "2026-11-02T00:00:00Z\n")
    merged(1)
    await once()
    assert.deepEqual(sends(), [])
    rmSync(orchFile("state", "finish-started", "1"))
    github([pr(1, [check("test", "SUCCESS")])])
    await once()
    merged(1, { state: "CLOSED" })
    await once()
    assert.deepEqual(sends(), [])
  })
})

test("base 의 같은 workflow 도 실패하면 worker 에게 보내지 않고 코디네이터에게만 알린다", async () => {
  worker(1, "running")
  const failed = { ...check("ci", "FAILURE"), detailsUrl: "https://github.com/o/r/actions/runs/123/job/1" }
  github([pr(1, [failed])], [])
  // base workflow 조회는 포트 밖 호출(lib/github/outside.ts)이라 가짜 gh 가 답한다
  gh.setRules([
    { args: ["repos/o/r/actions/runs/123"], stdout: JSON.stringify({ workflow_id: 42 }) },
    {
      args: ["repos/o/r/actions/workflows/42/runs?branch=main&event=push&status=completed&per_page=1"],
      stdout: JSON.stringify({ workflow_runs: [{ status: "completed", updated_at: new Date().toISOString(), conclusion: "failure" }] }),
    },
  ])
  await once()
  assert.deepEqual(sends(), [])
  assert.ok(events().some((e) => e.kind === "CI-FAILED" && e.text === "ci: main 도 실패"))
})

test("다른 서비스의 몫 때문에 base 의 실행을 읽지 못하면 worker 에게 보내지 않고, 다시 읽은 틱에 보낸다", async () => {
  worker(1, "running")
  github([pr(1, [check("ci", "FAILURE")])])
  const until = Date.now() + 40 * 60_000
  await withOutside({ baseWorkflowFailed: () => (throwOnGhReserve({ resource: "core", remaining: 900, limit: 5000, reserve: 1000, reset: until / 1000, until }, "github.com"), false) }, () => once())
  assert.deepEqual([sends(), events(), received("ci-failed")], [[], [], []])
  await withOutside({ baseWorkflowFailed: () => false }, () => once())
  assert.equal(sends().length, 1)
})

test("base CI 판정이 예외로 끝나도 기존 worker 전달을 계속한다", async () => {
  worker(1, "running")
  const failed = { ...check("ci", "FAILURE"), detailsUrl: "https://github.com/o/r/actions/runs/123/job/1" }
  github([pr(1, [failed])], [])
  // base workflow 조회는 포트 밖 호출(lib/github/outside.ts)이라 가짜 gh 가 답한다
  gh.setRules([
    { args: ["repos/o/r/actions/runs/123"], stdout: JSON.stringify({ workflow_id: 42 }) },
    {
      args: ["repos/o/r/actions/workflows/42/runs?branch=main&event=push&status=completed&per_page=1"],
      stdout: JSON.stringify({ workflow_runs: [{ status: "completed", conclusion: "failure", updated_at: { valueOf: null, toString: null } }] }),
    },
  ])
  await once()
  assert.equal(sends().length, 1)
  assert.ok(events().some((e) => e.kind === "CI-FAILED" && !String(e.text).includes("main 도 실패")))
})
