// 메인이 함께 맡은 저장소의 클라우드 작업을 메인의 루프가 시작하고 추적하는 동작을 틱의 순서대로 본다.
// 세션 시작은 가짜 함수, GitHub 는 메모리 모델, 메인 판정과 알림은 가짜 orca 가 답한다. 실제 세션을 시작하지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { CLOUD_ACCOUNT } from "../../../tests/fixtures/cloud-accounts.ts"
import { cloudRow, cloudSpec, cloudWorld, waitRow, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { memoryOf, type ListAnswer } from "../../../tests/fixtures/github-spec.ts"
import type { MemoryMethod } from "../../../tests/fixtures/github-memory-model.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { remoteLines, sshAnswer } from "../../../tests/helpers/ssh-answer.ts"
import { cloudLoop } from "../../lib/cloud/gate.ts"
import { cloudMark } from "../../lib/cloud/prompt.ts"
import { cloudRecords, editCloudRecords, updateCloudRecord, type CloudRecord } from "../../lib/cloud/records.ts"
import { cloudClone, type CloudStart, type StartInput } from "../../lib/cloud/start.ts"
import { ghNetworkObservations, ghTickOffline, withGhTick } from "../../lib/github/gh-tick.ts"
import { boardPath } from "../../lib/board/board-file.ts"
import type { LoopState } from "../../core/loop.schema.ts"
import { changeWorkMode } from "../../lib/machine/work-mode.ts"
import { registerRun } from "../../lib/coordinator/loop.ts"
import { editLaunchWaits, launchWaits } from "../../lib/launch/launch-queue.ts"
import { ownMark } from "../../lib/spec/common-document.ts"
import type { RunResult } from "../../lib/proc.ts"
import { main as statusCommand } from "../../status/orch-status.ts"
import { main as cloudCommand } from "../../worker/cloud.ts"
import { trackCoveredClouds } from "./cloud-covered.ts"
import { context, initialState, stepContext, type StepContext } from "./context.ts"
import { dropStaleErrors } from "./errors.ts"
import { checkLaunchQueue } from "./launch-queue.ts"
import { readOpenPrs } from "./prs.ts"

const MINUTE = 60_000
const URL = "https://claude.ai/code/session_fake01"
const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: code ? "거절" : "", timedOut: false })

let world: CloudWorld
let hub: string
let started: StartInput[]
let sent: { to: string; kind: string; pr: unknown; body: string }[]
let lists: ListAnswer[]
let fetches: string[]
let orca: string[][]
let previous: Record<string, string | null>
// 메인이 있는 저장소와 그 Run
let mains: Map<string, string>
// 저장소의 origin 주소. 없으면 github.com 이다
let origins: Map<string, string>

const loopAlive = (repo: string, run: string) => {
  const now = new Date().toISOString()
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  writeFileSync(join(repo, ".orch/state/loop.json"), JSON.stringify({ pid: process.pid, run, repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: now, ticks: 1, errors: {}, runs: [run] }))
}

// 루프 프로세스만 죽는다. 터미널과 Run 등록은 남는다
const loopDead = (repo: string) => {
  const file = join(repo, ".orch/state/loop.json")
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pid: 2 ** 30 }))
}

const addMain = (repo: string, run: string) => {
  mains.set(repo, run)
  loopAlive(repo, run)
  world.run(() => registerRun(repo, run, null))
}

const cover = (repo: string, ...covered: string[]) => world.config({ cloud: { enabled: true }, pipeline: { main_repos: covered } }, repo)

const addCovered = (name: string) => {
  const repo = world.addRepo(name)
  world.config({ cloud: { enabled: true }, queue: { required: ["test"] } }, repo)
  writeFileSync(join(repo, "spec-common.md"), `${ownMark()}\n\n# 공통\n\n- 작업 규칙을 지킨다.\n`)
  return repo
}

beforeEach(() => {
  world = cloudWorld()
  process.env.ORCH_CAPACITY_FORCE = "memory"
  started = []
  sent = []
  lists = []
  fetches = []
  orca = []
  previous = {}
  mains = new Map()
  origins = new Map()
  hub = world.addRepo("hub")
  world.config({ cloud: { enabled: true }, queue: { required: ["test"] } })
  writeFileSync(join(world.repo, "spec-common.md"), `${ownMark()}\n\n# 공통\n\n- 작업 규칙을 지킨다.\n`)
  cover(hub, world.repo)
  addMain(hub, "run_hub")
  const clone = cloudClone("octo/app")
  mkdirSync(join(clone, ".git"), { recursive: true })
  world.extra = (argv, opts) => {
    if (argv.includes("ls-files")) return answer("src/a/x.ts\0src/b/y.ts\0")
    if (argv[0] === "git" && (argv.includes(clone) || opts.cwd === clone)) return answer()
    if (argv.includes("fetch")) {
      fetches.push(`${opts.cwd} ${argv.join(" ")}`)
      return answer()
    }
    if (argv.includes("worktree") && argv.includes("list")) return answer(`worktree /w/main\nHEAD ${"9".repeat(40)}\ndetached\n\n`)
    if (argv.includes("log")) return answer()
    if (argv.includes("get-url")) return answer(`${origins.get(argv[argv.indexOf("-C") + 1]) ?? origins.get(String(opts.cwd)) ?? "git@github.com:octo/app.git"}\n`)
    if (basename(argv[0]) !== "orca") return null
    const reply = (result: unknown) => answer(JSON.stringify({ ok: true, result }))
    const command = argv.slice(1, 3).join(" ")
    if (command === "account list" || argv[1] === "account") return null
    orca.push(argv)
    if (command === "repo list") return reply({ repos: [hub, world.repo, ...mains.keys()].map((path) => ({ path, kind: "git" })) })
    if (command === "orchestration run-list") return reply({ runs: [...mains.values()].map((id) => ({ id, coordinator_handle: `term_${id}` })) })
    if (command === "terminal list") return reply({ terminals: [...mains.values()].map((id) => ({ handle: `term_${id}`, agentIdentity: "claude", connected: true })) })
    if (command !== "orchestration send") return null
    const payload = JSON.parse(argv[argv.indexOf("--payload") + 1])
    sent.push({ to: argv.join(" "), kind: payload.kind, pr: payload.pr ?? null, body: argv[argv.indexOf("--body") + 1] })
    return reply({ message: { id: `m${sent.length}` } })
  }
})
afterEach(() => world.close())

const wait = (name: string, repo = world.repo, lines?: string[]) =>
  editLaunchWaits(
    repo,
    (all) =>
      void all.push(
        waitRow(name, repo, {
          spec: cloudSpec(repo, name, lines ? { lines } : {}),
          args: ["--spec", `${name}.md`, "--name", name],
          cloud: { key: null, issue: null },
          cloudFirst: true,
          ...(lines ? { cloudOnly: true } : {}),
        }),
      ),
  )

const seed = (repo: string, id: string, edit: Partial<CloudRecord> = {}) =>
  editCloudRecords(
    repo,
    (rows) => void rows.push(cloudRow(id, repo, { state: "running", startedAt: Date.now() - MINUTE, launchedAt: Date.now() - MINUTE, url: URL, notified: { start: true }, ...edit })),
  )

const states = (repo: string) => cloudRecords(repo).map((row) => `${row.id} ${row.state}`)

const breakRecords = (repo: string) => {
  mkdirSync(join(repo, ".orch/state"), { recursive: true })
  writeFileSync(join(repo, ".orch/state/cloud-sessions.json"), "{")
}

const waiting = (repo: string) => launchWaits(repo).map((row) => row.id)
const check = (conclusion: string) => ({ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion, workflowName: "ci", startedAt: "2026-12-24T00:00:00Z" })

const pr = (number: number, id: string, conclusion: string) => ({
  number,
  author: { login: "octo" },
  url: `https://github.com/octo/app/pull/${number}`,
  title: `PR ${number}`,
  headRefName: `feat/${id}`,
  headRefOid: "a".repeat(40),
  isDraft: false,
  baseRefName: "main",
  statusCheckRollup: [check(conclusion)],
  body: `본문\n\n${cloudMark(id)}`,
  createdAt: new Date().toISOString(),
  updatedAt: "",
  state: "OPEN",
})

const open = (repo: string, ...rows: ReturnType<typeof pr>[]) => void lists.push({ query: {}, cwd: repo, rows: rows as never })

const ctxOf = (repo: string, run: string): StepContext => ({ ...stepContext(context(repo, run, undefined), 1, "fast"), previous, loaded: {} as LoopState })

const launch = (repo = hub, run = "run_hub", start: (input: StartInput) => CloudStart = () => ({ kind: "started", url: URL })) =>
  world.run(() => checkLaunchQueue(ctxOf(repo, run), initialState(), { now: () => world.now, start: async (input) => (started.push(input), start(input)) }))

const github = () => (world.github = memoryOf({ state: { user: "octo", requiredChecks: { main: ["test"] } }, lists }))

const track = async (repo = hub, run = "run_hub") => {
  github()
  const { errors } = await world.run(() => trackCoveredClouds(ctxOf(repo, run), initialState()))
  previous = { ...previous, ...errors }
  return errors ?? {}
}

test("담당 저장소의 작업을 메인의 루프가 그 저장소에서 시작하고 기록도 거기 남긴다", async () => {
  await wait("a")
  await launch()
  assert.deepEqual([started.map((input) => [input.id, input.repo]), states(world.repo), waiting(world.repo)], [[["a", world.repo]], ["a running"], []])
  assert.deepEqual(cloudRecords(hub), [])
})

test("메인 루프가 ORCH_DIR 과 GH_REPO 를 써도 담당 저장소는 기본 자리에서 돌고 값을 되돌린다", async () => {
  const other = join(world.root, "elsewhere")
  mkdirSync(other)
  writeFileSync(join(other, "config.json"), JSON.stringify({ pipeline: { main_repos: [world.repo] } }))
  await wait("a")
  process.env.GH_REPO = "octo/hub"
  await launch()
  assert.deepEqual([states(world.repo), process.env.GH_REPO], [["a running"], "octo/hub"])
  // 묶음 알림은 메인 루프가 읽는 ORCH_DIR 에 쌓이고, 기록은 담당 저장소의 기본 자리에 남는다
  process.env.ORCH_DIR = other
  open(world.repo, pr(3, "a", "SUCCESS"))
  await track()
  const digests = readdirSync(other, { recursive: true, encoding: "utf8" }).filter((file) => file.includes("notice-digest") && file.endsWith("run_hub.json"))
  assert.equal(digests.length, 1)
  assert.match(readFileSync(join(other, digests[0]), "utf8"), /CLOUD-STARTED.*저장소 repo/)
  assert.deepEqual([process.env.ORCH_DIR, process.env.GH_REPO], [other, "octo/hub"])
})

test("클라우드를 끈 담당 저장소의 작업은 시작하지 않는다", async () => {
  world.config({})
  await wait("a", world.repo, ["cloud: only"])
  await launch()
  assert.deepEqual([started.length, states(world.repo), sent.map((one) => one.kind)], [0, [], ["LAUNCH-WAIT-FAILED"]])
  assert.match(sent[0].body, /^a .*\(저장소 repo\)\n거부: .*cloud\.enabled 가 꺼져 있다/)
})

test("자기 메인이 있는 저장소의 대기 항목과 세션은 건드리지 않는다", async () => {
  addMain(world.repo, "run_own")
  await wait("a")
  seed(world.repo, "b")
  open(world.repo, pr(3, "b", "SUCCESS"))
  await launch()
  await track()
  assert.deepEqual([started.length, states(world.repo), waiting(world.repo), sent, world.github.calls.length], [0, ["b running"], ["a"], [], 0])
})

const addSecond = () => {
  const second = world.addRepo("second")
  cover(second, world.repo)
  addMain(second, "run_second")
  return second
}

test("루프가 모두 살아 있는 두 메인이 함께 맡은 저장소의 작업은 하나만 시작하고, 다른 메인은 클라우드 표시를 지우지 않는다", async () => {
  const second = addSecond()
  await wait("a")
  await launch(second, "run_second")
  assert.deepEqual([started.length, waiting(world.repo), launchWaits(world.repo)[0].cloudFirst], [0, ["a"], true])
  await Promise.all([launch(second, "run_second"), launch()])
  await launch()
  assert.deepEqual([started.length, states(world.repo)], [1, ["a running"]])
  open(world.repo, pr(3, "a", "SUCCESS"))
  await track(second, "run_second")
  assert.deepEqual([states(world.repo), world.github.calls.length], [["a running"], 0])
  previous = {}
  await track()
  assert.deepEqual(states(world.repo), ["a pr-open"])
})

test("고른 메인의 루프만 죽으면 터미널과 Run 등록이 남아 있어도 살아 있는 다른 메인의 루프가 시작과 추적을 이어받는다", async () => {
  const second = addSecond()
  await wait("a")
  await launch()
  loopDead(hub)
  await wait("b")
  await launch(second, "run_second")
  assert.deepEqual(
    [started.map((input) => input.id), states(world.repo)],
    [
      ["a", "b"],
      ["a running", "b running"],
    ],
  )
  open(world.repo, pr(3, "a", "SUCCESS"))
  await track(second, "run_second")
  assert.deepEqual(states(world.repo), ["a pr-open", "b running"])
  assert.ok(sent.some((one) => one.kind === "CLOUD-PR-CI" && one.to.includes("run_second")))
  // 다시 살아난 루프가 맡으면 다른 루프는 손을 뗀다. 이미 시작한 작업은 다시 시작하지 않는다
  loopAlive(hub, "run_hub")
  await wait("c")
  await launch(second, "run_second")
  assert.deepEqual([started.length, waiting(world.repo)], [2, ["c"]])
  await launch()
  assert.deepEqual([started.length, waiting(world.repo)], [3, []])
})

test("PR 과 첫 CI 결과를 그 저장소의 목록에서 찾고, 번호가 같은 PR 이 있어도 섞지 않는다", async () => {
  const other = addCovered("other")
  cover(hub, world.repo, other)
  seed(world.repo, "a")
  seed(other, "b")
  open(hub, pr(3, "a", "FAILURE"))
  open(world.repo, pr(3, "a", "SUCCESS"))
  open(other, pr(3, "b", "FAILURE"))
  await track()
  await track()
  assert.deepEqual([states(world.repo), states(other)], [["a pr-open"], ["b pr-open"]])
  assert.deepEqual(
    sent.map(({ kind, pr: number }) => [kind, number]),
    [
      ["CLOUD-PR-CI", null],
      ["CLOUD-PR-CI", null],
    ],
  )
  assert.match(sent[0].body, /^a a 작업 \(저장소 repo\)\n[\s\S]*PR #3 CI 통과/)
  assert.match(sent[1].body, /^b b 작업 \(저장소 other\)\n[\s\S]*PR #3 CI 실패/)
  assert.ok(sent.every((one) => one.to.includes("run_hub")))
  // worker send 는 --repo 를 받지 않는다. 다른 명령의 안내와 나눠 적는다
  for (const one of sent) assert.match(one.body, /명령에는 --repo \S+ 를 붙인다\. orch worker send 에는 붙이지 않고 메인 저장소에서 부른다/)
  assert.ok(!fetches.some((line) => line.includes(hub)))
})

test("한 저장소의 기록이 깨지거나 PR 을 읽지 못해도 다른 저장소의 시작과 추적은 이어진다", async () => {
  const broken = addCovered("broken")
  const unread = addCovered("unread")
  cover(hub, broken, unread, world.repo)
  breakRecords(broken)
  await wait("z", broken)
  await wait("b")
  const { errors } = await launch()
  assert.match(String(errors?.launchQueue), /기록을 읽지 못했다/)
  assert.deepEqual(states(world.repo), ["b running"])
  seed(world.repo, "a")
  seed(unread, "c")
  lists.push({ query: {}, cwd: unread, failure: { kind: "exit", code: 1, stderr: "HTTP 502" } })
  open(world.repo, pr(3, "a", "SUCCESS"))
  const tracked = await track()
  assert.ok(states(world.repo).includes("a pr-open"))
  assert.match(String(tracked["cloud:broken@run_hub"]), /기록을 읽지 못했다/)
  assert.match(String(tracked["cloud:unread@run_hub"]), /열린 PR 을 읽지 못했다/)
  assert.equal(tracked["cloud:repo@run_hub"], undefined)
  // 담당에서 빼면 지난 오류를 지운다
  cover(hub, world.repo, unread)
  assert.equal((await track())["cloud:broken@run_hub"], null)
})

test("클라우드 일이 없는 담당 저장소에서는 GitHub, git, Orca 를 부르지 않는다", async () => {
  await editLaunchWaits(world.repo, (rows) => void rows.push(waitRow("plain", world.repo)))
  seed(world.repo, "done", { state: "ended", endedAt: Date.now(), prOnBoard: true })
  github()
  await world.run(() => trackCoveredClouds(ctxOf(hub, "run_hub"), initialState()))
  assert.deepEqual([orca, world.github.calls, fetches, sent], [[], [], [], []])
})

test("cloud.enabled 를 꺼도 담당 저장소에서 시작한 세션은 끝까지 추적한다", async () => {
  world.config({ queue: { required: ["test"] } })
  seed(world.repo, "a")
  open(world.repo, pr(3, "a", "SUCCESS"))
  await track()
  assert.deepEqual([states(world.repo), sent.map((one) => one.kind)], [["a pr-open"], ["CLOUD-PR-CI"]])
})

test("맡은 메인의 루프가 살아 있으면 담당 저장소도 클라우드로 시작할 수 있고, 아니면 이유를 낸다", () => {
  const verdict = () => world.run(() => cloudLoop(world.repo))
  loopDead(hub)
  const refused = verdict()
  assert.match(refused.ok ? "" : refused.reason, /맡은 메인의 상주 루프도 돌지 않는다\(hub: /)
  loopAlive(hub, "run_hub")
  assert.deepEqual(verdict(), { ok: true })
  world.config({ pipeline: {} }, hub)
  const alone = verdict()
  assert.match(alone.ok ? "" : alone.reason, /^이 저장소의 상주 루프가 돌지 않는다\([^)]*\)$/)
})

test("cloud-list 는 담당 저장소와 담당에서 뺀 저장소의 세션을 저장소 이름과 함께 내고, 읽지 못한 저장소가 있어도 나머지를 보인다", async () => {
  const dropped = addCovered("dropped")
  const broken = addCovered("broken")
  cover(hub, broken, world.repo)
  mains.set(dropped, "run_gone")
  seed(hub, "h")
  seed(world.repo, "a")
  seed(dropped, "d", { state: "pr-open", pr: 7 })
  seed(dropped, "e", { state: "ended", endedAt: Date.now() })
  breakRecords(broken)
  const list = (...args: string[]) => inProcess(() => world.run(() => cloudCommand(["list", "--repo", hub, ...args])))
  const text = await list()
  assert.equal(text.code, 1)
  assert.match(text.stderr, /SKIP-CLOUD .*broken 클라우드 작업 기록을 읽지 못했다/)
  const lines = text.stdout.trim().split("\n")
  assert.deepEqual(
    lines.map((line) => [line.split(" ")[1], /\[저장소 .*\]$/.exec(line)?.[0] ?? ""]),
    [
      ["h", ""],
      ["a", "[저장소 repo]"],
      ["d", "[저장소 dropped, 맡은 상주 루프 없음]"],
    ],
  )
  const rows = JSON.parse((await list("--json")).stdout) as { id: string; repo: string }[]
  assert.deepEqual(
    rows.map((row) => [row.id, row.repo]),
    [
      ["h", hub],
      ["a", world.repo],
      ["d", dropped],
    ],
  )
})

test("맡을 루프가 하나도 없으면 cloud-list 가 그 사실을 보인다", async () => {
  seed(world.repo, "a")
  seed(world.repo, "e", { state: "ended", endedAt: Date.now() })
  const list = (repo: string) => inProcess(() => world.run(() => cloudCommand(["list", "--repo", repo])))
  const tags = (text: string) =>
    text
      .trim()
      .split("\n")
      .map((line) => /\[저장소 .*\]$/.exec(line)?.[0])
  assert.deepEqual(tags((await list(hub)).stdout), ["[저장소 repo]", "[저장소 repo]"])
  assert.equal((await list(world.repo)).stderr, "")
  loopDead(hub)
  assert.deepEqual(tags((await list(hub)).stdout), ["[저장소 repo, 맡은 상주 루프 없음]", "[저장소 repo]"])
  assert.match((await list(world.repo)).stderr, /추적하는 상주 루프가 없다: .*맡은 메인의 상주 루프도 돌지 않는다\(hub: /)
})

// ---- GitHub 연결 실패 ----

const OFFLINE = { kind: "offline" } as const

// 한 틱 안에서 메인 저장소와 담당 저장소를 차례로 본다
const inTick = (work: (ctx: StepContext) => Promise<void>) => {
  github()
  return world.run(() => withGhTick(() => work(ctxOf(hub, "run_hub"))))
}

test("담당 저장소의 연결 실패는 메인 저장소의 뒤 단계를 막지 않고 네트워크 기록에 남는다", async () => {
  seed(world.repo, "a")
  lists.push({ query: {}, cwd: world.repo, failure: OFFLINE })
  open(hub, pr(9, "x", "SUCCESS"))
  await inTick(async (ctx) => {
    const { errors } = await trackCoveredClouds(ctx, initialState())
    assert.equal(ghTickOffline(), false)
    assert.ok(ghNetworkObservations().some((seen) => seen.failed && seen.host === "github.com"))
    // 연결 실패는 오류 알림 대신 네트워크 알림 하나로 간다
    assert.deepEqual([errors, sent], [{ "cloud:repo@run_hub": null }, []])
    const { prs } = await readOpenPrs(ctx, initialState())
    assert.deepEqual(prs?.ok && prs.mine.map((one) => one.number), [9])
  })
})

test("대기열 단계가 담당 저장소에 하는 GitHub 호출의 연결 실패도 메인 저장소의 틱에 번지지 않는다", async () => {
  await wait("a")
  world.github = memoryOf({ state: { user: "octo" } })
  world.github.failNext("repos.info", OFFLINE)
  await world.run(() =>
    withGhTick(async () => {
      await checkLaunchQueue(ctxOf(hub, "run_hub"), initialState(), { now: () => world.now, start: async (input) => (started.push(input), { kind: "started", url: URL }) })
      assert.equal(ghTickOffline(), false)
      assert.ok(ghNetworkObservations().some((seen) => seen.failed))
    }),
  )
  assert.deepEqual([started.length, waiting(world.repo)], [0, ["a"]])
})

test("메인 쪽 호스트가 실패해도 다른 호스트의 담당 저장소는 추적하고, 같은 호스트의 담당 저장소는 다시 부르지 않는다", async () => {
  const other = addCovered("other")
  cover(hub, world.repo, other)
  origins.set(other, "git@ghe.example.com:octo/app.git")
  seed(world.repo, "a")
  seed(other, "b")
  lists.push({ query: {}, cwd: hub, failure: OFFLINE })
  open(world.repo, pr(3, "a", "SUCCESS"))
  open(other, { ...pr(4, "b", "SUCCESS"), url: "https://ghe.example.com/octo/app/pull/4" })
  await inTick(async (ctx) => {
    const { prs } = await readOpenPrs(ctx, initialState())
    assert.equal(prs?.ok, false)
    await trackCoveredClouds(ctx, initialState())
    assert.equal(ghTickOffline(), true)
  })
  assert.deepEqual([states(other), states(world.repo)], [["b pr-open"], ["a running"]])
  assert.deepEqual(
    sent.map((one) => one.kind),
    ["CLOUD-PR-CI"],
  )
})

test("주 Run 이 바뀌면 담당 저장소마다의 옛 오류 키를 지운다", () => {
  const errors: Record<string, string | null> = { "cloud:repo@run_old": "읽지 못했다", "cloud:repo@run_hub": "읽지 못했다", "stalls@run_old": "읽지 못했다" }
  dropStaleErrors(errors, ["run_hub", "run_old"], "run_hub")
  assert.deepEqual(Object.keys(errors), ["cloud:repo@run_hub", "stalls@run_old"])
})

test("orch status 는 담당 저장소의 끝나지 않은 세션을 저장소 이름과 함께 내고, 읽지 못한 저장소가 있어도 나머지를 보인다", async () => {
  const broken = addCovered("broken")
  cover(hub, broken, world.repo)
  seed(hub, "h")
  seed(world.repo, "a")
  seed(world.repo, "e", { state: "ended", endedAt: Date.now() })
  breakRecords(broken)
  const got = await inProcess(() => world.run(() => statusCommand(["--repo", hub])))
  const lines = got.stdout.split("\n")
  assert.equal(got.code, 1)
  assert.deepEqual(
    lines.filter((line) => line.startsWith("CLOUD ")).map((line) => [line.split(" ")[1], line.includes("[저장소 repo]")]),
    [
      ["h", false],
      ["a", true],
    ],
  )
  assert.ok(lines.some((line) => line.startsWith(`SKIP-CLOUD ${broken} `)))
})

test("담당 저장소의 워크트리 목록을 읽지 못하면 틱마다 같은 이유를 남겨 한 번만 알리고, 읽은 틱에 지운다", async () => {
  seed(world.repo, "a", { state: "pr-open", pr: 3, notified: { start: true, ci: true } })
  open(world.repo, pr(3, "a", "SUCCESS"))
  const answers = world.extra!
  world.extra = (argv, opts) => (argv.includes("worktree") && argv.includes("list") ? { code: 128, stdout: "", stderr: "fatal", timedOut: false } : answers(argv, opts))
  const reason = "워크트리 목록을 읽지 못해 #3 의 충돌과 리뷰를 세션에 보내지 않는다: fatal"
  assert.deepEqual([(await track())["cloud:repo@run_hub"], (await track())["cloud:repo@run_hub"]], [reason, reason])
  world.extra = answers
  assert.equal((await track())["cloud:repo@run_hub"], null)
})

test("git 이 충돌이라고 하면서 충돌한 파일을 알려 주지 않으면 담당 저장소의 충돌이 풀린 것으로 보지 않는다", async () => {
  const conflict = { head: "b".repeat(40), count: 1, at: Date.now() - MINUTE, outcome: "sent", result: "", told: false } as const
  seed(world.repo, "a", { state: "pr-open", pr: 3, notified: { start: true, ci: true }, problems: { conflict } })
  open(world.repo, pr(3, "a", "SUCCESS"))
  const answers = world.extra!
  // 한 폴더를 둘로 나눠 옮긴 PR 에서 git 2.43 이 이렇게 답한다. 종료 코드 1 에 트리 id 만 있고 파일 줄이 없다
  let merges = 0
  world.extra = (argv, opts) => {
    if (argv.includes("rev-parse") && argv.includes("refs/remotes/origin/main")) return answer(`${"0".repeat(40)}\n`)
    if (argv.includes("cat-file")) return answer()
    if (!argv.includes("merge-tree")) return answers(argv, opts)
    merges++
    return { code: 1, stdout: `${"f".repeat(40)}\n`, stderr: "", timedOut: false }
  }
  await track()
  assert.equal(merges, 1)
  assert.deepEqual(cloudRecords(world.repo)[0].problems?.conflict, conflict)
})

// ---- 옛 PR 이 닫혀 끝난 기록 ----

const HOUR = 60 * MINUTE

// 브랜치 이름만으로 붙잡은 남의 PR 이 닫혀 끝난 기록
const gone = (edit: Partial<CloudRecord> = {}): Partial<CloudRecord> => ({
  state: "ended",
  pr: 3,
  prBy: "branch",
  prAt: Date.now() - HOUR,
  endedAt: Date.now() - 20 * MINUTE,
  note: "PR 이 닫혔거나 머지됐다",
  prOnBoard: true,
  notified: { start: true, ci: true },
  ...edit,
})

const linked = (repo = world.repo) => cloudRecords(repo).map((row) => [row.id, row.state, row.pr, row.prBy])
const listCalls = () => world.github.calls.filter((call) => call.method === "pulls.list").length
// 간격만큼 시간이 지난 것으로 만든다
const pass = (id = "a") => updateCloudRecord(world.repo, id, (row) => void (row.openCheckedAt = Date.now() - 11 * MINUTE))

const now = (...rows: ReturnType<typeof pr>[]) => {
  lists = []
  open(world.repo, ...rows)
}

test("작업이 하나뿐인 담당 저장소에서도 남의 PR 이 닫혀 끝난 기록을 자기 PR 로 돌려 다시 추적한다", async () => {
  seed(world.repo, "a")
  now({ ...pr(3, "a", "SUCCESS"), body: "" })
  await track()
  assert.deepEqual(linked(), [["a", "pr-open", 3, "branch"]])
  now()
  await track()
  assert.deepEqual(linked(), [["a", "ended", 3, "branch"]])
  pass()
  now({ ...pr(9, "a", "SUCCESS"), headRefName: "claude/a" })
  await track()
  assert.deepEqual([linked(), listCalls()], [[["a", "pr-open", 9, "mark"]], 1])
  assert.deepEqual(
    sent.map((one) => [one.kind, /PR #(\d+) CI/.exec(one.body)?.[1]]),
    [
      ["CLOUD-PR-CI", "3"],
      ["CLOUD-PR-CI", "9"],
    ],
  )
})

test("끝난 기록 때문에 PR 목록을 틱마다 읽지 않고, 여럿이어도 간격마다 한 번만 읽는다", async () => {
  seed(world.repo, "a", gone())
  seed(world.repo, "b", gone({ pr: 4 }))
  now()
  await track()
  assert.equal(listCalls(), 1)
  orca = []
  await track()
  assert.deepEqual([world.github.calls, orca, fetches], [[], [], []])
  pass()
  await track()
  assert.equal(listCalls(), 1)
  await track()
  assert.equal(listCalls(), 0)
})

test("도는 작업이 있어 목록을 읽는 틱에는 끝난 기록 때문에 더 읽지 않는다", async () => {
  seed(world.repo, "a", gone())
  seed(world.repo, "b")
  now()
  await track()
  assert.equal(listCalls(), 1)
  await track()
  assert.equal(listCalls(), 1)
})

test("끝난 지 오래됐거나, 자기 PR 로 확인됐거나, 메인이 끝낸 기록 때문에는 아무것도 부르지 않는다", async () => {
  seed(world.repo, "old", gone({ endedAt: Date.now() - 73 * HOUR }))
  seed(world.repo, "sure", gone({ prBy: "mark" }))
  seed(world.repo, "main", gone({ note: "메인이 끝냈다" }))
  now()
  await track()
  assert.deepEqual([orca, world.github.calls, fetches], [[], [], []])
})

test("담당 저장소의 작성자 조회가 고장 나 시각만 바뀌면 같은 이유로 보고 되풀이해 알리지 않는다", async () => {
  seed(world.repo, "a")
  open(world.repo, pr(3, "a", "SUCCESS"))
  const reasons = new Set<unknown>()
  for (const minute of [1, 2]) {
    const failure = { kind: "exit" as const, code: 1, stderr: `HTTP 502 2026-12-24T15:0${minute}:00.000Z\n` }
    world.github = memoryOf({ state: { user: "octo", requiredChecks: { main: ["test"] } }, lists, failures: { "repos.currentUser": Array.from({ length: 9 }, () => failure) } })
    const { errors } = await world.run(() => trackCoveredClouds(ctxOf(hub, "run_hub"), initialState()))
    previous = { ...previous, ...errors }
    reasons.add(previous["cloud:repo@run_hub"])
  }
  assert.equal(reasons.size, 1, JSON.stringify([...reasons]))
  assert.match(String([...reasons][0]), /내 PR 의 작성자를 정하지 못했다/)
})

const LIMIT_KEY = "cloud:repo-limited@run_hub"

// methods 의 조회가 모두 40분 뒤에 풀리는 한도로 실패하는 틱
const limitedTick = async (...methods: MemoryMethod[]) => {
  const failure = { kind: "exit" as const, code: 1, stderr: `RATE-LIMITED ${new Date(Date.now() + 40 * MINUTE).toISOString()} core: API rate limit already exceeded.\n` }
  world.github = memoryOf({
    state: { user: "octo", requiredChecks: { main: ["test"] } },
    lists,
    failures: Object.fromEntries(methods.map((method) => [method, Array.from({ length: 9 }, () => failure)])),
  })
  const { errors } = await world.run(() => trackCoveredClouds(ctxOf(hub, "run_hub"), initialState()))
  previous = { ...previous, ...errors }
}

for (const [name, method] of [
  ["열린 PR", "pulls.list"],
  ["작성자", "repos.currentUser"],
  ["필수 체크 규칙", "repos.requiredChecks"],
] as const)
  test(`담당 저장소의 ${name} 조회가 한도 때문에만 실패하면 알리지 않고, 처음 정한 기한이 지나면 알린다`, async () => {
    // 필수 체크를 설정에 적지 않아야 GitHub 에서 읽는다
    world.config({ cloud: { enabled: true } })
    seed(world.repo, "a", { state: "pr-open", pr: 3, prBy: "mark" })
    open(world.repo, pr(3, "a", "SUCCESS"))
    await limitedTick(method)
    const deadline = previous[LIMIT_KEY]
    assert.equal(typeof deadline, "string", JSON.stringify(previous))
    for (const _ of [1, 2]) await limitedTick(method)
    assert.deepEqual([previous["cloud:repo@run_hub"] ?? null, previous[LIMIT_KEY], sent], [null, deadline, []])
    previous[LIMIT_KEY] = new Date(Date.now() - MINUTE).toISOString()
    await limitedTick(method)
    assert.match(String(previous["cloud:repo@run_hub"]), /조회 한도가 재설정 시각을 넘겨서도 풀리지 않는다/)
  })

test("담당 저장소의 한도가 풀리거나 그 저장소를 담당에서 빼면 한도의 기한을 지운다", async () => {
  seed(world.repo, "a", { state: "pr-open", pr: 3, prBy: "mark" })
  open(world.repo, pr(3, "a", "SUCCESS"))
  await limitedTick("pulls.list")
  await track()
  assert.equal(previous[LIMIT_KEY], null)
  await limitedTick("pulls.list")
  assert.equal(typeof previous[LIMIT_KEY], "string")
  cover(hub)
  await track()
  assert.equal(previous[LIMIT_KEY], null)
})

test("끝난 기록만 남아 목록을 읽지 못하면 같은 이유를 유지하고 다음 틱에 다시 읽는다", async () => {
  seed(world.repo, "a", gone())
  lists.push({ query: {}, cwd: world.repo, failure: { kind: "exit", code: 1, stderr: "HTTP 502" } })
  const failed = () => /열린 PR 을 읽지 못했다/.test(String(previous["cloud:repo@run_hub"]))
  await track()
  assert.equal(failed(), true)
  await track()
  assert.equal(failed(), true)
  now({ ...pr(9, "a", "SUCCESS"), headRefName: "claude/a" })
  await track()
  assert.deepEqual([linked(), previous["cloud:repo@run_hub"]], [[["a", "pr-open", 9, "mark"]], null])
})

const writeBoard = (text: string) => world.run(() => writeFileSync(boardPath(world.repo), text))
const BOARD = JSON.stringify({ items: [{ id: "one", title: "일", status: "doing", pr: 3 }] })

test("보드를 읽지 못한 동안에는 끝난 기록 때문에 아무것도 부르지 않고, 보드가 돌아온 틱에 바로 자기 PR 로 바꾼다", async () => {
  seed(world.repo, "a", gone({ item: "one" }))
  writeBoard("{")
  now({ ...pr(9, "a", "SUCCESS"), headRefName: "claude/a" })
  for (let tick = 0; tick < 2; tick++) {
    await track()
    assert.deepEqual([linked(), orca, world.github.calls, fetches], [[["a", "ended", 3, "branch"]], [], [], []])
  }
  writeBoard(BOARD)
  await track()
  assert.deepEqual([linked(), listCalls()], [[["a", "pr-open", 9, "mark"]], 1])
})

test("다른 기록 때문에 목록을 읽은 틱에도 보드를 읽지 못한 기록에는 시각을 적지 않는다", async () => {
  seed(world.repo, "a", gone({ item: "one" }))
  // 항목이 없는 작업은 보드를 보지 않는다
  seed(world.repo, "b", gone({ pr: 4 }))
  writeBoard("{")
  now({ ...pr(9, "a", "SUCCESS"), headRefName: "claude/a" })
  await track()
  assert.deepEqual([cloudRecords(world.repo).map((row) => row.openCheckedAt !== undefined), listCalls()], [[false, true], 1])
  await track()
  assert.equal(listCalls(), 0)
  writeBoard(BOARD)
  await track()
  assert.deepEqual([linked()[0], listCalls()], [["a", "pr-open", 9, "mark"], 1])
})

test("담당 저장소에서 Codex를 꺼도 종료한 결정 요청을 한 번 인계하고 같은 브랜치의 다른 PR은 잇지 않는다", async () => {
  world.config({ queue: { required: ["test"] } })
  seed(world.repo, "a", { url: null, provider: "codex", base: "main", codex: { slug: "octo/app", start: "a".repeat(40), turnAt: 1, finishedAt: 2, result: "decision" } })
  open(world.repo, pr(3, "a", "SUCCESS"))
  await track()
  await track()
  assert.deepEqual(
    sent.map((s) => s.kind),
    ["CLOUD-HANDOFF"],
  )
  const [row] = cloudRecords(world.repo)
  assert.equal(row.pr, null)
  assert.equal(row.codex.handoff, "결정 필요")
})

test("담당 저장소의 Codex 시작 실패도 묶음 알림을 기다리지 않고 한 번만 알린다", async () => {
  seed(world.repo, "a", {
    provider: "codex",
    base: "main",
    codex: { slug: "octo/app", start: "a".repeat(40) },
    state: "ended",
    failure: "Codex CLI가 실행 설정을 거절했다",
  })
  await track()
  await track()
  assert.deepEqual(
    sent.map((s) => s.kind),
    ["CLOUD-START-FAILED"],
  )
  assert.match(sent[0].body, /Codex CLI가 실행 설정을 거절했다/)
})

test("출근 모드를 켜기 전에 맥을 기다리던 담당 저장소의 항목도 메인의 루프가 클라우드의 차례로 옮긴다", async () => {
  world.machine({ cloud: { account: CLOUD_ACCOUNT }, work: { hosts: ["git.example.com"] } })
  const answers = world.extra!
  world.extra = (argv, opts) => sshAnswer(argv) ?? (argv.includes("remote") && !argv.includes("get-url") ? answer(remoteLines({ origin: "https://github.com/octo/app.git" })) : answers(argv, opts))
  // 다시 시도할 시각을 기다리게 해, 표시한 뒤 실제 띄우기 명령을 부르지 않는다
  const retry = { count: 1, at: Date.now() + 60 * MINUTE, reason: "잠깐의 문제" }
  await editLaunchWaits(world.repo, (all) => void all.push(waitRow("a", world.repo, { spec: cloudSpec(world.repo, "a", { lines: [] }), retry })))
  const marked = () => launchWaits(world.repo).map((row) => [row.id, row.cloudPending ?? false, row.workAt ?? null])
  await launch()
  assert.deepEqual(marked(), [["a", false, null]])
  const at = Date.now() - MINUTE
  changeWorkMode(() => ({ mode: { at, until: at + 60 * MINUTE, repo: hub }, result: null }))
  await launch()
  assert.deepEqual(marked(), [["a", true, at]])
})
