// orch request(request/orch-request.ts)를 임시 저장소 둘, 가짜 orca, 실제 보드 명령으로 본다. Orca 에는 닿지 않고 프로세스를 띄우지 않는다.
// 스크립트의 main 과 진입점(bin/orch.ts)의 main 을 이 프로세스에서 부른다(in-process.ts, entry-start.ts 의 startScript).
// 저장소는 `.git` 폴더 하나이고 위치를 묻는 git 은 repo-git.ts 가 답한다. 보드 위치를 찾는 git(modules/kit/git-exec.ts)도 같은 실행기로 보낸다.
// 가짜 orca 는 node 스크립트를 프로세스 없이 평가한다(modules/testkit/inproc-bin.ts 의 evalNodeBin).
// 가짜 orca 는 FAKE_DIR/orca.json 의 runs(run-list), terminals(terminal list), repos(repo list)로 답하고, send 는 sends.jsonl 에 적는다.
// send_fails 면 send 가 실패한다. repo_list_fail 이면 repo list 가 실패한다.
// run_list_ok 가 있으면 run-list 는 그 횟수만 답하고 그 뒤로 실패한다(셈은 FAKE_DIR/run-list.count).
// reject_on_request 면 새 요청 알림에 답하기 전에 받는 메인의 reject 를 이 프로세스에서 끝까지 부른다(실행기가 한다).
//   예전에는 가짜가 reject 를 분리 실행하고 3초 늦게 답해 같은 순서를 만들었다. 순서 자체를 실행기가 정해 기다리지 않는다.
// 같은 전송의 동시 요청은 프로세스 경쟁 대신, 번호 잠금을 기다리는 사이 다른 전송이 등록을 끝내는 순서를 registerDelivery 로 만들어 본다.

import assert from "node:assert/strict"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { evalNodeBin } from "../../../../modules/testkit/inproc-bin.ts"
import { main as orch } from "../../bin/orch.ts"
import { freshReference, startScript, throughEntry } from "../../tests/helpers/entry-start.ts"
import { memoryLock } from "../../tests/helpers/heavy-slot-world.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { fakePs } from "../../tests/helpers/fake-ps.ts"
import { withInprocReference } from "../../tests/helpers/reference-inproc.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { noticeOutcome } from "../lib/coordinator/notice-transport.ts"
import { requestDisplayName } from "../../../../extensions/work-board/hooks/request-tag.js"
import { finishDeliveryRequest, noticeSubject, readRequestStrict, recordRequestPr, registerDelivery, requestName } from "../lib/coordinator/requests.ts"
import { context, initialState, stepContext } from "../loop/steps/context.ts"
import { notifyUnacked } from "../loop/steps/requests.ts"
import { run } from "../lib/proc.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { withLocker } from "../lib/flock.ts"
import { withGitHub } from "../lib/github/port.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import type { OpenMainClock } from "../lib/coordinator/open-main.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { main as tidyMain } from "../board/board-tidy.ts"
import { main as requestMain, orchRequest } from "./orch-request.ts"
import { render as renderKnowledge } from "../core/knowledge.ts"

const SCRIPTS = fileURLToPath(new URL("..", import.meta.url))

const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const st = JSON.parse(fs.readFileSync(process.env.FAKE_DIR + '/orca.json', 'utf8'))
const say = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
if (argv[1] === 'run-current') {
  // no_run 이면 Run 에 묶이지 않은 셸처럼 현재 Run 이 없다고 답한다
  if (st.no_run) { say({ ok: false, error: { code: 'run_not_found', message: 'no current run' } }); process.exitCode = 1 }
  else say({ ok: true, result: { run: { id: st.caller || 'rB' } } })
}
else if (argv[1] === 'run-list') {
  // run_list_ok 가 있으면 그 횟수만 답하고 그 뒤로는 실패한다. 쓰기 제한의 메인 조회는 통과시키고 답 대상 조회만 실패시킬 때 쓴다
  const count = fs.existsSync(process.env.FAKE_DIR + '/run-list.count') ? Number(fs.readFileSync(process.env.FAKE_DIR + '/run-list.count', 'utf8')) : 0
  if (st.run_list_alternates || st.run_list_ok !== undefined) fs.writeFileSync(process.env.FAKE_DIR + '/run-list.count', String(count + 1))
  if ((st.run_list_alternates && count % 2 === 0) || (st.run_list_ok !== undefined && count >= st.run_list_ok)) { say({ ok: false, error: { code: 'runtime_unavailable', message: 'offline' } }); process.exitCode = 1 }
  else say({ ok: true, result: { runs: st.runs || [] } })
}
else if (argv[0] === 'terminal' && argv[1] === 'list') say({ ok: true, result: { terminals: st.terminals || [] } })
else if (argv[1] === 'send') {
  if (st.send_fails) { say({ ok: false, error: { code: 'runtime_unavailable', message: 'offline' } }); process.exitCode = 1 }
  else if (st.send_no_id) { fs.appendFileSync(process.env.FAKE_DIR + '/sends.jsonl', JSON.stringify(argv) + '\\n'); say({ ok: true, result: {} }) }
  else if (st.send_crash) { process.stderr.write('crash\\n'); process.exitCode = 1 }
  else {
    fs.appendFileSync(process.env.FAKE_DIR + '/sends.jsonl', JSON.stringify(argv) + '\\n')
    say({ ok: true, result: { message: { id: 'msg_' + Date.now() } } })
  }
}
else if (argv[0] === 'repo' && argv[1] === 'list') {
  if (st.repo_list_fail) { say({ ok: false, error: { code: 'runtime_unavailable', message: 'offline' } }); process.exitCode = 1 }
  else say({ ok: true, result: { repos: st.repos || [] } })
} else if (argv[0] === 'repo' && argv[1] === 'show') {
  if (st.unregistered || !fs.existsSync(argv[3].slice(5) + '/.git')) {
    say({ ok: false, error: { code: 'repo_not_found' } }); process.exitCode = 1
  } else say({ ok: true, result: { repo: {} } })
} else if (argv[0] === 'agent' && argv[1] === 'launch') {
  fs.appendFileSync(process.env.FAKE_DIR + '/launches.jsonl', JSON.stringify(argv) + '\\n')
  if (st.launch === 'rejected') { say({ ok: false, error: { code: 'refused', message: '열기 거절' } }); process.exitCode = 1 }
  else if (st.launch === 'unknown') { process.stderr.write('응답 끊김'); process.exitCode = 1 }
  else if (st.launch === 'unknown-envelope') { say({ ok: false, error: { code: 'agent_session_operation_unknown', message: 'Orca 응답 끊김' } }); process.exitCode = 1 }
  else say({ ok: true, result: { outcome: { kind: 'terminal', handle: 'tB' } } })
} else { say({ ok: false, error: { code: 'unknown', message: argv.join(' ') } }); process.exitCode = 1 }
`

type Json = Record<string, any>
let tmp: string
let sender: string
let receiver: string
let env: Record<string, string | undefined>
let origin: string | null

// `.git` 폴더 하나로 저장소를 만든다. 위치를 묻는 git 은 repo-git.ts 가 답한다
function git(repo: string): void {
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch/board.json"), JSON.stringify({ items: [] }))
}

function register(repo: string, run: string): void {
  const file = join(repo, ".orch/state/loop-runs", `${run}.json`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ run, specs_dir: null, registered_at: new Date().toISOString(), coordinator_terminal: null }))
}

// 루프가 살아 있다고 적는다. pid 는 이 테스트 프로세스라 살아 있고 alive_at 이 지금이라 ps 로 다시 보지 않는다
function liveLoop(repo: string, boundRun: string): void {
  const now = new Date().toISOString()
  writeFileSync(join(repo, ".orch/state/loop.json"), JSON.stringify({ pid: process.pid, run: boundRun, bound_run: boundRun, repo, tick_sec: 300, started_at: now, alive_at: now }))
}

function orca(state: Json): void {
  writeFileSync(join(tmp, "orca.json"), JSON.stringify(state))
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-request-")))
  writeFileSync(join(tmp, "orca"), FAKE_ORCA, { mode: 0o755 })
  env = {
    ORCA: join(tmp, "orca"),
    FAKE_DIR: tmp,
    ORCH_SCRIPTS_DIR: SCRIPTS,
    ORCH_DIR: undefined,
    ORCH_OUTPUT: undefined,
    ORCH_CONTEXT: undefined,
    ORCH_ENTRY_HOP: undefined,
    ORCA_TERMINAL_HANDLE: undefined,
    ORCA_AGENT_PANE: undefined,
  }
  origin = "git@github-alias:Example/repo.git"
  sender = join(tmp, "sender")
  receiver = join(tmp, "receiver")
  git(sender)
  git(receiver)
  register(receiver, "rB")
  // rA 는 보낸 저장소의 코디네이터, rB 는 받는 저장소의 메인이다
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rB", coordinator_handle: "tB" },
    ],
    terminals: [
      { handle: "tA", agentIdentity: "claude", connected: true },
      { handle: "tB", agentIdentity: "claude", connected: true },
    ],
  })
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// 가짜 orca 는 평가하고, 그 밖의 git 은 저장소 위치만 답한다. reject_on_request 면 새 요청 알림에 답하기 전에 받는 메인의 reject 를 끝까지 부른다
function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  if (argv[0] === join(tmp, "orca")) {
    const done = evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input })
    const state = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as Json
    // 알림이 간 뒤 기록을 쓰지 못하는 때를 만든다
    if (done.code === 0 && argv[2] === "send" && state.break_record) {
      rmSync(state.break_record)
      mkdirSync(join(state.break_record, "dir"), { recursive: true })
    }
    // 메인이 이 알림에 곧바로 답하려 해도 보낸 쪽이 요청 잠금을 쥐고 있어 기다리는지 남긴다
    if (done.code === 0 && argv[2] === "send" && state.reject_on_request && argv.some((a) => a.startsWith("새 요청 · ")))
      writeFileSync(join(tmp, "notice-lock"), String(existsSync(join(state.reject_on_request, ".orch/state/requests/R1.json.lock"))))
    return done
  }
  if (argv[0] === "ssh" && argv[1] === "-G") return { code: 0, stdout: "hostname github.com\n", stderr: "", timedOut: false }
  if (argv[0] === "git" && argv.includes("get-url")) return { code: origin === null ? 2 : 0, stdout: origin === null ? "" : `${origin}\n`, stderr: "", timedOut: false }
  if (argv[0] === "git" && argv.includes("ls-files")) return { code: 1, stdout: "", stderr: "", timedOut: false }
  // 아침 정리가 부르는 보드 맞추기의 조회다. 워크트리는 주 checkout 하나이고 원격은 없다
  if (argv[0] === "git" && argv.includes("worktree") && argv.includes("list")) return { code: 0, stdout: `worktree ${opts.cwd ?? argv[2]}\nbranch refs/heads/main\n\n`, stderr: "", timedOut: false }
  if (argv[0] === "git" && (argv.includes("symbolic-ref") || argv.includes("fetch"))) return { code: 1, stdout: "", stderr: "", timedOut: false }
  // loop.json 의 pid 는 이 테스트 프로세스다. 생존 판정의 ps 에는 fakePs 가 루프로 답한다
  return repoGit(fakePs(refuse))(argv, opts)
}

// 제품 코드의 run 을 거치지 않는 보드 위치 git(modules/kit/git-exec.ts)과 진입점의 참고 파일 생성기도 이 프로세스의 실행기로 보낸다
async function call(action: () => Promise<number> | number, cwd?: string) {
  const viaRun = (args: string[], opts: { cwd?: string; input?: string }) => run(["git", ...args], { cwd: opts.cwd, input: opts.input })
  const result = await withGitExec(viaRun, () => withInprocReference(() => inProcess(action, { cwd, env, runner })))
  assert.deepEqual(result.spawned, [], "자식 프로세스를 띄우지 않는다")
  return result
}

// lines 는 판정 줄에서 `다음:` 을 뗀 글이다. 할 일 글은 lib/help/request.spec.ts 가 본다
async function request(args: string[], cwd?: string, timing?: OpenMainClock): Promise<{ code: number; lines: string[]; stdout: string; stderr: string }> {
  const done = await call(() => requestMain(args, timing), cwd)
  return { code: done.code, lines: noticeHead(done.stdout).split("\n").filter(Boolean), stdout: done.stdout, stderr: done.stderr }
}

function sends(): string[][] {
  const file = join(tmp, "sends.jsonl")
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
}

function board(repo: string): Json[] {
  return JSON.parse(readFileSync(join(repo, ".orch/board.json"), "utf8")).items as Json[]
}

function record(repo: string, id: string): Json {
  return JSON.parse(readFileSync(join(repo, ".orch/state/requests", `${id}.json`), "utf8"))
}

const send = (extra: string[] = []) => request(["send", "--to", receiver, "--title", "로그인 고침", "--body", "로그인 오류를 고쳐 달라", "--repo", sender, "--run", "rA", ...extra])

// 진입점(bin/orch.ts)의 main 으로 `orch request <args>` 를 부른다. 진입점이 고른 스크립트의 main 을 이 프로세스에서 부른다
async function cli(args: string[]) {
  const done = await call(() => orch(["request", ...args], startScript), sender)
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}

async function machine(args: string[]) {
  const result = await cli(args)
  assert.equal(result.stdout.trim().split("\n").filter(Boolean).length, 1, result.stderr)
  return { code: result.status, value: JSON.parse(result.stdout) as Json, stderr: result.stderr }
}

function sendArgs(extra: string[] = []) {
  const file = join(tmp, "body.md")
  if (!existsSync(file)) writeFileSync(file, "로그인 오류를 고쳐 달라\n")
  return ["send", "--to", receiver, "--repo", sender, "--run", "rA", "--tit", " 로그인   고침 ", "--body-file", file, "--delivery-id", "approved-1", "--json", ...extra]
}

const getArgs = (extra: string[] = []) => ["get", "--to", receiver, "--repo", sender, "--run", "rA", "--json", ...extra]

function withoutRun(args: string[]): string[] {
  return args.filter((arg, i) => arg !== "--run" && args[i - 1] !== "--run")
}

const receiverArgs = () => ["receiver", "--to", `${receiver}/.`, "--repo", `${sender}/.`]

test("받는 메인 조회는 경로 끝의 점을 정규화하고 파일과 보드와 Orca 상태를 그대로 둔다", async () => {
  const snapshot = () =>
    readdirSync(tmp, { recursive: true, withFileTypes: true })
      .map((entry) => {
        const file = join(entry.parentPath, entry.name)
        return [file, entry.isFile() ? readFileSync(file) : null]
      })
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
  // 보드가 .orch 안에 있어 첫 호출이 orch 폴더의 준비 파일(git 무시 줄, 설정 참고 파일)을 만든다. 그 준비를 마친 뒤 조회가 바꾸는 것이 없는지 본다
  await machine([...receiverArgs(), "--json"])
  const before = snapshot()
  assert.deepEqual(await machine([...receiverArgs(), "--json"]), {
    code: 0,
    value: { state: "main", run: "rB", via: null },
    stderr: "",
  })
  const human = await cli(receiverArgs())
  assert.equal(human.status, 0, human.stderr)
  assert.equal(human.stdout.trim(), "REQUEST-MAIN rB")
  assert.deepEqual(snapshot(), before)
})

test("받는 메인이 없으면 메인 없음 상태를 돌려준다", async () => {
  orca({})
  assert.deepEqual(await machine([...receiverArgs(), "--json"]), {
    code: 0,
    value: { state: "none" },
    stderr: "",
  })
})

test("Orca 조회에 실패하면 메인을 확인할 수 없는 상태를 돌려준다", async () => {
  orca({ run_list_ok: 0 })
  const result = await machine([...receiverArgs(), "--json"])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.value.state, "unknown")
  assert.match(result.value.reason, /offline/)
  assert.deepEqual(sends(), [])
})

test("연동 전송은 송신 연결과 정규화한 내용이 같으면 현재 메인이 없어도 같은 요청을 돌려준다", async () => {
  const first = await machine(sendArgs())
  assert.equal(first.code, 0, first.stderr)
  assert.deepEqual(first.value, {
    id: "R1",
    delivery_id: "approved-1",
    state: "sent",
    reason: null,
    response_version: first.value.response_version,
    changed: true,
    delivery_state: "delivered",
    board: { to: "req-receiver-1", from: "req-receiver-1", pending: [] },
    result: null,
    scope_version: 1,
    scope_body: "로그인 오류를 고쳐 달라",
    scope_proposals: [],
  })
  assert.ok(first.value.response_version > 1)
  const alias = join(tmp, "sender-alias")
  symlinkSync(sender, alias)
  orca({})
  writeFileSync(join(tmp, "body.md"), "  로그인 오류를 고쳐 달라\r\n")
  assert.deepEqual((await machine(sendArgs(["--repo", alias]))).value, first.value)
  const found = await machine(getArgs(["--delivery-id", "approved-1"]))
  assert.deepEqual(found.value, first.value)
  assert.deepEqual((await machine(getArgs(["--id", "R1", "--after-version", String(found.value.response_version)]))).value, {
    id: "R1",
    response_version: found.value.response_version,
    changed: false,
  })
  const future = await machine(getArgs(["--id", "R1", "--after-version", String(found.value.response_version + 1)]))
  assert.equal(future.code, 3)
  assert.equal(future.value.code, "REQUEST-VERSION-MISMATCH")
  const wrongRun = await machine(getArgs(["--id", "R1", "--run", "other"]))
  assert.equal(wrongRun.code, 3)
  assert.equal(wrongRun.value.code, "REQUEST-UNKNOWN")
  const wrongRepo = await machine(getArgs(["--delivery-id", "approved-1", "--repo", receiver]))
  assert.equal(wrongRepo.code, 3)
  assert.equal(wrongRepo.value.code, "REQUEST-UNKNOWN")
  writeFileSync(join(tmp, "body.md"), "다른 본문")
  const clash = await machine(sendArgs())
  assert.equal(clash.code, 3)
  assert.equal(clash.value.code, "REQUEST-DELIVERY-CONFLICT")
  assert.equal(clash.value.id, "R1")
  assert.equal(sends().length, 1)
  assert.equal(board(receiver).length, 1)
  assert.equal(existsSync(join(receiver, ".orch/state/requests/R2.json")), false)
})

test("동시에 같은 전송을 요청하면 번호, 알림, 보드 항목이 한 번만 생긴다", async () => {
  const args = sendArgs()
  const done = []
  for (let i = 0; i < 4; i++) done.push(await cli(args))
  assert.deepEqual(
    done.map((row) => JSON.parse(row.stdout).id),
    ["R1", "R1", "R1", "R1"],
  )
  assert.equal(sends().length, 1)
  assert.equal(board(receiver).length, 1)
  assert.equal(board(sender).length, 1)
  assert.equal(existsSync(join(receiver, ".orch/state/requests/R2.json")), false)
})

test("Run 없이 번호 잠금을 기다리는 사이 같은 전송이 등록되면 기존 번호를 돌려준다", async () => {
  // 등록 함수가 묻는 저장소 위치도 이 파일의 실행기가 답한다
  const done = await call(() => {
    const input = { repo: receiver, title: "로그인 고침", body: "로그인 오류를 고쳐 달라", deliveryId: "approved-1", from: { repo: sender, run: null, terminal: null } }
    const lock = join(receiver, ".orch/state/requests/seq.json.lock")
    mkdirSync(dirname(lock), { recursive: true })
    // 다른 전송이 잠금을 쥐고 있다. 기다리는 사이 그 전송이 잠금을 놓고 같은 전송을 등록한다
    writeFileSync(lock, "other")
    let other: ReturnType<typeof registerDelivery> | null = null
    const mine = registerDelivery(input, () => "rB", {
      pause: () => {
        rmSync(lock)
        other = registerDelivery(input, () => "rB")
      },
    })
    assert.equal(other!.kind, "created")
    assert.equal(mine.kind, "existing")
    assert.equal(mine.record.id, other!.record.id)
    assert.deepEqual(
      readdirSync(dirname(lock)).filter((name) => /^R\d+\.json$/.test(name)),
      ["R1.json"],
    )
    // 등록 안에서 메인을 고르는 함수는 먼저 등록한 쪽만 부른다
    let asked = 0
    assert.equal(registerDelivery(input, () => `r${++asked}`).kind, "existing")
    assert.equal(asked, 0)
    return 0
  })
  assert.equal(done.code, 0, done.stderr)
})

test("현재 셸의 Run 과 상관없이 Run 없는 전송은 같은 번호를 쓰고 명시한 Run 과 구분한다", async () => {
  env.ORCA_TERMINAL_HANDLE = "tA"
  const args = withoutRun(sendArgs())
  const first = await machine(args)
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.value.id, "R1")
  assert.equal(record(receiver, "R1").from.run, null)
  env.ORCA_TERMINAL_HANDLE = undefined
  assert.deepEqual((await machine(args)).value, first.value)

  const withRun = await machine(sendArgs())
  assert.equal(withRun.value.id, "R2")
  for (const [selector, id] of [
    ["--id", "R1"],
    ["--delivery-id", "approved-1"],
  ]) {
    assert.deepEqual((await machine(withoutRun(getArgs([selector, id])))).value, first.value)
  }
  for (const mismatch of [getArgs(["--id", "R1"]), withoutRun(getArgs(["--id", "R2"])), getArgs(["--delivery-id", "approved-1", "--run", "other"])]) {
    const found = await machine(mismatch)
    assert.equal(found.code, 3)
    assert.equal(found.value.code, "REQUEST-UNKNOWN")
  }
  assert.equal(sends().length, 2)
})

test("같은 저장소에 Run 없이 요청하면 보드 항목 하나를 만들고 메인 Run 을 명시하면 거부한다", async () => {
  const refused = await machine(sendArgs(["--repo", receiver, "--run", "rB"]))
  assert.equal(refused.code, 3)
  assert.equal(refused.value.code, "REQUEST-SELF")
  const sent = await machine(withoutRun(sendArgs(["--repo", receiver])))
  assert.equal(sent.code, 0, sent.stderr)
  assert.deepEqual(sent.value.board, { to: "req-receiver-1", from: null, pending: [] })
  assert.equal(board(receiver).length, 1)
  assert.doesNotMatch(JSON.stringify([board(receiver), sends()]), /Run null/)
})

test("Run 없는 연동 요청은 루프에서 전송을 복구하고 범위 변경과 완료는 조회로 알려 준다", async () => {
  const tick = () =>
    call(async () => {
      const ctx = stepContext(context(receiver, "rB", undefined), 1)
      assert.deepEqual((await notifyUnacked(ctx, initialState())).errors, {})
      return 0
    }, receiver)
  const runs = { runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude", connected: true }] }
  orca({ ...runs, send_fails: true })
  const sent = await machine(withoutRun(sendArgs()))
  assert.equal(sent.value.code, "REQUEST-SEND-FAIL")
  assert.equal(sent.value.id, "R1")
  const stale = record(receiver, "R1")
  stale.created_at = "2020-01-01T00:00:00.000Z"
  writeFileSync(join(receiver, ".orch/state/requests/R1.json"), JSON.stringify(stale))
  orca(runs)
  const delivery = await tick()
  assert.doesNotMatch(delivery.stdout + delivery.stderr, /REQUEST-NO-ACK|NOTICE-FAIL/)
  assert.equal(record(receiver, "R1").delivery_state, "delivered")
  assert.equal(sends().length, 1)

  const accepted = await cli(["accept", "R1", "--repo", receiver])
  assert.equal(accepted.status, 0)
  assert.equal(noticeHead(accepted.stdout.trim()), "REQUEST-ACCEPTED R1 to=- REQ1 「로그인 고침」")
  // 번호는 저장소마다 따로 매기므로, 다른 저장소에서 답해도 안내한 완료 명령이 받은 저장소를 가리킨다
  assert.ok(accepted.stdout.includes(`orch request done 1 --repo ${receiver} --scope-version <버전> --result-file <JSON>`), accepted.stdout)
  assert.equal(accepted.stderr, "")
  const proposal = ["propose-scope", "R1", "--to", receiver, "--repo", sender, "--proposal-id", "a", "--scope-version", "1", "--body-file", join(tmp, "body.md"), "--json"]
  assert.equal((await machine([...proposal, "--run", "rA"])).value.code, "REQUEST-UNKNOWN")
  assert.equal((await machine(proposal)).value.scope_proposals[0].decision, "pending")
  assert.equal((await machine(["answer-scope", "R1", "--repo", receiver, "--proposal-id", "a", "--decision", "accept", "--reason", "검토 결과", "--json"])).value.scope_version, 2)
  await tick()
  assert.deepEqual(record(receiver, "R1").pending_scope_notices, [])
  assert.equal(sends().length, 2)
  assert.equal((await machine(["mark-scope-applied", "R1", "--repo", receiver, "--scope-version", "2"])).code, 0)

  const file = join(tmp, "result.json")
  writeFileSync(file, JSON.stringify({ merged_prs: [], deployment: "not_required", summary: "로그인 수정" }))
  const done = await machine(["done", "R1", "--repo", receiver, "--scope-version", "2", "--result-file", file, "--no-knowledge", "점검했다", "--json"])
  assert.equal(done.value.state, "done")
  assert.equal(done.stderr, "")
  assert.deepEqual((await machine(withoutRun(getArgs(["--id", "R1"])))).value, done.value)
  assert.deepEqual(record(receiver, "R1").pending_replies, [])
  assert.equal(board(receiver)[0].status, "done")
  assert.equal(board(sender)[0].status, "done")
  assert.equal(sends().length, 2)
})

test("Run 없는 요청은 마지막 PR 마무리에서 결과와 보드를 기록하고 답 알림을 쌓지 않는다", async () => {
  assert.equal((await machine(withoutRun(sendArgs()))).code, 0)
  const url = "https://github.com/example/receiver/pull/1"
  const finished = await call(() => {
    const snapshot = readRequestStrict(receiver, 1)!
    recordRequestPr(snapshot, { url, merge_commit: "a".repeat(40), deployment: "not_required", deploy_commit: null })
    const done = finishDeliveryRequest(snapshot, "PR 머지", "rB", () => true)
    assert.ok(done?.ok)
    assert.equal(done.target, null)
    assert.equal(done.skipped, undefined)
    return 0
  }, receiver)
  assert.equal(finished.code, 0, finished.stderr)
  const result = (await machine(withoutRun(getArgs(["--id", "R1"])))).value
  assert.equal(result.state, "done")
  assert.deepEqual(result.result.merged_prs, [url])
  assert.deepEqual(record(receiver, "R1").pending_replies, [])
  assert.equal(board(receiver)[0].status, "done")
  assert.equal(sends().length, 1)
})

test("알림 실패는 번호를 반환하고 보드 실패는 성공 응답의 pending 에 남긴다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }], send_fails: true })
  rmSync(join(receiver, ".orch/board.json"))
  const result = await machine(sendArgs())
  assert.equal(result.code, 1)
  assert.equal(result.value.code, "REQUEST-SEND-FAIL")
  assert.equal(result.value.id, "R1")
  assert.doesNotMatch(result.stderr + result.value.reason, /로그인 오류를 고쳐 달라/)
  const found = await machine(getArgs(["--id", "R1"]))
  assert.equal(found.value.delivery_state, "pending")
  assert.deepEqual(found.value.board.pending, ["to"])
  assert.match(result.stderr, /BOARD-SKIP/)
  assert.equal((await machine(sendArgs())).value.id, "R1")
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }] })
  const next = await machine(sendArgs(["--delivery-id", "approved-2"]))
  assert.equal(next.code, 0)
  assert.equal(next.value.delivery_state, "delivered")
  assert.deepEqual(next.value.board.pending, ["to"])
})

test("없는 메인, 메인 조회 실패, 잘못된 인자와 손상된 기록을 구분한다", async () => {
  orca({})
  const absent = await machine(sendArgs())
  assert.equal(absent.code, 3)
  assert.equal(absent.value.code, "REQUEST-NO-MAIN")
  assert.equal(existsSync(join(receiver, ".orch/state/requests/seq.json")), false)
  orca({ runs: 3 })
  const broken = await machine(sendArgs())
  assert.equal(broken.code, 1)
  assert.equal(broken.value.code, "REQUEST-MAIN-UNKNOWN")
  const blankRun = await machine(sendArgs(["--run", " "]))
  assert.equal(blankRun.code, 2)
  assert.equal(blankRun.value.code, "REQUEST-USAGE")
  assert.equal((await machine(getArgs(["--id", "R1", "--delivery-id", "x"]))).code, 2)
  assert.equal((await machine(getArgs(["--id", "R1", "--after-version", "-1"]))).code, 2)
  const unknown = await machine(getArgs(["--id", "R1"]))
  assert.equal(unknown.code, 3)
  assert.equal(unknown.value.code, "REQUEST-UNKNOWN")
  const missingRepo = await machine(getArgs(["--id", "R1", "--to", join(tmp, "missing")]))
  assert.equal(missingRepo.code, 2)
  assert.equal(missingRepo.value.code, "REQUEST-USAGE")
  assert.match(missingRepo.value.reason, /이름 missing 의 후보가 없다/)
  writeFileSync(join(receiver, ".orch/state/requests/R1.json"), '{"id": "R1"}')
  assert.equal((await machine(getArgs(["--id", "R1"]))).value.code, "REQUEST-IO-FAIL")
  assert.equal((await machine(getArgs(["--delivery-id", "x"]))).code, 1)
  assert.equal((await machine(sendArgs())).value.code, "REQUEST-IO-FAIL")
  assert.equal(existsSync(join(receiver, ".orch/state/requests/seq.json")), false)
})

test("받는 메인은 본문을 읽고 옛 파일은 전송 완료와 최초 버전으로 읽는다", async () => {
  const legacy = await cli(["send", "--to", receiver, "--repo", sender, "--run", "rA", "--tit", "기존 요청", "--body", "--json"])
  assert.equal(legacy.status, 0, legacy.stderr)
  assert.equal(legacy.stdout.trim(), `REQUEST-SENT R1 repo=${receiver} main=rB REQ1 「기존 요청」`)
  const old = record(receiver, "R1")
  delete old.response_version
  delete old.board.pending
  old.state = "done"
  writeFileSync(join(receiver, ".orch/state/requests/R1.json"), JSON.stringify(old))
  const from = await machine(getArgs(["--id", "R1"]))
  assert.equal(from.value.delivery_id, null)
  assert.equal(from.value.delivery_state, "delivered")
  assert.equal(from.value.response_version, 1)
  assert.deepEqual(from.value.board.pending, [])
  assert.equal(from.value.body, undefined)
  assert.equal(from.value.result, null)
  assert.equal(from.value.scope_version, 1)
  assert.equal(from.value.scope_body, "--json")
  const receiverArgs = ["get", "--repo", receiver, "--id", "R1", "--json"]
  assert.equal((await machine(receiverArgs)).value.body, "--json")
  orca({ caller: "rA", runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }] })
  assert.equal((await machine(receiverArgs)).value.code, "NOT-MAIN")
})

test("같은 보류 답의 재시도는 응답 버전과 알림을 그대로 둔다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const answer = ["hold", "--id", "R1", "--repo", receiver, "--reason", "검토 중"]
  assert.equal((await request(answer)).code, 0)
  const before = (await machine(getArgs(["--id", "R1"]))).value
  assert.equal(before.state, "held")
  assert.equal(before.reason, "검토 중")
  assert.equal((await request(answer)).code, 0)
  const same = (await machine(getArgs(["--id", "R1", "--after-version", String(before.response_version)]))).value
  assert.equal(same.changed, false)
  assert.equal(sends().length, 2)
})

test("같은 요청의 범위 제안은 수락과 적용 뒤에만 완료할 수 있다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const body = join(tmp, "scope.md")
  writeFileSync(body, "모바일 로그인도 고친다\n")
  const proposal = (id: string, version = "1") => [
    "propose-scope",
    "R1",
    "--to",
    receiver,
    "--repo",
    sender,
    "--run",
    "rA",
    "--proposal-id",
    id,
    "--scope-version",
    version,
    "--body-file",
    body,
    "--json",
  ]
  const answer = (id: string, decision: string) => ["answer-scope", "R1", "--repo", receiver, "--proposal-id", id, "--decision", decision, "--reason", "검토 결과", "--json"]
  assert.equal((await machine([...proposal("wrong"), "--run", "other"])).value.code, "REQUEST-UNKNOWN")
  const first = (await machine(proposal("a"))).value
  assert.equal(first.scope_body, "로그인 오류를 고쳐 달라")
  assert.equal(first.scope_proposals[0].decision, "pending")
  assert.deepEqual((await machine(proposal("a"))).value, first)
  writeFileSync(body, "다른 내용")
  assert.equal((await machine(proposal("a"))).value.code, "REQUEST-SCOPE-CONFLICT")
  assert.equal((await machine(proposal("b"))).code, 0)
  assert.equal((await machine(proposal("c"))).code, 0)
  assert.equal((await machine(answer("c", "reject"))).value.scope_version, 1)
  const accepted = (await machine(answer("a", "accept"))).value
  assert.equal(accepted.scope_body, "모바일 로그인도 고친다")
  assert.equal(accepted.scope_version, 2)
  assert.deepEqual(
    accepted.scope_proposals.map((p: Json) => p.decision),
    ["accepted", "rejected", "rejected"],
  )
  assert.deepEqual((await machine(answer("a", "accept"))).value, accepted)
  assert.equal((await machine(answer("a", "reject"))).value.code, "REQUEST-SCOPE-CONFLICT")
  assert.equal((await machine(proposal("stale"))).value.code, "REQUEST-SCOPE-VERSION-MISMATCH")
  const file = join(tmp, "result.json")
  const result = { merged_prs: [], deployment: "not_required", summary: "설정 위치를 확인했다" }
  writeFileSync(file, JSON.stringify(result))
  const done = (version: string) => ["done", "R1", "--repo", receiver, "--scope-version", version, "--result-file", file, "--no-knowledge", "점검했다", "--json"]
  assert.equal((await machine(done("1"))).value.code, "REQUEST-SCOPE-VERSION-MISMATCH")
  assert.equal((await machine(done("2"))).value.code, "REQUEST-SCOPE-NOT-APPLIED")
  assert.equal(board(receiver)[0].status, "wait")
  const apply = ["mark-scope-applied", "R1", "--repo", receiver, "--scope-version", "2"]
  const applied = (await machine(apply)).value
  assert.deepEqual((await machine(apply)).value, applied)
  assert.equal((await machine(proposal("pending", "2"))).code, 0)
  const finished = (await machine(done("2"))).value
  assert.equal(finished.state, "done")
  assert.deepEqual(finished.result, { ...result, summary: `${result.summary}\n\n지식 후보:\n- 지식 후보 없음: 점검했다` })
  assert.equal(finished.scope_proposals.at(-1).decision, "rejected")
  assert.equal((await machine(proposal("closed", "2"))).value.code, "REQUEST-CLOSED")
})

test("배포가 미확인인 연동 요청은 성공 대신 결과와 실패 이유를 남길 수 있다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const file = join(tmp, "result.json")
  const result = { merged_prs: [], deployment: "unknown", summary: "배포를 확인하지 못했다" }
  writeFileSync(file, JSON.stringify(result))
  const args = ["R1", "--repo", receiver, "--scope-version", "1", "--result-file", file, "--no-knowledge", "점검했다", "--json"]
  assert.equal((await machine(["done", ...args])).value.code, "REQUEST-RESULT-UNCONFIRMED")
  const failed = (await machine(["fail", ...args, "--reason", "배포 실패"])).value
  assert.equal(failed.state, "failed")
  assert.equal(failed.reason, "배포 실패")
  assert.deepEqual(failed.result, { ...result, summary: `${result.summary}\n\n지식 후보:\n- 지식 후보 없음: 점검했다` })
})

test("연동 요청의 done 에서 범위 버전을 빼면 버전 불일치가 아니라 사용 오류(종료 코드 2)로 알리고 요청은 그대로 둔다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const file = join(tmp, "result.json")
  writeFileSync(file, JSON.stringify({ merged_prs: [], deployment: "not_required", summary: "설정 위치를 확인했다" }))
  const missing = await machine(["done", "R1", "--repo", receiver, "--result-file", file, "--json"])
  assert.equal(missing.code, 2)
  assert.equal(missing.value.code, "REQUEST-USAGE")
  assert.equal(missing.value.id, "R1")
  assert.match(missing.value.reason, /--scope-version/)
  const text = await request(["done", "--id", "R1", "--repo", receiver, "--result-file", file])
  assert.equal(text.code, 2, text.lines.join("\n") + text.stderr)
  assert.match(text.stderr, /--scope-version/)
  assert.equal((await machine(getArgs(["--id", "R1"]))).value.state, "sent")
})

test("연동 요청의 done 에서 deployment 에 허용되지 않은 값을 주면 틀린 칸과 허용 값을 사용 오류로 알리고 요청은 그대로 둔다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const file = join(tmp, "result.json")
  writeFileSync(file, JSON.stringify({ merged_prs: [], deployment: "해당 없음", summary: "배포하지 않는다" }))
  const args = ["done", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", file, "--no-knowledge", "점검했다"]
  const rejected = await machine([...args, "--json"])
  assert.equal(rejected.code, 2)
  assert.equal(rejected.value.code, "REQUEST-USAGE")
  assert.match(rejected.value.reason, /deployment/)
  assert.match(rejected.value.reason, /success, not_required, unknown/)
  assert.match(rejected.value.reason, /PR URL/)
  const text = await request(["done", "--id", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", file, "--no-knowledge", "점검했다"])
  assert.equal(text.code, 2, text.lines.join("\n") + text.stderr)
  assert.match(text.stderr, /deployment/)
  assert.match(text.stderr, /success, not_required, unknown/)
  assert.equal((await machine(getArgs(["--id", "R1"]))).value.state, "sent")
})

test("Run 없는 세션도 요청을 보내고, 답 알림 대신 받는 저장소 요청 목록에서 확인하라고 알린다", async () => {
  const r = await request(["send", "--to", receiver, "--title", "로그인 고침", "--body", "본문", "--repo", sender])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${receiver} main=rB REQ1 「로그인 고침」`)
  assert.ok(r.lines[1].includes("Run 이 없어 답 알림은 오지 않는다"), r.lines.join("\n"))
  assert.ok(r.lines[1].includes(`request list --repo ${receiver}`), r.lines.join("\n"))
  assert.ok(r.lines[1].includes("request get"), r.lines.join("\n"))
  assert.equal(record(receiver, "R1").from.run, null)
  const notice = sends().find((argv) => argv.some((a) => a.startsWith("새 요청 · ")))
  assert.ok(
    notice?.some((a) => a.includes("Run 없는 세션")),
    JSON.stringify(notice),
  )
  assert.match(JSON.stringify(board(receiver)[0]), /Run 없는 세션/)
})

test("Run 없는 세션이 보낸 요청에 메인이 답하면 알림은 보내지 않고 상태만 바꾼다", async () => {
  await request(["send", "--to", receiver, "--title", "로그인 고침", "--body", "본문", "--repo", sender])
  const before = sends().length
  const r = await request(["accept", "--id", "R1", "--repo", receiver])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.ok(r.lines[0].startsWith("REQUEST-NOTIFY-SKIP R1 "), r.lines.join("\n"))
  assert.ok(r.lines[0].includes("request get"), r.lines.join("\n"))
  assert.equal(r.lines[1], "REQUEST-ACCEPTED R1 to=- REQ1 「로그인 고침」")
  assert.equal(sends().length, before)
  assert.equal(record(receiver, "R1").state, "accepted")
  assert.equal((await request(["list", "--repo", receiver])).lines[0], "REQUEST R1 accepted from=sender REQ1 「로그인 고침」")
})

test("orch request send 는 Run 에 묶이지 않은 셸에서도 --run 없이 보낸다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude", connected: true }], no_run: true })
  const r = await cli(["send", "--to", receiver, "--title", "로그인 고침", "--body", "본문"])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /REQUEST-SENT R1 /)
  assert.equal(record(receiver, "R1").from.run, null)
})

test("Run 없는 송신자는 안내된 request get 으로 받는 저장소의 답과 이유를 읽는다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude", connected: true }], no_run: true })
  assert.equal((await cli(["send", "--to", receiver, "--title", "로그인 고침", "--body", "본문"])).status, 0)
  assert.equal((await request(["reject", "--id", "R1", "--reason", "이미 하는 일", "--repo", receiver])).code, 0)
  const got = await machine(["get", "--repo", receiver, "--id", "R1", "--json"])
  assert.equal(got.code, 0, got.stderr)
  assert.equal(got.value.state, "rejected")
  assert.equal(got.value.reason, "이미 하는 일")
})

test("다른 저장소의 메인에게 요청 번호를 붙여 보내고 양쪽 보드에 항목을 만든다", async () => {
  const r = await send()
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.deepEqual(r.lines, [`REQUEST-SENT R1 repo=${receiver} main=rB REQ1 「로그인 고침」`])
  const saved = record(receiver, "R1")
  assert.equal(saved.state, "sent")
  assert.deepEqual(saved.from, { repo: sender, run: "rA", terminal: null })
  const sent = sends()
  assert.equal(sent.length, 1)
  assert.equal(sent[0][sent[0].indexOf("--to") + 1], "run:rB")
  assert.match(sent[0][sent[0].indexOf("--body") + 1], /로그인 오류를 고쳐 달라/)
  assert.match(JSON.parse(sent[0][sent[0].indexOf("--payload") + 1]).source, /^orch-request$/)
  const mine = board(receiver)
  assert.deepEqual(
    mine.map((item) => [item.id, item.status]),
    [["req-receiver-1", "wait"]],
  )
  assert.equal(mine[0].title, "로그인 고침")
  assert.equal(mine[0]["request-from"], "sender")
  assert.equal(mine[0].stages, "merge=1", "받은 항목에 기본 단계를 넣는다")
  assert.ok(mine[0].details.some((line: { text: string }) => line.text === "1. PR 머지"))
  const theirs = board(sender)
  assert.deepEqual(
    theirs.map((item) => [item.id, item.status]),
    [["req-receiver-1", "wait"]],
  )
  assert.equal(theirs[0].title, "로그인 고침")
  assert.equal(theirs[0]["request-to"], "receiver")
  assert.equal(theirs[0].stages, "merge=1", "보낸 쪽 대기 항목도 「진행률 없음」 이 되지 않는다")
  // 알림 제목과 본문은 REQ<n> 「제목」 을 쓴다. payload 의 요청 식별자는 R1 그대로다
  const payload = JSON.parse(sent[0][sent[0].indexOf("--payload") + 1])
  assert.equal(payload.request, "R1")
  assert.match(sent[0].join(" "), /새 요청 · sender 가 보냄 · REQ1 「로그인 고침」/)
  assert.match(sent[0][sent[0].indexOf("--body") + 1], /REQ1 「로그인 고침」/)
  assert.match(sent[0][sent[0].indexOf("--body") + 1], / request accept 1 --repo /)
  // 번호는 받는 저장소마다 이어진다
  assert.deepEqual((await send()).lines, [`REQUEST-SENT R2 repo=${receiver} main=rB REQ2 「로그인 고침」`])
})

test("알림 전용 요청(--notice)은 받는 메인에게 메시지만 보내고 번호, 기록, 양쪽 보드 항목을 만들지 않는다", async () => {
  const r = await send(["--notice"])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.deepEqual(r.lines, [`REQUEST-NOTICE-SENT repo=${receiver} main=rB 「로그인 고침」`])
  const sent = sends()
  assert.equal(sent.length, 1)
  assert.equal(sent[0][sent[0].indexOf("--to") + 1], "run:rB")
  assert.equal(sent[0][sent[0].indexOf("--subject") + 1], "알림 · sender 가 보냄 · 「로그인 고침」")
  assert.match(sent[0][sent[0].indexOf("--body") + 1], /로그인 오류를 고쳐 달라\n\n답하지 않아도 되는 알림이다/)
  const payload = JSON.parse(sent[0][sent[0].indexOf("--payload") + 1])
  assert.equal(payload.kind, "REQUEST-NOTICE")
  assert.equal(payload.request, undefined)
  assert.equal(existsSync(join(receiver, ".orch/state/requests")), false)
  assert.deepEqual(board(receiver), [])
  assert.deepEqual(board(sender), [])
  // 알림은 번호를 쓰지 않으므로 다음 요청이 R1 을 받는다
  assert.deepEqual((await send()).lines, [`REQUEST-SENT R1 repo=${receiver} main=rB REQ1 「로그인 고침」`])
})

test("알림 전용 요청이 거절되면 기록 없이 REQUEST-SEND-FAIL 과 1 로 끝나고, 답 명령과 연동 전송에는 --notice 를 받지 않는다", async () => {
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rB", coordinator_handle: "tB" },
    ],
    terminals: [{ handle: "tB", agentIdentity: "claude" }],
    send_fails: true,
  })
  const failed = await send(["--notice"])
  assert.equal(failed.code, 1)
  assert.match(failed.lines[0], /^REQUEST-SEND-FAIL /)
  assert.equal(existsSync(join(receiver, ".orch/state/requests")), false)
  assert.deepEqual(board(sender), [])
  const answer = await request(["accept", "--id", "1", "--repo", receiver, "--notice"])
  assert.equal(answer.code, 2)
  assert.match(answer.stderr, /--notice 는 연동\(--json\)이 아닌 send 에만 준다/)
  const linked = await machine([...sendArgs(), "--notice"])
  assert.equal(linked.code, 2)
  assert.equal(linked.value.code, "REQUEST-USAGE")
})

const SKIP_BODY = "저장 버튼의 문구를 바꿔 달라.\n다시 묻지 않아도 된다."
const QUOTED_BODY = `저장 버튼의 문구를 바꿔 달라.\n\n> 이건 바로 반영해 줘\n\n다시 묻지 않아도 된다.`
const sendBodyText = (body: string, extra: string[] = []) => request(["send", "--to", receiver, "--title", "문구 고침", "--body", body, "--repo", sender, "--run", "rA", ...extra])
const sentBody = (at = 0) => sends()[at][sends()[at].indexOf("--body") + 1]

const nothingSent = () => {
  assert.deepEqual(sends(), [])
  assert.equal(existsSync(join(receiver, ".orch/state/requests")), false)
  assert.deepEqual(board(receiver), [])
  assert.deepEqual(board(sender), [])
}

test("인용 없이 확인을 생략하라는 요청과 알림은 걸린 문장을 보이고 3 으로 끝나며 기록과 메시지를 만들지 않는다", async () => {
  for (const extra of [[], ["--notice"]]) {
    const refused = await sendBodyText(SKIP_BODY, extra)
    assert.equal(refused.code, 3, refused.stdout + refused.stderr)
    assert.match(refused.stdout, /^REQUEST-CONSENT-UNQUOTED .*「다시 묻지 않아도 된다\.」\. 다음: 아직 보내지 않았다\..*원문 그대로/)
  }
  const titled = await request(["send", "--to", receiver, "--title", "확인 없이 머지해 줘", "--body", "문구를 고친다", "--repo", sender, "--run", "rA"])
  assert.equal(titled.code, 3)
  assert.match(titled.stdout, /「확인 없이 머지해 줘」/)
  nothingSent()
})

test("인용 없이 확인을 생략하라는 연동 전송은 JSON 으로 거절하고 번호를 잡지 않는다", async () => {
  writeFileSync(join(tmp, "body.md"), SKIP_BODY)
  const refused = await machine(sendArgs())
  assert.equal(refused.code, 3)
  assert.deepEqual(Object.keys(refused.value), ["code", "reason"])
  assert.equal(refused.value.code, "REQUEST-CONSENT-UNQUOTED")
  assert.match(refused.value.reason, /「다시 묻지 않아도 된다\.」.*그 문장을 빼거나.*원문 그대로/)
  nothingSent()
})

test("받는 메인이 없어도 인용 없는 확인 생략 요청은 세션을 열기 전에 거절한다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", connected: true }] })
  const refused = await sendBodyText(SKIP_BODY)
  assert.equal(refused.code, 3)
  assert.match(refused.stdout, /^REQUEST-CONSENT-UNQUOTED /)
  assert.doesNotMatch(refused.stdout, /MAIN-OPEN/)
  nothingSent()
})

test("사용자의 말을 인용한 확인 생략 요청은 보내고 받는 글에 인용을 확인하라는 줄을 붙인다", async () => {
  const sent = await sendBodyText(QUOTED_BODY)
  assert.equal(sent.code, 0, sent.stdout + sent.stderr)
  assert.match(sentBody(), /다시 묻지 않아도 된다\.\n\n확인할 것: .*받은 메인이 확인한다\.\n\n답\(/)
  assert.equal(record(receiver, "R1").body, QUOTED_BODY)
  assert.equal((await sendBodyText(QUOTED_BODY, ["--notice"])).code, 0)
  assert.match(sentBody(1), /확인할 것: .*\n\n답하지 않아도 되는 알림이다/)
  writeFileSync(join(tmp, "body.md"), QUOTED_BODY)
  assert.equal((await machine(sendArgs())).code, 0)
  assert.match(sentBody(2), /확인할 것: /)
})

test("화면을 바꾸는 요청에는 앞뒤 사진을 승인받으라는 줄만 붙인다", async () => {
  assert.equal((await sendBodyText("보드 화면의 버튼 색을 바꿔 달라")).code, 0)
  assert.match(sentBody(), /화면을 바꾸는 요청이면: 앞뒤 사진을 사용자에게 먼저 보이고 승인받은 뒤 올린다\./)
  assert.doesNotMatch(sentBody(), /확인할 것: /)
  assert.equal((await sendBodyText("로그 형식을 바꿔 달라. 이미 물은 질문은 다시 묻지 않는다")).code, 0)
  assert.doesNotMatch(sentBody(1), /확인할 것: |화면을 바꾸는 요청이면/)
})

test("메인이 곧바로 거절해도 보낸 쪽의 첫 보드 쓰기가 그 답을 덮지 않는다", async () => {
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rB", coordinator_handle: "tB" },
    ],
    terminals: [
      { handle: "tA", agentIdentity: "claude" },
      { handle: "tB", agentIdentity: "claude" },
    ],
    reject_on_request: receiver,
  })
  const r = await send()
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  // 알림을 보내는 동안 요청 잠금이 쥐어져 있어, 곧바로 온 답은 보낸 쪽의 첫 보드 쓰기가 끝난 뒤에야 잠금을 얻는다
  assert.equal(readFileSync(join(tmp, "notice-lock"), "utf8"), "true")
  const rejected = await request(["reject", "--id", "R1", "--reason", "이미 하는 일", "--repo", receiver])
  assert.equal(rejected.code, 0, rejected.lines.join("\n") + rejected.stderr)
  assert.equal(record(receiver, "R1").state, "rejected")
  for (const repo of [receiver, sender]) {
    const item = board(repo)[0]
    assert.equal(item.status, "done", JSON.stringify(item))
    assert.ok(
      item.details.some((d: unknown) => /요청 거절: 이미 하는 일/.test(typeof d === "string" ? d : (d as Json).text)),
      JSON.stringify(item),
    )
  }
})

test("같은 저장소 안의 요청은 보드 항목 하나만 만든다", async () => {
  register(sender, "rS")
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rS", coordinator_handle: "tS" },
    ],
    terminals: [
      { handle: "tA", agentIdentity: "claude" },
      { handle: "tS", agentIdentity: "codex" },
    ],
  })
  const r = await request(["send", "--to", sender, "--title", "정리", "--body", "본문", "--repo", sender, "--run", "rA"])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.deepEqual(
    board(sender).map((item) => item.id),
    ["req-sender-1"],
  )
  assert.equal(record(sender, "R1").board.from, null)
  assert.equal(board(sender)[0].title, "정리")
  assert.equal(board(sender)[0]["request-from"], undefined)
})

test("보드를 함께 쓰는 두 저장소의 R1 은 각각 남고 같은 보드에는 이력을 한 번만 쓴다", async () => {
  const file = join(sender, ".orch/board.json")
  const alias = join(tmp, "shared.json")
  symlinkSync(file, alias)
  writeFileSync(join(receiver, ".orch/config.json"), JSON.stringify({ finish: { board: alias } }))
  register(sender, "rA")
  assert.deepEqual((await send()).lines, [`REQUEST-SENT R1 repo=${receiver} main=rB REQ1 「로그인 고침」`])
  const back = await request(["send", "--to", sender, "--title", "다른 요청", "--body", "본문", "--repo", receiver, "--run", "rB"])
  assert.deepEqual(back.lines, [`REQUEST-SENT R1 repo=${sender} main=rA REQ1 「다른 요청」`])
  assert.deepEqual(
    board(sender).map((item) => item.id),
    ["req-receiver-1", "req-sender-1"],
  )
  assert.equal(record(receiver, "R1").board.from, null)
  assert.equal(record(sender, "R1").board.from, null)
  assert.equal((await request(["done", "--id", "R1", "--repo", receiver, "--run", "rB", "--no-knowledge", "점검했다"])).code, 0)
  const [closed, open] = board(sender)
  assert.equal(closed.status, "done")
  assert.equal(open.status, "wait")
  assert.equal(closed.details.filter((d: Json) => d.text.includes("요청 완료")).length, 1)
})

test("같은 id 가 있으면 새 요청과 다음 답의 보드 쓰기가 모두 실패로 표시된다", async () => {
  const file = join(receiver, ".orch/board.json")
  const existing = { items: [{ id: "req-receiver-1", status: "wait", title: "기존 항목" }] }
  writeFileSync(file, JSON.stringify(existing))
  const sent = await send()
  assert.ok(
    sent.lines.some((line) => line.startsWith(`BOARD-FAIL ${receiver} req-receiver-1`)),
    sent.lines.join("\n"),
  )
  assert.deepEqual(board(receiver), existing.items)
  assert.deepEqual(record(receiver, "R1").board.pending, ["to"])
  const answered = await request(["done", "--id", "R1", "--repo", receiver, "--run", "rB", "--no-knowledge", "점검했다"])
  assert.ok(
    answered.lines.some((line) => line.startsWith(`BOARD-FAIL ${receiver} req-receiver-1`)),
    answered.lines.join("\n"),
  )
  assert.deepEqual(board(receiver), existing.items)
  assert.equal(board(sender)[0].status, "done")
})

test("보드가 뒤늦게 생기면 다음 답에서 요청 항목을 끝 상태로 만든다", async () => {
  const file = join(receiver, ".orch/board.json")
  rmSync(file)
  assert.ok((await send()).lines.some((line) => line.startsWith("BOARD-SKIP ")))
  writeFileSync(file, '{"items":[]}')
  assert.deepEqual((await request(["done", "--id", "R1", "--repo", receiver, "--run", "rB", "--no-knowledge", "점검했다"])).lines, ["REQUEST-DONE R1 to=rA REQ1 「로그인 고침」"])
  assert.equal(board(receiver)[0].status, "done")
  assert.deepEqual(record(receiver, "R1").board.pending, [])
})

test("옛 요청은 기록에 있는 req-<n> 항목으로 답한다", async () => {
  assert.equal((await send()).code, 0)
  const file = join(receiver, ".orch/state/requests/R1.json")
  const old = record(receiver, "R1")
  old.board = { to: "req-1", from: "req-receiver-1" }
  writeFileSync(file, JSON.stringify(old))
  writeFileSync(join(receiver, ".orch/board.json"), JSON.stringify({ items: [{ ...board(receiver)[0], id: "req-1" }] }))
  assert.deepEqual((await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"])).lines, ["REQUEST-DONE R1 to=rA REQ1 「로그인 고침」"])
  assert.deepEqual(
    board(receiver).map((item) => [item.id, item.status]),
    [["req-1", "done"]],
  )
})

test("맡는 메인이 없으면 받는 저장소와 제목과 에이전트를 보여 주고 사용자에게 묻는다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", connected: true }] })
  const r = await send()
  assert.equal(r.code, 3)
  assert.equal(r.lines[0], `REQUEST-NO-MAIN ${receiver}`)
  assert.equal(r.lines[1], `MAIN-OPEN-ASK repo=${receiver} kind=요청 agent=? 「로그인 고침」`)
  assert.ok(r.lines[2].startsWith("MAIN-OPEN-WITH "))
  assert.match(r.lines[2], /--open-main '' --agent ''$/)
  assert.deepEqual(launches(), [])
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(receiver, ".orch/state/requests/R1.json")), false)
  assert.ok(!existsSync(openedFile()))
  assert.deepEqual(board(receiver), [])
  assert.equal((await send(["--open-main", " "])).code, 2)
  assert.equal((await send(["--open-main", "열어 주세요"])).code, 2)
  assert.equal((await cli(["list", "--open"])).status, 0)
})

function launches(): string[][] {
  const file = join(tmp, "launches.jsonl")
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row))
    : []
}

function openedFile(): string {
  return join(receiver, ".orch/state/main-open.json")
}

function openingScene(agentIdentity: string | null = "claude", target: Json = { handle: "tB", connected: true }): Json {
  env.ORCA_AGENT_PANE = "tab:leaf"
  env.ORCA_TERMINAL_HANDLE = "tA"
  return {
    terminals: [{ handle: "tA", tabId: "tab", leafId: "leaf", agentIdentity, connected: true }, target],
    runs: [{ id: "rB", coordinator_handle: "tB" }],
  }
}

function fastClock(afterSleep?: (elapsed: number) => void): OpenMainClock {
  let elapsed = 0
  return {
    now: () => Date.parse("2026-12-21T03:00:00Z") + elapsed,
    sleep: (ms) => {
      elapsed += ms
      afterSleep?.(elapsed)
    },
  }
}

const approved = ["--open-main", "열어 주세요"]

function requestWithClock(timing: OpenMainClock, options = approved, body = "첫 줄\n둘째 줄의 작은따옴표 '와 큰따옴표 \""): ReturnType<typeof request> {
  return request(["send", "--to", receiver, "--repo", sender, "--run", "rA", "--title", "원래 제목", "--body", body, ...options], sender, timing)
}

test("승인한 명령 한 번에서 원래 제목과 여러 줄 본문으로 요청을 보낸다", async () => {
  orca(openingScene())
  const waiting = fastClock((elapsed) => {
    if (elapsed === 5_000) orca(openingScene("claude", { handle: "tB", agentIdentity: "claude", connected: true }))
  })
  const result = await requestWithClock(waiting)
  assert.equal(result.code, 0, result.lines.join("\n"))
  assert.match(result.lines[0], /^MAIN-OPEN-WAIT tB agent=claude$/)
  assert.equal(record(receiver, "R1").title, "원래 제목")
  assert.equal(record(receiver, "R1").body, "첫 줄\n둘째 줄의 작은따옴표 '와 큰따옴표 \"")
  assert.equal(sends().length, 1)
  assert.equal(launches().length, 1)
  const launch = launches()[0]
  assert.deepEqual(launch.slice(0, 8), ["agent", "launch", "--agent", "claude", "--worktree", `path:${receiver}`, "--surface", "terminal"])
  const prompt = launch[launch.indexOf("--prompt") + 1]
  for (const word of ["foreman 스킬", "run-current", "run-create", "loop start", "MAIN-EXISTS", "이어받은 worker"]) assert.ok(prompt.includes(word))
  assert.doesNotMatch(prompt, /원래 제목|첫 줄/)
  assert.ok(!existsSync(openedFile()))
})

test("사용자가 승인하기 전에 메인이 생기면 알림을 번호 없이 보내고 세션은 열지 않는다", async () => {
  orca(openingScene("codex"))
  const asked = await requestWithClock(fastClock(), ["--notice"])
  assert.match(asked.lines[1], /kind=알림 agent=codex/)
  orca(openingScene("codex", { handle: "tB", agentIdentity: "claude", connected: true }))
  const sent = await requestWithClock(fastClock(), [...approved, "--notice"])
  assert.match(sent.lines[0], /^REQUEST-NOTICE-SENT /)
  assert.equal(sent.code, 0)
  assert.deepEqual(launches(), [])
  assert.equal(sends().length, 1)
  assert.ok(!existsSync(join(receiver, ".orch/state/requests")))
})

test("등록되지 않은 저장소와 worker 는 승인 옵션을 줘도 세션을 열지 않는다", async () => {
  orca({ ...openingScene(), unregistered: true })
  const unregistered = await requestWithClock(fastClock(), approved)
  assert.equal(unregistered.code, 3)
  assert.equal(unregistered.lines[1], `MAIN-OPEN-UNREGISTERED ${receiver}`)
  orca(openingScene())
  await call(() => {
    recordLaunch(sender, { dispatch: "ctx_worker", worktree: sender, run: "rA", terminal: "tA" })
    return 0
  }, sender)
  const worker = await requestWithClock(fastClock(), approved)
  assert.equal(worker.code, 3)
  assert.match(worker.lines[1], /코디네이터에게 알린다/)
  assert.ok(![...worker.lines, ...unregistered.lines].some((line) => line.startsWith("MAIN-OPEN-ASK ")))
  assert.deepEqual(launches(), [])
  assert.ok(!existsSync(openedFile()))
})

test("다른 에이전트와 모델로 승인해 열고 살아 있는 세션을 다음 전송이 이어 기다린다", async () => {
  orca(openingScene())
  const failed = await requestWithClock(fastClock(), [...approved, "--agent", "codex", "--model", "선택 모델"])
  assert.equal(failed.code, 1)
  assert.match(failed.lines[1], /^MAIN-OPEN-TIMEOUT tB step=opened$/)
  assert.doesNotMatch(failed.lines.join("\n"), /--open-main|MAIN-OPEN-ASK/)
  assert.equal(launches().length, 1)
  assert.deepEqual(launches()[0].slice(2, 6), ["--agent", "codex", "--model", "선택 모델"])
  assert.equal(JSON.parse(readFileSync(openedFile(), "utf8")).agent_seen, false)
  assert.deepEqual(board(receiver), [])
  assert.equal(sends().length, 0)
  const mismatch = await requestWithClock(fastClock(), [...approved, "--agent", "claude"])
  assert.equal(mismatch.code, 3)
  assert.equal(mismatch.lines[0], "MAIN-OPEN-OTHER tB agent=codex")
  const sent = await requestWithClock(
    fastClock(() => orca(openingScene("claude", { handle: "tB", agentIdentity: "codex", connected: true }))),
    [],
  )
  assert.equal(sent.code, 0)
  assert.match(sent.lines[0], /^MAIN-OPEN-WAIT /)
  assert.equal(launches().length, 1)
  assert.equal(sends().length, 1)
})

test("Orca 가 열기 결과를 모른다고 알리면 해당 탭을 확인한 승인으로만 다시 연다", async () => {
  orca({ ...openingScene(), launch: "unknown-envelope" })
  const missing = await requestWithClock(fastClock())
  assert.equal(missing.code, 1)
  assert.match(missing.lines[0], /^MAIN-OPEN-UNKNOWN .*응답 끊김/)
  const { opened_at } = JSON.parse(readFileSync(openedFile(), "utf8"))
  assert.equal(JSON.parse(readFileSync(openedFile(), "utf8")).terminal, null)
  const old = await requestWithClock(fastClock())
  assert.equal(old.code, 1)
  assert.match(old.lines[0], /^MAIN-OPEN-UNKNOWN /)
  assert.ok(old.lines.join("\n").includes(`--after-unknown ${opened_at}`))
  assert.equal(launches().length, 1)
  assert.equal(sends().length, 0)
  orca(openingScene())
  const retry = await requestWithClock(
    fastClock(() => orca(openingScene("claude", { handle: "tB", agentIdentity: "claude", connected: true }))),
    [...approved, "--after-unknown", opened_at],
  )
  assert.equal(retry.code, 0)
  assert.equal(launches().length, 2)
  assert.equal(sends().length, 1)
})

test("열기가 거절되면 연 세션 기록을 지우고 요청을 보내지 않는다", async () => {
  orca({ ...openingScene(), launch: "rejected" })
  const denied = await requestWithClock(fastClock())
  assert.equal(denied.code, 1)
  assert.match(denied.lines[0], /^MAIN-OPEN-FAIL .*열기 거절/)
  assert.ok(!existsSync(openedFile()))
  assert.equal(sends().length, 0)
  assert.deepEqual(board(receiver), [])
})

test("기다리며 에이전트를 확인한 뒤 에이전트가 끝나거나 탭이 사라지면 다시 묻는다", async () => {
  const shell = { handle: "tB", agentIdentity: "claude", connected: true }
  orca({ ...openingScene("claude", shell), runs: [{ id: "other", coordinator_handle: "tB" }] })
  const stopped = await requestWithClock(fastClock())
  assert.equal(stopped.code, 1)
  assert.match(stopped.lines[1], /^MAIN-OPEN-TIMEOUT tB step=run$/)
  assert.equal(JSON.parse(readFileSync(openedFile(), "utf8")).agent_seen, true)
  for (const remaining of [
    { handle: "tB", connected: true },
    { handle: "tGone", connected: true },
  ]) {
    orca(openingScene("claude", remaining))
    const asked = await requestWithClock(fastClock(), [])
    assert.equal(asked.code, 3)
    assert.match(asked.lines[1], /^MAIN-OPEN-ASK .*agent=claude/)
  }
  assert.equal(launches().length, 1)
  assert.equal(sends().length, 0)
})

test("세션 기록이 깨지면 새로 열지 않고 확인할 파일을 알린다", async () => {
  orca(openingScene("codex"))
  writeFileSync(openedFile(), '{"terminal":')
  const stopped = await requestWithClock(fastClock())
  assert.equal(stopped.code, 1)
  assert.equal(stopped.lines[0], `MAIN-OPEN-UNKNOWN 연 세션 기록을 확인한다 ${openedFile()}`)
  assert.equal(readFileSync(openedFile(), "utf8"), '{"terminal":')
  assert.deepEqual(launches(), [])
  assert.equal(sends().length, 0)
})

test("연동 전송에는 열기 옵션을 함께 줄 수 없다", async () => {
  orca(openingScene("codex"))
  const linked = await machine([...sendArgs(), ...approved])
  assert.equal(linked.code, 2)
  assert.match(linked.value.reason, /메인 열기 옵션/)
  assert.deepEqual(launches(), [])
})

test("막 연 터미널이 목록에 늦게 나타나도 같은 세션을 기다리고 다시 열지 않는다", async () => {
  orca(openingScene())
  assert.equal((await requestWithClock(fastClock())).code, 1)
  orca(openingScene("claude", { handle: "tOther", connected: true }))
  const result = await requestWithClock(
    fastClock(() => orca(openingScene("claude", { handle: "tB", connected: true, agentIdentity: "claude" }))),
    approved,
  )
  assert.equal(result.code, 0, result.lines.join("\n"))
  assert.match(result.lines[0], /^MAIN-OPEN-WAIT tB /)
  assert.equal(launches().length, 1)
})

test("열기 응답을 잃은 뒤 살아 있는 메인을 찾으면 남은 기록을 정리한다", async () => {
  orca({ ...openingScene(), launch: "unknown-envelope" })
  assert.equal((await requestWithClock(fastClock())).code, 1)
  assert.equal(JSON.parse(readFileSync(openedFile(), "utf8")).terminal, null)
  orca(openingScene("claude", { handle: "tB", connected: true, agentIdentity: "claude" }))
  assert.equal((await requestWithClock(fastClock(), [])).code, 0)
  assert.ok(!existsSync(openedFile()))
})

test("메인 확인이 시간 초과하면 마지막으로 확인한 에이전트와 등록 단계를 구분한다", async () => {
  const shell = { handle: "tB", agentIdentity: "claude", connected: true }
  orca({ ...openingScene("claude", shell), runs: [] })
  const agent = await requestWithClock(fastClock())
  assert.equal(agent.code, 1)
  assert.match(agent.lines[1], /^MAIN-OPEN-TIMEOUT tB step=agent$/)

  const count = join(tmp, "run-list.count")
  const registered = await requestWithClock(
    fastClock((elapsed) => {
      if (elapsed !== 5_000) return
      writeFileSync(count, "0")
      orca({ ...openingScene("claude", shell), run_list_alternates: true })
    }),
    [],
  )
  assert.equal(registered.code, 1, registered.lines.join("\n"))
  assert.match(registered.lines[1], /^MAIN-OPEN-TIMEOUT tB step=registered$/)
  assert.equal(sends().length, 0)
})

// 두 스레드는 독립된 명령 실행과 시계를 가진다. Orca 와 git 만 바꾸고 실제 잠금, 요청 기록, 보드를 쓴다.
const REQUEST_THREAD = `
  import { existsSync, renameSync, writeFileSync } from 'node:fs'
  import { join } from 'node:path'
  import { parentPort, workerData } from 'node:worker_threads'
  import { main } from ${JSON.stringify(new URL("./orch-request.ts", import.meta.url).href)}
  import { withRun, run } from ${JSON.stringify(new URL("../lib/proc.ts", import.meta.url).href)}
  import { withPidTable } from ${JSON.stringify(new URL("../lib/process.ts", import.meta.url).href)}
  import { withGitExec } from ${JSON.stringify(new URL("../../../../modules/kit/git-exec.ts", import.meta.url).href)}
  import { repoGit } from ${JSON.stringify(new URL("../../tests/helpers/repo-git.ts", import.meta.url).href)}
  import { evalNodeBin } from ${JSON.stringify(new URL("../../../../modules/testkit/inproc-bin.ts", import.meta.url).href)}
  const { sender, receiver, first, options, coordination } = workerData
  const stages = new Int32Array(coordination)
  const fake = process.env.ORCA
  const targetLock = join(receiver, '.orch/state/main-open.lock')
  const lockOwner = join(targetLock, 'owner')
  const unexpected = (argv) => { throw new Error('가짜 명령이 없다: ' + argv.join(' ')) }
  const runner = (argv, opts) => {
    if (argv[0] !== fake) return repoGit(unexpected)(argv, opts)
    const verb = argv.slice(1, 3).join(' ')
    if (verb === 'agent launch' && first) {
      if (!existsSync(lockOwner)) throw new Error('열기 전에 실제 잠금을 잡아야 한다')
      Atomics.store(stages, 0, 1)
      Atomics.notify(stages, 0)
      if (Atomics.wait(stages, 1, 0, 10_000) === 'timed-out') throw new Error('두 번째 전송이 쥔 잠금을 확인해야 한다')
      if (!existsSync(lockOwner)) throw new Error('열기가 끝나기까지 잠금을 유지해야 한다')
    }
    const done = evalNodeBin(argv, { cwd: opts.cwd, env: opts.env, input: opts.input })
    if (verb === 'agent launch' && first && done.code === 0) {
      const state = join(process.env.FAKE_DIR, 'orca.json')
      writeFileSync(state + '.next', JSON.stringify({
        runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', connected: true, agentIdentity: 'claude' }]
      }))
      renameSync(state + '.next', state)
    }
    return done
  }
  let now = Date.now()
  const timing = { now: () => now, sleep: (ms) => { now += ms }}
  if (!first && Atomics.wait(stages, 0, 0, 10_000) === 'timed-out') throw new Error('첫 전송이 세션을 열기 시작해야 한다')
  const git = (args, opts) => run(['git', ...args], opts)
  const pids = { signal: (pid, sig) => {
    process.kill(pid, sig)
    if (!first && pid === process.pid && sig === 0 && existsSync(lockOwner)) {
      Atomics.store(stages, 1, 1)
      Atomics.notify(stages, 1)
    }
  }}
  const code = withPidTable(pids, () => withGitExec(git, () => withRun(runner, () =>
    main(['send', '--to', receiver, '--repo', sender, '--run', 'rA', '--title', first ? '첫 전송' : '둘째 전송', '--body', '원래 본문', ...options], timing))))
  parentPort.postMessage(code)
`

function threadedSend(first: boolean, options: string[], coordination: SharedArrayBuffer): Promise<{ code: number; out: string }> {
  const threadEnv = Object.fromEntries(Object.entries({ ...process.env, ...env }).filter((entry): entry is [string, string] => entry[1] !== undefined))
  const thread = new Worker(new URL("data:text/javascript," + encodeURIComponent(REQUEST_THREAD)), {
    workerData: { sender, receiver, first, options, coordination },
    env: threadEnv,
    stdout: true,
  })
  return new Promise((resolve, reject) => {
    let out = ""
    let code: number
    thread.stdout.on("data", (data) => (out += data))
    thread.once("message", (status: number) => (code = status))
    thread.once("error", reject)
    thread.once("exit", (status) => (status === 0 && code !== undefined ? resolve({ code, out }) : reject(new Error(`전송 스레드 종료 코드 ${status}: ${out}`))))
  })
}

for (const [name, secondOptions, unknown, confirmUnknown] of [
  ["동시에 승인한 두 전송이 같은 잠금을 다투면 한 세션에 요청을 각각 보낸다", [...approved, "--agent", "claude"], false],
  ["열기 도중 승인을 주지 않은 전송도 같은 세션에 이어 보내고 다시 묻지 않는다", [], false],
  ["첫 열기 응답이 끊기면 잠금을 기다리던 예전 승인으로 두 번째 세션을 열지 않는다", [...approved, "--agent", "claude"], true],
  ["같은 결과 불명 시도를 확인한 승인 두 건이 겹쳐도 새 세션을 한 번만 연다", [...approved, "--agent", "claude"], false, true],
] as const) {
  test(name, async () => {
    orca({ ...openingScene(), ...(unknown ? { launch: "unknown-envelope" } : {}) })
    const at = new Date().toISOString()
    if (confirmUnknown) writeFileSync(openedFile(), JSON.stringify({ terminal: null, agent: "claude", model: null, opened_at: at, agent_seen: false }))
    const confirmed = confirmUnknown ? ["--after-unknown", at] : []
    const shared = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT)
    const [first, second] = await Promise.all([threadedSend(true, [...approved, "--agent", "claude", ...confirmed], shared), threadedSend(false, [...secondOptions, ...confirmed], shared)])
    assert.equal(launches().length, 1)
    assert.deepEqual([first.code, second.code], unknown ? [1, 1] : [0, 0], first.out + second.out)
    if (unknown) {
      assert.match(second.out, /MAIN-OPEN-UNKNOWN/)
      assert.match(second.out, /--after-unknown /)
      assert.equal(sends().length, 0)
      assert.equal(JSON.parse(readFileSync(openedFile(), "utf8")).terminal, null)
    } else {
      assert.doesNotMatch(second.out, /MAIN-OPEN-ASK/)
      assert.deepEqual([record(receiver, "R1").title, record(receiver, "R2").title].sort(), ["둘째 전송", "첫 전송"])
      assert.equal(sends().length, 2)
    }
    assert.ok(!existsSync(join(receiver, ".orch/state/main-open.lock")))
  })
}

test("맡은 메인이 연동 요청의 범위 변경에 답함", async () => {
  rmSync(join(receiver, ".orch/state/loop-runs"), { recursive: true, force: true })
  const hub = join(tmp, "hub")
  git(hub)
  register(hub, "rH")
  writeFileSync(join(hub, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: [receiver] } }))
  const runs = {
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rH", coordinator_handle: "tH" },
    ],
    terminals: [
      { handle: "tA", agentIdentity: "claude", connected: true },
      { handle: "tH", agentIdentity: "claude", connected: true },
    ],
    repos: [{ path: hub }],
  }
  orca({ ...runs, caller: "rA" })
  assert.equal((await machine(sendArgs())).code, 0)
  const body = join(tmp, "scope.md")
  writeFileSync(body, "모바일 로그인도 고친다\n")
  assert.equal((await machine(["propose-scope", "R1", "--to", receiver, "--repo", sender, "--run", "rA", "--proposal-id", "a", "--scope-version", "1", "--body-file", body, "--json"])).code, 0)
  const answer = ["answer-scope", "R1", "--repo", receiver, "--proposal-id", "a", "--decision", "accept", "--reason", "검토 결과", "--json"]
  // 맡지 않은 Run 은 답하지 못한다
  orca({ ...runs, caller: "rA" })
  assert.equal((await machine(answer)).value.code, "NOT-MAIN")
  orca({ ...runs, caller: "rH" })
  const accepted = await machine(answer)
  assert.equal(accepted.code, 0, JSON.stringify(accepted.value))
  assert.equal(accepted.value.scope_version, 2)
  assert.equal((await machine(["mark-scope-applied", "R1", "--repo", receiver, "--scope-version", "2", "--json"])).code, 0)
})

test("두 메인이 같은 저장소를 맡으면 요청을 받은 메인이 범위 변경에 답함", async () => {
  // 보낸 저장소의 메인 rA 와 hub 의 메인 rH 가 둘 다 받는 저장소를 맡는다. Orca 목록에서는 hub 가 먼저다
  rmSync(join(receiver, ".orch/state/loop-runs"), { recursive: true, force: true })
  const hub = join(tmp, "hub")
  git(hub)
  register(hub, "rH")
  register(sender, "rA")
  for (const repo of [hub, sender]) writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: [receiver] } }))
  const runs = {
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rH", coordinator_handle: "tH" },
    ],
    terminals: [
      { handle: "tA", agentIdentity: "claude", connected: true },
      { handle: "tH", agentIdentity: "claude", connected: true },
    ],
    repos: [{ path: hub }, { path: sender }],
  }
  orca({ ...runs, caller: "rX" })
  const sent = await machine(["send", "--to", receiver, "--repo", sender, "--run", "rX", "--title", "로그인 고침", "--body", "본문", "--delivery-id", "approved-1", "--json"])
  assert.equal(sent.code, 0, JSON.stringify(sent.value))
  assert.equal(record(receiver, "R1").to_run, "rA")
  const body = join(tmp, "scope.md")
  writeFileSync(body, "모바일 로그인도 고친다\n")
  assert.equal((await machine(["propose-scope", "R1", "--to", receiver, "--repo", sender, "--run", "rX", "--proposal-id", "a", "--scope-version", "1", "--body-file", body, "--json"])).code, 0)
  const answer = ["answer-scope", "R1", "--repo", receiver, "--proposal-id", "a", "--decision", "accept", "--reason", "검토 결과", "--json"]
  // 받지 않은 메인 rH 는 받은 메인이 살아 있는 동안 답하지 못한다
  orca({ ...runs, caller: "rH" })
  assert.equal((await machine(answer)).value.code, "NOT-MAIN")
  orca({ ...runs, caller: "rA" })
  const accepted = await machine(answer)
  assert.equal(accepted.code, 0, JSON.stringify(accepted.value))
  assert.equal((await machine(["mark-scope-applied", "R1", "--repo", receiver, "--scope-version", "2", "--json"])).code, 0)
})

test("맡는 저장소 목록에 있으면 조회와 전송이 같은 위임 메인을 고른다", async () => {
  // 받는 저장소에는 메인이 없고, 묶음 저장소(hub)의 메인 rH 가 설정으로 받는 저장소를 맡는다
  rmSync(join(receiver, ".orch/state/loop-runs"), { recursive: true, force: true })
  const hub = join(tmp, "hub")
  git(hub)
  register(hub, "rH")
  mkdirSync(join(hub, ".orch"), { recursive: true })
  writeFileSync(join(hub, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: ["../receiver"] } }))
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rH", coordinator_handle: "tH" },
    ],
    terminals: [
      { handle: "tA", agentIdentity: "claude", connected: true },
      { handle: "tH", agentIdentity: "claude", connected: true },
    ],
    repos: [{ path: hub }],
  })
  assert.deepEqual(await machine([...receiverArgs(), "--json"]), {
    code: 0,
    value: { state: "main", run: "rH", via: hub },
    stderr: "",
  })
  const r = await send()
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${receiver} main=rH via=${hub} REQ1 「로그인 고침」`)
  assert.equal(record(receiver, "R1").to_run, "rH")
  assert.equal(sends().at(-1)![sends().at(-1)!.indexOf("--to") + 1], "run:rH")
  // 보낸 저장소의 설정으로 맡아도 같다
  rmSync(join(hub, ".orch/config.json"))
  register(sender, "rA")
  writeFileSync(join(sender, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: [receiver] } }))
  orca({ runs: [{ id: "rA", coordinator_handle: "tA" }], terminals: [{ handle: "tA", agentIdentity: "claude", connected: true }], caller: "rX" })
  const own = await request(["send", "--to", receiver, "--title", "다른 요청", "--body", "본문", "--repo", sender, "--run", "rX"])
  assert.equal(own.lines[0], `REQUEST-SENT R2 repo=${receiver} main=rA via=${sender} REQ2 「다른 요청」`)
})

test("메인을 판정하지 못하면 보내지 않는다", async () => {
  writeFileSync(join(tmp, "orca.json"), '{"runs": 3}')
  const r = await send()
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-MAIN-UNKNOWN /)
})

test("보내기가 실패하면 기록을 지우고 번호는 다시 쓰지 않는다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }], send_fails: true })
  const r = await send()
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-FAIL R1 /)
  assert.equal(existsSync(join(receiver, ".orch/state/requests/R1.json")), false)
  assert.deepEqual(board(receiver), [])
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }] })
  assert.deepEqual((await send()).lines, [`REQUEST-SENT R2 repo=${receiver} main=rB REQ2 「로그인 고침」`])
  assert.equal(record(receiver, "R2").delivery_state, undefined)
})

test("영수증에 메시지 id 가 없으면 기록을 남기고 전달 미확인으로 알린다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }], send_no_id: true })
  const r = await send()
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-UNCONFIRMED R1 /)
  assert.equal(record(receiver, "R1").delivery_state, "pending")
  assert.equal(record(receiver, "R1").state, "sent")
  assert.deepEqual(board(receiver), [])
  assert.deepEqual(board(sender), [])
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }] })
  assert.deepEqual((await send()).lines, [`REQUEST-SENT R2 repo=${receiver} main=rB REQ2 「로그인 고침」`])
  assert.equal(record(receiver, "R1").delivery_state, "pending")
  assert.equal(record(receiver, "R2").delivery_state, undefined)
})

test("알림 프로세스가 거절 없이 죽으면 기록을 지우지 않고 전달 미확인으로 남긴다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }], send_crash: true })
  const r = await send()
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-UNCONFIRMED R1 /)
  assert.equal(record(receiver, "R1").delivery_state, "pending")
  assert.deepEqual(board(receiver), [])
})

test("연동 전송도 영수증 id 가 없으면 기록을 남기고 전달 미확인으로 알린다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }], send_no_id: true })
  const result = await machine(sendArgs())
  assert.equal(result.code, 1)
  assert.equal(result.value.code, "REQUEST-SEND-UNCONFIRMED")
  assert.equal(result.value.id, "R1")
  const found = await machine(getArgs(["--id", "R1"]))
  assert.equal(found.value.delivery_state, "pending")
  assert.equal(existsSync(join(receiver, ".orch/state/requests/R1.json")), true)
})

test("답 알림의 영수증 id 가 없어도 기록은 그대로고 REQUEST-SEND-FAIL 이다", async () => {
  await send()
  orca({ runs: [{ id: "rA", coordinator_handle: "tA" }], terminals: [{ handle: "tA", agentIdentity: "claude" }], send_no_id: true })
  const r = await request(["accept", "--id", "R1", "--repo", receiver])
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-FAIL R1 /)
  assert.equal(record(receiver, "R1").state, "sent")
})

test("시간 초과와 영수증 id 없음은 전달 미확인이고 거절 봉투만 확정 실패다", () => {
  const timedOut = noticeOutcome({ ok: false, error: "시간 초과", timedOut: true })
  assert.equal(timedOut.ok, false)
  assert.equal(!timedOut.ok && timedOut.unconfirmed, true)
  const rejectedWhileTimedOut = noticeOutcome({ ok: false, error: "시간 초과", timedOut: true, rejected: true })
  assert.equal(!rejectedWhileTimedOut.ok && rejectedWhileTimedOut.unconfirmed, true)
  const rejected = noticeOutcome({ ok: false, error: "거절", rejected: true })
  assert.equal(rejected.ok, false)
  assert.equal(!rejected.ok && rejected.unconfirmed, undefined)
  const missing = noticeOutcome({ ok: true, data: {} })
  assert.equal(missing.ok, false)
  assert.equal(!missing.ok && missing.unconfirmed, true)
  assert.match(!missing.ok ? missing.error : "", /메시지 id/)
  assert.deepEqual(noticeOutcome({ ok: true, data: { message: { id: "m1" } } }), { ok: true, id: "m1" })
  const crash = noticeOutcome({ ok: false, error: "종료 코드 1" })
  assert.equal(!crash.ok && crash.unconfirmed, true)
})

test("요청 출력에 번호와 제목이 함께 나옴", async () => {
  const sent = await send()
  assert.ok(sent.lines[0].endsWith(" REQ1 「로그인 고침」"), sent.lines.join("\n"))
  for (const line of [
    (await request(["accept", "--id", "R1", "--repo", receiver, "--run", "rB"])).lines.at(-1),
    (await request(["list", "--repo", receiver])).lines[0],
    (await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"])).lines.at(-1),
  ])
    assert.ok(line?.includes("REQ1 「로그인 고침」"), line)
})

test("받은 메인은 받음, 보류, 완료를 보내고 보낸 쪽 보드가 따라 바뀐다", async () => {
  await send()
  const accepted = await request(["accept", "--id", "1", "--repo", receiver, "--run", "rB"])
  assert.deepEqual(accepted.lines, ["REQUEST-ACCEPTED R1 to=rA REQ1 「로그인 고침」"])
  assert.match(sends().at(-1)!.join(" "), /요청 받음 · receiver 가 받음 · REQ1 「로그인 고침」/)
  assert.equal(record(receiver, "R1").state, "accepted")
  assert.equal(sends().at(-1)![sends().at(-1)!.indexOf("--to") + 1], "run:rA")
  assert.ok(
    board(sender)[0].details.some((d: unknown) => /요청 받음/.test(typeof d === "string" ? d : (d as Json).text)),
    JSON.stringify(board(sender)[0]),
  )
  assert.equal((await request(["hold", "--id", "R1", "--repo", receiver])).code, 2)
  assert.deepEqual((await request(["hold", "--id", "R1", "--reason", "다른 일 먼저", "--repo", receiver])).lines, ["REQUEST-HELD R1 to=rA REQ1 「로그인 고침」"])
  assert.deepEqual((await request(["done", "--id", "r1", "--repo", receiver, "--no-knowledge", "점검했다"])).lines, ["REQUEST-DONE R1 to=rA REQ1 「로그인 고침」"])
  assert.equal(board(sender)[0].status, "done")
  assert.equal(board(receiver)[0].status, "done")
  assert.deepEqual((await request(["fail", "--id", "R1", "--reason", "x", "--repo", receiver])).lines, ["REQUEST-CLOSED R1 done"])
})

test("받은 뒤에는 거절할 수 없고 없는 번호는 알린다", async () => {
  await send()
  await request(["accept", "--id", "R1", "--repo", receiver])
  const r = await request(["reject", "--id", "R1", "--reason", "안 함", "--repo", receiver])
  assert.equal(r.code, 3)
  assert.deepEqual(r.lines, ["REQUEST-REFUSED R1 accepted reject"])
  assert.equal((await request(["accept", "--id", "R9", "--repo", receiver])).lines[0], `REQUEST-UNKNOWN R9 ${receiver}`)
})

test("보낸 Run 이 끝났으면 답은 보낸 저장소의 지금 메인에게 간다", async () => {
  await send()
  register(sender, "rA2")
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rA2", coordinator_handle: "tA2" },
      { id: "rB", coordinator_handle: "tB" },
    ],
    terminals: [
      { handle: "tA", connected: true },
      { handle: "tA2", agentIdentity: "claude" },
      { handle: "tB", agentIdentity: "claude" },
    ],
  })
  assert.deepEqual((await request(["reject", "--id", "R1", "--reason", "이미 하는 일", "--repo", receiver])).lines, ["REQUEST-REJECTED R1 to=rA2 REQ1 「로그인 고침」"])
})

// 2026-11-30 fos-home-infra R8: 보낸 Run 이 끝났고 보낸 저장소에 메인도 없어 done 이 REQUEST-SEND-FAIL 로 계속 실패했다
test("보낸 Run 이 끝났고 보낸 저장소에 메인도 없으면 보내지 않고 상태를 바꾼 뒤 경고한다", async () => {
  await send()
  assert.equal((await request(["accept", "--id", "R1", "--repo", receiver])).code, 0)
  const before = sends().length
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rB", coordinator_handle: "tB" },
    ],
    terminals: [
      { handle: "tA", connected: false },
      { handle: "tB", agentIdentity: "claude" },
    ],
    send_fails: true,
  })
  const r = await request(["done", "--id", "R1", "--reason", "마침", "--repo", receiver, "--no-knowledge", "점검했다"])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  // orch 가 PATH 에 없으면(CI) 명령 이름이 진입점 경로라 그 앞뒤만 본다
  assert.equal(r.lines.length, 2, r.lines.join("\n"))
  assert.ok(r.lines[0].startsWith("REQUEST-NOTIFY-SKIP R1 보낸 Run rA 이 끝났고 sender 에 메인이 없다. sender 세션에서 "), r.lines[0])
  assert.ok(r.lines[0].endsWith(` request get --to ${receiver} --repo ${sender} --run rA --id 1 로 확인한다`), r.lines[0])
  assert.equal(r.lines[1], "REQUEST-DONE R1 to=rA REQ1 「로그인 고침」")
  assert.equal(sends().length, before)
  assert.equal(record(receiver, "R1").state, "done")
  assert.equal(board(receiver)[0].status, "done")
  assert.equal(board(sender)[0].status, "done")
})

// 2026-12-14 fos-assistant R202, R203: 세션을 다시 열어 터미널이 바뀌었는데 Run 의 coordinator_handle 은 옛 터미널이라 알림을 건너뛰었다
test("보낸 Run 의 옛 터미널이 죽었어도 보낸 저장소 루프가 그 Run 으로 살아 있으면 완료 알림을 그 Run 에 보낸다", async () => {
  register(sender, "rA")
  await send()
  assert.equal((await request(["accept", "--id", "R1", "--repo", receiver])).code, 0)
  liveLoop(sender, "rA")
  const before = sends().length
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA-old" },
      { id: "rB", coordinator_handle: "tB" },
    ],
    terminals: [
      { handle: "tA-old", agentIdentity: "claude", connected: false },
      { handle: "tA-new", agentIdentity: "claude", connected: true },
      { handle: "tB", agentIdentity: "claude" },
    ],
  })
  const r = await request(["done", "--id", "R1", "--reason", "마침", "--repo", receiver, "--no-knowledge", "점검했다"])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.deepEqual(r.lines, ["REQUEST-DONE R1 to=rA REQ1 「로그인 고침」"])
  assert.equal(sends().length, before + 1)
  assert.equal(record(receiver, "R1").state, "done")
})

test("보낸 Run 의 옛 터미널이 죽고 등록만 남은 루프도 죽었으면 여전히 알림을 건너뛴다", async () => {
  register(sender, "rA")
  await send()
  assert.equal((await request(["accept", "--id", "R1", "--repo", receiver])).code, 0)
  const before = sends().length
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rB", coordinator_handle: "tB" },
    ],
    terminals: [
      { handle: "tA", connected: false },
      { handle: "tB", agentIdentity: "claude" },
    ],
  })
  const r = await request(["done", "--id", "R1", "--reason", "마침", "--repo", receiver, "--no-knowledge", "점검했다"])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.ok(r.lines[0].startsWith("REQUEST-NOTIFY-SKIP R1 "), r.lines.join("\n"))
  assert.match(r.lines[0], /request get --to .* --repo .* --run rA --id 1 로 확인한다$/)
  assert.equal(sends().length, before)
})

// 2026-12-14 fos-assistant: 받는 저장소의 코디네이터 터미널이 바뀌어 request send 가 REQUEST-NO-MAIN 으로 막혔다
test("받는 저장소 메인의 옛 터미널이 죽었어도 그 저장소 루프가 살아 있으면 그 Run 에 요청을 보낸다", async () => {
  liveLoop(receiver, "rB")
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rB", coordinator_handle: "tB-old" },
    ],
    terminals: [
      { handle: "tA", agentIdentity: "claude", connected: true },
      { handle: "tB-old", agentIdentity: "claude", connected: false },
    ],
  })
  const r = await send()
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.equal(record(receiver, "R1").to_run, "rB")
})

test("보낸 Run 이 살아 있는지 모르면 보내기가 성공해야만 상태를 바꾼다", async () => {
  await send()
  rmSync(join(tmp, "run-list.count"), { force: true })
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }], send_fails: true, run_list_ok: 1 })
  const r = await request(["reject", "--id", "R1", "--reason", "안 함", "--repo", receiver])
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-FAIL R1 /)
  assert.equal(record(receiver, "R1").state, "sent")
})

test("보내기가 실패한 답은 기록과 보드를 바꾸지 않는다", async () => {
  await send()
  orca({ runs: [{ id: "rA", coordinator_handle: "tA" }], terminals: [{ handle: "tA", agentIdentity: "claude" }], send_fails: true })
  const r = await request(["accept", "--id", "R1", "--repo", receiver])
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-FAIL R1 /)
  assert.equal(record(receiver, "R1").state, "sent")
})

test("list 는 번호 순으로 내고 --open 은 끝난 요청을 뺀다", async () => {
  await send()
  await send()
  await request(["reject", "--id", "R2", "--reason", "중복", "--repo", receiver])
  assert.deepEqual((await request(["list", "--repo", receiver])).lines, ["REQUEST R1 sent from=sender REQ1 「로그인 고침」", "REQUEST R2 rejected from=sender REQ2 「로그인 고침」"])
  assert.deepEqual((await request(["list", "--open", "--repo", receiver])).lines, ["REQUEST R1 sent from=sender REQ1 「로그인 고침」"])
})

test("보드 줄 규칙에 걸리는 이유(기다림 문장, 줄 안의 ✓)는 빼고 머리만 보드에 쓴다", async () => {
  assert.equal((await send()).code, 0)
  const reason = "상대 팀 답을 기다리는 중이라 보류한다"
  const held = await request(["hold", "--id", "R1", "--repo", receiver, "--reason", reason])
  assert.equal(held.code, 0, held.lines.join("\n") + held.stderr)
  assert.ok(!`${held.lines.join("\n")}${held.stderr}`.includes("BOARD-FAIL"), held.lines.join("\n") + held.stderr)
  assert.equal(record(receiver, "R1").reason, reason)
  const texts = board(receiver)[0].details.map((d: unknown) => (typeof d === "string" ? d : (d as Json).text)) as string[]
  const line = texts.find((text) => text.includes("요청 보류"))
  assert.ok(line, JSON.stringify(texts))
  assert.match(line!, /요청 보류$/)
})

// 2026-11-20 오탐: 긴 이유를 붙인 done 이 요청은 끝냈지만 보드 줄 쓰기에서 BOARD-FAIL(단계 줄 본문은 80자 안이다)로 실패했다
test("긴 이유는 보드 줄에서 80자 안으로 줄이고 기록에는 그대로 남긴다", async () => {
  assert.equal((await send()).code, 0)
  const reason = "설정 파일의 키 이름을 바꾸고 관련 테스트를 모두 고쳤으며 배포 뒤 확인까지 마쳤다. 남은 일은 다음 요청에서 다룬다고 합의했다"
  const done = await request(["done", "--id", "R1", "--repo", receiver, "--reason", reason, "--no-knowledge", "점검했다"])
  assert.equal(done.code, 0, done.lines.join("\n") + done.stderr)
  assert.ok(!`${done.lines.join("\n")}${done.stderr}`.includes("BOARD-FAIL"), done.lines.join("\n") + done.stderr)
  assert.equal(record(receiver, "R1").reason, reason)
  for (const repo of [receiver, sender]) {
    const texts = board(repo)[0].details.map((d: unknown) => (typeof d === "string" ? d : (d as Json).text)) as string[]
    const line = texts.find((text) => text.includes("요청 완료"))
    assert.ok(line, JSON.stringify(texts))
    assert.ok([...line!].length <= 80, line)
    assert.match(line!, /요청 완료: 설정 파일의 키 이름을 바꾸고.*…$/)
  }
})

test("알림 제목은 답마다 받은 저장소를 주어로 쓰고 길면 요청 제목만 줄인다", () => {
  const record = { number: 46, title: "보드 단계 정리", repo: "/x/fos-skills", from: { repo: "/x/ai-analysis", run: "r", terminal: null } }
  assert.equal(requestName(record), requestDisplayName(46, "보드 단계 정리"))
  assert.equal(noticeSubject("REQUEST", record), "새 요청 · ai-analysis 가 보냄 · REQ46 「보드 단계 정리」")
  assert.equal(noticeSubject("REQUEST-HELD", record), "요청 보류 · fos-skills 가 보류함 · REQ46 「보드 단계 정리」")
  assert.equal(noticeSubject("REQUEST-DONE", record), "요청 완료 · fos-skills 가 완료함 · REQ46 「보드 단계 정리」")
  const long = noticeSubject("REQUEST", { ...record, title: "가".repeat(200) })
  assert.equal([...long].length, 120)
  assert.match(long, /…」$/)
})

function live(extra: Json = {}): void {
  orca({
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rB", coordinator_handle: "tB" },
    ],
    terminals: [
      { handle: "tA", agentIdentity: "claude", connected: true },
      { handle: "tB", agentIdentity: "claude", connected: true },
    ],
    ...extra,
  })
}

function sendNamed(to: string, cwd = sender) {
  return request(["send", "--to", to, "--title", "로그인 고침", "--body", "로그인 오류를 고쳐 달라", "--repo", sender, "--run", "rA"], cwd)
}

test("작업 폴더에 없는 --to 이름은 보낸 저장소 옆의 같은 이름 저장소로 보낸다", async () => {
  const named = join(tmp, "fos-skills")
  git(named)
  register(named, "rB")
  const work = join(sender, "src")
  mkdirSync(work)
  const r = await sendNamed("fos-skills", work)
  assert.equal(r.code, 0, `${r.lines.join("\n")}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${named} main=rB REQ1 「로그인 고침」`)
  assert.equal(existsSync(join(work, "fos-skills")), false)
})

test("없는 경로도 마지막 이름으로 저장소를 찾는다", async () => {
  const named = join(tmp, "fos-skills")
  git(named)
  register(named, "rB")
  const r = await sendNamed(join(tmp, "missing", "fos-skills"))
  assert.equal(r.code, 0, `${r.lines.join("\n")}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${named} main=rB REQ1 「로그인 고침」`)
})

test("Orca 에만 등록된 같은 표시 이름의 저장소로 보낸다", async () => {
  mkdirSync(join(tmp, "fos-skills"))
  const outside = join(tmp, "outside", "checked-out")
  git(outside)
  register(outside, "rB")
  live({ repos: [{ path: outside, displayName: "fos-skills" }] })
  const r = await sendNamed("fos-skills")
  assert.equal(r.code, 0, `${r.lines.join("\n")}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${outside} main=rB REQ1 「로그인 고침」`)
})

test("옆 폴더와 Orca 등록이 같은 저장소면 한 번만 보낸다", async () => {
  const named = join(tmp, "fos-skills")
  git(named)
  register(named, "rB")
  live({ repos: [{ path: named, displayName: "fos-skills", kind: "git" }] })
  const r = await sendNamed("fos-skills")
  assert.equal(r.code, 0, `${r.lines.join("\n")}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${named} main=rB REQ1 「로그인 고침」`)
  assert.equal(sends().length, 1)
})

test("같은 이름이 없거나 둘 이상이면 보내지 않고 후보와 함께 2 로 끝난다", async () => {
  const none = await sendNamed("fos-skills")
  assert.equal(none.code, 2, none.stderr)
  assert.match(none.stderr, /이름 fos-skills 의 후보가 없다/)
  assert.equal(sends().length, 0)
  const sibling = join(tmp, "fos-skills")
  git(sibling)
  const other = join(tmp, "nested", "fos-skills")
  git(other)
  live({ repos: [{ path: other, displayName: "nested" }] })
  const many = await sendNamed("fos-skills")
  assert.equal(many.code, 2, many.stderr)
  assert.match(many.stderr, /후보가 2개다/)
  assert.ok(many.stderr.includes(sibling), many.stderr)
  assert.ok(many.stderr.includes(other), many.stderr)
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(sibling, ".orch/state/requests/R1.json")), false)
})

test("있는 파일은 이름이 아니어서 그 경로를 그대로 쓴다", async () => {
  const named = join(tmp, "fos-skills")
  git(named)
  register(named, "rB")
  const file = join(sender, "fos-skills")
  writeFileSync(file, "not a repo\n")
  const r = await sendNamed("fos-skills", sender)
  assert.equal(r.code, 3, `${r.lines.join("\n")}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-NO-MAIN ${file}`)
  assert.equal(sends().length, 0)
})

test("있는 경로는 이름과 같아도 그 경로를 쓴다", async () => {
  const named = join(tmp, "fos-skills")
  git(named)
  register(named, "rB")
  const decoy = join(tmp, "decoy")
  git(decoy)
  live({ repos: [{ path: named, displayName: "fos-skills" }] })
  const r = await sendNamed(decoy)
  assert.equal(r.code, 3, `${r.lines.join("\n")}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-NO-MAIN ${decoy}`)
})

test("저장소 목록을 읽지 못하면 이름이 있어도 보내지 않는다", async () => {
  const named = join(tmp, "fos-skills")
  git(named)
  register(named, "rB")
  live({ repo_list_fail: true })
  const r = await sendNamed("fos-skills")
  assert.equal(r.code, 1, `${r.lines.join("\n")}\n${r.stderr}`)
  assert.match(r.lines[0], /^REQUEST-REPO-FAIL /)
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(named, ".orch/state/requests/R1.json")), false)
})

test("다른 저장소 안의 일반 폴더는 같은 이름이어도 후보가 아니다", async () => {
  const outer = join(tmp, "outer")
  git(outer)
  const plain = join(outer, "fos-skills")
  mkdirSync(plain)
  register(outer, "rB")
  live({ repos: [{ path: plain, displayName: "fos-skills", kind: "git" }] })
  const listed = await sendNamed("fos-skills")
  assert.equal(listed.code, 2, `${listed.lines.join("\n")}\n${listed.stderr}`)
  assert.match(listed.stderr, /후보가 없다/)
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(outer, ".orch/state/requests/R1.json")), false)

  git(tmp)
  register(tmp, "rB")
  mkdirSync(join(tmp, "notes"))
  const sibling = await sendNamed("notes")
  assert.equal(sibling.code, 2, `${sibling.lines.join("\n")}\n${sibling.stderr}`)
  assert.match(sibling.stderr, /이름 notes 의 후보가 없다/)
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(tmp, ".orch/state/requests/R1.json")), false)
})

test("git 이 아닌 Orca 등록은 후보가 아니다", async () => {
  const outside = join(tmp, "outside", "fos-skills")
  git(outside)
  register(outside, "rB")
  live({ repos: [{ path: outside, displayName: "fos-skills", kind: "archive" }] })
  const r = await sendNamed("fos-skills")
  assert.equal(r.code, 2, `${r.lines.join("\n")}\n${r.stderr}`)
  assert.match(r.stderr, /후보가 없다/)
  assert.equal(sends().length, 0)
})

test("연동 전송과 조회도 --to 이름으로 받는 저장소를 찾는다", async () => {
  const named = join(tmp, "fos-skills")
  git(named)
  register(named, "rB")
  live({ repos: [{ path: named, displayName: "fos-skills" }] })
  const file = join(tmp, "body.md")
  writeFileSync(file, "로그인 오류를 고쳐 달라\n")
  const sent = await machine(["send", "--to", "fos-skills", "--repo", sender, "--run", "rA", "--title", "로그인 고침", "--body-file", file, "--delivery-id", "approved-1", "--json"])
  assert.equal(sent.code, 0, sent.stderr)
  assert.equal(sent.value.id, "R1")
  const found = await machine(["get", "--to", "fos-skills", "--repo", sender, "--run", "rA", "--delivery-id", "approved-1", "--json"])
  assert.equal(found.code, 0, found.stderr)
  assert.equal(found.value.id, "R1")
  git(join(tmp, "nested", "fos-skills"))
  live({ repos: [{ path: join(tmp, "nested", "fos-skills") }] })
  const ambiguous = await cli(["send", "--to", "fos-skills", "--repo", sender, "--run", "rA", "--title", "t", "--body-file", file, "--delivery-id", "approved-2", "--json"])
  assert.equal(ambiguous.status, 2, ambiguous.stdout + ambiguous.stderr)
  const value = JSON.parse(ambiguous.stdout) as Json
  assert.equal(value.code, "REQUEST-USAGE")
  assert.match(String(value.reason), /후보가 2개다/)
  assert.match(String(value.reason), /fos-skills/)
})

test("보내는 요청의 본문 파일이 옛 handoff/ 면 새 폴더를 알리며 2 로 끝난다", async () => {
  const old = join(sender, ".orch", "handoff", "pending", "wt", "req.md")
  mkdirSync(dirname(old), { recursive: true })
  writeFileSync(old, "본문")
  const result = await cli(["send", "--to", receiver, "--repo", sender, "--run", "rA", "--title", "고침", "--body-file", old])
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stderr, /옛 handoff\/ 는 더 읽지 않는다/)
  // 옛 폴더는 --repo 로 준 저장소의 것이고, --repo 가 없으면 작업 폴더의 것이다
  const args = ["send", "--to", receiver, "--run", "rA", "--title", "고침", "--body-file", old]
  assert.equal((await request([...args, "--repo", sender], receiver)).code, 2)
  assert.equal((await request(args, sender)).code, 2)
  assert.deepEqual(sends(), [], "요청을 보내지 않는다")
})

test("진입점은 답과 목록 하위 명령을 request/orch-request.ts 로 풀고 동작 이름을 앞에 둔다", async () => {
  // 받는 저장소에는 orch 루트가 있어 진입점이 참고 파일 생성기를 띄우려 한다. 지금 번들의 참고 파일을 미리 둔다
  freshReference(join(receiver, ".orch"))
  const accept = await throughEntry((start) => orch(["request", "accept", "--id", "R1", "--repo", receiver], start), receiver)
  const reject = await throughEntry((start) => orch(["request", "reject", "--id", "R1", "--reason", "안 함", "--repo", receiver], start), receiver)
  const listed = await throughEntry((start) => orch(["request", "list", "--repo", receiver], start), receiver)
  for (const [verb, r] of [
    ["accept", accept],
    ["reject", reject],
    ["list", listed],
  ] as const) {
    assert.equal(r.started.length, 1, `${verb}: ${r.stderr}`)
    assert.equal(r.started[0].script, "request/orch-request.ts")
    assert.equal(r.started[0].args[0], verb)
  }
})

// --- 요청을 닫을 때의 지식 점검(docs/features/knowledge/knowledge-harvest/spec.md REQ1~REQ3) ---

function knowledgeCandidate(id: string, topic: string, status: string, facts: { date: string; fact: string; from: string; source?: string }[]): void {
  const dir = join(receiver, ".orch/knowledge")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}.md`),
    renderKnowledge(
      { 종류: "새 사실", 층: "team", 주제: topic, 상태: status, "적은 날": facts[0].date },
      facts.map((f) => ({ ...f, source: f.source ?? "" })),
    ),
  )
}

// 받는 쪽 보드 항목에 worker 줄을 단다. 기간은 at 부터 endedAt 까지다
function receiverWorkers(workers: Json[]): void {
  const to = record(receiver, "R1").board.to as string
  const items = board(receiver).map((item) => (item.id === to ? { ...item, workers } : item))
  writeFileSync(join(receiver, ".orch/board.json"), JSON.stringify({ items }))
}

const worker = (worktree: string, at: string, endedAt: string | null) => ({ role: "impl", dispatch: null, worktree, branch: null, pr: null, status: "done", at, endedAt })
const SUMMARY_NONE = "지식 후보:\n- 지식 후보 없음: 점검했다"
const lastSend = () => JSON.stringify(sends().at(-1))
const file = (repo: string, id: string) => readFileSync(join(repo, ".orch/state/requests", `${id}.json`), "utf8")

test("옛 요청을 지식 점검 없이 done, fail 로 닫으면 종료 코드 4 와 고치는 방법을 내고 기록과 보드를 그대로 둔다", async () => {
  assert.equal((await send()).code, 0)
  const before = file(receiver, "R1")
  const boards = [JSON.stringify(board(receiver)), JSON.stringify(board(sender))]
  const sent = sends().length
  for (const args of [["done"], ["fail", "--reason", "못 했다"]]) {
    const r = await request([...args, "--id", "R1", "--repo", receiver])
    assert.equal(r.code, 4, r.lines.join("\n") + r.stderr)
    assert.equal(r.lines[0], "REQUEST-KNOWLEDGE-REQUIRED R1")
    assert.match(r.lines[1], /몇 달 뒤에도 맞고, 소스코드와 설정과 저장소 문서와 그 서비스의 위키로 알 수 없는 사실/u)
    assert.match(r.lines[1], /--knowledge <후보 id> 나 --no-knowledge "<이유>"/)
  }
  const json = await machine(["done", "R1", "--repo", receiver, "--json"])
  assert.equal(json.code, 4)
  assert.equal(json.value.code, "REQUEST-KNOWLEDGE-REQUIRED")
  assert.equal(file(receiver, "R1"), before)
  assert.deepEqual([JSON.stringify(board(receiver)), JSON.stringify(board(sender))], boards)
  assert.equal(sends().length, sent)
})

test("연동 요청을 지식 점검 없이 닫으면 종료 코드 4 이고 요청은 그대로다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const result = join(tmp, "result.json")
  writeFileSync(result, JSON.stringify({ merged_prs: [], deployment: "not_required", summary: "확인했다" }))
  const before = file(receiver, "R1")
  const done = await machine(["done", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", result, "--json"])
  assert.equal(done.code, 4)
  assert.equal(done.value.code, "REQUEST-KNOWLEDGE-REQUIRED")
  const text = await request(["fail", "--id", "R1", "--reason", "못 했다", "--repo", receiver])
  assert.equal(text.code, 4, text.lines.join("\n") + text.stderr)
  assert.equal(text.lines[0], "REQUEST-KNOWLEDGE-REQUIRED R1")
  assert.equal(file(receiver, "R1"), before)
})

// 마무리를 거치지 않은 PR 을 적은 완료. GitHub 는 메모리 모델이 답하고, facts 가 없으면 조회가 실패한다
async function doneWithDirectPr(facts: Json | null, result: Json, url = DIRECT_PR) {
  assert.equal((await machine(sendArgs())).code, 0)
  writeFileSync(join(receiver, ".orch/board.json"), '{"items":[]}')
  const path = join(tmp, "result.json")
  writeFileSync(path, JSON.stringify({ merged_prs: [url], ...result }))
  const github = new MemoryGitHub({ prs: facts ? { [url]: facts } : {} })
  const args = ["done", "--id", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", path, "--no-knowledge", "점검했다"]
  const before = file(receiver, "R1")
  return { done: await withGitHub(github, () => request(args)), before, calls: github.calls }
}

const DIRECT_PR = "https://github.com/example/repo/pull/8"
const MERGED = { state: "MERGED", mergeCommit: { oid: "b".repeat(40) } }

test("PR 마무리를 거치지 않고 머지한 PR 은 GitHub 에서 머지를 확인해 근거로 남기고 닫는다", async () => {
  const { done, calls } = await doneWithDirectPr(MERGED, { deployment: "not_required", summary: null })
  assert.equal(done.code, 0, done.lines.join("\n") + done.stderr)
  assert.equal(record(receiver, "R1").state, "done")
  assert.equal((calls[0].args[2] as Json).cache, false, "방금 머지한 PR 을 저장된 조회 결과로 거절하지 않는다")
  assert.deepEqual(record(receiver, "R1").pr_evidence, [{ url: DIRECT_PR, merge_commit: "b".repeat(40), deployment: "not_required", deploy_commit: null }])
})

test("직접 머지한 PR 의 배포 성공은 요약에 근거가 있어야 닫힌다", async () => {
  const refused = await doneWithDirectPr(MERGED, { deployment: "success", summary: null })
  assert.equal(refused.done.code, 2)
  assert.match(refused.done.stderr, /summary/)
  assert.equal(file(receiver, "R1"), refused.before)
  const { done } = await doneWithDirectPr(MERGED, { deployment: "success", summary: "배포 실행 123 성공" })
  assert.equal(done.code, 0, done.lines.join("\n") + done.stderr)
  assert.equal(record(receiver, "R1").pr_evidence[0].deploy_commit, "b".repeat(40))
})

test("머지되지 않은 PR 을 적은 완료는 거절하고 근거를 남기지 않는다", async () => {
  const { done, before } = await doneWithDirectPr({ state: "OPEN", mergeCommit: null }, { deployment: "not_required", summary: "고쳤다" })
  assert.equal(done.code, 3)
  assert.match(done.lines[0], /^REQUEST-RESULT-UNCONFIRMED R1/)
  assert.match(done.stderr, /REQUEST-PR-NOT-MERGED R1 .*\/pull\/8 OPEN/)
  assert.equal(file(receiver, "R1"), before)
})

test("다른 저장소의 머지된 PR 로는 닫지 않는다", async () => {
  // 이름이 같아도 호스트가 다르면 다른 저장소다
  for (const url of ["https://github.com/unrelated/project/pull/8", "https://ghe.example.com/example/repo/pull/8"]) {
    const { done, before, calls } = await doneWithDirectPr(MERGED, { deployment: "not_required", summary: "고쳤다" }, url)
    assert.equal(done.code, 3)
    assert.ok(done.stderr.includes(`REQUEST-PR-OTHER-REPO R1 ${url}`), done.stderr)
    assert.equal(calls.length, 0)
    assert.equal(file(receiver, "R1"), before)
  }
})

test("PR 의 머지 여부를 조회하지 못하면 종료 코드 1 이고 요청은 그대로다", async () => {
  const { done, before } = await doneWithDirectPr(null, { deployment: "not_required", summary: "고쳤다" })
  assert.equal(done.code, 1)
  assert.match(done.lines[0], /^REQUEST-PR-LOOKUP-FAIL /)
  assert.equal(file(receiver, "R1"), before)
})

async function doneAfterBoardChange(boardText: string, merged = true) {
  assert.equal((await machine(sendArgs())).code, 0)
  const url = "https://github.com/example/repo/pull/7"
  if (merged) {
    const evidence = [{ url, merge_commit: "a".repeat(40), deployment: "not_required", deploy_commit: null }]
    writeFileSync(join(receiver, ".orch/state/requests/R1.json"), JSON.stringify({ ...record(receiver, "R1"), pr_evidence: evidence }))
  }
  writeFileSync(join(receiver, ".orch/board.json"), boardText)
  const result = join(tmp, "result.json")
  writeFileSync(result, JSON.stringify({ merged_prs: merged ? [url] : [], deployment: "not_required", summary: "확인했다" }))
  return request(["done", "--id", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", result, "--no-knowledge", "점검했다"])
}

test("보드에서 사라진 항목의 요청은 머지 근거가 있으면 닫는다", async () => {
  const done = await doneAfterBoardChange('{"items":[]}')
  assert.equal(done.code, 0, done.lines.join("\n"))
  assert.equal(record(receiver, "R1").state, "done")
})

test("보드가 깨져 있으면 머지 근거가 있어도 이유를 알리고 완료를 미룬다", async () => {
  const done = await doneAfterBoardChange("{")
  assert.equal(done.code, 3)
  assert.match(done.lines[0], /^REQUEST-WORK-REMAINING R1 보드를 읽지 못했다/u)
})

test("사라진 보드 항목에 머지 근거가 없으면 이유를 알리고 완료를 미룬다", async () => {
  const done = await doneAfterBoardChange('{"items":[]}', false)
  assert.equal(done.code, 3)
  assert.match(done.lines[0], /^REQUEST-WORK-REMAINING R1 머지된 PR 근거가 없다/u)
})

// 요청이 만든 받는 쪽 항목(기본 단계 그대로)을 change 로 고친 뒤 PR 없이 닫는다
async function doneAfterItemChange(change: (item: Json) => void = () => {}) {
  assert.equal((await machine(sendArgs())).code, 0)
  const file = join(receiver, ".orch/board.json")
  const stored = JSON.parse(readFileSync(file, "utf8"))
  change(stored.items[0])
  writeFileSync(file, JSON.stringify(stored))
  const result = join(tmp, "result.json")
  writeFileSync(result, JSON.stringify({ merged_prs: [], deployment: "not_required", summary: "확인했다" }))
  return request(["done", "--id", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", result, "--no-knowledge", "점검했다"])
}

test("자동으로 넣은 기본 단계가 그대로이고 PR 이 없으면 요청을 닫고, 닫은 항목에 끝나지 않은 단계를 남기지 않는다", async () => {
  const done = await doneAfterItemChange()
  assert.equal(done.code, 0, done.lines.join("\n") + done.stderr)
  const [item] = board(receiver)
  assert.equal(item.status, "done")
  assert.equal(item.stages, undefined)
  assert.ok(!item.details.some((line: { text: string }) => line.text === "1. PR 머지"))
})

// 항목의 pr 칸, 근거가 있는 PR, 제외한 PR, 결과에 적은 PR 을 정해 완료를 부른다. 단계는 모두 끝났다
async function doneWithIgnored(how: { pr: string; evidence: number[]; ignored: string[]; given: number[]; plain?: boolean; deployment?: string }) {
  assert.equal((await machine(sendArgs())).code, 0)
  const url = (number: number) => `https://github.com/example/repo/pull/${number}`
  const evidence = how.evidence.map((number) => ({ url: url(number), merge_commit: "a".repeat(40), deployment: how.deployment ?? "not_required", deploy_commit: null }))
  // plain 이면 전달 식별자가 없는 일반 요청이다. JSON 으로 적을 때 undefined 칸은 빠진다
  const kind = how.plain ? { delivery_id: undefined, delivery_state: undefined } : {}
  writeFileSync(join(receiver, ".orch/state/requests/R1.json"), JSON.stringify({ ...record(receiver, "R1"), ...kind, ...(evidence.length ? { pr_evidence: evidence } : {}) }))
  const file = join(receiver, ".orch/board.json")
  const stored = JSON.parse(readFileSync(file, "utf8"))
  const [item] = stored.items
  delete item.stages
  Object.assign(item, { status: "doing", pr: how.pr, details: [{ text: "1. 구현", done: true }] })
  writeFileSync(file, JSON.stringify(stored))
  await call(() => updateFollowState(receiver, (state) => how.ignored.forEach((pr) => setRecord(state, item.id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null }))))
  const result = join(tmp, "result.json")
  writeFileSync(result, JSON.stringify({ merged_prs: how.given.map(url), deployment: "not_required", summary: "확인했다" }))
  return request(["done", "--id", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", result, "--no-knowledge", "점검했다"])
}

for (const [name, how] of [
  ["머지 근거가 없는", { pr: "7, 8", evidence: [7], ignored: ["8"], given: [7] }],
  ["머지 근거가 있는", { pr: "7, 8", evidence: [7, 8], ignored: ["8"], given: [7] }],
  ["결과에 함께 적은", { pr: "7, 8", evidence: [7, 8], ignored: ["8"], given: [7, 8] }],
] as const) {
  test(`${name} PR 을 항목에서 제외했으면 나머지 PR 의 근거로 요청을 닫고 결과에 넣지 않는다`, async () => {
    const done = await doneWithIgnored({ ...how, evidence: [...how.evidence], ignored: [...how.ignored], given: [...how.given] })
    assert.equal(done.code, 0, done.lines.join("\n") + done.stderr)
    assert.equal(record(receiver, "R1").state, "done")
    assert.deepEqual((record(receiver, "R1").result as Json).merged_prs, ["https://github.com/example/repo/pull/7"])
  })
}

for (const [name, how, line] of [
  ["제외하지 않은 PR 의 근거가 없으면", { pr: "7, 8, 9", evidence: [7], ignored: ["8"], given: [7] }, /^REQUEST-WORK-REMAINING R1 연결된 PR의 머지 근거가 없다/u],
  ["제외하지 않은 PR 의 근거를 결과에서 빠뜨리면", { pr: "7, 8", evidence: [7, 8], ignored: [], given: [7] }, /^REQUEST-RESULT-UNCONFIRMED R1/u],
  ["연결된 PR 을 모두 제외해 남은 근거가 없으면", { pr: "8", evidence: [8], ignored: ["8"], given: [] }, /^REQUEST-WORK-REMAINING R1 연결된 PR의 머지 근거가 없다/u],
  ["근거가 모두 제외한 PR 의 것이고 pr 칸이 비었으면", { pr: "", evidence: [8], ignored: ["8"], given: [8] }, /^REQUEST-WORK-REMAINING R1 연결된 PR의 머지 근거가 없다/u],
] as const) {
  test(`${name} 제외한 PR 이 있어도 요청 완료를 막는다`, async () => {
    const done = await doneWithIgnored({ ...how, evidence: [...how.evidence], ignored: [...how.ignored], given: [...how.given] })
    assert.equal(done.code, 3, done.lines.join("\n"))
    assert.match(done.lines[0], line)
    assert.notEqual(record(receiver, "R1").state, "done")
  })
}

test("일반 요청도 PR 근거가 모두 제외한 PR 의 것이면 완료를 막고 다음에 할 일을 알리며, --reason 만으로는 닫는다", async () => {
  const how = { pr: "8", evidence: [8], ignored: ["8"], given: [], plain: true, deployment: "unknown" }
  const done = await doneWithIgnored(how)
  assert.equal(done.code, 3, done.lines.join("\n"))
  assert.match(done.stdout, /^REQUEST-WORK-REMAINING R1 연결된 PR의 머지 근거가 없다.*다음: .*제외를 풀.*--reason/u)
  assert.notEqual(record(receiver, "R1").state, "done")
  // 안내한 명령에서 <이유> 자리만 채워 진입점으로 그대로 돌린다. 지식 점검은 둘 가운데 --no-knowledge 를 고른다
  const shown = done.stdout.match(/ request (done R1 .*?) 로 닫는다/u)?.[1] ?? ""
  const chosen = shown.replace("--knowledge <후보 id> 나 ", "").replaceAll("<이유>", "다른 방법으로 끝냈다")
  const args = [...chosen.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])
  const closed = await cli(args)
  assert.equal(closed.status, 0, closed.stdout + closed.stderr)
  assert.equal(record(receiver, "R1").state, "done")
})

test("PR 근거가 없던 일반 요청은 항목이 PR 을 제외했어도 요약만으로 완료한다", async () => {
  const done = await doneWithIgnored({ pr: "8", evidence: [], ignored: ["8"], given: [], plain: true })
  assert.equal(done.code, 0, done.lines.join("\n") + done.stderr)
  assert.equal(record(receiver, "R1").state, "done")
})

for (const [name, change] of [
  ["열린 PR", (item: Json) => (item.pr = "9")],
  ["일하는 worker", (item: Json) => (item.workers = [{ role: "impl", worktree: "wt", branch: "b", dispatch: "d", pr: null, status: "working", at: "2026-01-01", endedAt: null }])],
  ["PR 없이 끝난 worker", (item: Json) => (item.workers = [{ role: "impl", worktree: "wt", branch: "b", dispatch: "d", pr: null, status: "lost", at: "2026-01-01", endedAt: "2026-01-02" }])],
  ["직접 작업 중인 상태", (item: Json) => (item.status = "doing")],
  ["사람이 더한 단계", (item: Json) => item.details.push({ text: "2. 운영 확인", done: false })],
] as const) {
  test(`${name}이 있으면 자동으로 넣은 단계가 있어도 요청 완료를 막는다`, async () => {
    const done = await doneAfterItemChange(change)
    assert.equal(done.code, 3, done.lines.join("\n"))
    assert.match(done.lines[0], /^REQUEST-WORK-REMAINING R1 /)
    assert.equal(record(receiver, "R1").state, "sent")
  })
}

test("--knowledge 로 닫으면 결과 요약 끝에 지식 후보 절이 붙고 get 과 답 알림에도 같은 절이 보인다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  knowledgeCandidate("2026-12-10-aaaaaaaa", "배포 창", "후보", [{ date: "2026-12-10", fact: "배포는 화요일에 한다", from: "코디네이터", source: "실측" }])
  const result = join(tmp, "result.json")
  writeFileSync(result, JSON.stringify({ merged_prs: [], deployment: "not_required", summary: "확인했다" }))
  const done = await machine(["done", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", result, "--knowledge", "2026-12-10-aaaaaaaa", "--json"])
  assert.equal(done.code, 0, done.stderr)
  const summary = "확인했다\n\n지식 후보:\n- 배포 창: 배포는 화요일에 한다 (2026-12-10-aaaaaaaa)"
  assert.equal(done.value.result.summary, summary)
  assert.equal((await machine(getArgs(["--id", "R1"]))).value.result.summary, summary)
  assert.ok(lastSend().includes("지식 후보:\\n- 배포 창: 배포는 화요일에 한다 (2026-12-10-aaaaaaaa)"), lastSend())
})

test("--no-knowledge 로 닫으면 절이 없음 이유 한 줄이고, - 로 시작하는 이유도 받고 공백 이유는 사용 오류다", async () => {
  assert.equal((await send()).code, 0)
  const blank = await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "   "])
  assert.equal(blank.code, 2, blank.lines.join("\n"))
  const r = await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "-설정만 바꿨다"])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.equal(record(receiver, "R1").result.summary, "지식 후보:\n- 지식 후보 없음: -설정만 바꿨다")
})

test("--knowledge 와 --no-knowledge 를 함께 주면 사용 오류 2 다", async () => {
  assert.equal((await send()).code, 0)
  const r = await request(["done", "--id", "R1", "--repo", receiver, "--knowledge", "x", "--no-knowledge", "이유"])
  assert.equal(r.code, 2)
  assert.match(r.stderr, /함께 주지 않는다/)
  assert.equal(record(receiver, "R1").state, "sent")
})

test("보드 항목의 worker 가 일한 기간에 적은 후보가 있으면 옵션 없이도 닫히고, 다른 기간의 같은 이름 후보는 나오지 않는다", async () => {
  assert.equal((await send()).code, 0)
  receiverWorkers([worker("wt-a", "2026-12-10T10:00:00", "2026-12-12T10:00:00")])
  knowledgeCandidate("2026-12-11-aaaaaaaa", "안쪽", "후보", [{ date: "2026-12-11", fact: "기간 안 사실", from: "worker wt-a", source: "실측" }])
  knowledgeCandidate("2026-12-01-bbbbbbbb", "바깥", "후보", [{ date: "2026-12-01", fact: "기간 밖 사실", from: "worker wt-a", source: "실측" }])
  const r = await request(["done", "--id", "R1", "--repo", receiver])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.equal(record(receiver, "R1").result.summary, "지식 후보:\n- 안쪽: 기간 안 사실 (2026-12-11-aaaaaaaa)")
})

test("worker 후보와 --knowledge 가 같으면 한 번만 나오고, 뺀 후보는 빠지고 보류는 (출처 없음) 이 붙는다", async () => {
  assert.equal((await send()).code, 0)
  receiverWorkers([worker("wt-a", "2026-12-10T10:00:00", "2026-12-12T10:00:00")])
  knowledgeCandidate("2026-12-11-aaaaaaaa", "같은 것", "후보", [{ date: "2026-12-11", fact: "사실 하나", from: "worker wt-a", source: "실측" }])
  knowledgeCandidate("2026-12-11-bbbbbbbb", "보류 것", "보류", [{ date: "2026-12-11", fact: "출처 없는 사실", from: "worker wt-a" }])
  knowledgeCandidate("2026-12-11-cccccccc", "뺀 것", "뺌: 일반 지식", [{ date: "2026-12-11", fact: "뺀 사실", from: "worker wt-a", source: "실측" }])
  const r = await request(["done", "--id", "R1", "--repo", receiver, "--knowledge", "2026-12-11-aaaaaaaa"])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.equal(record(receiver, "R1").result.summary, "지식 후보:\n- 같은 것: 사실 하나 (2026-12-11-aaaaaaaa)\n- 보류 것: 출처 없는 사실 (2026-12-11-bbbbbbbb) (출처 없음)")
})

test("worker 후보가 있는데 --no-knowledge 도 주면 닫히고 경고 줄이 나온다", async () => {
  assert.equal((await send()).code, 0)
  receiverWorkers([worker("wt-a", "2026-12-10T10:00:00", "2026-12-12T10:00:00")])
  knowledgeCandidate("2026-12-11-aaaaaaaa", "안쪽", "후보", [{ date: "2026-12-11", fact: "기간 안 사실", from: "worker wt-a", source: "실측" }])
  const r = await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "없다"])
  assert.equal(r.code, 0, r.lines.join("\n") + r.stderr)
  assert.ok(
    r.lines.some((line) => line.startsWith("REQUEST-KNOWLEDGE-WARN R1 ")),
    r.lines.join("\n"),
  )
  assert.equal(record(receiver, "R1").result.summary, "지식 후보:\n- 안쪽: 기간 안 사실 (2026-12-11-aaaaaaaa)")
})

test("없는 후보 id 나 뺀 후보 id 를 --knowledge 로 주면 종료 코드 2 와 REQUEST-KNOWLEDGE-UNKNOWN 이다", async () => {
  assert.equal((await send()).code, 0)
  knowledgeCandidate("2026-12-11-cccccccc", "뺀 것", "뺌: 일반 지식", [{ date: "2026-12-11", fact: "뺀 사실", from: "코디네이터", source: "실측" }])
  for (const id of ["2026-12-11-ffffffff", "2026-12-11-cccccccc"]) {
    const r = await request(["done", "--id", "R1", "--repo", receiver, "--knowledge", id])
    assert.equal(r.code, 2, r.lines.join("\n") + r.stderr)
    assert.deepEqual(r.lines, [`REQUEST-KNOWLEDGE-UNKNOWN R1 ${id}`])
    const json = await machine(["done", "R1", "--repo", receiver, "--knowledge", id, "--json"])
    assert.equal(json.code, 2)
    assert.equal(json.value.code, "REQUEST-KNOWLEDGE-UNKNOWN")
  }
  assert.equal(record(receiver, "R1").state, "sent")
})

test("결과 파일 없이 이유만 적어 닫은 옛 요청은 PR 근거가 없으면 배포가 unknown 이고 요약이 절이다", async () => {
  assert.equal((await send()).code, 0)
  assert.equal((await request(["fail", "--id", "R1", "--reason", "못 했다", "--repo", receiver, "--no-knowledge", "점검했다"])).code, 0)
  assert.deepEqual(record(receiver, "R1").result, { merged_prs: [], deployment: "unknown", summary: SUMMARY_NONE })
  assert.deepEqual(record(receiver, "R1").knowledge.lines, ["지식 후보 없음: 점검했다"])
})

test("닫은 뒤 후보를 뺌으로 바꾸거나 새 후보를 적어도 결과 요약은 그대로다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  knowledgeCandidate("2026-12-10-aaaaaaaa", "배포 창", "후보", [{ date: "2026-12-10", fact: "배포는 화요일에 한다", from: "코디네이터", source: "실측" }])
  assert.equal((await request(["fail", "--id", "R1", "--reason", "못 했다", "--repo", receiver, "--knowledge", "2026-12-10-aaaaaaaa"])).code, 0)
  const before = (await machine(getArgs(["--id", "R1"]))).value.result.summary
  knowledgeCandidate("2026-12-10-aaaaaaaa", "배포 창", "뺌: 일반 지식", [{ date: "2026-12-10", fact: "배포는 화요일에 한다", from: "코디네이터", source: "실측" }])
  knowledgeCandidate("2026-12-14-bbbbbbbb", "새 것", "후보", [{ date: "2026-12-14", fact: "새 사실", from: "코디네이터", source: "실측" }])
  assert.equal((await machine(getArgs(["--id", "R1"]))).value.result.summary, before)
  assert.match(before, /배포 창: 배포는 화요일에 한다/)
})

test("거절과 지식 묶음 요청의 done 은 옵션 없이 닫히고, 묶음 요청은 요약을 바꾸지 않고 요청 글에 지식 옵션이 없다", async () => {
  assert.equal((await send()).code, 0)
  assert.ok(lastSend().includes("--knowledge <후보 id> 나 --no-knowledge"), lastSend())
  assert.equal((await request(["reject", "--id", "R1", "--reason", "안 한다", "--repo", receiver])).code, 0)
  assert.equal(record(receiver, "R1").result, undefined)
  for (const id of ["knowledge-2026-12-14-3", "knowledge-2026-12-14-chat"]) {
    const sent = await machine(sendArgs().map((arg) => (arg === "approved-1" ? id : arg)))
    assert.equal(sent.code, 0, sent.stderr)
    assert.ok(!lastSend().includes("--no-knowledge"), lastSend())
    const number = sent.value.id as string
    const result = join(tmp, `${id}.json`)
    const summary = "2026-12-10-aaaaaaaa\t넘김\thttps://github.com/o/r/pull/1"
    writeFileSync(result, JSON.stringify({ merged_prs: [], deployment: "not_required", summary }))
    const done = await machine(["done", number, "--repo", receiver, "--scope-version", "1", "--result-file", result, "--json"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.value.result.summary, summary)
  }
})

test("옛 요청과 연동 요청 모두 닫힌 답 알림 글에 절이 붙고, 받음 답 알림에는 붙지 않는다", async () => {
  assert.equal((await send()).code, 0)
  assert.equal((await request(["accept", "--id", "R1", "--repo", receiver])).code, 0)
  assert.ok(!lastSend().includes("지식 후보:"), lastSend())
  assert.equal((await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"])).code, 0)
  assert.ok(lastSend().includes("지식 후보:\\n- 지식 후보 없음: 점검했다"), lastSend())
  const sent = await machine(sendArgs())
  assert.equal(sent.code, 0, sent.stderr)
  const number = sent.value.id as string
  assert.equal((await request(["accept", "--id", number, "--repo", receiver])).code, 0)
  assert.ok(!lastSend().includes("지식 후보:"), lastSend())
  assert.equal((await request(["fail", "--id", number, "--reason", "못 했다", "--repo", receiver, "--no-knowledge", "점검했다"])).code, 0)
  assert.ok(lastSend().includes("지식 후보:\\n- 지식 후보 없음: 점검했다"), lastSend())
})

// 아침 정리(orch board tidy)가 보낸 요청 항목에, 그 답을 기다리던 항목을 합친 뒤의 답을 본다
async function answerAbsorbed(rest: Json): Promise<Json> {
  assert.equal((await send()).code, 0)
  const [item] = board(sender)
  assert.equal(item.id, "req-receiver-1")
  writeFileSync(join(sender, ".orch/board.json"), JSON.stringify({ items: [{ ...item, stages: undefined, absorbed: ["work"], ...rest }] }))
  const done = await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"])
  assert.equal(done.code, 0, done.lines.join("\n") + done.stderr)
  return board(sender)[0]
}

const waiting = { text: "1. [wait: req-receiver-1 완료] 답 확인", done: false }
const stepsLeft = (item: Json) => item.details.filter((line: Json) => /^\d/.test(line.text) && !/요청 /.test(line.text)).map((line: Json) => line.done)

test("합친 요청 항목은 답이 끝나면 worker 줄이 있어도 기다리던 단계만 끝나고, 남은 단계가 있어 doing 으로 남는다", async () => {
  const row = { role: "impl", worktree: "wt", branch: "b", dispatch: "d", pr: null, status: "done", at: "2026-01-01", endedAt: "2026-01-02" }
  for (const workers of [undefined, [row]]) {
    const item = await answerAbsorbed({ workers, details: [waiting, { text: "2. [wait: req-receiver-12 완료] 다른 답", done: false }, { text: "3. 문서 정리", done: false }] })
    assert.equal(item.status, "doing")
    assert.deepEqual(stepsLeft(item), [true, false, false])
    rmSync(join(receiver, ".orch/state/requests"), { recursive: true, force: true })
    writeFileSync(join(sender, ".orch/board.json"), JSON.stringify({ items: [] }))
  }
})

test("합친 요청 항목에 기다리던 단계만 남았으면 답이 끝날 때 닫힌다", async () => {
  const item = await answerAbsorbed({ details: [waiting] })
  assert.equal(item.status, "done")
  assert.deepEqual(stepsLeft(item), [true])
})

for (const [name, rest, status] of [
  ["정할 것이 남은(decide)", { status: "decide", progress: "A안과 B안" }, "decide"],
  ["남은 일 줄이 있는", { details: [waiting, { text: "남은 일: PR #9", done: false }] }, "doing"],
  ["번호 없는 다음 할 일이 끝나지 않은", { next: [{ text: "사용자가 확인한다", done: false }] }, "doing"],
  ["반영하지 않은 PR 이 있는", { pr: 12 }, "doing"],
] as [string, Json, string][]) {
  test(`${name} 합친 요청 항목은 답이 끝나면 대기 단계만 끝나고 닫히지 않는다`, async () => {
    const item = await answerAbsorbed({ details: [waiting], ...rest })
    assert.equal(item.status, status)
    assert.deepEqual(stepsLeft(item), [true])
  })
}

test("답이 끝난 요청 항목에 정할 것이나 다음 할 일이 남았으면 아침 정리가 닫지 않고 알린다", async () => {
  assert.equal((await send()).code, 0)
  const [item] = board(sender)
  const row = { role: "impl", worktree: "wt", branch: "b", dispatch: "d", pr: null, status: "done", at: "2026-01-01", endedAt: "2026-01-02" }
  const put = (rest: Json) => writeFileSync(join(sender, ".orch/board.json"), JSON.stringify({ items: [{ ...item, stages: undefined, workers: [row], details: [item.details[0], waiting], ...rest }] }))
  put({})
  assert.equal((await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"])).code, 0)
  for (const [rest, reason] of [
    [{ status: "decide" }, /보낸 요청은 끝났지만 닫지 않았다. 정할 것이 남았다/],
    [{ next: [{ text: "사용자가 확인한다", done: false }] }, /보낸 요청은 끝났지만 닫지 않았다. 번호 단계 밖의 다음 할 일이 있다/],
  ] as [Json, RegExp][]) {
    put(rest)
    rmSync(join(sender, ".orch/state/board-tidy.json"), { force: true })
    assert.match(await tidySender(), reason)
    assert.notEqual(board(sender)[0].status, "done")
  }
})

test("PR 이 있고 배포나 릴리스 단계가 열려 있으면 같은 요청을 기다려도 합치지 않는다", async () => {
  assert.equal((await send()).code, 0)
  const [request1] = board(sender)
  for (const kind of ["deploy", "release"]) {
    for (const pr of [{ pr: 12 }, { "merged-pr": 12 }]) {
      writeFileSync(join(sender, ".orch/board.json"), JSON.stringify({ items: [request1] }))
      rmSync(join(sender, ".orch/state/board-tidy.json"), { force: true })
      addToSender({
        id: "work",
        title: "로그인",
        status: "wait",
        ...pr,
        stages: `merge=2,${kind}=3`,
        details: [waiting, { text: "2. PR 머지", done: "merged-pr" in pr }, { text: "3. 배포", done: false }],
      })
      assert.match(
        await tidySender(new MemoryGitHub({ prs: { "12": { state: "OPEN", isDraft: false, headRefName: "f", title: "x" } } } as never)),
        /합치지 않았다: PR 이 있고 배포나 릴리스 단계가 열려 있다/,
      )
      assert.equal(board(sender).length, 2)
    }
  }
})

for (const [name, line, reason, pr] of [
  ["열린 PR 이 둘이면", "PR #12 반영 뒤 문서 고치기", /합치지 않았다: 끝나지 않은 PR 이 둘 이상이다/, "12, 13"],
  ["다른 단계도 같은 PR 머지로 끝나면", "PR #12 머지", /합치지 않았다: PR #12 머지로 함께 끝나는 단계가 있다: 3\. PR #12 머지/],
  ["다른 할 일이 PR 번호만 언급하면", "PR #12 반영 뒤 문서 고치기", null],
  ["다른 할 일이 PR 과 상관없으면", "문서 고치기", null],
] as [string, string, RegExp | null, string?][]) {
  test(`같은 요청을 기다리는 항목의 ${name} 아침 정리가 ${reason ? "합치지 않고 이유를 알린다" : "합친다"}`, async () => {
    assert.equal((await send()).code, 0)
    addToSender({ id: "work", title: "로그인", status: "wait", pr: pr ?? 12, stages: "merge=2", details: [waiting, { text: "2. PR 머지", done: false }, { text: `3. ${line}`, done: false }] })
    const facts = { state: "OPEN", isDraft: false, headRefName: "f", title: "x" }
    const text = await tidySender(new MemoryGitHub({ prs: { "12": facts, "13": facts } } as never))
    if (reason) assert.match(text, reason)
    assert.equal(board(sender).length, reason ? 2 : 1, text)
    if (!reason)
      assert.ok(
        board(sender)[0].details.some((step: Json) => String(step.text).includes(line) && !step.done),
        text,
      )
  })
}

test("답을 쓰는 사이 아침 정리가 요청 항목에 다른 항목을 합쳐도 옮겨 온 단계를 덮거나 닫지 않는다", async () => {
  assert.equal((await send()).code, 0)
  const file = join(sender, ".orch/board.json")
  // 답은 이력 줄을 더한 뒤 닫는다. 닫는 쓰기 직전에 합쳐진 상황을 만든다
  let writes = 0
  boardWriteSeam.before = (path) => {
    if (realpathSync(path) !== realpathSync(file) || ++writes !== 2) return
    const [item] = board(sender)
    writeFileSync(file, JSON.stringify({ items: [{ ...item, stages: undefined, absorbed: ["work"], details: [waiting, { text: "2. 문서 정리", done: false }] }] }))
  }
  try {
    assert.equal((await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"])).code, 0)
  } finally {
    delete boardWriteSeam.before
  }
  assert.equal(writes, 2)
  assert.deepEqual([board(sender)[0].status, stepsLeft(board(sender)[0])], ["doing", [true, false]])
})

// 보낸 저장소의 보드를 실제 정리 명령으로 정리한다. 열린 PR 은 없다
async function tidySender(gh = new MemoryGitHub()): Promise<string> {
  const done = await call(() => withGitHub(gh, () => tidyMain(["--repo", sender, "--run", "rA"])), sender)
  assert.equal(done.code, 0, done.stdout + done.stderr)
  return done.stdout
}

const addToSender = (...items: Json[]) => writeFileSync(join(sender, ".orch/board.json"), JSON.stringify({ items: [...board(sender), ...items] }))

test("같은 요청의 답을 기다리는 항목은 아침 정리가 요청 항목에 합치고, 답이 끝나면 기다리던 단계만 끝난다", async () => {
  assert.equal((await send()).code, 0)
  addToSender({ id: "work", title: "로그인 화면", status: "wait", details: [waiting, { text: "2. 문서 정리", done: false }] })
  assert.match(await tidySender(), /BOARD-TIDY 2 -> 1[\s\S]*합침: req-receiver-1 /)
  const [merged, ...rest] = board(sender)
  assert.deepEqual([rest, merged.id, merged.absorbed, merged.status, stepsLeft(merged)], [[], "req-receiver-1", ["work"], "wait", [false, false]])
  assert.ok(!merged.details.some((line: Json) => line.text === "1. PR 머지"), "시작하지 않은 기본 단계는 뺀다")
  assert.equal((await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"])).code, 0)
  assert.deepEqual([board(sender)[0].status, stepsLeft(board(sender)[0])], ["doing", [true, false]])
})

// 요청 번호를 글로만 적은 항목(`receiver 요청 1 완료`)은 id 가 없어 확실한 중복이 아니다
const wordedWait = { text: "2. [wait: Receiver 요청 1 완료] 안내를 맞추는 PR 머지", done: false }
const pairWork = {
  id: "work",
  title: "검사 도구를 없애고 자동 검사만 남긴다",
  status: "doing",
  "merged-pr": 3,
  details: [{ text: "1. 도구를 없애는 PR 머지 (#3 merge)", done: true }, wordedWait, { text: "3. 설치 확인", done: false }],
}
const pairSteps = (item: Json) => item.details.filter((line: Json) => /^\d\./.test(line.text)).map((line: Json) => line.done)

const tidyArgs = async (args: string[], gh = new MemoryGitHub()): Promise<Awaited<ReturnType<typeof call>>> =>
  call(() => withLocker(memoryLock().lock, () => withGitHub(gh, () => tidyMain([...args, "--repo", sender, "--run", "rA"]))), sender)

const proposePair = async (items: string[], gh?: MemoryGitHub) => {
  const path = join(tmp, "groups.json")
  writeFileSync(path, JSON.stringify([{ title: "검사 도구 없애기", items, reason: "같은 요청이다" }]))
  return tidyArgs(["propose", path], gh)
}

for (const [name, last, code] of [
  ["머지할 때 다른 단계까지 함께 끝나면 제안하지 않고 이유를 알린다", "PR #5 머지", 1],
  ["후속 작업이 언급만 하면 합치기를 제안한다", "PR #5 반영 뒤 문서 고치기", 0],
  ["머지 단계에만 PR 이 적혀 있으면 제안한다", "문서 고치기", 0],
] as [string, string, number][]) {
  test(`답을 기다리는 항목의 PR 을 ${name}`, async () => {
    assert.equal((await send()).code, 0)
    const gh = new MemoryGitHub({ prs: { "5": { state: "OPEN", isDraft: false, headRefName: "f", title: "x" } } } as never)
    const lines = ["1. PR #5 머지", "2. [wait: Receiver 요청 1 완료] 확인", `3. ${last}`]
    addToSender({ id: "work", title: "안내 고치기", status: "doing", pr: 5, stages: "merge=1", details: lines.map((text) => ({ text, done: false })) })
    await tidySender(gh)
    const done = await proposePair(["work", "req-receiver-1"], gh)
    assert.equal(done.code, code, done.stdout + done.stderr)
    if (code) assert.match(done.stdout, /PR #5 머지로 함께 끝나는 단계가 있다: 3\. PR #5 머지/)
    else assert.match(done.stdout, /BOARD-TIDY-PROPOSE 1/)
  })
}

test("요청 번호를 글로만 적은 항목은 보낸 요청 항목과 자동으로 합치지 않고 같은 일일 수 있다고 알린다", async () => {
  assert.equal((await send()).code, 0)
  addToSender(pairWork, { id: "other", title: "다른 일", status: "wait", details: [{ text: "1. [wait: receiver 요청 2 완료] 확인", done: false }] })
  const text = await tidySender()
  assert.equal(board(sender).length, 3)
  assert.match(text, /같은 일일 수 있음: ".*"\(req-receiver-1\), "검사 도구를 없애고 자동 검사만 남긴다"\(work\)\. 보낸 요청과 그 답을 기다리는 일이다/)
  for (const items of [
    ["req-receiver-1", "other"],
    ["req-receiver-1", "work", "other"],
  ]) {
    const refused = await proposePair(items)
    assert.equal(refused.code, 1)
    assert.match(refused.stdout, /그 요청의 답을 기다리는 항목 하나와만 묶는다/)
  }
})

for (const [name, after] of [
  [
    "답이 끝나도 옮겨 온 단계가 그대로 남아 닫히지 않는다",
    async () => {
      assert.equal((await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"])).code, 0)
      const [item, ...rest] = board(sender)
      assert.deepEqual([rest, item.id, item.status, pairSteps(item)], [[], "req-receiver-1", "doing", [true, false, false]])
    },
  ],
  [
    "되돌리면 두 항목이 그대로 돌아온다",
    async (before: Json[]) => {
      assert.equal((await tidyArgs(["undo"])).code, 0)
      const plain = (rows: Json[]) => rows.map(({ stepAt: _stepAt, ...rest }) => rest)
      assert.deepEqual(plain(board(sender)), plain(before))
    },
  ],
] as [string, (before: Json[]) => Promise<void>][]) {
  test(`같은 요청으로 고른 두 항목은 요청 항목 하나에 모이고, ${name}`, async () => {
    assert.equal((await send()).code, 0)
    addToSender(pairWork)
    await tidySender()
    const before = board(sender)
    assert.equal((await proposePair(["work", "req-receiver-1"])).code, 0)
    const picked = await tidyArgs(["pick", "1"])
    assert.equal(picked.code, 0, picked.stdout + picked.stderr)
    const [item, ...rest] = board(sender)
    assert.deepEqual([rest, item.id, item.title, item.absorbed, item["merged-pr"], pairSteps(item)], [[], "req-receiver-1", "검사 도구 없애기", ["work"], 3, [true, false, false]])
    assert.ok(
      item.details.some((line: Json) => line.text === "1. 도구를 없애는 PR 머지 (PR #3)" && line.done),
      "끝난 줄의 사건 꼬리표는 참고 글이 된다",
    )
    await after(before)
  })
}

test("답이 끝난 요청 항목이 worker 줄 때문에 남아 있으면 아침 정리가 닫고, 남은 단계가 있으면 알리기만 한다", async () => {
  assert.equal((await send()).code, 0)
  const [item] = board(sender)
  const row = { role: "impl", worktree: "wt", branch: "b", dispatch: "d", pr: null, status: "done", at: "2026-01-01", endedAt: "2026-01-02" }
  const put = (details: Json[]) => writeFileSync(join(sender, ".orch/board.json"), JSON.stringify({ items: [{ ...item, stages: undefined, workers: [row], details: [item.details[0], ...details] }] }))
  put([waiting])
  assert.equal((await request(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"])).code, 0)
  assert.notEqual(board(sender)[0].status, "done")
  assert.match(await tidySender(), /닫음: req-receiver-1 .*보낸 요청의 답이 끝났다/)
  assert.deepEqual([board(sender)[0].status, stepsLeft(board(sender)[0])], ["done", [true]])
  rmSync(join(sender, ".orch/state/board-tidy.json"))
  put([waiting, { text: "2. 문서 정리", done: false }])
  assert.match(await tidySender(), /확인: req-receiver-1: 보낸 요청은 끝났지만 닫지 않았다. 끝나지 않은 단계가 있다/)
  assert.notEqual(board(sender)[0].status, "done")
})

test("복사한 저장소에서 답하면 원래 저장소의 요청을 닫지 않고 알림도 보내지 않는다", async () => {
  assert.equal((await send()).code, 0)
  const copy = join(tmp, "receiver-copy")
  cpSync(receiver, copy, { recursive: true })
  const before = sends().length
  const done = ["done", "--id", "R1", "--repo", copy, "--no-knowledge", "점검했다"]
  const codes = [(await request(done)).code, (await request(done)).code]
  assert.deepEqual({ codes, origin: record(receiver, "R1").state, copy: record(copy, "R1").state, notices: sends().length - before }, { codes: [3, 3], origin: "sent", copy: "sent", notices: 0 })
})

test("두 메인이 같은 저장소를 맡으면 요청을 받은 메인이 본문을 읽는다", async () => {
  // 받는 저장소에는 끝난 메인 rB 의 등록만 남아 있다. Orca 목록에서는 hub 가 먼저다
  const hub = join(tmp, "hub")
  git(hub)
  register(hub, "rH")
  register(sender, "rA")
  for (const repo of [hub, sender]) writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: [receiver] } }))
  const runs = {
    runs: [
      { id: "rA", coordinator_handle: "tA" },
      { id: "rH", coordinator_handle: "tH" },
    ],
    terminals: [
      { handle: "tA", agentIdentity: "claude", connected: true },
      { handle: "tH", agentIdentity: "claude", connected: true },
    ],
    repos: [{ path: hub }, { path: sender }],
  }
  orca({ ...runs, caller: "rX" })
  assert.equal((await send(["--run", "rX"])).code, 0)
  assert.equal(record(receiver, "R1").to_run, "rA")
  const get = ["get", "--repo", receiver, "--id", "R1", "--json"]
  orca({ ...runs, caller: "rA" })
  const mine = await machine(get)
  assert.equal(mine.code, 0, JSON.stringify(mine.value))
  assert.equal(mine.value.body, "로그인 오류를 고쳐 달라")
  orca({ ...runs, caller: "rH" })
  assert.equal((await machine(get)).value.code, "NOT-MAIN")
})

test("보낸 저장소 경로가 없으면 요청을 보내지 않는다", async () => {
  const sent = await send(["--repo", join(tmp, "sendr")])
  assert.equal(sent.code, 1, sent.lines.join("\n"))
  assert.match(sent.lines[0], /^REQUEST-REPO-FAIL /)
  assert.equal(sends().length, 0)
})

test("없는 번호의 done --json 오류에는 id 가 없다", async () => {
  const got = await machine(["done", "R9", "--repo", receiver, "--no-knowledge", "점검했다", "--json"])
  assert.equal(got.code, 3)
  assert.equal(got.value.code, "REQUEST-UNKNOWN")
  assert.equal("id" in got.value, false, JSON.stringify(got.value))
})

test("번호 파일이 사라져도 새 요청이 앞 요청 기록을 덮지 않는다", async () => {
  assert.equal((await send()).code, 0)
  rmSync(join(receiver, ".orch/state/requests/seq.json"))
  const next = await send(["--title", "다른 요청"])
  assert.equal(next.code, 0, next.lines.join("\n"))
  assert.equal(record(receiver, "R1").title, "로그인 고침")
  assert.equal(record(receiver, "R2").title, "다른 요청")
})

test("번호 파일을 잃었을 때 손상된 기록의 번호도 다시 쓰지 않고, 보관본을 읽지 못하면 보내지 않는다", async () => {
  const dir = join(receiver, ".orch/state/requests")
  assert.equal((await send()).code, 0)
  // R1 은 보관본에만 있고 형식이 깨졌다. R2 는 기록 파일이 깨졌다
  rmSync(join(dir, "R1.json"))
  writeFileSync(join(dir, "closed.json"), '{"R1": {}}')
  writeFileSync(join(dir, "R2.json"), "{")
  rmSync(join(dir, "seq.json"))
  const next = await send(["--title", "다른 요청"])
  assert.equal(next.code, 0, next.lines.join("\n"))
  assert.equal(record(receiver, "R3").title, "다른 요청")
  assert.equal(readFileSync(join(dir, "R2.json"), "utf8"), "{")
  rmSync(join(dir, "seq.json"))
  writeFileSync(join(dir, "closed.json"), "{")
  const before = sends().length
  for (let i = 0; i < 2; i++) {
    const refused = await send(["--title", "셋째 요청"])
    assert.equal(refused.code, 1, refused.lines.join("\n"))
    assert.match(refused.lines[0], /^REQUEST-IO-FAIL /)
  }
  assert.equal(sends().length, before)
})

test("끝난 요청 보관본이 손상돼도 새 요청을 보낸다", async () => {
  assert.equal((await send()).code, 0)
  writeFileSync(join(receiver, ".orch/state/requests/closed.json"), "{")
  const next = await send(["--title", "다른 요청"])
  assert.equal(next.code, 0, next.lines.join("\n"))
  assert.equal(record(receiver, "R2").title, "다른 요청")
})

// --- 보낼 곳과 답할 메인을 정하는 조건, 인자를 거절하는 조건 ---

const scopeFile = () => {
  const path = join(tmp, "scope.md")
  writeFileSync(path, "모바일 로그인도 고친다\n")
  return path
}

const proposeArgs = (extra: string[] = []) => [
  "propose-scope",
  "--id",
  "R1",
  "--to",
  receiver,
  "--repo",
  sender,
  "--run",
  "rA",
  "--proposal-id",
  "a",
  "--scope-version",
  "1",
  "--body-file",
  scopeFile(),
  "--json",
  ...extra,
]

const answerArgs = (extra: string[] = []) => ["answer-scope", "--id", "R1", "--repo", receiver, "--proposal-id", "a", "--decision", "accept", "--reason", "검토 결과", "--json", ...extra]

// 진입점은 요청 번호가 없으면 스크립트를 부르기 전에 막는다. 스크립트의 인자 검사는 main 을 바로 불러 본다
async function direct(args: string[]) {
  const done = await request(args)
  assert.equal(done.stdout.trim().split("\n").length, 1, `${args.join(" ")} ${done.stdout}${done.stderr}`)
  return { code: done.code, value: JSON.parse(done.stdout) as Json }
}

const resultFile = (result: Json) => {
  const path = join(tmp, "result.json")
  writeFileSync(path, JSON.stringify(result))
  return path
}

const edit = (change: Json) => writeFileSync(join(receiver, ".orch/state/requests/R1.json"), JSON.stringify({ ...record(receiver, "R1"), ...change }))

test("연동 명령에 받지 않는 옵션이나 읽지 못할 번호를 주면 사용 오류로 끝나고 요청과 알림이 그대로다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  assert.equal((await machine(proposeArgs())).code, 0)
  const before = file(receiver, "R1")
  const sent = sends().length
  const huge = "9".repeat(20)
  const get = ["get", "--repo", receiver, "--id", "R1"]
  const swap = (args: string[], from: string, to: string) => args.map((arg) => (arg === from ? to : arg))
  const refused: [string[], RegExp][] = [
    [sendArgs(["--delivery-id", "approved-2", "--id", "R1"]), /--id /],
    [proposeArgs(["--proposal-id", "b", "--reason", "이유"]), /--reason /],
    [answerArgs(["--to", receiver]), /--to /],
    [["mark-scope-applied", "--id", "R1", "--repo", receiver, "--scope-version", "1", "--reason", "이유"], /--reason /],
    [[...receiverArgs(), "--run", "rA", "--json"], /--run /],
    [getArgs(["--id", "R1", "--title", "제목"]), /--title /],
    [answerArgs(["--decision", "later"]), /--decision/],
    [["answer-scope", "--repo", receiver, "--json"], /요청 번호/],
    ...["R0", huge, "아홉"].map((id): [string[], RegExp] => [swap(answerArgs(), "R1", id), /요청 번호/]),
    ...["0", "1x", "-1", "1.5", "1e0", huge].map((version): [string[], RegExp] => [proposeArgs(["--proposal-id", "b", `--scope-version=${version}`]), /--scope-version/]),
    [["mark-scope-applied", "--id", "R1", "--repo", receiver], /--scope-version/],
    ...["R0", huge, "아홉"].map((id): [string[], RegExp] => [getArgs(["--id", id]), /--id/]),
    ...["-1", "1x", huge].map((version): [string[], RegExp] => [getArgs(["--id", "R1", `--after-version=${version}`]), /--after-version/]),
    [["get", "--repo", receiver], /받는 쪽 조회/],
    [[...get, "--run", "rA"], /받는 쪽 조회/],
    [[...get, "--delivery-id", "approved-1"], /받는 쪽 조회/],
    [[...get, "--after-version", "1"], /받는 쪽 조회/],
    [["accept", "--id", "R1", "--repo", receiver, "--delivery-id", "approved-1"], /조회 옵션/],
    [["accept", "--id", "R1", "--repo", receiver, "--after-version", "1"], /조회 옵션/],
    [["done", "--id", "R1", "--repo", receiver, "--scope-version", "1", "--no-knowledge", "점검했다", "--delivery-id", "approved-1"], /조회 옵션/],
    [["done", "--id", "R1", "--repo", receiver, "--scope-version", "1", "--no-knowledge", "점검했다", "--after-version", "1"], /조회 옵션/],
    [["--repo", receiver, "get", "--id", "R0"], /--id/],
  ]
  for (const [args, reason] of refused) {
    const got = await direct(args)
    assert.deepEqual([got.code, got.value.code], [2, "REQUEST-USAGE"], `${args.join(" ")} ${JSON.stringify(got.value)}`)
    assert.match(got.value.reason, reason)
  }
  assert.equal(file(receiver, "R1"), before)
  assert.equal(sends().length, sent)
  assert.equal(existsSync(join(receiver, ".orch/state/requests/R2.json")), false)
})

test("모르는 옵션으로 조회나 연동 답을 부르면 JSON 한 줄로 오류를 알린다", async () => {
  for (const args of [
    ["get", "--bogus"],
    ["answer-scope", "--bogus"],
    ["accept", "--id", "R1", "--json", "--bogus"],
  ]) {
    const got = await direct(args)
    assert.deepEqual([got.code, got.value.code], [2, "REQUEST-USAGE"], args.join(" "))
  }
  const human = await request(["accept", "--id", "R1", "--bogus"])
  assert.equal(human.code, 2)
  assert.equal(human.stdout, "")
  assert.match(human.stderr, /orch-request: .*--bogus/)
})

test("사람이 보내는 명령의 인자가 틀리면 사용 오류로 끝나고 아무것도 보내지 않는다", async () => {
  const base = ["send", "--to", receiver, "--repo", sender, "--run", "rA"]
  const refused: [string[], RegExp][] = [
    [[...base, "--body", "본문"], /--to 와 --title/],
    [[...base, "--title", " ", "--body", "본문"], /--to 와 --title/],
    [["send", "--repo", sender, "--title", "제목", "--body", "본문"], /--to 와 --title/],
    [[...base, "--title", "제목"], /--body 와 --body-file/],
    [[...base, "--title", "제목", "--body", "본문", "--body-file", scopeFile()], /--body 와 --body-file/],
    [[...base, "--title", "제목", "--body", " \n "], /본문이 비었다/],
    [[...base, "--title", "제목", "--body", "본문", "남은말"], /알 수 없는 인자: 남은말/],
    [[...base, "--title", "제목", "--body", "본문", "--result-file", scopeFile()], /--result-file/],
    [["bogus", "--repo", receiver], /가운데 하나를 준다/],
    [[], /가운데 하나를 준다/],
  ]
  for (const [args, reason] of refused) {
    const got = await request(args, sender)
    assert.equal(got.code, 2, `${args.join(" ")} ${got.stdout}`)
    assert.match(got.stderr, reason)
  }
  const help = await request([...base, "--title", "제목", "--body", "본문", "--help"])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /request/)
  assert.deepEqual(sends(), [])
  assert.equal(existsSync(join(receiver, ".orch/state/requests")), false)
})

test("답하는 명령의 인자가 틀리면 사용 오류로 끝나고 요청과 보드와 알림이 그대로다", async () => {
  assert.equal((await send()).code, 0)
  const before = [file(receiver, "R1"), JSON.stringify(board(receiver)), sends().length]
  const refused: [string[], RegExp][] = [
    [["accept", "--repo", receiver], /요청 번호/],
    [["accept", "--id", "아홉", "--repo", receiver], /요청 번호/],
    [["reject", "--id", "R1", "--repo", receiver, "--reason", " "], /--reason 이 필요하다/],
    [["accept", "--id", "R1", "--repo", receiver, "--open-main", "열어 주세요"], /메인 열기 옵션/],
    [["done", "--id", "R1", "--repo", receiver, "--knowledge", " , "], /쉼표로 나눠/],
  ]
  for (const [args, reason] of refused) {
    const got = await request(args)
    assert.equal(got.code, 2, `${args.join(" ")} ${got.stdout}`)
    assert.match(got.stderr, reason)
  }
  const broken = join(tmp, "broken.json")
  writeFileSync(broken, "{")
  const unread = await request(["done", "--id", "R1", "--repo", receiver, "--result-file", broken, "--no-knowledge", "점검했다"])
  assert.equal(unread.code, 2)
  assert.match(unread.stderr, /JSON 을 읽을 수 없다/)
  // 없는 결과 파일은 인자 꼴이 아니라 읽기 실패다. 사용법 오류로 줄이지 않는다
  const missing = ["done", "--id", "R1", "--repo", receiver, "--result-file", join(tmp, "missing.json"), "--no-knowledge", "점검했다"]
  const got = await machine([...missing, "--json"])
  assert.deepEqual([got.code, got.value.code], [1, "REQUEST-IO-FAIL"])
  let called: RunResult | null = null
  await call(() => (called = orchRequest(missing, { timeoutMs: 60_000 })).code)
  assert.equal(called!.code, 1)
  assert.match(called!.stderr, /orch-request: .*ENOENT/)
  assert.deepEqual([file(receiver, "R1"), JSON.stringify(board(receiver)), sends().length], before)
})

test("작업 폴더가 받는 저장소면 --repo 없이 목록을 보고 답하며, 보낸 저장소면 그 저장소에서 보낸 것으로 적는다", async () => {
  assert.equal((await request(["send", "--to", receiver, "--title", "제목", "--body", "본문", "--run", "rA"], sender)).code, 0)
  assert.equal(record(receiver, "R1").from.repo, sender)
  assert.deepEqual((await request(["list"], receiver)).lines, ["REQUEST R1 sent from=sender REQ1 「제목」"])
  const accepted = await request(["accept", "--id", "R1", "--run", "rB"], receiver)
  assert.equal(accepted.code, 0, accepted.stderr)
  assert.equal(record(receiver, "R1").state, "accepted")
  assert.equal(record(receiver, "R1").history.at(-1).run, "rB")
})

test("보낸 터미널을 알면 기록에 남기고 모르면 비워 둔다", async () => {
  assert.equal((await send()).code, 0)
  assert.equal((await machine(sendArgs())).code, 0)
  env.ORCA_TERMINAL_HANDLE = "tA"
  assert.equal((await send()).code, 0)
  assert.equal((await machine(sendArgs(["--delivery-id", "approved-2"]))).code, 0)
  assert.deepEqual(
    ["R1", "R2", "R3", "R4"].map((id) => record(receiver, id).from.terminal),
    [null, null, "tA", "tA"],
  )
})

test("받는 저장소의 메인이 자기 저장소에 요청하면 거절하고 기록과 알림을 남기지 않는다", async () => {
  const self = await send(["--run", "rB"])
  assert.equal(self.code, 3)
  assert.deepEqual(self.lines, [`REQUEST-SELF rB ${receiver}`])
  assert.deepEqual(sends(), [])
  assert.equal(existsSync(join(receiver, ".orch/state/requests")), false)
})

test("공개 지식 요청은 받는 저장소의 메인이 자기 저장소에 보내도 받는다", async () => {
  const sent = await machine(sendArgs(["--run", "rB", "--delivery-id", "knowledge-public-2026-12-24-1"]))
  assert.equal(sent.code, 0, JSON.stringify(sent.value))
  assert.equal(record(receiver, "R1").to_run, "rB")
})

test("보내는 저장소에 메인이 없는데 그 저장소로 요청하면 세션을 열겠다고 묻지 않고 메인이 없다고 알린다", async () => {
  orca({})
  // 잘못 열면 새 메인을 기다리게 되므로, 실제 시간이 걸리지 않게 시계를 넘긴다
  let now = Date.now()
  const timing = { now: () => now, sleep: (ms: number) => void (now += ms) }
  const r = await request(["send", "--to", sender, "--repo", sender, "--run", "rA", "--title", "제목", "--body", "본문", "--open-main", "열어 주세요", "--agent", "claude"], sender, timing)
  assert.equal(r.code, 3)
  assert.equal(r.lines[0], `REQUEST-NO-MAIN ${sender}`)
  assert.match(r.stdout, /loop start/)
  assert.match(r.stdout, /pipeline\.main_repos/)
  assert.doesNotMatch(r.stdout, /MAIN-OPEN/)
  assert.deepEqual(launches(), [])
})

test("메인이 없어 다시 보낼 명령을 안내할 때 보낸 Run 과 알림 전용 표시와 본문 파일을 그대로 넣는다", async () => {
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", connected: true }] })
  const again = (r: { lines: string[] }) => r.lines.find((line) => line.startsWith("MAIN-OPEN-WITH "))!
  const plain = again(await send())
  assert.match(plain, / --run rA /)
  assert.match(plain, / --body '?로그인/)
  assert.doesNotMatch(plain, /--notice|--body-file/)
  const body = scopeFile()
  const notice = again(await request(["send", "--to", receiver, "--repo", sender, "--title", "제목", "--body-file", body, "--notice"]))
  assert.ok(notice.includes(`--body-file ${body}`), notice)
  assert.match(notice, / --notice /)
  assert.doesNotMatch(notice, /--run|--body /)
})

test("메인을 판정하지 못한 요청은 세션 열기를 묻지 않고, 알림이 실패한 요청은 보냈다고 알리지 않는다", async () => {
  orca({ run_list_ok: 0 })
  const unknown = await send(["--open-main", "열어 주세요", "--agent", "claude"])
  assert.equal(unknown.code, 1)
  assert.equal(unknown.lines.length, 1, unknown.stdout)
  assert.match(unknown.lines[0], /^REQUEST-MAIN-UNKNOWN /)
  assert.deepEqual(launches(), [])
  const runs = { runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }] }
  orca({ ...runs, send_fails: true })
  assert.doesNotMatch((await send()).stdout, /REQUEST-SENT/)
  // 영수증이 없는 알림은 갔을 수 있다. 다시 보내도 되는 실패와 이름을 나눈다
  orca({ ...runs, send_no_id: true })
  const lost = await send(["--notice"])
  assert.equal(lost.code, 1)
  assert.match(lost.lines[0], /^REQUEST-SEND-UNCONFIRMED /)
})

test("전달을 확인하지 못한 연동 요청을 같은 식별자로 다시 보내면 메인에게 두 번 알리지 않고 기존 요청을 돌려준다", async () => {
  const runs = { runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude" }] }
  orca({ ...runs, send_no_id: true })
  assert.equal((await machine(sendArgs())).value.code, "REQUEST-SEND-UNCONFIRMED")
  assert.equal(sends().length, 1)
  orca(runs)
  const again = await machine(sendArgs())
  assert.equal(again.code, 0, JSON.stringify(again.value))
  assert.deepEqual([again.value.id, again.value.delivery_state], ["R1", "pending"])
  assert.equal(sends().length, 1)
})

test("연동 요청을 알린 뒤 기록하지 못하면 실패와 함께 요청 번호를 알린다", async () => {
  const state = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as Json
  orca({ ...state, break_record: join(receiver, ".orch/state/requests/R1.json") })
  const got = await machine(sendArgs())
  assert.deepEqual([got.code, got.value.code, got.value.id], [1, "REQUEST-SEND-FAIL", "R1"], JSON.stringify(got.value))
})

test("받는 저장소가 git 저장소가 아니면 --to 경로를 알리고 보내지 않는다", async () => {
  const plain = join(tmp, "plain")
  mkdirSync(plain)
  const to = await machine(sendArgs(["--to", plain]))
  assert.deepEqual([to.code, to.value.code], [1, "REQUEST-REPO-FAIL"], JSON.stringify(to.value))
  assert.match(to.value.reason, /--to/)
  const from = await machine(sendArgs(["--repo", plain]))
  assert.deepEqual([from.code, from.value.code], [1, "REQUEST-REPO-FAIL"], JSON.stringify(from.value))
  assert.match(from.value.reason, /--repo/)
  assert.deepEqual(sends(), [])
})

test("사람이 부른 받는 메인 조회는 메인 없음과 판정하지 못함을 다른 줄로 알린다", async () => {
  orca({})
  const none = await request(receiverArgs())
  assert.deepEqual([none.code, none.lines], [0, [`REQUEST-NO-MAIN ${receiver}`]])
  orca({ run_list_ok: 0 })
  const unknown = await request(receiverArgs())
  assert.equal(unknown.code, 0)
  assert.match(unknown.lines[0], /^REQUEST-MAIN-UNKNOWN .*offline/)
})

test("받는 메인 조회에서 저장소 목록을 읽지 못하면 판정하지 못한 상태이고, 후보가 없는 이름은 사용 오류다", async () => {
  const byName = ["receiver", "--to", "elsewhere", "--repo", sender, "--json"]
  orca({ repo_list_fail: true })
  const unread = await machine(byName)
  assert.deepEqual([unread.code, unread.value.state], [0, "unknown"], JSON.stringify(unread.value))
  orca({})
  const absent = await machine(byName)
  assert.deepEqual([absent.code, absent.value.code], [2, "REQUEST-USAGE"])
})

test("부른 세션이나 메인을 판정하지 못하면 메인이 아니라고 하지 않고 모른다고 알린다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const state = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as Json
  const get = ["get", "--repo", receiver, "--id", "R1"]
  orca({ ...state, run_list_ok: 0 })
  assert.equal((await machine(get)).value.code, "REQUEST-MAIN-UNKNOWN")
  env.ORCA_TERMINAL_HANDLE = "tB"
  orca({ ...state, no_run: true })
  assert.equal((await machine(get)).value.code, "REQUEST-MAIN-CALLER-UNKNOWN")
  // 메인으로 등록된 Run 이 없는 저장소는 받은 Run 과 견주려고 부른 Run 을 읽는다
  rmSync(join(receiver, ".orch/state/loop-runs"), { recursive: true, force: true })
  assert.equal((await machine(answerArgs())).value.code, "REQUEST-MAIN-CALLER-UNKNOWN")
  env.ORCA_TERMINAL_HANDLE = undefined
  assert.equal((await machine(answerArgs())).value.code, "NOT-MAIN")
})

test("받는 저장소에 새 메인이 있으면 요청을 받았던 옛 Run 은 본문을 읽지 못한다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  edit({ to_run: "rA" })
  const state = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as Json
  orca({ ...state, caller: "rA" })
  const got = await machine(["get", "--repo", receiver, "--id", "R1"])
  assert.deepEqual([got.code, got.value.code], [1, "NOT-MAIN"])
})

test("요청을 받은 메인이 끝났으면 그 저장소를 맡은 메인이 답하고, 맡지 않은 Run 은 답하지 못한다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  assert.equal((await machine(proposeArgs())).code, 0)
  rmSync(join(receiver, ".orch/state/loop-runs"), { recursive: true, force: true })
  const hub = join(tmp, "hub")
  git(hub)
  register(hub, "rH")
  writeFileSync(join(hub, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: [receiver] } }))
  const names = ["A", "H"]
  const state = {
    runs: names.map((name) => ({ id: `r${name}`, coordinator_handle: `t${name}` })),
    terminals: names.map((name) => ({ handle: `t${name}`, agentIdentity: "claude", connected: true })),
    repos: [{ path: hub }],
  }
  orca({ ...state, caller: "rA" })
  assert.equal((await machine(answerArgs())).value.code, "NOT-MAIN")
  orca({ ...state, no_run: true })
  assert.equal((await machine(answerArgs())).value.code, "NOT-MAIN")
  // 받은 Run 이 끝난 것은 읽었는데 맡은 메인을 찾는 조회가 실패한다
  orca({ ...state, caller: "rH", run_list_ok: 1 })
  assert.equal((await machine(answerArgs())).value.code, "REQUEST-MAIN-UNKNOWN")
  // 받은 Run 이 끝났는지 묻는 첫 조회만 실패한다. 끝난 것으로 보고 다른 메인의 답을 받지 않는다
  rmSync(join(tmp, "run-list.count"))
  orca({ ...state, caller: "rH", run_list_alternates: true })
  const unread = await machine(answerArgs())
  assert.deepEqual([unread.code, unread.value.code], [1, "REQUEST-MAIN-UNKNOWN"])
  assert.match(unread.value.reason, /rB 이 끝났는지 조회하지 못했다.*다시 부른다/)
  assert.equal(record(receiver, "R1").scope_version ?? 1, 1)
  orca({ ...state, caller: "rH" })
  assert.equal((await machine(["get", "--repo", receiver, "--id", "R9"])).value.code, "REQUEST-UNKNOWN")
  const accepted = await machine(answerArgs())
  assert.equal(accepted.code, 0, JSON.stringify(accepted.value))
  assert.equal(accepted.value.scope_version, 2)
})

test("받는 쪽 조회는 적용한 범위 버전을 함께 내고, 다른 저장소가 받은 기록은 없는 요청으로 답한다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const get = (repo: string, id = "R1") => machine(["get", "--repo", repo, "--id", id])
  assert.equal((await get(receiver)).value.applied_scope_version, 1)
  edit({ scope_version: 3, applied_scope_version: 2 })
  assert.equal((await get(receiver)).value.applied_scope_version, 2)
  const copy = join(tmp, "receiver-copy")
  cpSync(receiver, copy, { recursive: true })
  for (const got of [await get(copy), await get(receiver, "R9")]) assert.deepEqual([got.code, got.value.code], [3, "REQUEST-UNKNOWN"])
})

test("같은 Run 이라도 다른 저장소에서 보낸 요청은 번호로 조회하지 못한다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const other = join(tmp, "other")
  git(other)
  const got = await machine(getArgs(["--repo", other, "--id", "R1"]))
  assert.deepEqual([got.code, got.value.code], [3, "REQUEST-UNKNOWN"])
})

test("마지막으로 읽은 버전 뒤에 답이 오면 조회가 새 답을 돌려준다", async () => {
  const sent = await machine(sendArgs())
  assert.equal((await request(["hold", "--id", "R1", "--repo", receiver, "--reason", "확인할 것이 있다"])).code, 0)
  const got = await machine(getArgs(["--id", "R1", "--after-version", String(sent.value.response_version)]))
  assert.equal(got.code, 0, JSON.stringify(got.value))
  assert.deepEqual([got.value.changed, got.value.state, got.value.reason], [true, "held", "확인할 것이 있다"])
})

test("범위 변경과 답이 거절되면 있는 요청은 번호를, 없는 요청은 번호 없이 알린다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const mark = (id: string) => machine(["mark-scope-applied", "--id", id, "--repo", receiver, "--scope-version", "9"])
  const wrong = await mark("R1")
  assert.deepEqual([wrong.code, wrong.value.id], [3, "R1"], JSON.stringify(wrong.value))
  const absent = await mark("R9")
  assert.deepEqual([absent.value.code, "id" in absent.value], ["REQUEST-UNKNOWN", false])
  assert.equal((await request(["reject", "--id", "R1", "--repo", receiver, "--reason", "하지 않는다"])).code, 0)
  const closed = await machine(["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다", "--json"])
  assert.deepEqual([closed.code, closed.value.code, closed.value.id], [3, "REQUEST-CLOSED", "R1"])
})

test("받는 저장소의 메인이 아닌 Run 의 답은 막고 요청과 알림을 그대로 둔다", async () => {
  assert.equal((await send()).code, 0)
  const state = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as Json
  orca({ ...state, caller: "rA" })
  const before = [file(receiver, "R1"), sends().length]
  const done = ["done", "--id", "R1", "--repo", receiver, "--no-knowledge", "점검했다"]
  const human = await request(done)
  assert.equal(human.code, 1)
  assert.match(human.stderr, /NOT-MAIN main=rB caller=rA/)
  assert.equal(human.stdout, "")
  const blocked = await machine([...done, "--json"])
  assert.deepEqual([blocked.code, blocked.value.code], [1, "REQUEST-MAIN-GUARD"])
  const blank = await machine([...done, "--json", "--not-main", " "])
  assert.deepEqual([blank.code, blank.value.code], [2, "REQUEST-USAGE"])
  assert.deepEqual([file(receiver, "R1"), sends().length], before)
})

test("답 알림을 보내지 못했거나 보낼 곳이 없으면 답은 기록하고 그 사실을 알린다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const state = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as Json
  orca({ ...state, send_fails: true })
  const pending = await request(["accept", "--id", "R1", "--repo", receiver])
  assert.equal(pending.code, 0, pending.stderr)
  assert.match(pending.stdout + pending.stderr, /REQUEST-NOTIFY-PENDING R1 /)
  assert.equal(record(receiver, "R1").pending_replies.length, 1)
  // 보낸 Run 도 보낸 저장소의 메인도 없다
  orca({ runs: [{ id: "rB", coordinator_handle: "tB" }], terminals: [{ handle: "tB", agentIdentity: "claude", connected: true }] })
  const skipped = await machine(["fail", "--id", "R1", "--repo", receiver, "--reason", "못 했다", "--no-knowledge", "점검했다", "--json"])
  assert.deepEqual([skipped.code, skipped.value.state], [0, "failed"])
  assert.match(skipped.stderr, /보낸 Run rA 이 끝났고/)
})

// 마무리가 이미 근거를 남긴 요청을 닫는다
async function closeWith(verb: "done" | "fail", evidence: Json[], result: Json, github = new MemoryGitHub({ prs: {} })) {
  edit({ pr_evidence: evidence })
  const args = [verb, "--id", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", resultFile(result), "--no-knowledge", "점검했다", "--json"]
  return { got: await withGitHub(github, () => machine(verb === "fail" ? [...args, "--reason", "못 했다"] : args)), github }
}

test("마무리가 근거를 남긴 PR 은 요약이 없고 origin 을 읽지 못해도 GitHub 조회 없이 닫는다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  writeFileSync(join(receiver, ".orch/board.json"), '{"items":[]}')
  origin = null
  const commit = "a".repeat(40)
  const { got, github } = await closeWith("done", [{ url: DIRECT_PR, merge_commit: commit, deployment: "success", deploy_commit: commit }], {
    merged_prs: [DIRECT_PR],
    deployment: "success",
    summary: null,
  })
  assert.equal(got.code, 0, JSON.stringify(got.value))
  assert.equal(got.value.state, "done")
  assert.deepEqual(github.calls, [])
})

test("받는 저장소의 origin 을 읽지 못하면 직접 머지한 PR 을 다른 저장소의 것으로 보지 않고 다시 부르라고 알린다", async () => {
  for (const address of [null, "https://github.com/"]) {
    origin = address
    const { done, before, calls } = await doneWithDirectPr(MERGED, { deployment: "not_required", summary: "고쳤다" })
    assert.equal(done.code, 1, done.stdout)
    assert.match(done.lines[0], /^REQUEST-PR-LOOKUP-FAIL .*origin/)
    assert.doesNotMatch(done.stderr, /REQUEST-PR-OTHER-REPO/)
    assert.equal(calls.length, 0)
    assert.equal(file(receiver, "R1"), before)
  }
})

test("머지됐다는데 머지 커밋이 없으면 근거로 쓰지 않고 다시 부르라고 알린다", async () => {
  for (const mergeCommit of [null, { oid: "" }]) {
    const { done, before } = await doneWithDirectPr({ state: "MERGED", mergeCommit }, { deployment: "not_required", summary: "고쳤다" })
    assert.equal(done.code, 1)
    assert.match(done.lines[0], /^REQUEST-PR-LOOKUP-FAIL /)
    assert.equal(file(receiver, "R1"), before)
  }
})

test("직접 머지한 PR 을 적어 실패로 닫아도 머지 근거를 남기고, 이미 닫힌 요청은 PR 을 조회하지 않는다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  const result = { merged_prs: [DIRECT_PR], deployment: "not_required", summary: "일부만 했다" }
  const { got } = await closeWith("fail", [], result, new MemoryGitHub({ prs: { [DIRECT_PR]: MERGED } }))
  assert.equal(got.code, 0, JSON.stringify(got.value))
  assert.equal(got.value.state, "failed")
  assert.equal(record(receiver, "R1").pr_evidence[0].merge_commit, "b".repeat(40))
  const again = await closeWith("fail", [], result)
  assert.equal(again.got.value.code, "REQUEST-CLOSED")
  assert.deepEqual(again.github.calls, [])
  const absent = await machine(["done", "--id", "R9", "--repo", receiver, "--result-file", resultFile(result), "--no-knowledge", "점검했다", "--json"])
  assert.deepEqual([absent.code, absent.value.code], [3, "REQUEST-UNKNOWN"])
})

test("배포 설정이 있는 저장소는 배포 성공 없이 완료하지 못하고, 실패로는 닫는다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  writeFileSync(join(receiver, ".orch/board.json"), '{"items":[]}')
  const evidence = [{ url: DIRECT_PR, merge_commit: "a".repeat(40), deployment: "not_required", deploy_commit: null }]
  const result = { merged_prs: [DIRECT_PR], deployment: "not_required", summary: "고쳤다" }
  for (const finish of [{ deploy_workflow: "deploy.yml" }, { deploy_branch: "release" }]) {
    writeFileSync(join(receiver, ".orch/config.json"), JSON.stringify({ finish }))
    const { got } = await closeWith("done", evidence, result)
    assert.deepEqual([got.code, got.value.code], [3, "REQUEST-RESULT-UNCONFIRMED"], JSON.stringify(got.value))
  }
  assert.equal((await closeWith("fail", evidence, result)).got.value.state, "failed")
})

const MERGE = "a".repeat(40)
const LATER = "c".repeat(40)
const RUN = "https://github.com/Example/repo/actions/runs/55"
const FAILED_DEPLOY = { url: DIRECT_PR, merge_commit: MERGE, deployment: "unknown", deploy_commit: null, deploy_verdict: "failure" }
const DEPLOY_RUN = { status: "completed", conclusion: "success", head_sha: LATER, head_branch: "main", path: ".github/workflows/deploy.yml", name: "Deploy", workflow_id: 7 }

// 배포 설정이 있는 저장소에서 마무리가 실패로 기록한 PR 의 요청을, summary 를 적고 success 로 닫아 본다
async function closeAfterFailedDeploy(
  summary: string | null,
  run: Json | null = DEPLOY_RUN,
  behind = 0,
  finish: Json | null = { deploy_workflow: "deploy.yml", deploy_branch: "main" },
  evidence: Json = FAILED_DEPLOY,
) {
  assert.equal((await machine(sendArgs())).code, 0)
  writeFileSync(join(receiver, ".orch/board.json"), '{"items":[]}')
  if (finish) writeFileSync(join(receiver, ".orch/config.json"), JSON.stringify({ finish }))
  const github = new MemoryGitHub({ prs: {}, runs: run ? { "55": run } : {}, behind: { [`${MERGE}...${LATER}`]: behind } })
  return closeWith("done", [evidence], { merged_prs: [DIRECT_PR], deployment: "success", summary }, github)
}

for (const workflow of ["deploy.yml", "Deploy", ".github/workflows/deploy.yml", "7"]) {
  test(`배포가 실패로 기록된 PR 은 머지 커밋이 든 뒤의 성공한 배포 실행으로 닫힌다: ${workflow}`, async () => {
    const { got } = await closeAfterFailedDeploy(`다시 배포했다 ${RUN}/attempts/2`, DEPLOY_RUN, 0, { deploy_workflow: workflow, deploy_branch: "main" })
    assert.equal(got.code, 0, JSON.stringify(got.value))
    assert.equal(got.value.state, "done")
    assert.deepEqual(record(receiver, "R1").pr_evidence, [{ url: DIRECT_PR, merge_commit: MERGE, deployment: "success", deploy_commit: LATER }])
    assert.equal(record(receiver, "R1").result.deployment, "success")
  })
}

const REFUSED_RUNS: [string, Parameters<typeof closeAfterFailedDeploy>, RegExp][] = [
  ["배포 실행 주소 없이 글만 적으면", ["배포를 다시 확인했다"], /summary 에 배포 실행 주소\(https:\/\/github\.com\/example\/repo\/actions\/runs\/<번호>\)가 없다/],
  ["다른 저장소의 실행으로는", ["https://github.com/other/repo/actions/runs/55"], /받는 저장소\(github\.com\/example\/repo\)의 실행이 아니다/],
  ["실패한 실행으로는", [RUN, { ...DEPLOY_RUN, conclusion: "failure" }], /성공한 실행이 아니다\(failure\)/],
  ["끝나지 않은 실행으로는", [RUN, { ...DEPLOY_RUN, status: "in_progress", conclusion: null }], /성공한 실행이 아니다\(in_progress\)/],
  ["머지 커밋이 들지 않은 실행으로는", [RUN, DEPLOY_RUN, 2], /커밋 ccccccc 에 .*\/pull\/8 의 머지 커밋 aaaaaaa 이 없다/],
  ["배포가 아닌 workflow 의 실행으로는", [RUN, { ...DEPLOY_RUN, path: ".github/workflows/test.yml", name: "Tests", workflow_id: 8 }], /배포 workflow deploy\.yml 의 main 실행이 아니다\(Tests, main\)/],
  ["배포 브랜치가 아닌 실행으로는", [RUN, { ...DEPLOY_RUN, head_branch: "feature" }], /배포 workflow deploy\.yml 의 main 실행이 아니다\(Deploy, feature\)/],
]

for (const [name, args, note] of REFUSED_RUNS) {
  test(`${name} 배포가 실패로 기록된 요청을 닫지 않는다`, async () => {
    const { got } = await closeAfterFailedDeploy(...args)
    assert.deepEqual([got.code, got.value.code], [3, "REQUEST-RESULT-UNCONFIRMED"], JSON.stringify(got.value))
    assert.deepEqual(Object.keys(got.value).sort(), ["code", "id", "reason"])
    assert.match(got.value.reason, /배포 기록 unknown\(https:\/\/github\.com\/example\/repo\/pull\/8 failure\), 받은 값 success · 배포가 필요한 저장소다/)
    assert.match(got.value.reason, note)
    assert.match(got.value.reason, /다음: 머지 커밋이 든 성공한 배포 실행의 주소를 summary 에, .*request done R1 .*--result-file .*request fail R1 .*--reason "<이유>" --knowledge/)
    assert.equal(record(receiver, "R1").state, "sent")
    assert.deepEqual(record(receiver, "R1").pr_evidence, [FAILED_DEPLOY])
  })
}

test("배포 실행을 읽지 못하면 종료 코드 1 이고 다시 부르라고 알린다", async () => {
  const { got } = await closeAfterFailedDeploy(RUN, null)
  assert.deepEqual([got.code, got.value.code], [1, "REQUEST-PR-LOOKUP-FAIL"], JSON.stringify(got.value))
  assert.match(got.value.reason, /배포 실행을 읽지 못했다: .*actions\/runs\/55/)
  assert.deepEqual(record(receiver, "R1").pr_evidence, [FAILED_DEPLOY])
})

test("배포를 설정하지 않은 저장소의 배포 없는 근거는 실행 주소로도 성공이 되지 않는다", async () => {
  const evidence = { url: DIRECT_PR, merge_commit: MERGE, deployment: "not_required", deploy_commit: null }
  const { got, github } = await closeAfterFailedDeploy(RUN, DEPLOY_RUN, 0, null, evidence)
  assert.deepEqual([got.code, got.value.code], [3, "REQUEST-RESULT-UNCONFIRMED"], JSON.stringify(got.value))
  assert.match(got.value.reason, /배포 기록 not_required\(\S+ not_required\), 받은 값 success · 배포가 필요 없는 저장소다\. 다음: deployment 를 not_required 로 적는다/)
  assert.deepEqual(github.calls, [])
})

test("배포 설정이 없으면 성공한 실행을 적어도 실패 기록을 바꾸지 않고 설정을 적으라고 알린다", async () => {
  const { got, github } = await closeAfterFailedDeploy(RUN, { ...DEPLOY_RUN, path: ".github/workflows/test.yml", name: "Tests" }, 0, null)
  assert.deepEqual([got.code, got.value.code], [3, "REQUEST-RESULT-UNCONFIRMED"], JSON.stringify(got.value))
  assert.match(got.value.reason, /배포가 필요 없는 저장소다\. 다음: 설정에 finish\.deploy_workflow 와 deploy_branch 를 적는다/)
  assert.deepEqual(record(receiver, "R1").pr_evidence, [FAILED_DEPLOY])
  assert.deepEqual(github.calls, [])
})

test("PR 없는 요청의 배포 값을 거절하면 not_required 로 적으라고 알린다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  writeFileSync(join(receiver, ".orch/config.json"), JSON.stringify({ finish: { deploy_workflow: "deploy.yml", deploy_branch: "main" } }))
  for (const deployment of ["success", "unknown"]) {
    const { got } = await closeWith("done", [], { merged_prs: [], deployment, summary: "문서만 확인했다" })
    assert.equal(got.value.code, "REQUEST-RESULT-UNCONFIRMED", JSON.stringify(got.value))
    assert.ok(got.value.reason.endsWith(`배포 기록 not_required, 받은 값 ${deployment}. 다음: deployment 를 not_required 로 적는다`), got.value.reason)
  }
  const { got } = await closeWith("done", [], { merged_prs: [], deployment: "not_required", summary: "문서만 확인했다" })
  assert.equal(got.value.state, "done", JSON.stringify(got.value))
})

test("결과의 PR 이 기록과 다르면 빠진 주소와 남는 주소를 거절 줄에 적는다", async () => {
  assert.equal((await machine(sendArgs())).code, 0)
  writeFileSync(join(receiver, ".orch/board.json"), '{"items":[]}')
  const recorded = "https://github.com/example/repo/pull/7"
  edit({ pr_evidence: [{ url: recorded, merge_commit: MERGE, deployment: "not_required", deploy_commit: null }] })
  const path = resultFile({ merged_prs: [DIRECT_PR], deployment: "not_required", summary: "고쳤다" })
  const github = new MemoryGitHub({ prs: { [DIRECT_PR]: { state: "OPEN", mergeCommit: null } } })
  const done = await withGitHub(github, () => request(["done", "--id", "R1", "--repo", receiver, "--scope-version", "1", "--result-file", path, "--no-knowledge", "점검했다"]))
  assert.equal(done.code, 3, done.stderr)
  assert.ok(done.stdout.startsWith(`REQUEST-RESULT-UNCONFIRMED R1 빠진 PR ${recorded} · 남는 PR ${DIRECT_PR}. 다음: merged_prs 에는 `), done.stdout)
})

test("지식 후보 id 사이의 빈 칸은 버리고 적은 후보만 붙인다", async () => {
  knowledgeCandidate("2026-12-11-aaaaaaaa", "로그인", "담김", [{ date: "2026-12-11", fact: "토큰은 하루 뒤 끝난다", from: "대화" }])
  assert.equal((await send()).code, 0)
  const done = await request(["done", "--id", "R1", "--repo", receiver, "--knowledge", " 2026-12-11-aaaaaaaa ,, "])
  assert.equal(done.code, 0, done.stdout + done.stderr)
  assert.match(record(receiver, "R1").result.summary, /토큰은 하루 뒤 끝난다/)
})
