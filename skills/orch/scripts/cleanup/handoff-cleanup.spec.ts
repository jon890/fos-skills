// 임시 폴더에서 정리 명령을 직접 부른다. Git, GitHub, Orca 는 메모리에서 응답한다.
import assert from "node:assert/strict"
import fs, { existsSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { beforeEach, afterEach, describe, test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { withGitHub } from "../lib/github/port.ts"
import type { PrFacts, PrListQuery } from "../lib/github/types.ts"
import { withRun, withRunAsync, type RunResult } from "../lib/proc.ts"
import { callMain } from "../../tests/fixtures/in-process.ts"
import { MemoryGitHub, portCallLine, type MemoryFailure } from "../../tests/fixtures/github-memory-model.ts"

const SCRIPT = fileURLToPath(new URL("./handoff-cleanup.ts", import.meta.url))
const DAY = 86400

type HandoffModel = { open?: string[]; states?: Record<string, string>; merged?: Record<string, string>; heads?: Record<string, number>; fails?: boolean; mergedFails?: boolean }

class HandoffGitHub extends MemoryGitHub {
  private readonly model: HandoffModel
  // 부를 때마다의 GH_HOST
  readonly hosts: (string | undefined)[] = []

  constructor(model: HandoffModel) {
    super()
    this.model = model
  }

  protected override failureOf(_method: unknown, call: { args: string[] }): MemoryFailure | undefined {
    this.hosts.push(process.env.GH_HOST)
    return this.model.fails || (this.model.mergedFails && call.args.includes("merged")) ? { kind: "exit", code: 1 } : undefined
  }

  protected override pr(n: number | string): PrFacts {
    return { state: this.model.states?.[String(n)] ?? "OPEN" }
  }

  protected override listRows(query: PrListQuery): PrFacts[] {
    if (query.state === "merged" && query.head !== undefined) {
      const at = this.model.merged?.[query.head]
      return at ? [{ mergedAt: at }] : []
    }
    const number = query.head === undefined ? undefined : this.model.heads?.[query.head]
    if (number !== undefined) return [{ number, state: this.model.states?.[number] ?? "OPEN", headRefName: query.head, headRefOid: "aaaaaaa" }]
    return (this.model.open ?? []).map((headRefName) => ({ headRefName }))
  }
}

const result = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: "", timedOut: false })

let tmp: string
let repo: string
let orch: string
let previews: string
let trash: string
let worktrees: Map<string, string>
// rebase 로 멈춰 git 이 브랜치 없이 내는 워크트리의 브랜치
let rebasing: Set<string>
let remoteBranches: Set<string>
let onRemote: (() => void) | undefined
let github: HandoffGitHub
let gitCalls: string[]

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "handoff-cleanup-")))
  repo = join(tmp, "repo")
  worktrees = new Map([["main", repo]])
  rebasing = new Set()
  onRemote = undefined
  remoteBranches = new Set(["main"])
  orch = join(repo, ".orch")
  previews = join(repo, "previews")
  for (const dir of ["queue", "specs", "bin", "state"]) mkdirSync(join(orch, dir), { recursive: true })
  mkdirSync(previews)
  trash = join(tmp, "trash")
  writeFileSync(
    join(repo, "board.json"),
    JSON.stringify({
      items: [
        { id: "item-done", status: "done" },
        { id: "item-doing", status: "doing", details: ["keep-me"] },
      ],
    }),
  )
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

// repo 아래에 파일(text 가 null 이면 폴더)을 만들고 수정 시각을 ageDays 일 전보다 조금 더 전으로 맞춘다
function make(rel: string, text: string | null = "x", ageDays = 0): string {
  const target = join(repo, rel)
  mkdirSync(text === null ? target : dirname(target), { recursive: true })
  if (text !== null) writeFileSync(target, text)
  const stamp = Date.now() / 1000 - ageDays * DAY - 60
  utimesSync(target, stamp, stamp)
  return target
}

function age(target: string, days: number): void {
  const stamp = Date.now() / 1000 - days * DAY
  utimesSync(target, stamp, stamp)
}

function fakeGit(argv: string[], extra: NodeJS.ProcessEnv, cwd?: string): RunResult {
  const args = argv[1] === "-C" ? argv.slice(3) : argv.slice(1)
  // 저장소를 둔 임시 폴더, 보드만 둔 폴더(hub), 없는 폴더에서는 진짜 git 처럼 저장소를 찾지 못한다
  const at = argv[1] === "-C" ? argv[2] : cwd
  if (at === tmp || at === join(tmp, "hub") || (at && !existsSync(at))) return result(128)
  gitCalls.push(args.join(" "))
  switch (args.join(" ")) {
    case "rev-parse --path-format=absolute --git-common-dir":
    case "rev-parse --git-dir":
      return result(0, `${repo}/.git\n`)
    case "rev-parse --show-toplevel":
      return result(0, `${repo}\n`)
    case "rev-parse --is-inside-work-tree":
      return result(0, "true\n")
    case "rev-parse --path-format=absolute --git-path info/exclude":
      return result(0, `${repo}/.git/info/exclude\n`)
    case "worktree list":
      if (extra.FAKE_WORKTREE_LIST_FAILS === "1") return result(128)
      return result(0, [...worktrees].map(([branch, dir]) => `${dir}  aaaaaaa ${rebasing.has(branch) ? "(detached HEAD)" : `[${branch}]`}\n`).join(""))
    case "worktree list --porcelain":
      if (extra.FAKE_WORKTREE_LIST_FAILS === "1") return result(128)
      return result(0, [...worktrees].map(([branch, dir]) => `worktree ${dir}\nHEAD aaaaaaa\n${rebasing.has(branch) ? "detached" : `branch refs/heads/${branch}`}\n\n`).join(""))
  }
  if (args[0] === "check-ignore") return result(1)
  // 브랜치의 PR 찾기(steps/prs.ts 의 prCandidates). upstream 이 없는 브랜치로 답한다
  if (args[0] === "config" && args[1] === "--get") return result(1)
  if (args[0] === "for-each-ref") return result(0)
  if (args[0] === "rev-parse" && args[1] === "--verify") return result(0, "aaaaaaa\n")
  if (args[0] === "ls-remote") {
    onRemote?.()
    if (extra.FAKE_LS_REMOTE_CODE) return result(Number(extra.FAKE_LS_REMOTE_CODE), extra.FAKE_LS_REMOTE_OUT ?? "")
    if (extra.FAKE_LS_REMOTE_OUT !== undefined) return result(0, extra.FAKE_LS_REMOTE_OUT)
    assert.deepEqual(args, ["ls-remote", "--exit-code", "--heads", "origin"])
    const refs = [...remoteBranches].map((name) => `refs/heads/${name}`)
    return result(refs.length ? 0 : 2, refs.map((ref) => `${"a".repeat(40)}\t${ref}\n`).join(""))
  }
  throw new Error(`예상하지 않은 Git 호출: ${args.join(" ")}`)
}

function fakeOrca(args: string[], extra: NodeJS.ProcessEnv): RunResult {
  if (extra.FAKE_ORCA_FAILS === "1") return result(1)
  const at = args.indexOf("--run")
  const run = at === -1 ? null : args[at + 1]
  const runTasks = JSON.parse(extra.FAKE_RUN_TASKS ?? "{}")
  const reply = (data: object) => result(0, JSON.stringify({ ok: true, result: data }))
  if (args.includes("run-list")) return reply({ runs: Object.keys(runTasks).map((id) => ({ id })) })
  if (args[0] === "terminal" && extra.FAKE_TERMINALS_FAIL === "1") return result(1)
  if (args[0] === "terminal") return reply({ terminals: [] })
  if (args.includes("task-list")) {
    if ((!run && extra.FAKE_RUN_REQUIRED === "1") || run === extra.FAKE_FAILED_RUN) return result(1)
    return reply({ tasks: run && extra.FAKE_RUN_TASKS ? (runTasks[run] ?? []) : JSON.parse(extra.FAKE_TASKS ?? "[]") })
  }
  const workers = JSON.parse(extra.FAKE_WORKERS ?? "[]")
  return reply({ workers: workers.filter((row: { runId?: string }) => !run || row.runId === run), scope: { source: run ? "flag" : "all" } })
}

type Result = { code: number; stdout: string; stderr: string }

async function runScript(args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; github?: HandoffModel } = {}): Promise<Result> {
  const env = { ...process.env, ORCA: "fake-orca", ...opts.env }
  for (const key of ["GH", "GH_HOST", "GIT", "GITHUB_ISSUES_STATE"]) delete env[key]
  if (opts.env?.ORCH_DIR === undefined) delete env.ORCH_DIR
  gitCalls = []
  github = new HandoffGitHub(opts.github ?? {})
  const unexpected: string[] = []
  const runner = (argv: string[], options?: { cwd?: string }) => {
    if (argv[0] === "lsof") return result(1)
    if (argv[0] === "git") return fakeGit(argv, opts.env ?? {}, options?.cwd)
    if (argv[0] === "fake-orca") return fakeOrca(argv.slice(1), opts.env ?? {})
    unexpected.push(argv.join(" "))
    return result(127)
  }
  const done = await withRun(runner, () =>
    withRunAsync(
      async (argv, options) => runner(argv, options),
      () => withGitHub(github, () => callMain(SCRIPT, args, { env, cwd: opts.cwd ?? repo })),
    ),
  )
  assert.deepEqual(unexpected, [], "대역을 거치지 않은 명령")
  return { code: done.status, stdout: done.stdout, stderr: done.stderr }
}

const portCalls = (): string[] => github.calls.map(portCallLine)

function clean(args: string[] = [], extra: Record<string, string> = {}, opts: { noBoard?: boolean; github?: HandoffModel } = {}): Promise<Result> {
  const base = opts.noBoard ? [] : ["--board", "board.json"]
  return runScript(["--repo", repo, "--trash", trash, ...base, ...args], { env: extra, github: opts.github })
}

async function ok(args: string[] = [], extra: Record<string, string> = {}, github: HandoffModel = {}): Promise<Result> {
  const done = await clean(args, extra, { github })
  assert.equal(done.code, 0, done.stderr)
  return done
}

const spec = (branch: string, item: string): string => `브랜치: \`${branch}\`\n보드 항목 id: \`${item}\`\n`

test("실패한 작업의 지시서와 본문을 남기고 성공한 재시도 뒤에는 옮긴다", async () => {
  const file = make(".orch/specs/spec-retry.md", spec("retry", "item-done"))
  const body = make(".orch/pr-retry.md")
  const worktree = join(tmp, "old-worktree")
  const failed = { runId: "A", taskId: "task-a", dispatchId: "old", dispatchStatus: "failed", resource: { worktreeId: `repo::${worktree}` } }
  make(".orch/state/launched-workers/old.json", JSON.stringify({ dispatch: "old", run: "A", worktree, spec: file, branch: "retry" }))
  const env = { FAKE_RUN_TASKS: JSON.stringify({ A: [{ id: "task-a", status: "failed", spec: file }] }) }
  const kept = await ok(["--apply", "--run", "A"], { ...env, FAKE_WORKERS: JSON.stringify([failed]) })
  assert.match(kept.stderr, /dispatch 가 성공으로 끝나지 않았다/)
  assert.ok(existsSync(file) && existsSync(body))

  const succeeded = { ...failed, dispatchId: "new", dispatchStatus: "succeeded" }
  await ok(["--apply", "--run", "A"], { ...env, FAKE_WORKERS: JSON.stringify([succeeded, failed]) })
  assert.ok(!existsSync(file) && !existsSync(body))
})

test("실패한 작업의 지시서는 Run 을 적지 않은 옛 띄우기 기록으로도 찾아 남긴다", async () => {
  const [recorded, byBranch, other] = ["recorded", "redo", "other"].map((name) => make(`.orch/specs/spec-${name}.md`, spec(name === "recorded" ? "first" : name, "item-done")))
  const worktree = join(tmp, "old-worktree")
  make(".orch/state/launched-workers/old.json", JSON.stringify({ dispatch: "old", run: null, worktree, spec: recorded, branch: "redo" }))
  const tasks = [recorded, byBranch, other].map((file, i) => ({ id: `task-${i}`, status: "failed", spec: file }))
  const failed = { runId: "A", taskId: "task-0", dispatchId: "old", dispatchStatus: "failed", resource: { worktreeId: `repo::${worktree}` } }
  await ok(["--apply", "--run", "A"], { FAKE_RUN_TASKS: JSON.stringify({ A: tasks }), FAKE_WORKERS: JSON.stringify([failed]) })
  assert.ok(existsSync(recorded), "띄우기 기록이 가리키는 지시서")
  assert.ok(existsSync(byBranch), "띄우기 기록의 브랜치를 적은 지시서")
  assert.ok(!existsSync(other))
})

test("띄우기 대기 중인 상대 경로 지시서를 남기고 끝난 요청의 지시서는 옮긴다", async () => {
  const queued = make(".orch/specs/spec-queued.md", spec("queued", "item-done"))
  const finished = make(".orch/specs/spec-finished.md", spec("finished", "item-done"))
  const row = { command: "launch", cwd: repo, args: [], registeredAt: 1 }
  make(
    ".orch/queue/launch-wait.json",
    JSON.stringify([
      { ...row, id: "queued", spec: ".orch/specs/spec-queued.md" },
      { ...row, id: "finished", spec: finished, outcome: { kind: "launched", text: "ok" } },
    ]),
  )
  const result = await ok(["--apply"])
  assert.match(result.stderr, /띄우기 대기열에 있다/)
  assert.ok(existsSync(queued))
  assert.ok(!existsSync(finished))
})

test("띄우기 대기열을 읽지 못하면 지시서를 남긴다", async () => {
  const file = make(".orch/specs/spec-queued.md", spec("queued", "item-done"))
  make(".orch/queue/launch-wait.json", "[")
  const result = await ok(["--apply"])
  assert.match(result.stderr, /띄우기 대기열이나 dispatch 이력을 읽지 못해/)
  assert.ok(existsSync(file))
})

async function withGitLog(args: string[], extra: Record<string, string> = {}): Promise<Result & { gitCalls: string[] }> {
  return { ...(await ok(args, extra)), gitCalls }
}

describe("handoff-cleanup", () => {
  test("기본은 후보만 보이고 아무것도 옮기지 않는다", async () => {
    const old = make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const r = await ok()
    assert.match(r.stdout, /^후보 \.orch\/queue\/q\.out$/m)
    assert.equal(existsSync(old), true)
    assert.equal(existsSync(trash), false)
    assert.doesNotMatch(r.stdout, /휴지통 폴더/)
  })

  test("--apply 이면 옮기고 휴지통 폴더를 알린다", async () => {
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const r = await ok(["--apply"])
    assert.match(r.stdout, /^옮김 \.orch\/queue\/q\.out$/m)
    assert.ok(r.stdout.includes(`휴지통 폴더: ${trash}`), r.stdout)
    assert.equal(existsSync(join(trash, ".orch/queue/q.out")), true)
  })

  test("짧은 출력은 WOULD-TRASH, TRASHED, TRASH-DIR 판정 줄이다", async () => {
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const finished = make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    const dry = new Set((await ok([], { ORCH_OUTPUT: "short" })).stdout.split("\n").filter(Boolean))
    assert.deepEqual(dry, new Set(["WOULD-TRASH .orch/queue/q.out", `WOULD-TRASH ${finished}`]))
    const applied = (await ok(["--apply"], { ORCH_OUTPUT: "short" })).stdout.split("\n").filter(Boolean)
    assert.ok(applied.includes("TRASHED .orch/queue/q.out"), applied.join("\n"))
    assert.ok(applied.includes(`TRASHED ${finished}`), applied.join("\n"))
    assert.equal(applied.at(-1), `TRASH-DIR ${trash}`)
  })

  test(".omc 가 없는 저장소도 돌고 .omc 를 만들지 않는다", async () => {
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const finished = make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    const lines = new Set((await ok()).stdout.split("\n").filter((line) => line))
    assert.deepEqual(lines, new Set(["후보 .orch/queue/q.out", `지시서를 휴지통으로 옮길 것 ${finished}`]))
    assert.equal(existsSync(join(repo, ".omc")), false)
  })

  test(".omc 아래 다른 도구의 파일은 기본으로 건드리지 않는다", async () => {
    make(".omc/previews/old.html", "<html>", 9)
    make(".omc/state/session.json", "{}", 9)
    make(".omc/raw.csv", "a,b\n", 9)
    make(".omc/handoffs/queue/q.out", "QUEUE-DONE\n", 9)
    assert.equal((await ok()).stdout, "")
  })

  test("큐 로그는 마지막 3줄에 끝 표시가 있고 --queue-days 일 넘게 지났을 때만 옮긴다", async () => {
    make(".orch/queue/done.out", "a\nQUEUE-DONE\n", 4)
    make(".orch/queue/finish-7.out", "FINISH-FAIL\n", 4)
    make(".orch/queue/stop.out", "x\nSTOP 12 체크 실패\n", 4)
    make(".orch/queue/finish-done.out", "FINISH-DONE", 4)
    make(".orch/queue/finish-8.out", "FINISH-DONE", 4)
    make(".orch/queue/recent.out", "QUEUE-DONE\n", 0)
    make(".orch/queue/running.out", "진행 중\n", 5)
    make(".orch/queue/mid-word.out", "진행 중 STOP 이라는 말이 줄 가운데 있다\n", 5)
    make(".orch/queue/far.out", "QUEUE-DONE\n1\n2\n3\n", 5)
    await ok(["--apply"], {}, { states: { 7: "MERGED", 12: "CLOSED" } })
    for (const name of ["done.out", "finish-7.out", "stop.out"]) assert.equal(existsSync(join(trash, ".orch/queue", name)), true, name)
    for (const name of ["recent.out", "running.out", "mid-word.out", "far.out", "finish-done.out", "finish-8.out"]) assert.equal(existsSync(join(orch, "queue", name)), true, name)
  })

  test("기본 기한인 하루보다 최근이면 남기고 하루가 지났으면 옮긴다", async () => {
    const edge = make(".orch/queue/edge.out", "QUEUE-DONE\n", 0)
    const now = Date.now() / 1000
    utimesSync(edge, now - DAY + 30, now - DAY + 30)
    assert.equal((await ok()).stdout, "")
    utimesSync(edge, now - DAY - 30, now - DAY - 30)
    assert.match((await ok()).stdout, /후보 \.orch\/queue\/edge\.out/)
  })

  test("지시서는 보드 항목이 done 이고 브랜치가 원격과 워크트리에 없고 열린 PR 도 없을 때만 휴지통으로 옮긴다", async () => {
    make(".orch/specs/spec-common.md", "공통\n", 9)
    make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    make(".orch/specs/spec-not-yet.md", spec("feat/not-yet", "item-doing"))
    make(".orch/specs/spec-open-pr.md", spec("feat/open", "item-done"))
    make(".orch/specs/spec-remote.md", spec("feat/remote", "item-done"))
    make(".orch/specs/spec-unknown-item.md", spec("feat/unknown", "item-none"))
    make(".orch/specs/spec-no-branch.md", "# 브랜치가 없는 문서\n")
    remoteBranches.add("feat/remote")
    await ok(["--apply"], {}, { open: ["feat/open"] })
    assert.equal(existsSync(join(trash, ".orch/specs/spec-finished.md")), true)
    assert.equal(existsSync(join(orch, "specs/spec-finished.md")), false)
    for (const name of ["spec-common.md", "spec-not-yet.md", "spec-open-pr.md", "spec-remote.md", "spec-unknown-item.md", "spec-no-branch.md"]) {
      assert.equal(existsSync(join(orch, "specs", name)), true, name)
    }
  })

  test("보드에서 done 을 먼저 비웠어도 머지된 PR 이 있는 지시서는 옮기고, 띄우기 전 지시서는 남긴다", async () => {
    const finished = make(".orch/specs/spec-swept.md", spec("feat/swept", "item-swept"))
    const unlaunched = make(".orch/specs/spec-unlaunched.md", spec("feat/unlaunched", "item-unlaunched"))
    const reused = make(".orch/specs/spec-reused.md", spec("feat/reused", "item-reused"))
    const future = new Date(Date.now() + 3600_000).toISOString()
    const past = new Date(Date.now() - 3600_000 * 24).toISOString()
    await ok(["--apply"], {}, { merged: { "feat/swept": future, "feat/reused": past } })
    assert.equal(existsSync(join(trash, ".orch/specs/spec-swept.md")), true)
    assert.equal(existsSync(finished), false)
    assert.equal(existsSync(unlaunched), true)
    assert.equal(existsSync(reused), true, "지시서보다 먼저 머지된 PR 은 끝남의 근거가 아니다")
  })

  test("보드를 읽지 못하면 머지된 PR 이 있어도 보드 항목 줄이 있는 지시서를 남긴다", async () => {
    writeFileSync(join(repo, "board.json"), "not json")
    const target = make(".orch/specs/spec-swept.md", spec("feat/swept", "item-swept"))
    await ok(["--apply"], {}, { merged: { "feat/swept": new Date(Date.now() + 3600_000).toISOString() } })
    assert.equal(existsSync(target), true)
  })

  test("보드가 옛 형식이면 살아 있는 항목을 가리지 못하므로 고칠 것을 알리고 아무것도 옮기지 않는다", async () => {
    writeFileSync(join(repo, "board.json"), JSON.stringify({ items: { k: { id: "item-done", status: "done" } } }))
    const target = make(".orch/specs/spec-plain.md", "브랜치: `feat/plain`\n")
    const done = await clean(["--apply"])
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stderr, /옛 보드 형식이다: items 가 id 로 묶은 객체다/)
    assert.equal(existsSync(target), true)
  })

  test("보드 항목 줄이 없는 지시서는 그 조건을 건너뛴다", async () => {
    make(".orch/specs/spec-plain.md", "브랜치: `feat/plain`\n")
    await ok(["--apply"])
    assert.equal(existsSync(join(trash, ".orch/specs/spec-plain.md")), true)
  })

  test("명시 값이 없으면 finish.board 를 쓰고 cleanup.board 가 있으면 먼저 쓴다", async () => {
    make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    writeFileSync(join(repo, "chosen.json"), JSON.stringify({ items: [{ id: "item-done", status: "done" }] }))
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: "chosen.json" } }))
    let result = await clean([], {}, { noBoard: true })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /spec-finished.md/)
    writeFileSync(join(repo, "blocked.json"), JSON.stringify({ items: [{ id: "item-done", status: "doing" }] }))
    writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ finish: { board: "chosen.json" }, cleanup: { board: "blocked.json" } }))
    result = await clean(["--apply"], {}, { noBoard: true })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(existsSync(join(orch, "specs/spec-finished.md")), true)
  })

  test("보드를 읽지 못하면 보드 항목 줄이 있는 지시서는 옮기지 않는다", async () => {
    writeFileSync(join(repo, "board.json"), "not json")
    make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    await ok(["--apply"])
    assert.equal(existsSync(join(orch, "specs/spec-finished.md")), true)
  })

  test("보드 파일이 비어 있으면 보드 항목 줄이 있는 지시서는 옮기지 않는다", async () => {
    writeFileSync(join(repo, "board.json"), "")
    const target = make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    await ok(["--apply"])
    assert.equal(existsSync(target), true)
  })

  test("브랜치 줄과 보드 항목 줄이 모두 **이름**: 꼴이어도 보드 조건을 본다", async () => {
    const bold = (branch: string, item: string) => `- **브랜치**: \`${branch}\`\n- **보드 항목 id**: \`${item}\`\n`
    const doing = make(".orch/specs/spec-bold-doing.md", bold("feat/bold-doing", "item-doing"))
    make(".orch/specs/spec-bold-done.md", bold("feat/bold-done", "item-done"))
    await ok(["--apply"])
    assert.equal(existsSync(doing), true, "doing 항목의 지시서가 옮겨졌다")
    // 같은 꼴이라도 done 이면 옮긴다. 두 줄을 모두 읽었다는 뜻이다
    assert.equal(existsSync(join(trash, ".orch/specs/spec-bold-done.md")), true)
  })

  for (const [name, line] of [
    ["백틱이 없다", (item: string) => `보드 항목 id: ${item}`],
    ["콜론 앞을 띄웠다", (item: string) => `보드 항목 id : \`${item}\``],
    ["굵은 글씨에 백틱이 없다", (item: string) => `- **보드 항목 id**: ${item}`],
    ["줄 전체가 굵다", (item: string) => `**보드 항목 id: ${item}**`],
    ["id 가 다음 줄에 있다", (item: string) => `보드 항목 id:\n\`${item}\``],
    ["코드 블록 안에 있다", (item: string) => `\`\`\`\n보드 항목 id: \`${item}\`\n\`\`\``],
    ["끝난 항목의 줄 뒤에 있다", (item: string) => `보드 항목 id: item-done\n보드 항목 id: \`${item}\``],
  ] as const)
    test(`보드 항목 id 를 읽어 끝나지 않은 항목의 지시서는 남기고 끝난 항목의 지시서는 옮긴다: ${name}`, async () => {
      const [doing, done] = ["item-doing", "item-done"].map((item) => make(`.orch/specs/spec-${item}.md`, `브랜치: \`feat/${item}\`\n${line(item)}\n`))
      await ok(["--apply"])
      assert.deepEqual([doing, done].map(existsSync), [true, false])
    })

  test("백틱이 없어 읽지 못한 브랜치 줄이 있으면 지시서를 남기고, 모두 읽은 끝난 지시서는 옮긴다", async () => {
    const unread = make(".orch/specs/spec-unread.md", "브랜치: `feat/x`\n브랜치: feat/y\n")
    const read = make(".orch/specs/spec-read.md", "브랜치: `feat/x`\n브랜치: `feat/z`\n")
    await ok(["--apply"], {}, { open: ["feat/y"] })
    assert.deepEqual([unread, read].map(existsSync), [true, false])
  })

  describe("다른 항목에 합친 항목", () => {
    const board = (status: string) => writeFileSync(join(repo, "board.json"), JSON.stringify({ items: [{ id: "item-y", status, absorbed: ["item-old"] }] }))
    function leftovers(): string[] {
      const files = [make(".orch/item-old-report/a.md", "x", 9), make(".orch/previews/item-old/a.md", "x", 9), make(".orch/item-old.csv", "a,b\n", 9)]
      for (const rel of ["item-old-report", "previews/item-old"]) age(join(orch, rel), 9)
      return files
    }

    test("합친 항목이 끝날 때까지 옛 id 의 폴더, 미리보기, 데이터 파일을 남기고, 끝나면 옮긴다", async () => {
      const files = leftovers()
      board("doing")
      const r = await ok(["--apply"])
      assert.deepEqual(files.map(existsSync), [true, true, true], r.stdout)
      assert.match(r.stderr, /남긴다 previews\/item-old: 보드 항목 item-old 가 아직 끝나지 않았다/)
      board("done")
      await ok(["--apply"])
      assert.deepEqual(files.map(existsSync), [false, false, false])
    })

    test("옛 id 의 지시서는 합친 항목이 끝난 뒤에도 머지된 PR 이 있어야 옮긴다", async () => {
      const file = make(".orch/specs/spec-old.md", spec("feat/old", "item-old"))
      const merged = { merged: { "feat/old": new Date(Date.now() + 3600_000).toISOString() } }
      board("doing")
      await ok(["--apply"], {}, merged)
      assert.equal(existsSync(file), true, "합친 항목이 끝나지 않았다")
      board("done")
      await ok(["--apply"])
      assert.equal(existsSync(file), true, "머지된 PR 이 없다")
      await ok(["--apply"], {}, merged)
      assert.equal(existsSync(file), false)
    })
  })

  for (const [name, disk, written] of [
    ["풀어 쓴 꼴", "보고서".normalize("NFD"), "보고서".normalize("NFC")],
    ["모아 쓴 꼴", "보고서".normalize("NFC"), "보고서".normalize("NFD")],
  ])
    test(`이름이 ${name}인 폴더와 데이터 파일은 보드의 글이 다른 꼴이어도 남기고, 보드에 없으면 옮긴다`, async () => {
      const files = [make(`.orch/${disk}/a.md`, "x", 9), make(`.orch/${disk}/raw.csv`, "a,b\n", 9)]
      age(join(orch, disk), 9)
      const board = (details: string[]) => writeFileSync(join(repo, "board.json"), JSON.stringify({ items: [{ id: "item-z", status: "doing", details }] }))
      board([`.orch/${written}/a.md 를 본다`])
      await ok(["--apply"])
      assert.deepEqual(files.map(existsSync), [true, true])
      board([])
      await ok(["--apply"])
      assert.deepEqual(files.map(existsSync), [false, false])
    })

  for (const [name, written, actual] of [
    ["풀어 쓴 꼴", "정리".normalize("NFD"), "정리".normalize("NFC")],
    ["모아 쓴 꼴", "정리".normalize("NFC"), "정리".normalize("NFD")],
  ])
    test(`지시서의 보드 항목 id 와 브랜치가 ${name}이고 보드, 열린 PR, 워크트리, 원격은 다른 꼴이어도 같게 본다`, async () => {
      writeFileSync(
        join(repo, "board.json"),
        JSON.stringify({
          items: [
            { id: actual, status: "doing" },
            { id: "item-done", status: "done" },
          ],
        }),
      )
      worktrees.set(`tree/${actual}`, join(tmp, "tree"))
      worktrees.set(`rebase/${actual}`, join(tmp, "rebase"))
      rebasing.add(`rebase/${actual}`)
      make(".orch/state/launched-workers/d1.json", JSON.stringify({ dispatch: "d1", run: "A", worktree: join(tmp, "rebase"), spec: null, branch: `rebase/${actual}` }))
      remoteBranches.add(`remote/${actual}`)
      const kept = [
        make(".orch/specs/spec-item.md", spec("feat/item", written)),
        ...["open", "tree", "rebase", "remote"].map((at) => make(`.orch/specs/spec-${at}.md`, spec(`${at}/${written}`, "item-done"))),
      ]
      const free = make(".orch/specs/spec-free.md", spec(`free/${written}`, "item-done"))
      // 머지된 PR 이 있으면 보드에서 항목을 찾지 못한 지시서는 옮긴다. 남으려면 id 를 찾아야 한다
      await ok(["--apply"], {}, { open: [`open/${actual}`], merged: { "feat/item": new Date(Date.now() + 3600_000).toISOString() } })
      assert.deepEqual([...kept, free].map(existsSync), [true, true, true, true, true, false])
    })

  test("여러 지시서의 원격 브랜치를 한 번만 읽고 다음 실행에서는 새로 읽는다", async () => {
    const files = Array.from({ length: 12 }, (_, i) => make(`.orch/specs/spec-${i}.md`, spec(`feat/${i}`, "item-done")))
    await ok()
    assert.equal(gitCalls.filter((line) => line.startsWith("ls-remote")).length, 1)
    remoteBranches.add("nested/feat/1")
    await ok(["--apply"])
    assert.deepEqual(
      files.filter((file) => existsSync(file)),
      [files[1]],
    )
  })

  test("워크트리나 열린 PR, 대기열이 지시서를 모두 보호하면 원격을 읽지 않는다", async () => {
    const queued = make(".orch/specs/spec-queued.md", spec("queued", "item-done"))
    make(".orch/queue/launch-wait.json", JSON.stringify([{ command: "launch", id: "queued", cwd: repo, spec: queued, args: [], registeredAt: 1 }]))
    make(".orch/specs/spec-open.md", spec("open", "item-done"))
    make(".orch/specs/spec-tree.md", spec("gone", "item-done") + spec("main", "item-done"))
    await ok(["--apply"], {}, { open: ["open"] })
    assert.ok(!gitCalls.some((line) => line.startsWith("ls-remote")))
  })

  test("원격에 @, HEAD, 하이픈으로 시작하는 참조가 있어도 다른 지시서는 정리한다", async () => {
    const names = ["@", "HEAD", "-old"]
    for (const name of names) remoteBranches.add(name)
    const kept = names.map((name) => make(`.orch/specs/spec-${name}.md`, spec(name, "item-done")))
    const finished = make(".orch/specs/spec-finished.md", spec("finished", "item-done"))
    await ok(["--apply"])
    assert.ok(kept.every((file) => existsSync(file)))
    assert.ok(!existsSync(finished))
  })

  for (const change of ["활성 작업", "진행 중인 보드 항목", "열린 PR", "워크트리"]) {
    test(`원격 조회 중 보호 상태가 바뀌면 미리보기에서도 지시서를 뺀다 (${change})`, async () => {
      const file = make(".orch/specs/spec-active.md", spec("active", "item-done"))
      const env: Record<string, string> = {}
      const open: string[] = []
      onRemote = () => {
        if (change === "활성 작업") env.FAKE_TASKS = JSON.stringify([{ id: "t1", status: "dispatched", spec: file }])
        if (change === "진행 중인 보드 항목") make("board.json", JSON.stringify({ items: [{ id: "item-done", status: "doing" }] }))
        if (change === "열린 PR") open.push("active")
        if (change === "워크트리") worktrees.set("active", join(tmp, "active"))
      }
      const preview = await ok([], env, { open })
      assert.doesNotMatch(preview.stdout, /spec-active/)
      assert.equal(gitCalls.filter((line) => line.startsWith("ls-remote")).length, 1)
    })
  }

  test("원격 조회 도중 고치거나 대기열에 넣은 지시서는 남긴다", async () => {
    const edited = make(".orch/specs/spec-changed.md", spec("old", "item-done"))
    const queued = make(".orch/specs/spec-wait.md", spec("wait", "item-done"))
    onRemote = () => {
      writeFileSync(edited, spec("new", "item-doing"))
      make(".orch/queue/launch-wait.json", JSON.stringify([{ command: "launch", id: "new", cwd: repo, spec: queued, args: [], registeredAt: 1 }]))
    }
    await ok(["--apply"])
    assert.ok(existsSync(edited) && existsSync(queued))
  })

  const row = `${"a".repeat(40)}\trefs/heads/main\n`
  for (const [name, env] of Object.entries({
    "원격 브랜치 없음": { FAKE_LS_REMOTE_CODE: "2" },
    "인증 실패": { FAKE_LS_REMOTE_CODE: "128" },
    "출력 한도 초과": { FAKE_LS_REMOTE_CODE: "1", FAKE_LS_REMOTE_OUT: row },
    "빈 응답": { FAKE_LS_REMOTE_OUT: "" },
    "끝이 잘린 줄": { FAKE_LS_REMOTE_OUT: row.slice(0, -1) },
    "잘못된 참조": { FAKE_LS_REMOTE_OUT: row + row.replace("main", "a..b") },
    "깨진 줄": { FAKE_LS_REMOTE_OUT: row + "bad\n" },
  })) {
    test(`원격 조회에서 지시서를 모두 남긴다 (${name})`, async () => {
      const files = ["a", "b"].map((name) => make(`.orch/specs/spec-${name}.md`, spec(name, "item-done")))
      await ok(["--apply"], env)
      assert.ok(files.every((file) => existsSync(file)))
      assert.equal(gitCalls.filter((line) => line.startsWith("ls-remote")).length, 1)
    })
  }

  test("끝난 지시서는 휴지통에 orch 폴더 이름 아래로 옮기고 같은 이름이 있으면 .2 를 붙인다", async () => {
    make(".orch/specs/spec-x.md", spec("feat/x", "item-done") + "first\n")
    mkdirSync(join(trash, ".orch/specs"), { recursive: true })
    writeFileSync(join(trash, ".orch/specs/spec-x.md"), "older")
    const r = await ok(["--apply"])
    assert.equal(readFileSync(join(trash, ".orch/specs/spec-x.md"), "utf8"), "older")
    assert.match(readFileSync(join(trash, ".orch/specs/spec-x.md.2"), "utf8"), /first/)
    assert.match(r.stdout, /지시서 옮김 .*spec-x\.md -> .*spec-x\.md\.2/)
  })

  // 다른 정리가 목록을 만든 뒤 지시서를 옮긴 것처럼 첫 지시서의 읽기나 수정 시각 확인만 실패시킨다.
  async function withSpecGap<T>(mode: "gone-before-read" | "gone-before-mtime" | "eacces-read" | "eacces-mtime", body: () => Promise<T>): Promise<T> {
    const realRead = fs.readFileSync
    const realStat = fs.statSync
    let sawRead = false
    const miss = mode === "gone-before-read" || mode === "gone-before-mtime" ? "ENOENT" : "EACCES"
    fs.readFileSync = ((file: fs.PathOrFileDescriptor, options?: unknown) => {
      const target = typeof file === "string" ? file : ""
      if (target.endsWith("/spec-first.md") && (mode === "gone-before-read" || mode === "eacces-read")) {
        throw Object.assign(new Error(miss), { code: miss })
      }
      if (target.endsWith("/spec-first.md")) sawRead = true
      return realRead(file, options as never)
    }) as typeof fs.readFileSync
    fs.statSync = ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (sawRead && String(file).endsWith("/spec-first.md") && (mode === "gone-before-mtime" || mode === "eacces-mtime")) {
        throw Object.assign(new Error(miss), { code: miss })
      }
      return realStat(file, options)
    }) as typeof fs.statSync
    syncBuiltinESMExports()
    try {
      return await body()
    } finally {
      fs.readFileSync = realRead
      fs.statSync = realStat
      syncBuiltinESMExports()
    }
  }

  function movedLines(stdout: string): string[] {
    return stdout.split("\n").filter((line) => /^(옮김 |지시서 옮김 )/.test(line))
  }

  for (const [title, mode] of [
    ["목록을 만든 뒤 첫 지시서가 없으면", "gone-before-read"],
    ["본문을 읽은 뒤 수정 시각을 보기 전에 없으면", "gone-before-mtime"],
  ] as const) {
    test(`${title} 그 지시서만 건너뛰고 뒤 후보를 기존 조건대로 옮긴다`, async () => {
      const first = make(".orch/specs/spec-first.md", spec("feat/first", "item-done"))
      const later = make(".orch/specs/spec-later.md", spec("feat/later", "item-done"))
      const live = make(".orch/specs/spec-live.md", spec("feat/live", "item-doing"))
      const queue = make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
      const data = make(".orch/raw.csv", "a,b\n", 2)
      const done = await withSpecGap(mode, () => clean(["--apply"]))
      const moved = movedLines(done.stdout)
      assert.equal(done.code, 0, done.stderr)
      assert.equal(existsSync(first), true, "없는 것으로 본 지시서를 이 실행이 옮겼다")
      assert.equal(existsSync(later), false)
      assert.equal(existsSync(join(trash, ".orch/specs/spec-later.md")), true)
      assert.equal(existsSync(live), true, "끝나지 않은 항목의 지시서")
      assert.equal(existsSync(queue), false)
      assert.equal(existsSync(join(trash, ".orch/queue/q.out")), true)
      assert.equal(existsSync(data), false)
      assert.equal(existsSync(join(trash, ".orch/raw.csv")), true)
      assert.deepEqual(
        moved.map((line) => line.replace(/ -> .*/, "")),
        ["옮김 .orch/raw.csv", "옮김 .orch/queue/q.out", `지시서 옮김 ${later}`],
      )
      assert.doesNotMatch(`${done.stdout}\n${done.stderr}`, /spec-first/)
    })
  }

  for (const [title, mode] of [
    ["지시서를 읽다 권한 오류가 나면", "eacces-read"],
    ["수정 시각을 보다 권한 오류가 나면", "eacces-mtime"],
  ] as const) {
    test(`${title} 실패로 끝내고 뒤 후보를 옮기지 않는다`, async () => {
      const files = [
        make(".orch/specs/spec-first.md", spec("feat/first", "item-done")),
        make(".orch/specs/spec-later.md", spec("feat/later", "item-done")),
        make(".orch/queue/q.out", "QUEUE-DONE\n", 4),
        make(".orch/raw.csv", "a,b\n", 2),
      ]
      const done = await withSpecGap(mode, () => clean(["--apply"]))
      assert.equal(done.code, 1, done.stderr)
      assert.match(done.stderr, /EACCES/)
      assert.deepEqual(movedLines(done.stdout), [])
      for (const file of files) assert.equal(existsSync(file), true, file)
    })
  }

  test("워크트리가 살아 있는 브랜치의 지시서는 남긴다", async () => {
    make(".orch/specs/spec-wt.md", spec("feat/wt", "item-done"))
    worktrees.set("feat/wt", join(tmp, "wt"))
    await ok(["--apply"])
    assert.equal(existsSync(join(orch, "specs/spec-wt.md")), true)
  })

  test("워크트리 목록을 읽지 못하면 지시서는 옮기지 않는다", async () => {
    const target = make(".orch/specs/spec-wt.md", spec("feat/wt", "item-done"))
    worktrees.set("feat/wt", join(tmp, "wt"))
    const r = await ok(["--apply"], { FAKE_WORKTREE_LIST_FAILS: "1" })
    assert.equal(existsSync(target), true)
    assert.match(r.stderr, /워크트리 목록을 읽지 못해 지시서는 옮기지 않는다/)
  })

  test("rebase 로 멈춘 워크트리는 띄우기 기록의 브랜치로 지시서를 남긴다", async () => {
    const target = make(".orch/specs/spec-wt.md", spec("feat/wt", "item-done"))
    const worktree = join(tmp, "wt")
    worktrees.set("feat/wt", worktree)
    rebasing.add("feat/wt")
    make(".orch/state/launched-workers/d1.json", JSON.stringify({ dispatch: "d1", run: "A", worktree, spec: null, branch: "feat/wt" }))
    await ok(["--apply"])
    assert.equal(existsSync(target), true)
  })

  test("rebase 로 멈춘 워크트리는 띄우기 기록이 없어도 git 이 적은 브랜치로 지시서를 남긴다", async () => {
    const target = make(".orch/specs/spec-wt.md", spec("feat/wt", "item-done"))
    const worktree = join(tmp, "wt")
    const state = join(repo, ".git/worktrees/wt/rebase-merge")
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, "head-name"), "refs/heads/feat/wt\n")
    mkdirSync(worktree)
    writeFileSync(join(worktree, ".git"), `gitdir: ${dirname(state)}\n`)
    worktrees.set("feat/wt", worktree)
    rebasing.add("feat/wt")
    await ok(["--apply"])
    assert.equal(existsSync(target), true)
  })

  test("브랜치를 여럿 적은 지시서는 어느 브랜치든 열린 PR 이 있으면 남긴다", async () => {
    const target = make(".orch/specs/spec-two.md", "브랜치: `feat/one`\n브랜치: `feat/two`\n보드 항목 id: `item-done`\n")
    await ok(["--apply"], {}, { open: ["feat/two"] })
    assert.equal(existsSync(target), true)
    await ok(["--apply"])
    assert.equal(existsSync(target), false, "모두 끝나면 옮긴다")
  })

  test("살아 있는 dispatch 가 쓰는 지시서는 남기고 남긴다 줄을 낸다", async () => {
    const target = make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    const tasks = [{ id: "t1", status: "dispatched", spec: `지시서 ${target} 를 끝까지 읽고 수행한다.` }]
    const r = await ok(["--apply"], { FAKE_TASKS: JSON.stringify(tasks) })
    assert.ok(!gitCalls.some((line) => line.startsWith("ls-remote")))
    assert.match(r.stderr, /지시서를 남긴다 .*spec-finished\.md: 살아 있는 dispatch 가 쓴다/)
    assert.equal(existsSync(target), true)
  })

  test("살아 있는 지시서 목록을 읽지 못하면 지시서는 하나도 옮기지 않고 큐 로그는 옮긴다", async () => {
    const target = make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const r = await withGitLog(["--apply"], { FAKE_ORCA_FAILS: "1" })
    assert.match(r.stderr, /살아 있는 dispatch 의 지시서를 읽지 못해/)
    assert.equal(existsSync(target), true)
    assert.equal(existsSync(join(trash, ".orch/queue/q.out")), true)
    // 지시서마다 판정하지 않는다. 원격 조회도 지시서 줄도 없다
    assert.deepEqual(
      r.gitCalls.filter((line) => line.startsWith("ls-remote")),
      [],
    )
    assert.doesNotMatch(r.stderr, /지시서를 남긴다/)
  })

  test("열린 PR 을 읽지 못하면 지시서는 옮기지 않는다", async () => {
    make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    const r = await ok(["--apply"], {}, { fails: true })
    assert.match(r.stderr, /열린 PR 을 읽지 못해/)
    assert.ok(
      portCalls().some((line) => line.startsWith('pulls.list {"state":"open"')),
      portCalls().join("\n"),
    )
    assert.equal(existsSync(join(orch, "specs/spec-finished.md")), true)
  })

  test("보드 본문에 이름이 있어 남기는 폴더 안의 csv 와 .keep 에 적은 최상위 csv 도 남긴다", async () => {
    writeFileSync(join(repo, "board.json"), JSON.stringify({ items: [{ id: "item-doing", status: "doing", details: ["자료: .orch/keep-me/rows.csv"] }] }))
    const named = make(".orch/keep-me/rows.csv", "a,b", 9)
    age(join(orch, "keep-me"), 9)
    make(".orch/.keep", "pinned.csv\n", 9)
    const pinned = make(".orch/pinned.csv", "a,b", 9)
    const other = make(".orch/other.csv", "a,b", 9)
    await ok(["--apply"])
    assert.deepEqual([named, pinned, other].map(existsSync), [true, true, false])
  })

  test("오래된 폴더와 미리보기는 보드 파일과 .keep 에 이름이 있으면 남긴다", async () => {
    make(".orch/old-report", null, 4)
    make(".orch/keep-me", null, 4)
    make(".orch/pinned-note", null, 4)
    make(".orch/.keep", "pinned-note\n", 9)
    make(".orch/fresh", null, 1)
    make("previews/old.html", "<html>", 4)
    make("previews/pinned.html", "<html>", 9)
    make("previews/pinned-too", null, 9)
    make("previews/.keep", "pinned.html\n pinned-too \n", 9)
    for (const dir of ["bin", "queue", "specs", "state"]) age(join(orch, dir), 9)
    await ok(["--apply", "--previews", "previews"])
    assert.equal(existsSync(join(trash, ".orch/old-report")), true)
    assert.equal(existsSync(join(trash, "previews/old.html")), true)
    for (const rel of [
      ".orch/keep-me",
      ".orch/pinned-note",
      ".orch/fresh",
      "previews/pinned.html",
      "previews/pinned-too",
      "previews/.keep",
      ".orch/bin",
      ".orch/queue",
      ".orch/specs",
      ".orch/state",
      "board.json",
    ]) {
      assert.equal(existsSync(join(repo, rel)), true, rel)
    }
  })

  test("폴더 시각이 오래됐어도 안의 파일을 기한 안에 고쳤으면 남긴다", async () => {
    const note = make(".orch/research/notes.md", "방금 고친 메모", 0)
    const linked = make("outside/notes.md", "링크로 이은 폴더의 메모", 0)
    symlinkSync(join(repo, "outside"), join(orch, "linked"))
    for (const dir of [join(orch, "research"), join(repo, "outside")]) age(dir, 5)
    lutimesSync(join(orch, "linked"), Date.now() / 1000 - 5 * DAY, Date.now() / 1000 - 5 * DAY)
    assert.equal((await ok(["--apply"])).stdout.includes("옮김"), false)
    assert.equal(existsSync(note) && existsSync(linked) && existsSync(join(orch, "linked/notes.md")), true)
  })

  test("보드 파일이 깨졌으면 폴더와 csv 를 남긴다", async () => {
    writeFileSync(join(repo, "board.json"), '{"items":[{"id":"item-doing","status":"doing"}')
    const report = make(".orch/item-doing-report", null, 9)
    const csv = make(".orch/item-doing-rows.csv", "a,b\n", 9)
    const r = await ok(["--apply"])
    assert.equal(existsSync(report) && existsSync(csv), true)
    assert.match(r.stderr, /폴더와 데이터 파일은 남긴다: 보드를 읽지 못했다/)
  })

  test("미리보기 폴더를 orch 작업 폴더 안의 다른 이름으로 두어도 열린 승인 카드의 미리보기를 남긴다", async () => {
    const open = make(".orch/shots/card-1/index.html", "<p>", 9)
    const csv = make(".orch/shots/card-1/rows.csv", "a,b\n", 9)
    for (const dir of ["shots/card-1", "shots"]) age(join(orch, dir), 9)
    const card = { ...pressedCard(1, "card-1", "open", open, 9), closedAt: null, press: null }
    make(".orch/state/approvals.json", JSON.stringify({ seq: 1, entries: [card] }), 0)
    await ok(["--apply", "--previews", ".orch/shots"])
    assert.equal(existsSync(open) && existsSync(csv), true)
  })

  test("orch 작업 폴더를 링크로 이어도 대기열의 지시서와 그 안에 둔 열린 카드의 미리보기를 남긴다", async () => {
    const real = join(tmp, "orch-real")
    fs.renameSync(orch, real)
    symlinkSync(real, orch)
    const queued = make(".orch/specs/spec-queued.md", spec("queued", "item-done"))
    make(".orch/queue/launch-wait.json", JSON.stringify([{ command: "launch", cwd: repo, args: [], registeredAt: 1, id: "queued", spec: queued }]))
    const open = make(".orch/shots/card-1/index.html", "<p>", 9)
    const csv = make(".orch/shots/card-1/rows.csv", "a,b\n", 9)
    for (const dir of ["shots/card-1", "shots"]) age(join(orch, dir), 9)
    make(".orch/state/approvals.json", JSON.stringify({ seq: 1, entries: [{ ...pressedCard(1, "card-1", "open", open, 9), closedAt: null, press: null }] }), 0)
    const other = make(".orch/raw.csv", "a,b\n", 9)
    const r = await ok(["--apply", "--previews", ".orch/shots"])
    assert.deepEqual([queued, open, csv, other].map(existsSync), [true, true, true, false], r.stdout + r.stderr)
  })

  test("새 배치의 상태 폴더와 표지 파일은 3일이 지나도 옮기지 않고, 같은 날짜의 모르는 폴더만 옮긴다", async () => {
    rmSync(join(orch, "state"), { recursive: true })
    make(".orch/state", "표지", 5)
    const kept = [make(".orch/store/loop/loop.json", "{}", 5), make(".orch/store-gate/last.json", "{}", 5)]
    for (const dir of ["store/loop", "store", "store-gate"]) age(join(orch, dir), 5)
    const unknown = make(".orch/old-notes/a.txt", "x", 5)
    age(join(orch, "old-notes"), 5)
    await ok(["--apply"])
    for (const file of [...kept, join(orch, "state")]) assert.ok(existsSync(file), file)
    assert.equal(existsSync(unknown), false)
  })

  test("orch 가 쓰는 오래된 폴더와 그 안의 후보 문서는 남긴다", async () => {
    for (const name of ["study", "feedback", "hooks"]) {
      const file = make(`.orch/${name}/candidate.md`, "아직 고르지 않은 후보", 9)
      age(join(orch, name), 9)
      assert.equal(existsSync(file), true)
    }
    const dry = await ok()
    assert.equal(dry.stdout, "")
    await ok(["--apply"])
    for (const name of ["study", "feedback", "hooks"]) {
      assert.equal(existsSync(join(orch, name, "candidate.md")), true, name)
    }
  })

  test("--previews 가 없으면 orch 작업 폴더의 previews 를 보고 그 폴더 자체는 옮기지 않는다", async () => {
    make("previews/old.html", "<html>", 9)
    make(".orch/previews/old.html", "<html>", 9)
    make(".orch/previews/old-dir/body.md", "본문", 9)
    age(join(orch, "previews", "old-dir"), 9)
    make(".orch/previews/fresh.html", "<html>", 0)
    age(join(orch, "previews"), 9)
    assert.deepEqual(
      (await ok()).stdout.split("\n").filter((line) => line),
      ["후보 previews/old-dir", "후보 previews/old.html"],
    )
    await ok(["--apply"])
    assert.equal(existsSync(join(trash, "previews/old.html")), true)
    assert.equal(existsSync(join(trash, "previews/old-dir/body.md")), true)
    for (const rel of ["previews/old.html", ".orch/previews/fresh.html"]) assert.equal(existsSync(join(repo, rel)), true, rel)
  })

  test("아직 쓰거나 막 닫힌 승인 카드의 미리보기는 기한이 지나도 남기고 승인 파일을 읽지 못하면 미리보기를 보지 않는다", async () => {
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    const card = (version: number, id: string, state: string, preview: string, closed: boolean, closedMin = 120) => ({
      id,
      version,
      kind: "post",
      title: id,
      state,
      run: "run-1",
      terminal: null,
      preview: { path: preview, sha256: "x" },
      item: null,
      step: null,
      then: null,
      real: null,
      command: null,
      createdAt: at(600),
      closedAt: closed ? at(closedMin) : null,
      press: null,
      note: null,
      reason: null,
    })
    const open = make(".orch/previews/item-open/body.md", "본문", 5)
    const pressed = make(".orch/previews/item-pressed/body.md", "본문", 5)
    const revise = make(".orch/previews/loose.html", "<p>", 5)
    const used = make(".orch/previews/item-used/body.md", "본문", 5)
    make(".orch/previews/report.html", "<p>", 5)
    const justUsed = make(".orch/previews/item-just-used/body.md", "본문", 5)
    const nestedOpen = make(".orch/previews/item-nested/v2/body.md", "본문", 5)
    for (const name of ["item-open", "item-pressed", "item-used", "item-just-used", "item-nested/v2", "item-nested"]) age(join(orch, "previews", name), 5)
    const entries = [
      card(1, "item-open", "open", open, false),
      card(2, "item-pressed", "approved", pressed, true),
      card(3, "item-revise", "revise", revise, true),
      card(4, "item-used", "used", used, true),
      card(5, "item-just-used", "used", justUsed, true, 1),
      card(6, "item-nested", "open", nestedOpen, false),
    ]
    make(".orch/state/approvals.json", JSON.stringify({ seq: entries.length, entries }), 0)
    assert.deepEqual(
      (await ok()).stdout.split("\n").filter((line) => line),
      ["후보 previews/item-used", "후보 previews/report.html"],
    )
    writeFileSync(join(orch, "state", "approvals.json"), "{")
    const broken = await ok()
    assert.equal(broken.stdout, "")
    assert.match(broken.stderr, /미리보기는 남긴다: 승인 파일을 읽지 못했다/)
  })

  // 누른 지 pressedDays 일인 승인 카드(approved, revise)
  const pressedCard = (version: number, id: string, state: string, preview: string, pressedDays: number) => {
    const at = new Date(Date.now() - pressedDays * DAY * 1000).toISOString()
    return {
      id,
      version,
      kind: "post",
      title: `${id} 제목`,
      state,
      run: "run-1",
      terminal: null,
      preview: { path: preview, sha256: "x" },
      item: null,
      step: null,
      then: null,
      real: null,
      command: null,
      createdAt: at,
      closedAt: at,
      press: { action: state === "revise" ? "revise" : "approve", terminal: null, origin: "human", at, nonce: "n" },
      note: null,
      reason: null,
    }
  }

  test("--run 을 줘도 미리보기는 같은 판정으로 옮기고 끝난 항목 이름과 다른 항목 설명에만 적힌 이름은 지키지 않는다", async () => {
    const done = make(".orch/previews/item-done/deck.html", "<p>", 4)
    const mentioned = make(".orch/previews/keep-me/deck.html", "<p>", 4)
    const live = make(".orch/previews/item-doing-x/deck.html", "<p>", 4)
    for (const name of ["item-done", "keep-me", "item-doing-x"]) age(join(orch, "previews", name), 4)
    const dry = await ok(["--run", "A"])
    assert.deepEqual(
      dry.stdout.split("\n").filter((line) => line),
      ["후보 previews/item-done", "후보 previews/keep-me"],
    )
    assert.match(dry.stderr, /남긴다 previews\/item-doing-x: 보드 항목 item-doing 가 아직 끝나지 않았다/)
    await ok(["--apply", "--run", "A"])
    assert.equal(existsSync(join(trash, "previews/item-done/deck.html")), true)
    assert.equal(existsSync(join(trash, "previews/keep-me/deck.html")), true)
    assert.equal(existsSync(done) || existsSync(mentioned), false)
    assert.equal(existsSync(live), true)
  })

  test("누른 지 기한이 지난 승인 카드는 미리보기를 옮긴 뒤 expired 로 닫고 APPROVAL-EXPIRED 줄을 내며 미리 보기는 카드를 바꾸지 않는다", async () => {
    const old = make(".orch/previews/item-old/body.md", "본문", 0)
    const young = make(".orch/previews/item-young/body.md", "본문", 0)
    const entries = [pressedCard(1, "item-old", "approved", old, 4), pressedCard(2, "item-young", "revise", young, 2)]
    make(".orch/state/approvals.json", JSON.stringify({ seq: entries.length, entries }), 0)
    const states = () =>
      (JSON.parse(readFileSync(join(orch, "state", "approvals.json"), "utf8")).entries as { id: string; state: string; reason: string | null }[]).map((e) => [e.id, e.state, e.reason])
    const dry = await ok()
    assert.deepEqual(
      dry.stdout.split("\n").filter((line) => line),
      ["후보 previews/item-old", "APPROVAL-EXPIRED item-old run-1 item-old 제목"],
    )
    assert.deepEqual(states(), [
      ["item-old", "approved", null],
      ["item-young", "revise", null],
    ])
    const applied = await ok(["--apply"])
    assert.match(applied.stdout, /^APPROVAL-EXPIRED item-old run-1 item-old 제목$/m)
    assert.equal(existsSync(join(trash, "previews/item-old/body.md")), true)
    assert.equal(existsSync(young), true)
    assert.deepEqual(states(), [
      ["item-old", "cancelled", "expired"],
      ["item-young", "revise", null],
    ])
    assert.doesNotMatch((await ok(["--apply"])).stdout, /APPROVAL-EXPIRED/)
  })

  test("승인 파일을 다른 저장소와 함께 쓰면 이 저장소의 미리보기 밖을 가리키는 카드는 기한이 지나도 닫지 않는다", async () => {
    const hub = join(tmp, "hub")
    const theirs = make("../other/previews/theirs.html", "<p>", 0)
    const mine = make(".orch/previews/mine.html", "<p>", 0)
    const entries = [pressedCard(1, "mine", "approved", mine, 4), pressedCard(2, "theirs", "approved", theirs, 4)]
    const approvals = make("../hub/.orch/state/approvals.json", JSON.stringify({ seq: 2, entries }), 0)
    make("../hub/.orch/board.json", JSON.stringify({ items: [] }), 0)
    writeFileSync(join(orch, "config.json"), JSON.stringify({ finish: { board: join(hub, ".orch/board.json") } }))
    const r = await clean(["--apply"], {}, { noBoard: true })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.stdout.match(/APPROVAL-EXPIRED \S+/g), ["APPROVAL-EXPIRED mine"])
    const states = (JSON.parse(readFileSync(approvals, "utf8")).entries as { state: string }[]).map(({ state }) => state)
    assert.deepEqual(states, ["cancelled", "approved"])
  })

  test("만료 카드를 닫지 못하면 닫았다는 줄 대신 이유를 낸다", async (t) => {
    const old = make(".orch/previews/item-old/body.md", "본문", 0)
    make(".orch/state/approvals.json", JSON.stringify({ seq: 1, entries: [pressedCard(1, "item-old", "approved", old, 4)] }), 0)
    const real = fs.renameSync
    const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith("approvals.json")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })
      real(from, to)
    })
    syncBuiltinESMExports()
    try {
      const r = await ok(["--apply"])
      assert.match(r.stdout, /승인 카드를 닫지 못했다: ENOSPC/)
      assert.doesNotMatch(r.stdout, /APPROVAL-EXPIRED/)
    } finally {
      mocked.mock.restore()
      syncBuiltinESMExports()
    }
  })

  test("설정의 cleanup.previews 가 null 이면 미리보기 폴더를 보지 않는다", async () => {
    make(".orch/previews/old.html", "<html>", 9)
    writeFileSync(join(orch, "config.json"), JSON.stringify({ cleanup: { previews: null } }))
    assert.equal((await ok()).stdout, "")
    make(".orch/old-report", null, 9)
    make(".orch/raw.csv", "a,b\n", 9)
    assert.deepEqual(
      (await ok()).stdout.split("\n").filter((line) => line),
      ["후보 .orch/old-report", "후보 .orch/raw.csv"],
      "나머지는 그대로 본다",
    )
  })

  test("csv 와 tsv 는 하루 넘게 지난 것만 옮기고 bin 아래는 뺀다", async () => {
    make(".orch/extract/raw.csv", "a,b\n", 2)
    make(".orch/scratch/raw.TSV", "a\tb\n", 2)
    make(".orch/scratch/new.csv", "a,b\n", 0)
    make(".orch/bin/lookup.csv", "a,b\n", 30)
    make(".orch/scratch/notes.txt", "n", 30)
    await ok(["--apply", "--folder-days", "100"])
    assert.equal(existsSync(join(trash, ".orch/extract/raw.csv")), true)
    assert.equal(existsSync(join(trash, ".orch/scratch/raw.TSV")), true)
    for (const rel of [".orch/scratch/new.csv", ".orch/bin/lookup.csv", ".orch/scratch/notes.txt"]) assert.equal(existsSync(join(repo, rel)), true, rel)
  })

  test("끝나지 않은 보드 항목 이름으로 시작하는 .orch 바로 아래 파일은 기한이 지나도 남기고 끝난 항목과 이름이 다른 파일은 옮긴다", async () => {
    const report = make(".orch/item-doing-report.md", "조사 보고서", 9)
    const exact = make(".orch/item-doing.csv", "a,b\n", 9)
    const finished = make(".orch/item-done-report.md", "끝난 일의 보고서", 9)
    const other = make(".orch/loose-report.md", "이름이 맞는 항목이 없다", 9)
    const dry = await ok(["--data-ext", "csv,md", "--folder-days", "100"])
    assert.match(dry.stdout, /후보 \.orch\/item-done-report\.md/)
    assert.match(dry.stderr, /남긴다 \.orch\/item-doing-report\.md: 보드 항목 item-doing 가 아직 끝나지 않았다/)
    await ok(["--apply", "--data-ext", "csv,md", "--folder-days", "100"])
    for (const file of [report, exact]) assert.equal(existsSync(file), true, file)
    for (const rel of [".orch/item-done-report.md", ".orch/loose-report.md"]) assert.equal(existsSync(join(trash, rel)), true, rel)
    for (const file of [finished, other]) assert.equal(existsSync(file), false, file)
  })

  test("끝나지 않은 보드 항목의 폴더와 .keep 에 적은 폴더 안의 csv 는 남긴다", async () => {
    make(".orch/.keep", "pinned-note\n", 9)
    const kept = ["pinned-note/x.csv", "item-doing/deep/data.csv", "item-doing-report/d.csv"].map((rel) => make(`.orch/${rel}`, "a,b\n", 2))
    const done = make(".orch/item-done-report/d.csv", "a,b\n", 2)
    await ok(["--apply", "--folder-days", "100"])
    for (const file of kept) assert.equal(existsSync(file), true, file)
    assert.equal(existsSync(done), false)
  })

  test("끝나지 않은 보드 항목 이름으로 시작하는 폴더는 보드에 그 이름이 적혀 있지 않아도 기한이 지나 옮기지 않는다", async () => {
    const [doing, done] = ["item-doing-report", "item-done-report"].map((name) => {
      const file = make(`.orch/${name}/body.md`, "본문", 30)
      age(dirname(file), 30)
      return file
    })
    const r = await ok(["--apply"])
    assert.equal(existsSync(doing), true, r.stdout)
    assert.equal(existsSync(done), false, r.stdout)
  })

  test("공통 지시서와 지시서 이름이 아닌 문서는 끝난 브랜치를 적었어도 옮기지 않는다", async () => {
    const kept = ["spec-common.md", "notes.md", "spec-finished.md.bak"].map((name) => make(`.orch/specs/${name}`, spec("finished", "item-done")))
    const moved = make(".orch/specs/spec-finished.md", spec("finished", "item-done"))
    const r = await ok(["--apply"])
    for (const file of kept) assert.equal(existsSync(file), true, `${file}\n${r.stdout}`)
    assert.equal(existsSync(moved), false, r.stdout)
  })

  test("관리 폴더와 모든 깊이의 bin 폴더 안의 오래된 csv 는 남기고 일반 폴더의 csv 는 옮긴다", async () => {
    const protectedFiles = ["study", "feedback", "state", "hooks", "queue", "specs", "bin", "data", "scratch/bin"].map((name) => make(`.orch/${name}/old.csv`, "후보 데이터", 9))
    const ordinary = make(".orch/scratch/study/old.csv", "추출 데이터", 9)
    const dry = await ok(["--folder-days", "100"])
    assert.match(dry.stdout, /후보 \.orch\/scratch\/study\/old.csv/)
    for (const file of protectedFiles) assert.equal(dry.stdout.includes(file.slice(repo.length + 1)), false)
    await ok(["--apply", "--folder-days", "100"])
    for (const file of protectedFiles) assert.equal(existsSync(file), true, file)
    assert.equal(existsSync(ordinary), false)
  })

  test("옮길 폴더 안의 파일은 따로 세지 않고 폴더만 한 번 낸다", async () => {
    make("previews/old-dir/data.csv", "a,b\n", 5)
    age(join(previews, "old-dir"), 5)
    assert.deepEqual(
      (await ok(["--previews", "previews"])).stdout.split("\n").filter((line) => line),
      ["후보 previews/old-dir"],
    )
  })

  test("휴지통에 같은 이름이 있으면 덮어쓰지 않고 번호를 붙인다", async () => {
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    mkdirSync(join(trash, ".orch/queue"), { recursive: true })
    writeFileSync(join(trash, ".orch/queue/q.out"), "older")
    await ok(["--apply"])
    assert.equal(readFileSync(join(trash, ".orch/queue/q.out"), "utf8"), "older")
    assert.equal(readFileSync(join(trash, ".orch/queue/q.out.2"), "utf8"), "QUEUE-DONE\n")
  })

  test("휴지통에 q.out 과 q.out.2 가 있으면 q.out.3 으로 옮긴다", async () => {
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    mkdirSync(join(trash, ".orch/queue"), { recursive: true })
    writeFileSync(join(trash, ".orch/queue/q.out"), "first")
    writeFileSync(join(trash, ".orch/queue/q.out.2"), "second")
    await ok(["--apply"])
    assert.equal(readFileSync(join(trash, ".orch/queue/q.out"), "utf8"), "first")
    assert.equal(readFileSync(join(trash, ".orch/queue/q.out.2"), "utf8"), "second")
    assert.equal(readFileSync(join(trash, ".orch/queue/q.out.3"), "utf8"), "QUEUE-DONE\n")
  })

  test(".keep 에 이름이 앞부분만 같은 줄이 있어도 그 폴더는 옮긴다", async () => {
    make(".orch/old-report", null, 4)
    make(".orch/.keep", "old-report2\nold\n", 9)
    for (const dir of ["bin", "queue", "specs", "state"]) age(join(orch, dir), 9)
    await ok(["--apply"])
    assert.equal(existsSync(join(trash, ".orch/old-report")), true)
  })

  test("후보 줄은 지시서 줄까지 깊이 순으로 낸다", async () => {
    make(".orch/raw.csv", "a,b\n", 2)
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const finished = make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    make(".orch/zz/raw.csv", "a,b\n", 2)
    const lines = (await ok(["--folder-days", "100"])).stdout.split("\n").filter((line) => line)
    assert.deepEqual(lines, ["후보 .orch/raw.csv", "후보 .orch/queue/q.out", `지시서를 휴지통으로 옮길 것 ${finished}`, "후보 .orch/zz/raw.csv"])
  })

  test("휴지통 폴더 줄은 --trash 로 준 상대경로를 그대로 낸다", async () => {
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const done = await runScript(["--repo", repo, "--board", "board.json", "--trash", "rel-trash", "--apply"], { cwd: tmp })
    assert.equal(done.code, 0, done.stderr)
    assert.match(done.stdout, /^휴지통 폴더: rel-trash$/m)
    assert.equal(existsSync(join(tmp, "rel-trash/.orch/queue/q.out")), true)
  })

  test("옵션이 경로와 기준을 정하고 설정 파일은 명령줄보다 약하다", async () => {
    make("previews/mid.html", "<html>", 2)
    await ok(["--apply", "--folder-days", "1", "--previews", "previews"])
    assert.equal(existsSync(join(trash, "previews/mid.html")), true)

    make("previews/cfg.html", "<html>", 2)
    const second = join(tmp, "trash2")
    writeFileSync(join(orch, "config.json"), JSON.stringify({ cleanup: { folder_days: 1, previews: "previews", trash: second }, finish: { run: "r" } }))
    const done = await runScript(["--repo", repo, "--board", "board.json", "--apply"])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(existsSync(join(second, "previews/cfg.html")), true)

    make("previews/cli.html", "<html>", 2)
    const third = join(tmp, "trash3")
    const cli = await runScript(["--repo", repo, "--board", "board.json", "--trash", third, "--apply"])
    assert.equal(cli.code, 0, cli.stderr)
    assert.equal(existsSync(join(third, "previews/cli.html")), true)
  })

  test("ORCH_DIR 이 orch 작업 폴더를 옮긴다", async () => {
    make("work/orch/queue/q.out", "QUEUE-DONE\n", 4)
    assert.deepEqual(
      (await ok([], { ORCH_DIR: "work/orch" })).stdout.split("\n").filter((line) => line),
      ["후보 orch/queue/q.out"],
    )
  })

  test("설정 파일의 모르는 키는 사용법 오류다", async () => {
    const cfg = join(tmp, "bad.json")
    writeFileSync(cfg, JSON.stringify({ cleanup: { typo_key: 1 } }))
    const r = await clean(["--config", cfg], {}, { noBoard: true })
    assert.equal(r.code, 2)
    assert.match(r.stderr, /typo_key/)
  })

  // 끝난 것으로 보이는 지시서도 아래 가운데 하나라도 있으면 아직 쓰는 것일 수 있다
  describe("끝났다고 확신할 수 없는 지시서는 남긴다", () => {
    const board = (items: unknown[]) => writeFileSync(join(repo, "board.json"), JSON.stringify({ items }))
    const later = () => new Date(Date.now() + 3600_000).toISOString()
    const moved = async (text: string, model: HandoffModel = {}) => {
      const file = make(".orch/specs/spec-x.md", text)
      await ok(["--apply"], {}, model)
      return !existsSync(file)
    }

    test("보드 항목에 상태가 없으면 보드에 없는 항목으로 보지 않는다", async () => {
      board([{ id: "item-x" }])
      assert.equal(await moved(spec("feat/x", "item-x"), { merged: { "feat/x": later() } }), false)
    })

    test("프론트매터로 적은 지시서도 보드 항목이 끝나지 않았으면 남기고, 끝났으면 옮긴다", async () => {
      const text = (id: string) =>
        `---\nversion: 1\nkind: work\nbranch: feat/x\ncommon: .orch/specs/spec-common.md\npaths: [a.ts]\nworker: { agent: codex, model: m, effort: low, row: impl-planned, reason: 이유 }\nboard: { id: ${id} }\nloop: { spec: docs/spec.md, stages: implementation 1/3 verify }\npermissions: [push]\n---\n# 제목\n`
      assert.equal(await moved(text("item-doing")), false)
      assert.equal(await moved(text("item-done")), true)
    })

    test("보드에 없는 항목의 브랜치가 여럿이면 모두 머지된 뒤에만 끝난 것이다", async () => {
      const text = "브랜치: `feat/a`\n브랜치: `feat/b`\n보드 항목 id: `item-none`\n"
      assert.equal(await moved(text, { merged: { "feat/a": later() } }), false)
      assert.equal(await moved(text, { merged: { "feat/a": later(), "feat/b": later() } }), true)
    })

    test("브랜치가 여럿이면 하나만 원격에 남아 있어도 남긴다", async () => {
      remoteBranches.add("feat/b")
      assert.equal(await moved("브랜치: `feat/a`\n브랜치: `feat/b`\n보드 항목 id: `item-done`\n"), false)
    })

    test("머지된 PR 을 읽지 못하면 머지된 것으로 보지 않는다", async () => {
      assert.equal(await moved(spec("feat/x", "item-none"), { merged: { "feat/x": later() }, mergedFails: true }), false)
    })

    test("열린 PR 목록에 브랜치 이름이 빠진 행이 있으면 목록을 읽지 못한 것으로 본다", async () => {
      assert.equal(await moved(spec("feat/x", "item-done"), { open: [undefined as unknown as string] }), false)
    })
  })

  test("보드에 모양이 틀린 행이 섞여 있어도 나머지 항목을 읽어, 끝나지 않은 항목의 것은 남기고 끝난 것은 옮긴다", async () => {
    writeFileSync(
      join(repo, "board.json"),
      JSON.stringify({
        items: [null, "x", [], { status: "doing" }, { id: "item-doing", status: "doing" }, { id: "item-done", status: "done" }],
      }),
    )
    const [doing, done] = ["item-doing-report", "item-done-report"].map((name) => make(`.orch/${name}`, null, 9))
    const finished = make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    await ok(["--apply"])
    assert.deepEqual([doing, done, finished].map(existsSync), [true, false, false])
  })

  test("보드 파일이 없으면 지킬 항목이 없어 기한 지난 폴더, 데이터 파일, 미리보기를 옮기고 보드 항목을 적은 지시서는 남긴다", async () => {
    rmSync(join(repo, "board.json"))
    const old = [make(".orch/old-report", null, 9), make(".orch/raw.csv", "a,b\n", 9), make(".orch/previews/old.html", "<p>", 9)]
    const kept = make(".orch/specs/spec-finished.md", spec("feat/finished", "item-done"))
    const r = await ok(["--apply"])
    assert.deepEqual(old.map(existsSync), [false, false, false], r.stderr)
    assert.equal(existsSync(kept), true)
    assert.doesNotMatch(r.stderr, /남긴다/)
  })

  test("보드 파일이나 미리보기의 .keep 을 읽지 못하면 미리보기를 남기고 이유를 낸다", async () => {
    const old = make(".orch/previews/old.html", "<p>", 9)
    writeFileSync(join(repo, "board.json"), "{")
    assert.match((await ok(["--apply"])).stderr, /미리보기는 남긴다: 보드를 읽지 못했다/)
    assert.equal(existsSync(old), true)
    writeFileSync(join(repo, "board.json"), JSON.stringify({ items: [] }))
    mkdirSync(join(orch, "previews/.keep"))
    assert.match((await ok(["--apply"])).stderr, /미리보기는 남긴다: \.keep 을 읽지 못했다/)
    assert.equal(existsSync(old), true)
  })

  test("일반 폴더 안에 있어도 끝나지 않은 보드 항목 이름의 데이터 파일은 남긴다", async () => {
    const live = make(".orch/scratch/item-doing-rows.csv", "a,b\n", 9)
    const other = make(".orch/scratch/other.csv", "a,b\n", 9)
    const r = await ok(["--apply", "--folder-days", "100"])
    assert.deepEqual([live, other].map(existsSync), [true, false])
    assert.match(r.stderr, /남긴다 scratch\/item-doing-rows\.csv: 보드 항목 item-doing 가 아직 끝나지 않았다/)
  })

  test("확장자가 맞는 파일만 데이터로 보고, 이름이 점으로 시작하거나 끝나는 파일과 링크로 이은 것은 옮기지 않는다", async () => {
    const kept = [".csv", "csv", "trailing.", "notes.md"].map((name) => make(`.orch/${name}`, "a,b\n", 9))
    const outside = make("outside/raw.csv", "a,b\n", 9)
    symlinkSync(join(repo, "outside"), join(orch, "linked.csv"))
    symlinkSync(join(repo, "gone"), join(orch, "dangling.csv"))
    const data = make(".orch/raw.CSV", "a,b\n", 9)
    await ok(["--apply", "--folder-days", "100", "--data-ext", " .CSV,, tsv "])
    for (const file of kept) assert.equal(existsSync(file), true, file)
    assert.equal(readlinkSync(join(orch, "linked.csv")), join(repo, "outside"))
    assert.equal(existsSync(outside), true, "링크가 가리키는 폴더의 파일")
    assert.equal(readlinkSync(join(orch, "dangling.csv")), join(repo, "gone"))
    assert.equal(existsSync(data), false)
  })

  test("orch 작업 폴더의 오래된 폴더 안에 데이터 파일이 있으면 폴더째 한 번만 옮긴다", async () => {
    make(".orch/old-dir/data.csv", "a,b\n", 9)
    age(join(orch, "old-dir"), 9)
    const note = make(".orch/notes.md", "폴더가 아니다", 9)
    const r = await ok(["--apply"])
    assert.equal(existsSync(note), true)
    assert.deepEqual(
      r.stdout.split("\n").filter((line) => line.startsWith("옮김")),
      ["옮김 .orch/old-dir"],
    )
    assert.equal(existsSync(join(trash, ".orch/old-dir/data.csv")), true)
  })

  test("orch 작업 폴더가 없는 저장소는 옮길 것이 없다", async () => {
    rmSync(orch, { recursive: true })
    const r = await ok(["--apply"])
    assert.doesNotMatch(r.stdout, /옮김/)
  })

  // 휴지통으로 옮기는 이름 바꾸기만 그 오류로 실패시킨다
  function failRename(t: TestContext, code: string): void {
    const real = fs.renameSync
    const mocked = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).startsWith(trash)) throw Object.assign(new Error(code), { code })
      real(from, to)
    })
    syncBuiltinESMExports()
    t.after(() => {
      mocked.mock.restore()
      syncBuiltinESMExports()
    })
  }

  test("휴지통이 다른 볼륨이면 안의 파일, 링크, 수정 시각까지 복사한 뒤에만 원본을 지운다", async (t) => {
    const file = make(".orch/old-report/a.txt", "보고서", 9)
    symlinkSync("a.txt", join(orch, "old-report/link"))
    lutimesSync(join(orch, "old-report/link"), Date.now() / 1000 - 9 * DAY, Date.now() / 1000 - 9 * DAY)
    age(join(orch, "old-report"), 9)
    const at = statSync(file).mtimeMs
    failRename(t, "EXDEV")
    await ok(["--apply"])
    const copy = join(trash, ".orch/old-report")
    assert.equal(existsSync(join(orch, "old-report")), false)
    assert.equal(readFileSync(join(copy, "a.txt"), "utf8"), "보고서")
    assert.equal(readlinkSync(join(copy, "link")), "a.txt")
    assert.ok(Math.abs(statSync(join(copy, "a.txt")).mtimeMs - at) < 1000)
  })

  test("다른 이유로 옮기지 못하면 원본을 지우지 않고 실패로 끝난다", async (t) => {
    const file = make(".orch/old-report/a.txt", "보고서", 9)
    age(join(orch, "old-report"), 9)
    failRename(t, "EACCES")
    const r = await clean(["--apply"])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /EACCES/)
    assert.equal(existsSync(file), true)
    assert.doesNotMatch(r.stdout, /옮김/)
  })

  describe("명령을 잘못 불렀거나 돌리면 안 되는 저장소", () => {
    const refused: [string, string[]][] = [
      ["기한이 빈 값이다", ["--queue-days", ""]],
      ["기한이 공백뿐이다", ["--queue-days", " "]],
      ["기한이 수가 아니다", ["--queue-days", "하루"]],
      ["모르는 인자가 붙었다", ["extra"]],
      ["세션 밖에서 쓰는 이유가 비었다", ["--not-main="]],
    ]
    for (const [name, args] of refused) {
      test(`옮기지 않고 2 로 끝난다: ${name}`, async () => {
        const file = make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
        const r = await clean(["--apply", ...args])
        assert.equal(r.code, 2, r.stderr)
        assert.equal(r.stdout, "")
        assert.equal(existsSync(file), true)
      })
    }

    test("미리 보기는 쓰지 않으므로 세션 밖에서 쓰는 이유를 보지 않는다", async () => {
      make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
      assert.match((await ok(["--not-main="])).stdout, /후보 \.orch\/queue\/q\.out/)
    })

    test("--help 는 도움말만 내고 --apply 를 함께 줘도 옮기지 않는다", async () => {
      const file = make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
      const r = await ok(["--help", "--apply"])
      assert.match(r.stdout, /cleanup handoff/)
      assert.equal(existsSync(file), true)
    })

    test("옛 위치를 옮기기 전이면 옮기지 않고 2 로 끝나고, 폴더나 설정 파일을 직접 주면 돈다", async () => {
      make(".omc/handoffs/specs/spec-old.md", "옛 지시서")
      const file = make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
      const r = await clean(["--apply"])
      assert.equal(r.code, 2)
      assert.match(r.stderr, /옛 위치가 남아 있다/)
      assert.equal(existsSync(file), true)
      const config = join(tmp, "config.json")
      writeFileSync(config, "{}")
      for (const args of [
        ["--orch-dir", ".orch"],
        ["--config", config],
      ])
        assert.match((await ok(args)).stdout, /후보 \.orch\/queue\/q\.out/, args[0])
    })

    test("설정의 보드 경로가 글자가 아니면 옮기지 않고 2 로 끝난다", async () => {
      const file = make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
      writeFileSync(join(orch, "config.json"), JSON.stringify({ finish: { board: 1 } }))
      const r = await clean(["--apply"], {}, { noBoard: true })
      assert.equal(r.code, 2, r.stderr)
      assert.match(r.stderr, /finish\.board/)
      assert.equal(existsSync(file), true)
    })
  })

  test("설정의 cleanup.apply 가 참이면 --apply 없이도 옮긴다", async () => {
    const file = make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    writeFileSync(join(orch, "config.json"), JSON.stringify({ cleanup: { apply: true } }))
    await ok()
    assert.equal(existsSync(file), false)
  })

  test("--config 의 기한과 저장소를 쓰고, 명령줄로 준 값은 설정의 틀린 값을 읽지 않는다", async () => {
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const config = join(tmp, "config.json")
    const run = async (cleanup: object, args: string[] = []) => {
      writeFileSync(config, JSON.stringify({ cleanup }))
      return runScript(["--config", config, "--board", join(repo, "board.json"), "--trash", trash, ...args], { cwd: tmp })
    }
    assert.match((await run({ repo })).stdout, /후보 \.orch\/queue\/q\.out/)
    assert.equal((await run({ repo, queue_days: 9 })).stdout, "")
    assert.equal((await run({ repo, queue_days: "x" })).code, 2)
    assert.match((await run({ repo, queue_days: "x" }, ["--queue-days", "1"])).stdout, /후보 \.orch\/queue\/q\.out/)
  })

  test("다른 폴더에서 불러도 --repo 로 준 저장소의 설정을 읽는다", async () => {
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    writeFileSync(join(orch, "config.json"), JSON.stringify({ cleanup: { queue_days: 9 } }))
    const r = await runScript(["--repo", repo, "--board", join(repo, "board.json"), "--trash", trash], { cwd: tmp })
    assert.deepEqual([r.code, r.stdout], [0, ""], r.stderr)
  })

  test("--repo 를 주지 않으면 지금 폴더의 저장소를 본다", async () => {
    make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const r = await runScript(["--board", "board.json", "--trash", trash])
    assert.match(r.stdout, /후보 \.orch\/queue\/q\.out/, r.stderr)
  })

  test("--orch-dir 로 준 폴더만 정리하고, 이 저장소의 기본 폴더가 아니면 옛 handoff 를 옮기지 않는다", async () => {
    const legacy = make(".orch/handoff/pr-78/body.md", "열린 PR")
    const theirs = make("other-orch/handoff/pr-78/body.md", "열린 PR", 9)
    for (const dir of ["pr-78", "."]) age(join(repo, "other-orch/handoff", dir), 9)
    const mine = make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
    const other = make("other-orch/queue/q.out", "QUEUE-DONE\n", 4)
    const r = await ok(["--apply", "--orch-dir", "other-orch"])
    assert.match(r.stdout, /옮김 other-orch\/queue\/q\.out/)
    assert.deepEqual([legacy, mine, other].map(existsSync), [true, true, false])
    assert.equal(existsSync(theirs), true, "그 폴더의 옛 handoff 도 오래된 폴더로 보고 옮기지 않는다")
    await ok(["--apply", "--orch-dir", ".orch"])
    assert.deepEqual([legacy, mine].map(existsSync), [false, false], "기본 폴더를 이름으로 주면 옛 handoff 도 옮긴다")
  })

  test("홈 폴더를 뜻하는 ~ 를 풀고, --trash 가 없으면 홈의 휴지통에 날짜 이름으로 둔다", async () => {
    const home = join(tmp, "home")
    mkdirSync(home)
    const run = async (args: string[]) => {
      make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
      const r = await runScript(["--repo", repo, "--board", "board.json", "--apply", ...args], { env: { HOME: home } })
      assert.equal(r.code, 0, r.stderr)
      return /^휴지통 폴더: (.*)$/m.exec(r.stdout)?.[1] ?? ""
    }
    assert.equal(await run(["--trash", "~/bin/"]), join(home, "bin"))
    assert.equal(await run(["--trash", "~"]), home)
    const shown = await run([])
    assert.match(shown.slice(home.length), /^\/\.Trash\/orch-cleanup-\d{8}$/)
    for (const dir of [join(home, "bin"), home, shown]) assert.equal(existsSync(join(dir, ".orch/queue/q.out")), true, dir)
  })

  test("열린 PR 은 다른 폴더에서 불러도 --repo 의 저장소에서, 저장해 둔 답을 쓰지 않고 읽는다", async () => {
    make(".orch/specs/spec-x.md", spec("feat/x", "item-done"))
    const r = await runScript(["--repo", repo, "--board", join(repo, "board.json"), "--trash", trash], { cwd: tmp })
    assert.equal(r.code, 0, r.stderr)
    const [, options] = github.calls.find(({ method }) => method === "pulls.list")!.args as [unknown, { cwd?: string; cache?: boolean }]
    assert.equal(options.cwd, repo)
    assert.equal(options.cache, false)
  })

  test("--gh-host 로 준 서버에서 PR 을 읽고, 주지 않으면 서버를 정하지 않는다", async () => {
    make(".orch/specs/spec-x.md", spec("feat/x", "item-done"))
    await ok()
    assert.deepEqual([...new Set(github.hosts)], [undefined])
    await ok(["--gh-host", "ghe.example.com"])
    assert.deepEqual([...new Set(github.hosts)], ["ghe.example.com"])
  })

  test("후보가 없으면 아무것도 내지 않고 0 으로 끝난다", async () => {
    const r = await clean()
    assert.equal(r.code, 0)
    assert.equal(r.stdout, "")
  })

  describe("Run 범위", () => {
    // Run 마다 Task 하나가 지시서 하나를 쓴다. 두 지시서 모두 끝난 일의 것이다
    function twoRuns(): { mine: string; theirs: string; runTasks: string } {
      const mine = make(".orch/specs/spec-mine.md", spec("feat/mine", "item-done"))
      const theirs = make(".orch/specs/spec-theirs.md", spec("feat/theirs", "item-done"))
      const task = (id: string, path: string) => ({ id, status: "completed", spec: `지시서 ${path} 를 끝까지 읽고 수행한다` })
      const runTasks = JSON.stringify({ A: [task("t1", mine)], B: [task("t2", theirs)] })
      return { mine, theirs, runTasks }
    }

    test("--run A 는 A 의 Task 가 쓴 지시서와 그 PR 본문만 옮기고, B 의 지시서는 까닭과 함께 남긴다", async () => {
      const { mine, theirs, runTasks } = twoRuns()
      const body = make(".orch/pr-feat-mine.md", "본문\n")
      const otherBody = make(".orch/pr-feat-theirs.md", "본문\n")
      const r = await ok(["--apply", "--run", "A"], { FAKE_RUN_TASKS: runTasks })
      assert.equal(existsSync(mine), false)
      assert.equal(existsSync(body), false)
      assert.equal(existsSync(join(trash, ".orch/specs/spec-mine.md")), true)
      assert.equal(existsSync(join(trash, ".orch/pr-feat-mine.md")), true)
      assert.equal(existsSync(theirs), true)
      assert.equal(existsSync(otherBody), true)
      assert.ok(r.stderr.includes(`지시서를 남긴다 ${theirs}: Run A 의 Task 가 쓴 지시서가 아니다`), r.stderr)
      assert.doesNotMatch(r.stderr, /경고: --run 이 없어/)
    })

    test("브랜치와 이름이 다른 지시서는 지시서 이름을 딴 PR 본문도 함께 옮긴다", async () => {
      const file = make(".orch/specs/spec-report.md", spec("feat/other", "item-done"))
      const body = make(".orch/pr-report.md", "본문\n")
      await ok(["--apply", "--run", "A"], { FAKE_RUN_TASKS: JSON.stringify({ A: [{ id: "t1", status: "completed", spec: file }] }) })
      assert.deepEqual([file, body].map(existsSync), [false, false])
    })

    test("--run 이면 큐 로그, 폴더, csv 는 옮기지 않고 남긴다 줄을 낸다", async () => {
      const log = make(".orch/queue/q.out", "QUEUE-DONE\n", 4)
      const folder = make(".orch/old-handoff", null, 9)
      const csv = make(".orch/raw.csv", "a,b\n", 2)
      const r = await ok(["--apply", "--run", "A"], { FAKE_RUN_TASKS: "{}" })
      for (const target of [log, folder, csv]) assert.equal(existsSync(target), true, target)
      for (const rel of [".orch/queue/q.out", ".orch/old-handoff", ".orch/raw.csv"]) {
        assert.ok(r.stderr.includes(`남긴다 ${rel}: --run 을 주면 그 Run 의 지시서와 PR 본문만 옮긴다`), r.stderr)
      }
      assert.doesNotMatch(r.stdout, /^옮김/m)
    })

    test("열린 PR 의 from-workers 는 오래돼도 남기고, 어디에도 속하지 않은 오래된 파일은 옮긴다", async () => {
      const body = make(".orch/from-workers/pr-77/body.md", "본문\n", 9)
      const mapping = make(".orch/from-workers/pr-77/replies.tsv", "대응\n", 9)
      const old = make(".orch/from-workers/old-reply.md", "옛 파일\n", 9)
      const r = await ok(["--apply"], { FAKE_RUN_TASKS: "{}" })
      for (const target of [body, mapping]) assert.equal(existsSync(target), true, target)
      assert.equal(existsSync(old), false)
      assert.match(r.stdout, /옮김 \.orch\/from-workers\/old-reply\.md/)
    })

    test("옮기지 않은 지식 파일이 있는 from-workers/knowledge 는 오래돼도 남기고, 옮김 기록이 깨졌으면 경고하고 지금 규칙대로 옮긴다", async () => {
      const note = make(".orch/from-workers/knowledge/deploy.md", "배포 절차\n", 9)
      age(join(orch, "from-workers/knowledge"), 9)
      await ok(["--apply"], { FAKE_RUN_TASKS: "{}" })
      assert.equal(existsSync(note), true)
      make(".orch/state/knowledge-harvest.json", "{깨짐", 0)
      const r = await ok(["--apply"], { FAKE_RUN_TASKS: "{}" })
      assert.match(r.stderr, /지식 파일 옮김 기록을 읽지 못해/)
      assert.equal(existsSync(note), false)
    })

    test("이름에 PR 번호가 든 파일과 폴더는 그 PR 이 머지되거나 닫히면 기한 없이 옮긴다", async () => {
      const review = make(".orch/from-workers/pr-565-review-3n09s8zy/out.md", "리뷰")
      const reviewPr = make(".orch/from-workers/review-pr-561-Zd4Ck9/A.diff", "diff")
      const preview = make(".orch/from-workers/pr-600-preview.html", "<p>")
      const states = { "565": "MERGED", "561": "CLOSED", "600": "OPEN" }
      await ok(["--apply"], { FAKE_RUN_TASKS: "{}" }, { states })
      assert.equal(existsSync(review), false)
      assert.equal(existsSync(reviewPr), false)
      assert.equal(existsSync(preview), true)
    })

    test("이름 꼴 밖의 파일과 폴더는 워크트리 이름이 들어 있어도 기한이 지나면 옮기고, 기한 안이면 남긴다", async () => {
      const live = join(tmp, "wt", "test-import-warn")
      worktrees.set("fix/test-import-warn", live)
      const plan = make(".orch/from-workers/plan-test-import-warn-pr.md", "본문", 9)
      const keys = make(".orch/from-workers/compare-keys/c1-1.txt", "base=A", 9)
      age(join(orch, "from-workers/compare-keys"), 9)
      const fresh = make(".orch/from-workers/note.md", "메모", 1)
      await ok(["--apply"], { FAKE_RUN_TASKS: "{}" })
      assert.equal(existsSync(plan), false)
      assert.equal(existsSync(keys), false)
      assert.equal(existsSync(fresh), true)
    })

    test("data 폴더는 폴더 기한과 csv 규칙으로 옮기지 않는다", async () => {
      const csv = make(".orch/data/item-done/base.csv", "a,b\n", 9)
      age(join(orch, "data/item-done"), 9)
      age(join(orch, "data"), 9)
      await ok(["--apply"], { FAKE_RUN_TASKS: "{}" })
      assert.equal(existsSync(csv), true)
    })

    test("옛 handoff/ 는 --run 을 줘도 먼저 옮기고, 닫힌 PR 은 휴지통으로, 나머지는 같은 상대 경로로 옮겨 줄마다 대응을 낸다", async () => {
      const closed = make(".orch/handoff/pr-77/body.md", "닫힌 PR")
      const live = make(".orch/handoff/pr-78/body.md", "열린 PR")
      const states = { "77": "CLOSED", "78": "OPEN" }
      const dry = await ok(["--run", "R"], { ORCH_OUTPUT: "short" }, { states })
      const moved = join(repo, ".orch/from-workers/pr-78/body.md")
      assert.match(dry.stdout, new RegExp(`^WOULD-MOVE ${live} ${moved}$`, "m"))
      assert.match(dry.stdout, new RegExp(`^WOULD-TRASH ${join(repo, ".orch/handoff/pr-77")}$`, "m"))
      assert.equal(existsSync(live), true, "미리 보기는 옮기지 않는다")
      const r = await ok(["--apply", "--run", "R"], { ORCH_OUTPUT: "short" }, { states })
      assert.match(r.stdout, new RegExp(`^MOVED ${live} ${moved}$`, "m"))
      assert.match(r.stdout, new RegExp(`^TRASHED ${join(repo, ".orch/handoff/pr-77")}$`, "m"))
      assert.equal(readFileSync(moved, "utf8"), "열린 PR")
      assert.equal(existsSync(join(trash, "handoff/pr-77/body.md")), true)
      assert.equal(existsSync(join(repo, ".orch/handoff")), false, "옛 폴더를 지운다")
      const record = JSON.parse(readFileSync(join(repo, ".orch/state/from-workers-moves.json"), "utf8")) as { moves: { from: string; to: string }[] }
      assert.deepEqual(
        record.moves.map(({ from }) => from),
        [closed, live],
      )
      make(".orch/handoff/pending/late/x.md", "늦게 온 파일")
      rmSync(moved)
      const again = await ok(["--apply"], { ORCH_OUTPUT: "short" }, { states })
      assert.match(again.stdout, /^LEGACY-HANDOFF-REAPPEARED$/m)
      const left = JSON.parse(readFileSync(join(repo, ".orch/state/from-workers-moves.json"), "utf8")) as { moves: { from: string }[] }
      assert.ok(!left.moves.some(({ from }) => from === live), "새 자리가 없어진 대응을 지운다")
    })

    test("진행 중이거나 띄우기를 기다리는 지시서가 가리키는 PR 폴더는 남기고 이유를 알린다", async () => {
      const review = make(".orch/from-workers/pr-77/review.md", "검토")
      const merged = make(".orch/from-workers/pr-79/body.md", "머지된 PR")
      const follow = make(".orch/specs/spec-follow.md", "검토: `.orch/from-workers/pr-77/review.md`\n")
      const tasks = [{ id: "t1", status: "dispatched", spec: `지시서 ${follow} 를 끝까지 읽고 수행한다.` }]
      const r = await ok(["--apply"], { FAKE_TASKS: JSON.stringify(tasks) }, { states: { "77": "MERGED", "79": "MERGED" } })
      assert.match(r.stderr, /남긴다 \.orch\/from-workers\/pr-77: 진행 중인 지시서 spec-follow\.md/)
      assert.equal(existsSync(review), true)
      assert.equal(existsSync(merged), false)
    })

    test("머지된 PR 의 worker 가 살아 있거나 조회하지 못하면 폴더를 남기고, worker 가 끝나면 옮긴다", async () => {
      const path = join(tmp, "wt", "feat-live")
      worktrees.set("feat-live", path)
      const mine = make(".orch/from-workers/pr-77/review.md", "검토")
      const other = make(".orch/from-workers/pr-79/body.md", "머지된 PR")
      const row = (over: object) => ({
        FAKE_RUN_TASKS: JSON.stringify({ run_a: [{ id: "t1", status: "dispatched", spec: "리뷰 지적을 반영한다" }] }),
        FAKE_WORKERS: JSON.stringify([{ runId: "run_a", taskId: "t1", dispatchId: "d1", resource: { worktreeId: `repo::${path}` }, ...over }]),
      })
      const model = { states: { "77": "MERGED", "79": "MERGED" }, heads: { "feat-live": 77 } }
      const live = await ok(["--apply"], row({ dispatchStatus: "dispatched", workerState: "running" }), model)
      assert.match(live.stderr, /남긴다 \.orch\/from-workers\/pr-77: PR 77 의 worker 가 아직 살아 있다/)
      assert.equal(existsSync(mine), true)
      assert.equal(existsSync(other), false)

      const done = row({ dispatchStatus: "completed", workerState: "completed" })
      const unknown = await ok(["--apply"], { ...done, FAKE_TERMINALS_FAIL: "1" }, model)
      assert.match(unknown.stderr, /pr-77: 살아 있는 worker 의 PR 을 조회하지 못했다/)
      assert.equal(existsSync(mine), true)

      await ok(["--apply"], done, model)
      assert.equal(existsSync(mine), false)
    })

    test("이름에 PR 번호가 둘이면 뒤 번호의 worker 만 살아 있어도 폴더를 남긴다", async () => {
      const path = join(tmp, "wt", "feat-live")
      worktrees.set("feat-live", path)
      const both = make(".orch/from-workers/pr-77-pr-79-compare/body.md", "비교")
      const env = {
        FAKE_RUN_TASKS: JSON.stringify({ run_a: [{ id: "t1", status: "dispatched", spec: "리뷰 지적을 반영한다" }] }),
        FAKE_WORKERS: JSON.stringify([{ runId: "run_a", taskId: "t1", dispatchId: "d1", dispatchStatus: "dispatched", workerState: "running", resource: { worktreeId: `repo::${path}` } }]),
      }
      const r = await ok(["--apply"], env, { states: { "77": "MERGED", "79": "MERGED" }, heads: { "feat-live": 79 } })
      assert.match(r.stderr, /pr-77-pr-79-compare: PR 79 의 worker 가 아직 살아 있다/)
      assert.equal(existsSync(both), true)
    })

    test("워크트리 목록을 읽지 못하면 머지된 PR 에 살아 있는 worker 가 없다고 보지 않는다", async () => {
      const mine = make(".orch/from-workers/pr-77/review.md", "검토")
      const r = await ok(["--apply"], { FAKE_RUN_TASKS: "{}", FAKE_WORKTREE_LIST_FAILS: "1" }, { states: { "77": "MERGED" } })
      assert.match(r.stderr, /pr-77: 살아 있는 worker 의 PR 을 조회하지 못했다/)
      assert.equal(existsSync(mine), true)
    })

    test("머지된 PR 의 살아 있는 worker 가 rebase 로 멈춰 브랜치가 안 보여도 그 PR 폴더를 남긴다", async () => {
      const path = join(tmp, "wt", "feat-live")
      worktrees.set("feat-live", path)
      rebasing.add("feat-live")
      make(".orch/state/launched-workers/d1.json", JSON.stringify({ dispatch: "d1", run: "run_a", worktree: path, spec: null, branch: "feat-live" }))
      const mine = make(".orch/from-workers/pr-77/review.md", "검토")
      const env = {
        FAKE_RUN_TASKS: JSON.stringify({ run_a: [{ id: "t1", status: "dispatched", spec: "리뷰 지적을 반영한다" }] }),
        FAKE_WORKERS: JSON.stringify([{ runId: "run_a", taskId: "t1", dispatchId: "d1", dispatchStatus: "dispatched", workerState: "running", resource: { worktreeId: `repo::${path}` } }]),
      }
      const r = await ok(["--apply"], env, { states: { "77": "MERGED" }, heads: { "feat-live": 77 } })
      assert.match(r.stderr, /pr-77: PR 77 의 worker 가 아직 살아 있다/)
      assert.equal(existsSync(mine), true)
    })

    test("CLOSED, MERGED PR 폴더만 옮기고 OPEN, 비슷한 번호와 다른 자료는 남긴다", async () => {
      const closed = make(".orch/from-workers/pr-77/body.md", "닫힌 PR")
      const open = make(".orch/from-workers/pr-78/body.md", "열린 PR")
      const merged = make(".orch/from-workers/pr-79/body.md", "머지된 PR")
      const similar = make(".orch/from-workers/pr-777/body.md", "다른 PR")
      const pending = make(".orch/from-workers/pending/worker/body.md", "대기")
      const measurement = make(".orch/from-workers/measurements/result.tsv", "측정")
      const states = { "77": "CLOSED", "78": "OPEN", "79": "MERGED", "777": "OPEN" }
      const r = await ok(["--apply"], {}, { states })
      assert.match(r.stdout, /옮김 \.orch\/from-workers\/pr-77/)
      for (const n of ["77", "78", "79", "777"])
        assert.ok(
          portCalls().some((line) => line.startsWith(`pulls.viewJson ${n} state `)),
          `PR ${n} 의 상태를 읽는다`,
        )
      assert.equal(existsSync(closed), false)
      assert.equal(existsSync(join(trash, ".orch/from-workers/pr-77/body.md")), true)
      assert.equal(existsSync(merged), false)
      for (const target of [open, similar, pending, measurement]) assert.equal(existsSync(target), true, target)
    })

    test("워크트리가 없어진 오래된 pending 폴더만 옮긴다", async () => {
      const live = join(tmp, "wt", "live-worker")
      worktrees.set("live", live)
      const gone = make(".orch/from-workers/pending/gone-worker/body.md", "대기", 9)
      const alive = make(".orch/from-workers/pending/live-worker/body.md", "대기", 9)
      const fresh = make(".orch/from-workers/pending/fresh-worker/body.md", "대기")
      for (const dir of ["gone-worker", "live-worker"]) age(join(orch, "from-workers/pending", dir), 9)
      const r = await ok(["--apply"], { FAKE_RUN_TASKS: "{}" })
      assert.match(r.stdout, /옮김 \.orch\/from-workers\/pending\/gone-worker/)
      assert.equal(existsSync(gone), false)
      assert.equal(existsSync(join(trash, ".orch/from-workers/pending/gone-worker/body.md")), true)
      for (const target of [alive, fresh]) assert.equal(existsSync(target), true, target)
    })

    test("워크트리 목록을 읽지 못하면 pending 폴더의 주인이 없다고 보지 않고 남긴다", async () => {
      const pending = make(".orch/from-workers/pending/gone-worker/body.md", "대기", 9)
      age(join(orch, "from-workers/pending/gone-worker"), 9)
      await ok(["--apply"], { FAKE_RUN_TASKS: "{}", FAKE_WORKTREE_LIST_FAILS: "1" })
      assert.equal(existsSync(pending), true)
    })

    test("--run 이면 pending 폴더를 옮기지 않는다", async () => {
      const gone = make(".orch/from-workers/pending/gone-worker/body.md", "대기", 9)
      age(join(orch, "from-workers/pending/gone-worker"), 9)
      await ok(["--apply", "--run", "A"], { FAKE_RUN_TASKS: "{}" })
      assert.equal(existsSync(gone), true)
    })

    test("PR 상태를 읽지 못하면 from-workers 폴더를 남긴다", async () => {
      const closed = make(".orch/from-workers/pr-77/body.md", "닫힌 PR", 9)
      const r = await ok(["--apply"], {}, { fails: true })
      assert.equal(existsSync(closed), true)
      assert.doesNotMatch(r.stdout, /옮김 .*from-workers/)
    })

    test("Run 의 Task 목록을 읽지 못하면 지시서를 옮기지 않는다", async () => {
      const { mine } = twoRuns()
      const r = await ok(["--apply", "--run", "A"], { FAKE_ORCA_FAILS: "1" })
      assert.equal(existsSync(mine), true)
      assert.match(r.stderr, /Run A 의 Task 목록을 읽지 못해 지시서는 옮기지 않는다/)
    })

    test("Run 없는 조회가 거절되어도 살아 있는 지시서는 남기고 끝난 것은 옮긴다", async () => {
      const { mine, theirs, runTasks } = twoRuns()
      const r = await ok(["--apply"], {
        FAKE_RUN_REQUIRED: "1",
        FAKE_RUN_TASKS: runTasks,
        FAKE_WORKERS: JSON.stringify([{ runId: "A", taskId: "t1", dispatchStatus: "running" }]),
      })
      assert.equal(existsSync(mine), true)
      assert.equal(existsSync(theirs), false)
      assert.doesNotMatch(r.stderr, /읽지 못해/)
    })

    test("Run 일부를 못 읽으면 끝난 지시서도 모두 남기고 이유와 재실행 명령을 알린다", async () => {
      const { mine, theirs, runTasks } = twoRuns()
      const r = await ok(["--apply"], { FAKE_RUN_REQUIRED: "1", FAKE_RUN_TASKS: runTasks, FAKE_FAILED_RUN: "B" })
      assert.equal(existsSync(mine), true)
      assert.equal(existsSync(theirs), true)
      assert.doesNotMatch(r.stdout, /지시서 옮김/)
      assert.match(r.stderr, /Run B.*다시 실행: .*cleanup handoff --repo .* --run <RUN_ID>; Run 선택: orca orchestration run-list/)
    })

    test("--run 이 없으면 저장소 전체를 보고 경고 한 줄을 낸다", async () => {
      const { mine, theirs } = twoRuns()
      const body = make(".orch/pr-feat-mine.md", "본문\n")
      const r = await ok(["--apply"])
      assert.equal(existsSync(body), true, "PR 본문은 Run 을 정했을 때만 옮긴다")
      assert.equal(existsSync(mine), false)
      assert.equal(existsSync(theirs), false)
      assert.equal(r.stderr.split("\n").filter((line) => line.startsWith("경고: --run 이 없어 저장소 전체를 본다")).length, 1, r.stderr)
    })
  })
})
