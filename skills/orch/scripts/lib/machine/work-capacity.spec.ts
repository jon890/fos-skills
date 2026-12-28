// 출근한 동안 개인 저장소 worker 의 상한과 회사 저장소의 차례를 reserveWorker 로 본다. Orca 목록, git, 시각은 가짜다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/lock-test.ts"
import { fakePs } from "../../../tests/helpers/fake-ps.ts"
import { remoteLines } from "../../../tests/helpers/ssh-answer.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import type { WorkerRow } from "../cleanup/ownership.ts"
import { admitLaunch, editLaunchWaits, nextLaunchWait, publishLaunchTurn, type LaunchWait } from "../launch/launch-queue.ts"
import { withRun, type RunResult } from "../proc.ts"
import { publishWaiting } from "./launch-turn.ts"
import { reserveWorker } from "./machine-capacity.ts"
import { changeWorkMode } from "./work-mode.ts"

const HOUR = 3_600_000
const answer = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })

let root: string
let saved: NodeJS.ProcessEnv
let now: number
let personal: string
let company: string

beforeEach(() => {
  saved = { ...process.env }
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-capacity-")))
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  process.env.ORCH_MACHINE_CONFIG = join(root, "machine.json")
  process.env.ORCH_CAPACITY_FORCE = "open"
  process.env.GIT_CEILING_DIRECTORIES = root
  delete process.env.ORCH_DIR
  delete process.env.ORCH_LAUNCH_WAIT_ID
  now = Date.now()
  ;[personal, company] = ["personal", "company"].map((name) => {
    const dir = join(root, name)
    mkdirSync(join(dir, ".git"), { recursive: true })
    return dir
  })
  machine()
})

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  rmSync(root, { recursive: true, force: true })
})

// 증원 간격은 다른 테스트가 본다. 여기서는 1초로 줄이고 부를 때마다 시각을 옮긴다
const machine = (work: object = {}, workerMax = 10) =>
  writeFileSync(join(root, "machine.json"), JSON.stringify({ capacity: { worker_max: workerMax, grow_interval_sec: 1 }, work: { hosts: ["git.example.com"], ...work } }))

const turnOn = () => changeWorkMode(() => ({ mode: { at: now, until: now + HOUR, repo: personal }, result: null }))

// 워크트리의 주 checkout. worker() 가 만든 워크트리는 .git 파일이 저장소를 가리킨다
const owner = (dir: string): string => [personal, company].find((repo) => dir === repo || existsSync(join(repo, ".git", "worktrees", basename(dir)))) ?? dir

const git = <T>(action: () => T): T =>
  withRun(
    fakePs((argv, opts) => {
      if (argv.includes("remote") && argv.includes(join(root, "unread"))) return answer("", 128)
      // 워크트리에서 읽어도 그 저장소의 원격이다
      if (argv.includes("remote")) return answer(remoteLines({ origin: owner(argv[argv.indexOf("-C") + 1] ?? "") === company ? "https://git.example.com/team/app.git" : personalUrl }))
      return repoGit(() => answer("", 1))(argv, opts)
    }),
    action,
  )

let made = 0
let personalUrl = ""
beforeEach(() => void (personalUrl = "https://github.com/octo/app.git"))

// 그 저장소의 워크트리에서 도는 worker
function worker(repo: string): WorkerRow {
  const id = `w${++made}`
  const worktree = join(root, "worktrees", id)
  linkedWorktree(repo, worktree)
  return { dispatchId: id, agentTerminalHandle: `term_${id}`, workspace: `repo::${worktree}`, projection: { liveness: { verdict: "live" } } } as unknown as WorkerRow
}

const reserve = (repo: string, rows: WorkerRow[], extra: Parameters<typeof reserveWorker>[0] = {}) =>
  git(() => reserveWorker({ now: () => (now += 2000), workers: async () => rows, turn: { repo, registeredAt: now }, ...extra }))

const why = (result: Awaited<ReturnType<typeof reserveWorker>>) => ("reason" in result ? `${result.cause} ${result.reason}` : "띄움")

test("개인 저장소 worker 가 3개면 개인 요청은 기다리고, 회사 요청은 맥 전체 상한까지 뜬다", async () => {
  turnOn()
  const busy = [worker(personal), worker(personal), worker(personal)]
  assert.match(why(await reserve(personal, busy)), /^max 출근한 동안 맥의 개인 저장소 worker 상한 3\/3/)
  assert.equal(why(await reserve(company, busy)), "띄움")
  // 앞의 띄움이 잡은 예약까지 더하면 10개다
  const others = Array.from({ length: 6 }, () => worker(company))
  assert.match(why(await reserve(company, [...busy, ...others])), /^max 맥 전체 worker 상한 10\/10/)
})

test("터미널이 없는 옛 기록은 개인 자리에도 세지 않는다", async () => {
  turnOn()
  const old = {
    workerState: "unsupervised",
    dispatchStatus: "dispatched",
    projection: { stage: { worker: "unsupervised" }, liveness: { verdict: "unverifiable" }, evidence: { lastObservedAt: null }, resource: { state: "absent" } },
  }
  const stale = { ...worker(personal), ...old } as unknown as WorkerRow
  const rows = [worker(personal), worker(personal), stale]
  assert.match(why(await reserve(personal, rows, { terminals: () => "목록을 읽지 못했다" })), /상한 3\/3/)
  assert.equal(why(await reserve(personal, rows, { terminals: () => new Map() })), "띄움")
})

test("원격을 읽지 못한 저장소의 요청은 회사 작업일 수 있어 개인 상한으로 막지 않는다", async () => {
  turnOn()
  const busy = [worker(personal), worker(personal), worker(personal)]
  const unread = join(root, "unread")
  mkdirSync(join(unread, ".git"), { recursive: true })
  assert.equal(why(await reserve(unread, busy)), "띄움")
})

test("호스트를 확신할 수 없는 원격이 있는 개인 저장소도 개인 상한을 지킨다", async () => {
  turnOn()
  personalUrl = "https://192.168.0.10/git/app.git"
  assert.match(why(await reserve(personal, [worker(personal), worker(personal), worker(personal)])), /상한 3\/3/)
})

test("회사 worker 는 개인 자리에 세지 않고, 상한은 설정으로 바꾼다", async () => {
  turnOn()
  const rows = [worker(company), worker(company), worker(company), worker(personal)]
  assert.equal(why(await reserve(personal, rows)), "띄움")
  rmSync(join(root, "machine", "worker-launch"), { recursive: true })
  machine({ personal_max: 1 })
  assert.match(why(await reserve(personal, rows)), /상한 1\/1/)
})

test("상한보다 많이 돌고 있어도 끊지 않고 새로 띄우지만 않는다. 도는 worker 의 자리를 이어 쓰는 띄우기는 막지 않는다", async () => {
  turnOn()
  const rows = Array.from({ length: 5 }, () => worker(personal))
  assert.match(why(await reserve(personal, rows)), /상한 5\/3/)
  assert.equal(why(await reserve(personal, rows, { reuseTerminal: String(rows[0].agentTerminalHandle) })), "띄움")
  assert.equal(why(await reserve(personal, rows, { replaceTerminal: String(rows[0].agentTerminalHandle), terminals: () => new Map() })), "띄움")
})

test("돌던 worker 를 끄고 이어 띄우는 요청은 개인 상한을 보지 않고, 기다리다 다시 시도할 때도 같다", async () => {
  turnOn()
  const rows = Array.from({ length: 4 }, () => worker(personal))
  assert.match(why(await reserve(personal, rows)), /상한 4\/3/)
  assert.equal(why(await reserve(personal, rows, { takesOver: true })), "띄움")
  const asked: unknown[] = []
  const request = { command: "launch" as const, spec: join(personal, "a.md"), args: ["--task", "t1"], cwd: personal }
  const full = async (deps?: { takesOver?: boolean }) => (asked.push(deps?.takesOver), { reason: "맥 전체 worker 상한 10/10", cause: "max" as const })
  const queued = await git(() => admitLaunch(personal, { ...request, takesOver: true }, full))
  assert.ok("id" in queued)
  process.env.ORCH_LAUNCH_WAIT_ID = queued.id
  await git(() => admitLaunch(personal, request, full))
  assert.deepEqual(asked, [true, true])
})

test("이어 띄우기로 개인 상한을 넘은 동안 새 개인 작업은 기다리고, 이어 띄우기도 맥 전체 상한은 넘지 않는다", async () => {
  turnOn()
  machine({}, 5)
  // 셋이 돌던 가운데 하나를 끈 자리를 다른 저장소가 썼다
  const rows = Array.from({ length: 3 }, () => worker(personal))
  assert.equal(why(await reserve(personal, rows, { takesOver: true })), "띄움")
  assert.match(why(await reserve(personal, rows)), /개인 저장소 worker 상한 4\/3/)
  assert.match(why(await reserve(personal, [...rows, worker(company)], { takesOver: true })), /^max 맥 전체 worker 상한 5\/5/)
})

test("Orca 목록을 읽는 사이 출근 모드가 바뀌면 바뀐 모드로 자리와 차례를 정한다", async () => {
  const busy = Array.from({ length: 3 }, () => worker(personal))
  const during = (change: () => void) => ({ workers: async () => (change(), busy) })
  assert.match(why(await reserve(personal, busy, during(turnOn))), /상한 3\/3/)
  assert.equal(
    why(
      await reserve(
        personal,
        busy,
        during(() => changeWorkMode(() => ({ mode: null, result: null }))),
      ),
    ),
    "띄움",
  )
  // 켜지면 기다리던 개인 요청에 양보하지 않는다. 등록은 목록을 읽는 사이에 됐다
  const waits = () => publishWaiting(personal, { id: "p1", registeredAt: now - 60_000, lastTry: { at: now, reason: "상한", cause: "max" } }, now)
  assert.equal(
    why(
      await reserve(
        company,
        busy,
        during(() => (turnOn(), waits())),
      ),
    ),
    "띄움",
  )
})

test("개인 상한에 막혀 기다리는 다른 요청은 돌던 worker 를 이어 띄우는 요청을 막지 않는다", async () => {
  const rows = Array.from({ length: 4 }, () => worker(personal))
  const other = join(root, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  const row = (id: string, extra: Partial<LaunchWait> = {}) =>
    ({
      id,
      registeredAt: now - 1000,
      notifiedAt: null,
      command: "launch",
      spec: join(personal, `${id}.md`),
      args: [],
      cwd: personal,
      lastTry: { at: now, reason: "상한 4/3", cause: "max" },
      ...extra,
    }) as LaunchWait
  git(() => publishLaunchTurn(other, [row("o1")], now))
  await git(() => editLaunchWaits(personal, (all) => void all.push(row("p1"))))
  const request = { command: "launch" as const, spec: join(personal, "a.md"), args: ["--task", "t1"], cwd: personal, takesOver: true as const }
  const admit = () => git(() => admitLaunch(personal, request, (deps) => reserveWorker({ ...deps, now: () => (now += 2000), workers: async () => rows })))
  const ids = [row("p1"), row("a", { registeredAt: now, takesOver: true })]
  assert.equal(git(() => nextLaunchWait(ids, now))?.id, "p1", "켜기 전에는 등록 순서다")
  turnOn()
  assert.equal(git(() => nextLaunchWait(ids, now))?.id, "a")
  assert.ok(!("id" in (await admit())))
})

test("켜지 않았으면 등록부에 요청의 실제 저장소를 따로 적지 않는다", () => {
  const worktree = join(root, "linked")
  linkedWorktree(personal, worktree)
  const row = { id: "p1", registeredAt: now, notifiedAt: null, command: "launch", spec: join(personal, "p1.md"), args: [], cwd: personal } as unknown as LaunchWait
  git(() => publishLaunchTurn(worktree, [row], now))
  const dir = join(root, "machine", "worker-launch", "waiting")
  const [name] = readdirSync(dir)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, name), "utf8"))), ["repo", "registeredAt", "seenAt", "id"])
})

test("아직 Orca 목록에 없는 시작 예약도 저장소대로 센다", async () => {
  turnOn()
  machine({ personal_max: 1 })
  assert.equal(why(await reserve(company, [])), "띄움")
  assert.equal(why(await reserve(personal, [])), "띄움", "회사 예약은 개인 자리에 세지 않는다")
  assert.match(why(await reserve(personal, [])), /상한 1\/1/)
  assert.equal(why(await reserve(company, [])), "띄움")
})

test("앞에서 기다리는 개인 작업은 회사 요청을 막지 않고, 회사 요청은 뒤의 개인 요청보다 먼저다", async () => {
  turnOn()
  const waiting = (repo: string, id: string) =>
    git(() => publishWaiting(repo, { id, registeredAt: now - 60_000, lastTry: { at: now, reason: "출근한 동안 맥의 개인 저장소 worker 상한 3/3", cause: "max" } }, now))
  waiting(personal, "p1")
  assert.equal(why(await reserve(company, [])), "띄움")
  const other = join(root, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  assert.match(why(await reserve(other, [])), /^turn .* p1\(/, "개인 저장소끼리는 지금처럼 등록 순서다")
  git(() => publishWaiting(personal, null))
  waiting(company, "c1")
  assert.match(why(await reserve(personal, [])), /^turn .* c1\(/)
})

test("켜지 않았거나, 꺼질 시각이 지났거나, 목록이 비었으면 개인 저장소도 맥 전체 상한만 본다", async () => {
  const rows = Array.from({ length: 5 }, () => worker(personal))
  const free = async (label: string) => {
    rmSync(join(root, "machine", "worker-launch"), { recursive: true, force: true })
    assert.equal(why(await reserve(personal, rows)), "띄움", label)
    git(() => publishWaiting(personal, { id: "p1", registeredAt: now - 60_000, lastTry: { at: now, reason: "상한", cause: "max" } }, now))
    assert.match(why(await reserve(company, rows)), /^turn /, `${label}: 차례는 등록 순서다`)
  }
  await free("켜지 않았다")
  changeWorkMode(() => ({ mode: { at: now - HOUR, until: now - 1, repo: personal }, result: null }))
  await free("시각이 지났다")
  turnOn()
  machine({ hosts: [] })
  await free("목록이 비었다")
})

test("ORCH_DIR 로 여러 저장소가 한 대기 목록을 쓸 때도 앞의 개인 요청이 뒤의 회사 요청을 막지 않는다", async () => {
  process.env.ORCH_DIR = join(root, "shared")
  mkdirSync(process.env.ORCH_DIR)
  const row = (id: string, repo: string, registeredAt: number) =>
    ({ id, registeredAt, notifiedAt: null, command: "launch", spec: join(repo, `${id}.md`), args: ["--repo", repo, "--spec", `${id}.md`], cwd: personal }) as LaunchWait
  const rows = [row("p1", personal, now - 3), row("c1", company, now - 2)]
  assert.equal(git(() => nextLaunchWait(rows, now))?.id, "p1", "켜기 전에는 등록 순서다")
  turnOn()
  assert.equal(git(() => nextLaunchWait(rows, now))?.id, "c1")
  // 목록을 가진 저장소가 아니라 요청의 실제 저장소로 차례를 본다
  const other = join(root, "other")
  mkdirSync(join(other, ".git"), { recursive: true })
  git(() => publishLaunchTurn(other, [rows[0]], now))
  assert.equal(why(await reserve(company, [])), "띄움", "기다리는 p1 은 개인 저장소의 요청이다")
  git(() => publishLaunchTurn(other, rows, now))
  assert.equal(why(await reserve(company, [], { turn: { repo: company, registeredAt: rows[1].registeredAt } })), "띄움", "c1 은 자기 요청에 양보하지 않는다")
  assert.match(why(await reserve(personal, [])), new RegExp(`^turn 다른 저장소\\(${company}\\)에서 먼저 등록한 띄우기 요청 c1\\(`))
  await git(() => editLaunchWaits(personal, (all) => void all.push(rows[0])))
  const request = { command: "launch" as const, spec: join(company, "c2.md"), args: ["--repo", company, "--spec", "c2.md"], cwd: personal }
  const admitted = await git(() => admitLaunch(company, request, async () => ({ lease: null })))
  assert.ok(!("id" in admitted), "새 회사 요청은 기다리는 개인 요청 뒤에 서지 않는다")
})

test("시작 예약에 저장소를 적는다", async () => {
  await reserve(personal, [])
  const dir = join(root, "machine", "worker-launch")
  const [name] = readdirSync(dir).filter((file) => file.startsWith("start-"))
  assert.equal(JSON.parse(readFileSync(join(dir, name), "utf8")).repo, personal)
})
