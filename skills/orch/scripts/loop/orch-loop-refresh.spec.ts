// orch-loop.ts 의 최신화(loop/steps/refresh.ts 머리 주석의 「최신화」)를 가짜 orca, ps 와 메모리 git 저장소(bare origin 과 clone)로 본다.
// Orca 와 GitHub 에는 닿지 않는다. GitHub 메모리 모델이 테스트가 정한 PR 목록을 열린 내 PR 로 내고, 브랜치 갱신 호출은 기록만 하고 성공한다.
// 가짜 ps 는 ps-lines.txt 의 줄만 낸다. 머지 큐의 차례 기록은 테스트가 .orch/state/queue-turn/ 에 직접 둔다.
// 필수 체크는 config.json 의 queue.required 로 주어 CI 감시가 규칙 API 를 부르지 않게 한다.
// --foreground --once 의 부모 루프와 틱을 모두 테스트 프로세스에서 돌린다(helpers/loop-tick.ts). 프로세스를 띄우지 않는다.
// worker 에게 보내는 일은 진짜 send-to-worker 를 같은 프로세스에서 부른다.

import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { after, afterEach, before, beforeEach, describe, test } from "node:test"
import { batchMember, batchPull, batchRecord, putBatch } from "../../tests/fixtures/batch-record.ts"
import { setMemoryReserve } from "../../tests/fixtures/github-memory-model.ts"
import { memoryCalls, prsState, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { memoryLoopRepo, must, tickCall } from "../../tests/helpers/loop-tick.ts"
import type { RunResult } from "../lib/proc.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { withoutFollowUpTurn } from "../core/follow-up-turn.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"

// 질문 조회와 worker-list 에 답하는 가짜 orca. orca.json 의 workers 를 내고 받은 인자를 orca-calls.jsonl 에 적는다
// worker 에게 보내는 일은 진짜 send-to-worker 함수가 한다. worker-show 는 같은 workers 행으로 답하고, dispatch 에 보낸 send 는 send.jsonl 에 적는다
function fakeOrca(argv: string[]): RunResult {
  const st = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8")) as { workers?: Json[] }
  const out = (value: unknown, code = 0): RunResult => ({ code, stdout: JSON.stringify(value) + "\n", stderr: "", timedOut: false })
  const reply = (result: unknown) => out({ ok: true, result })
  appendFileSync(join(tmp, "orca-calls.jsonl"), JSON.stringify(argv) + "\n")
  const sub = argv[1]
  const opt = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null)
  if (sub === "send" && (opt("--to") || "").startsWith("dispatch:")) {
    appendFileSync(join(tmp, "send.jsonl"), JSON.stringify({ to: opt("--to"), body: opt("--body"), run: opt("--run") }) + "\n")
    return reply({ message: { id: "msg_sent" } })
  }
  if (sub === "send") return reply({ message: { id: "notice" } })
  if (sub === "worker-show") {
    const row = (st.workers || []).find((w) => w.dispatchId === opt("--dispatch")) as any
    if (!row) return out({ ok: false, error: { code: "dispatch_not_found", message: opt("--dispatch") } }, 1)
    return reply({ dispatch: { id: row.dispatchId, status: row.dispatchStatus }, worker: { worktreeId: row.resource.worktreeId, agentTerminalHandle: row.agentTerminalHandle } })
  }
  if (sub === "worker-list") return reply({ workers: st.workers || [], page: {} })
  if (sub === "check" || sub === "inbox") return reply({ messages: [] })
  return reply({})
}

// 가짜 ps 는 ps-lines.txt 의 줄만 낸다
function psLines(): string {
  const file = join(tmp, "ps-lines.txt")
  return existsSync(file) ? readFileSync(file, "utf8") : ""
}

type Json = Record<string, unknown>

let binDir: string
let tmp: string
let repo: string
let env: NodeJS.ProcessEnv
let memGit: MemoryGit

// orca, ps, 보조 스크립트는 tickCall 이 경로로 알아보고 띄우지 않는다
before(() => {
  binDir = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-refresh-bin-")))
})
after(() => rmSync(binDir, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]): string {
  return must(memGit, args, cwd).trim()
}

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function commit(cwd: string, files: Record<string, string>, message: string): void {
  for (const [name, body] of Object.entries(files)) write(join(cwd, name), body)
  git(cwd, "add", "-A")
  git(cwd, "commit", "-q", "-m", message)
}

function orchFile(...parts: string[]): string {
  return join(repo, ".orch", ...parts)
}

function config(pipeline: Json = {}, queue: Json = {}): void {
  write(
    orchFile("config.json"),
    JSON.stringify({
      pipeline: { refresh_slots: 3, ...pipeline },
      queue: { required: ["test"], require_up_to_date: true, up_to_date_when: "overlap", shared_paths: ["^contracts/"], ...queue },
    }),
  )
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-refresh-")))
  memGit = new MemoryGit()
  env = {
    ...process.env,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
    ORCA: join(binDir, "orca"),
    GH: join(tmp, "no-gh"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    PS: join(binDir, "ps"),
    CLEANUP_SWEEP: join(binDir, "noop.ts"),
    BOARD_SYNC: join(binDir, "noop.ts"),
    FAKE_DIR: tmp,
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    GIT_CEILING_DIRECTORIES: tmp,
  }
  delete env.ORCH_DIR
  delete env.ORCH_LOOP_ALIVE_SEC
  // 메인 가드가 이 터미널의 Run 을 찾지 않게 한다
  delete env.ORCA_TERMINAL_HANDLE
  delete env.NODE_OPTIONS
  delete env.GH_HOST
  writeFileSync(join(tmp, "orca.json"), "{}")
  repo = join(tmp, "repo")
  memoryLoopRepo(memGit, repo, { "contracts/a.yaml": "a\n", "contracts/version.txt": "1\n2\n3\n", "modules/api/A.java": "a\n", "modules/web/W.java": "w\n" })
  config()
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// origin/main 위에 브랜치를 만들어 워크트리에 커밋하고 push 한다. keep 이 false 면 워크트리를 지운다(worker 없는 PR)
function branch(name: string, files: Record<string, string>, keep = true): { path: string; head: string } {
  const path = join(tmp, name)
  git(repo, "worktree", "add", "-q", "-b", name, path, "origin/main")
  commit(path, files, name)
  git(path, "push", "-q", "origin", name)
  const head = git(path, "rev-parse", "HEAD")
  if (!keep) git(repo, "worktree", "remove", "--force", path)
  return { path, head }
}

function advanceMain(files: Record<string, string>): string {
  git(repo, "checkout", "-q", "main")
  git(repo, "pull", "-q", "origin", "main")
  commit(repo, files, "main")
  git(repo, "push", "-q", "origin", "main")
  return git(repo, "rev-parse", "HEAD")
}

function passed(): Json[] {
  return [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }]
}

function pending(): Json[] {
  return [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: null }]
}

function prs(...rows: { number: number; name: string; head: string; rollup?: Json[]; draft?: boolean; body?: string; labels?: Json[] }[]): void {
  const list = rows.map((row) => ({
    number: row.number,
    title: `PR ${row.number}`,
    body: row.body ?? "",
    headRefName: row.name,
    headRefOid: row.head,
    isCrossRepository: false,
    isDraft: row.draft ?? false,
    author: { login: "me" },
    url: `https://github.com/o/r/pull/${row.number}`,
    baseRefName: "main",
    statusCheckRollup: row.rollup ?? passed(),
    ...(row.labels ? { labels: row.labels } : {}),
  }))
  // 브랜치 갱신은 PR 사실의 HEAD 를 expected_head_sha 와 대조한다
  writeMemorySpec(env.GITHUB_MEMORY!, { state: { user: "me", prs: prsState(list) }, lists: [{ query: {}, rows: list }] })
}

function workers(rows: { id: string; status: string; path: string }[]): void {
  const list = rows.map((row) => ({
    dispatchId: row.id,
    dispatchStatus: row.status,
    taskId: `task_${row.id}`,
    agentTerminalHandle: `term_${row.id}`,
    resource: { worktreeId: `repo::${row.path}` },
  }))
  writeFileSync(join(tmp, "orca.json"), JSON.stringify({ workers: list }))
}

// --foreground --once 를 테스트 프로세스에서 돈다. 부모 루프와 틱이 같은 프로세스다
async function once(): Promise<string> {
  const r = await tickCall(memGit, ["--repo", repo, "--run", "r", "--foreground", "--once"], { env, cwd: tmp, orca: fakeOrca, ps: psLines })
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.deepEqual(r.spawned, [], "루프가 프로세스를 띄우려 했다")
  return r.stdout + r.stderr
}

function lines(output: string, kind: string): string[] {
  return output.split("\n").filter((line) => line.startsWith(`${kind} `))
}

// 메모리 모델이 받은 브랜치 갱신 호출의 [PR 번호, expected_head_sha]
function updates(): [number, string][] {
  return memoryCalls(env.GITHUB_MEMORY_CALLS!)
    .filter((call) => call.method === "pulls.updateBranch")
    .map((call) => [Number(call.args[1]), String(call.args[2] ?? "")])
}

// worker 에게 보낸 것. 본문 끝에 send-to-worker 가 붙인 후속 턴 줄은 뗀다
function sends(): { to: string; body: string; run: string }[] {
  const file = join(tmp, "send.jsonl")
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { to: string; body: string; run: string })
        .map((row) => ({ ...row, body: withoutFollowUpTurn(row.body) }))
    : []
}

function records(): Record<string, Json> {
  const file = orchFile("state", "refresh.json")
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, Json>) : {}
}

function events(): Json[] {
  const sent = (
    existsSync(join(tmp, "orca-calls.jsonl"))
      ? readFileSync(join(tmp, "orca-calls.jsonl"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  ).flatMap((args: any) => {
    if (args[1] !== "send" || !args.includes("--payload")) return []
    return [{ ...JSON.parse(args[args.indexOf("--payload") + 1]), text: noticeHead(args[args.indexOf("--body") + 1]) }]
  })
  return [...sent, ...queuedNotices(orchFile())]
}

describe("update-branch", () => {
  test("공용 경로가 바뀐 base 에 뒤처진 PR 만 update-branch 하고, 같은 base 에는 다시 걸지 않는다", async () => {
    const api = branch("feat-7", { "modules/api/A.java": "api\n" })
    const fresh = branch("feat-9", { "modules/web/W.java": "web9\n" })
    const base = advanceMain({ "contracts/a.yaml": "b\n" })
    // 8 은 base 를 이미 품는다
    const merged = branch("feat-8", { "modules/web/W.java": "web8\n" })
    prs({ number: 7, name: "feat-7", head: api.head }, { number: 8, name: "feat-8", head: merged.head }, { number: 9, name: "feat-9", head: fresh.head })
    const output = await once()
    // 9 도 공용 경로 때문에 갱신 필요다. 8 은 최신이라 걸지 않는다
    assert.deepEqual(updates(), [
      [7, api.head],
      [9, fresh.head],
    ])
    assert.deepEqual(lines(output, "REFRESH").length, 2, output)
    assert.match(output, new RegExp(`^REFRESH #7 update-branch base main\\(${base.slice(0, 8)}\\) HEAD ${api.head.slice(0, 8)}: 공용 경로: contracts/a\\.yaml$`, "m"))
    assert.deepEqual(Object.keys(records()), ["7", "9"])
    assert.equal(records()["7"].base, base)
    assert.equal(records()["7"].from, api.head)
    assert.equal(records()["7"].value, "updated")
    await once()
    assert.equal(updates().length, 2)
  })

  test("공개 지식 PR 은 뒤처져도 update-branch 와 worker 합치기 없이 게시 모듈에 맡긴다", async () => {
    const pub = branch("knowledge-public/ab12cd34", { "docs/knowledge/public/a.md": "a\n" })
    const api = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: api.head }, { number: 12, name: "knowledge-public/ab12cd34", head: pub.head })
    const output = await once()
    assert.deepEqual(updates(), [[7, api.head]])
    assert.deepEqual(sends(), [])
    assert.deepEqual(Object.keys(records()), ["7"])
    assert.doesNotMatch(output, /REFRESH(-WAIT|-ORPHAN|-WORKER)? #12/)
  })

  test("up_to_date_when overlap 에서 단위가 겹치지 않으면 걸지 않는다. always 면 건다", async () => {
    const web = branch("feat-7", { "modules/web/W.java": "web\n" })
    advanceMain({ "modules/api/A.java": "api2\n" })
    prs({ number: 7, name: "feat-7", head: web.head })
    await once()
    assert.deepEqual(updates(), [])
    config({}, { up_to_date_when: "always" })
    await once()
    assert.deepEqual(updates(), [[7, web.head]])
  })

  test("up_to_date_when risky 에서는 위험한 경로나 라벨의 PR 과 라벨을 읽지 못한 PR 만 최신화한다", async () => {
    const carry = { enabled: true, reverify_paths: ["modules/api/**"], reverify_labels: ["security"] }
    config({ refresh_slots: 5 }, { up_to_date_when: "risky", shared_paths: undefined, verification_carry_over: carry })
    const api = branch("feat-7", { "modules/api/A.java": "api\n" })
    const web = branch("feat-8", { "modules/web/W.java": "web8\n" })
    const marked = branch("feat-9", { "modules/web/W.java": "web9\n" })
    const unread = branch("feat-10", { "modules/web/W.java": "web10\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs(
      { number: 7, name: "feat-7", head: api.head, labels: [] },
      { number: 8, name: "feat-8", head: web.head, labels: [] },
      { number: 9, name: "feat-9", head: marked.head, labels: [{ name: "Security" }] },
      { number: 10, name: "feat-10", head: unread.head },
    )
    const output = await once()
    assert.deepEqual(
      updates().map(([number]) => number),
      [7, 9, 10],
      output,
    )
    assert.match(output, /^REFRESH #7 .*위험한 경로를 바꿨다: modules\/api\/A\.java$/m)
    assert.doesNotMatch(output, /REFRESH(-WAIT)? #8/)
  })

  test("up_to_date_when risky 에서 라벨 조회를 다른 서비스의 몫 때문에 쉬면 위험한 것으로 보지 않고 다음 틱으로 미룬다", async (t) => {
    t.after(() => setMemoryReserve(null))
    const carry = { enabled: true, reverify_paths: ["modules/api/**"], reverify_labels: ["security"] }
    config({ refresh_slots: 5 }, { up_to_date_when: "risky", shared_paths: undefined, verification_carry_over: carry })
    const web = branch("feat-8", { "modules/web/W.java": "web8\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 8, name: "feat-8", head: web.head, labels: [{ name: "Security" }] })
    setMemoryReserve({ until: Date.now() + 40 * 60_000, only: (_method, command) => /\blabels\b/.test(command) })
    const output = await once()
    assert.deepEqual(updates(), [], output)
    assert.match(output, /^REFRESH-WAIT #8 GH-RESERVED /m)
    setMemoryReserve(null)
    await once()
    assert.deepEqual(updates(), [[8, web.head]])
  })

  test("Ready PR 은 본문에 옛 머지 보류 줄이 있어도 최신화한다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    const row = { number: 7, name: "feat-7", head: a.head }
    prs({ ...row, body: "변경 설명\n- **머지 보류:** 확인 중" })
    assert.deepEqual(lines(await once(), "REFRESH-WAIT"), [])
    assert.deepEqual(updates(), [[7, a.head]])
  })

  test("CI 가 passed 가 아니거나 draft 면 걸지 않고, CI 는 REFRESH-WAIT 로 남긴다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    const b = branch("feat-8", { "modules/web/W.java": "web\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head, rollup: pending() }, { number: 8, name: "feat-8", head: b.head, draft: true })
    const output = await once()
    assert.deepEqual(updates(), [])
    assert.deepEqual(lines(output, "REFRESH-WAIT"), ["REFRESH-WAIT #7 CI pending(공용 경로: contracts/a.yaml)"])
    assert.deepEqual(records(), {})
  })

  test("필수가 아닌 claude-review 만 실패한 PR 은 최신화 대상이고, 필수 체크가 실패하면 미룬다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    const b = branch("feat-8", { "modules/web/W.java": "web\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    const review = { __typename: "CheckRun", name: "claude-review", status: "COMPLETED", conclusion: "FAILURE" }
    const failedTest = { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }
    prs({ number: 7, name: "feat-7", head: a.head, rollup: [...passed(), review] }, { number: 8, name: "feat-8", head: b.head, rollup: [failedTest] })
    const output = await once()
    assert.deepEqual(updates(), [[7, a.head]])
    assert.deepEqual(lines(output, "REFRESH-WAIT"), ["REFRESH-WAIT #8 CI failed(공용 경로: contracts/a.yaml)"])
    // CI 알림은 지금처럼 필수가 아닌 체크의 실패도 알린다
    assert.match(output, /^CI-FAILED #7 claude-review: /m)
  })

  test("최신화 자리가 차면 번호 순으로 그만큼만 건다", async () => {
    config({ refresh_slots: 1 })
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    const b = branch("feat-8", { "modules/web/W.java": "web\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 8, name: "feat-8", head: b.head }, { number: 7, name: "feat-7", head: a.head })
    const output = await once()
    assert.deepEqual(updates(), [[7, a.head]])
    assert.deepEqual(lines(output, "REFRESH-WAIT"), ["REFRESH-WAIT #8 최신화 자리 1/1 가 찼다(공용 경로: contracts/a.yaml)"])
    // 7 의 update 가 아직 HEAD 를 바꾸지 않았으므로 다음 틱도 자리를 쥔다
    await once()
    assert.equal(updates().length, 1)
  })
})

describe("로컬에서 고치는 중인 PR", () => {
  test("push 하지 않은 커밋이 있으면 update-branch 하지 않고 REFRESH-WAIT 를 내며, 그 커밋이 PR 에 올라가면 최신화한다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    commit(a.path, { "modules/api/B.java": "b\n" }, "fix")
    prs({ number: 7, name: "feat-7", head: a.head })
    const waits = lines(await once(), "REFRESH-WAIT")
    assert.equal(waits.length, 1)
    assert.match(waits[0], /^REFRESH-WAIT #7 로컬 워크트리에 PR 에 없는 커밋 1개가 있다\(상태 [0-9a-f]{12}, .*feat-7\)\(공용 경로: contracts\/a\.yaml\)$/)
    assert.deepEqual([updates(), records()], [[], {}])
    // push 했지만 이 틱의 PR 목록이 아직 앞 HEAD 면 한 번 더 미룬다
    git(a.path, "push", "-q", "origin", "feat-7")
    assert.equal(lines(await once(), "REFRESH-WAIT").length, 1)
    assert.deepEqual(updates(), [])
    const head = git(a.path, "rev-parse", "HEAD")
    prs({ number: 7, name: "feat-7", head })
    await once()
    assert.deepEqual(updates(), [[7, head]])
  })

  test("커밋하지 않은 추적 파일의 변경이 있으면 update-branch 하지 않고, 되돌리면 같은 base 에서도 최신화한다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    write(join(a.path, "modules/api/A.java"), "고치는 중\n")
    prs({ number: 7, name: "feat-7", head: a.head })
    assert.match(lines(await once(), "REFRESH-WAIT").join("\n"), /^REFRESH-WAIT #7 로컬 워크트리에 커밋하지 않은 파일 1개가 있다\(/)
    assert.deepEqual([updates(), records()], [[], {}])
    write(join(a.path, "modules/api/A.java"), "api\n")
    await once()
    assert.deepEqual(updates(), [[7, a.head]])
  })

  test("워크트리가 없는 PR 과 추적하지 않는 파일만 있는 PR 은 최신화한다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api\n" }, false)
    const b = branch("feat-8", { "modules/web/W.java": "web\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    write(join(b.path, "memo.txt"), "메모\n")
    prs({ number: 7, name: "feat-7", head: a.head }, { number: 8, name: "feat-8", head: b.head })
    assert.deepEqual(lines(await once(), "REFRESH-WAIT"), [])
    assert.deepEqual(updates(), [
      [7, a.head],
      [8, b.head],
    ])
  })

  test("로컬 상태를 읽지 못하면 이유를 남기고 미루며, 다음 틱에 읽으면 최신화한다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head })
    const run = memGit.run.bind(memGit)
    memGit.run = (args, opts) => (args.includes("status") && args.includes("-z") ? { code: 128, stdout: "", stderr: "fatal: 상태 실패", timedOut: false } : run(args, opts))
    assert.match(lines(await once(), "REFRESH-WAIT").join("\n"), /^REFRESH-WAIT #7 로컬 워크트리의 변경을 읽지 못했다\(.*feat-7\): fatal: 상태 실패\(/)
    assert.deepEqual([updates(), records()], [[], {}])
    memGit.run = run
    await once()
    assert.deepEqual(updates(), [[7, a.head]])
  })

  test("worker 에게 맡기는 최신화는 로컬 변경이 있어도 그 worker 에게 보낸다", async () => {
    config({ refresh_worker_paths: ["^contracts/version"] })
    const a = branch("feat-7", { "contracts/version.txt": "1a\n2\n3\n" })
    advanceMain({ "contracts/version.txt": "1\n2\n3c\n" })
    write(join(a.path, "contracts/version.txt"), "고치는 중\n")
    workers([{ id: "d1", status: "running", path: a.path }])
    prs({ number: 7, name: "feat-7", head: a.head })
    await once()
    assert.deepEqual(
      sends().map((row) => row.to),
      ["dispatch:d1"],
    )
    assert.deepEqual(updates(), [])
  })
})

describe("머지 큐", () => {
  test("차례 PR 은 건드리지 않고, 큐의 앞 PR 과 겹치는 PR 은 미루고, 겹치지 않는 PR 만 건다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api7\n" })
    const b = branch("feat-8", { "modules/api/B.java": "api8\n" })
    const c = branch("feat-9", { "modules/web/W.java": "web9\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head }, { number: 8, name: "feat-8", head: b.head }, { number: 9, name: "feat-9", head: c.head })
    writeFileSync(join(tmp, "ps-lines.txt"), "99998 node merge_queue.ts 7 8\n")
    write(orchFile("state", "queue-turn", "99998.json"), JSON.stringify({ pid: 99998, prs: [7, 8], pr: 7, phase: "체크 대기", since: new Date().toISOString() }))
    const output = await once()
    assert.deepEqual(updates(), [[9, c.head]])
    assert.deepEqual(lines(output, "REFRESH-WAIT"), [
      "REFRESH-WAIT #7 머지 큐의 차례다(공용 경로: contracts/a.yaml)",
      "REFRESH-WAIT #8 머지 큐의 앞 PR #7 이 머지된 뒤 최신화한다(공용 경로: contracts/a.yaml)",
    ])
  })

  test("머지 큐 프로세스가 아닌 pid 의 차례 기록은 보지 않는다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api7\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head })
    write(orchFile("state", "queue-turn", "99998.json"), JSON.stringify({ pid: 99998, prs: [7], pr: 7, phase: "체크 대기", since: new Date().toISOString() }))
    await once()
    assert.deepEqual(updates(), [[7, a.head]])
  })
})

describe("worker 판단", () => {
  test("refresh_worker_paths 의 파일을 양쪽이 바꿨으면 살아 있는 worker 에게 합치기를 보내고, worker 가 없으면 REFRESH-ORPHAN 이다", async () => {
    config({ refresh_worker_paths: ["^contracts/version"] })
    const a = branch("feat-7", { "contracts/version.txt": "1a\n2\n3\n" })
    const b = branch("feat-8", { "contracts/version.txt": "1b\n2\n3\n" }, false)
    const base = advanceMain({ "contracts/version.txt": "1\n2\n3c\n" })
    workers([{ id: "d1", status: "running", path: a.path }])
    prs({ number: 7, name: "feat-7", head: a.head }, { number: 8, name: "feat-8", head: b.head })
    const output = await once()
    assert.deepEqual(updates(), [])
    const calls = sends()
    assert.equal(calls.length, 1, JSON.stringify(calls))
    assert.deepEqual([calls[0].to, calls[0].run], ["dispatch:d1", "r"])
    assert.equal(
      calls[0].body,
      `PR #7 이 base main(${base.slice(0, 8)}) 에 뒤처졌다. 양쪽이 바꾼 worker 판단 파일: contracts/version.txt. origin/main 를 합쳐 검증하고 한 번 push 한다. 머지 전 검사가 통과하면 orch worker report --ready 7 --verification <needed 또는 not-needed> 로 알린다.`,
    )
    assert.match(output, /^REFRESH-WORKER #7 d1 에 합치기를 보냈다: /m)
    assert.match(output, /^REFRESH-ORPHAN #8 워크트리 없음: 양쪽이 바꾼 worker 판단 파일: contracts\/version\.txt$/m)
    assert.equal(records()["7"].value, "d1")
    assert.equal(records()["8"].value, "orphan")
    // 같은 base 에는 다시 보내지도 다시 로그를 남기지도 않는다
    const again = await once()
    assert.equal(sends().length, 1)
    assert.deepEqual(lines(again, "REFRESH-ORPHAN"), [])
  })
})

describe("리뷰 체크", () => {
  const review = (status: string, conclusion: string | null): Json => ({ __typename: "CheckRun", name: "claude-review", status, conclusion })

  test("리뷰 체크가 아직 돌면 미루고, 끝나면 건다", async () => {
    config({}, { auto_review: { review_checks: ["claude-review"] } })
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head, rollup: [...passed(), review("IN_PROGRESS", null)] })
    const output = await once()
    assert.deepEqual(updates(), [])
    assert.deepEqual(lines(output, "REFRESH-WAIT"), ["REFRESH-WAIT #7 리뷰 체크 claude-review 이 끝나지 않았다(공용 경로: contracts/a.yaml)"])
    prs({ number: 7, name: "feat-7", head: a.head, rollup: [...passed(), review("COMPLETED", "SUCCESS")] })
    await once()
    assert.deepEqual(updates(), [[7, a.head]])
  })

  test("review_checks 가 없으면 그 이름의 체크가 돌아도 건다", async () => {
    config({}, { auto_review: { pass: "판정: 머지 가능", block: "판정: 반영 필요", fallback: { check: "claude-review" } } })
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head, rollup: [...passed(), review("IN_PROGRESS", null)] })
    await once()
    assert.deepEqual(updates(), [[7, a.head]])
  })
})

describe("설정", () => {
  test("require_up_to_date 가 false 면 걸지 않고 WATCH-ERROR refresh 를 한 번 쓴다", async () => {
    config({}, { require_up_to_date: false })
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head })
    await once()
    await once()
    assert.deepEqual(updates(), [])
    const errors = events().filter((row) => row.kind === "WATCH-ERROR" && String(row.text).startsWith("refresh: "))
    assert.equal(errors.length, 1, JSON.stringify(events()))
  })

  test("refresh_slots 가 0 이면 최신화하지 않고 기록도 만들지 않는다", async () => {
    config({ refresh_slots: 0 })
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head })
    const output = await once()
    assert.deepEqual(updates(), [])
    assert.equal(existsSync(orchFile("state", "refresh.json")), false)
    assert.deepEqual(lines(output, "REFRESH-WAIT"), [])
  })
})

describe("before-merge 합치기 요청 한도", () => {
  test("머지 큐가 한도로 보류한 HEAD 는 update-branch 도 worker 지시도 하지 않고, 새 커밋이 push 되어 HEAD 가 다르면 다시 판정한다", async () => {
    config({ refresh_worker_paths: ["^contracts/version"] })
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    const b = branch("feat-8", { "contracts/version.txt": "1b\n2\n3\n" })
    advanceMain({ "contracts/a.yaml": "b\n", "contracts/version.txt": "1\n2\n3c\n" })
    workers([{ id: "d1", status: "running", path: b.path }])
    const entry = (head: string) => ({ head, at: "2026-11-30T00:00:00.000Z", reason: "이유" })
    write(orchFile("state", "hook-update-limit.json"), JSON.stringify({ "7": entry(a.head), "8": entry(b.head) }))
    prs({ number: 7, name: "feat-7", head: a.head }, { number: 8, name: "feat-8", head: b.head })
    const output = await once()
    assert.deepEqual(updates(), [])
    assert.deepEqual(sends(), [])
    const waits = lines(output, "REFRESH-WAIT")
    assert.equal(waits.length, 2, output)
    for (const line of waits) assert.match(line, /^REFRESH-WAIT #[78] base 합치기 요청 한도로 보류했다\(/)
    assert.deepEqual(records(), {})
    // 기록의 HEAD 가 지금 HEAD 와 다르면 새 push 로 보고 지금처럼 판정한다
    write(orchFile("state", "hook-update-limit.json"), JSON.stringify({ "7": entry("c".repeat(40)) }))
    await once()
    assert.deepEqual(updates(), [[7, a.head]])
  })
})

describe("묶음에 든 PR", () => {
  test("묶음 기록에 적힌 HEAD 는 최신화하지 않고 REFRESH-WAIT 를 내며, 다른 PR 은 최신화한다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    const b = branch("feat-8", { "modules/web/W.java": "web\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head }, { number: 8, name: "feat-8", head: b.head })
    putBatch(orchFile(), batchRecord([batchMember(7, a.head)]))
    const output = await once()
    assert.deepEqual(updates(), [[8, b.head]])
    assert.deepEqual(lines(output, "REFRESH-WAIT"), ["REFRESH-WAIT #7 묶음 b1 에 적힌 HEAD 다(공용 경로: contracts/a.yaml)"])
  })

  test("판정하는 사이 묶음에 든 PR 은 최신화하지 않는다", async () => {
    const web = branch("feat-7", { "modules/web/W.java": "web\n" })
    const api = branch("feat-8", { "modules/api/B.java": "api8\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: web.head }, { number: 8, name: "feat-8", head: api.head })
    // 8 만 큐에 있다. 7 을 판정한 뒤 8 의 변경을 읽는 사이에 7 이 묶음에 든다
    writeFileSync(join(tmp, "ps-lines.txt"), "99998 node merge_queue.ts 8\n")
    write(orchFile("state", "queue-turn", "99998.json"), JSON.stringify({ pid: 99998, prs: [8], pr: 8, phase: "체크 대기", since: new Date().toISOString() }))
    const run = memGit.run.bind(memGit)
    // forkFiles 만 -z 로 이름을 읽는다. 7 의 첫 확인 뒤에 큐의 8 을 읽을 때 7 이 묶음에 들게 한다
    memGit.run = (args, opts) => {
      if (args.includes("diff") && args.includes("--name-only") && args.includes("-z") && args.includes(api.head)) putBatch(orchFile(), batchRecord([batchMember(7, web.head)]))
      return run(args, opts)
    }
    const output = await once()
    assert.deepEqual(updates(), [])
    assert.ok(
      lines(output, "REFRESH-WAIT").some((line) => line.startsWith("REFRESH-WAIT #7 묶음 b1 에 적힌 HEAD 다")),
      output,
    )
  })

  test("묶음 기록을 읽지 못하면 아무 PR 도 최신화하지 않고 WATCH-ERROR 로 까닭을 낸다", async () => {
    const a = branch("feat-7", { "modules/api/A.java": "api\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    prs({ number: 7, name: "feat-7", head: a.head })
    putBatch(orchFile(), "{")
    const output = await once()
    assert.deepEqual([updates(), records()], [[], {}])
    assert.match(output, /WATCH-ERROR refresh: 묶음 기록을 읽지 못해 어느 PR 이 묶였는지 모른다/)
  })

  // 뒤처진 임시 PR 과 충돌한 임시 PR. 구성 PR 7 은 충돌하지 않는다
  test("임시 브랜치의 PR 은 뒤처지거나 충돌하거나 CI 가 실패해도 루프가 아무것도 하지 않는다", async () => {
    const member = branch("feat-7", { "modules/web/W.java": "web\n" })
    const behind = branch("orch/batch/b1-1", { "modules/api/A.java": "api\n" })
    const clash = branch("orch/batch/b1-2", { "contracts/a.yaml": "mine\n" })
    advanceMain({ "contracts/a.yaml": "b\n" })
    const failed = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }]
    prs(
      { number: 7, name: "feat-7", head: member.head, draft: true },
      { number: 90, name: "orch/batch/b1-1", head: behind.head },
      { number: 91, name: "orch/batch/b1-2", head: clash.head, rollup: failed },
    )
    putBatch(orchFile(), batchRecord([batchMember(7, member.head)], { phase: "checking", pending: [], current: batchPull([7], { head: behind.head }) }))
    const output = await once()
    assert.deepEqual(updates(), [])
    assert.deepEqual(sends(), [])
    assert.doesNotMatch(output, /#9[01]|CONFLICT-ORPHAN 9[01]/)
    assert.deepEqual(
      events().filter((event) => event.pr === 90 || event.pr === 91),
      [],
    )
  })
})
