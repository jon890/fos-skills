// 상주 루프의 정리 단계(sweepRuns)가 Run 마다 무엇을 정리에 맡기고, 그 결과를 어느 Run 에 몇 번 알리는지 본다.
// 정리 명령, orca, git, GitHub 는 가짜가 답한다. 잠자기 판정과 만료 알림의 글은 loop-cleanup-sleep.spec.ts 가 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import type { TestContext } from "node:test"
import { memoryOf } from "../../../tests/fixtures/github-spec.ts"
import { cloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { runKey } from "../../lib/coordinator/loop.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { withRunAsync, type RunResult } from "../../lib/proc.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { SWEEP_TIMEOUT_MS } from "./shared.ts"
import { sweepReasons, sweepRuns } from "./cleanup.ts"
import { context, initialState, stepContext, type StepContext, type StepState } from "./context.ts"

const DAY = 86_400_000
const LIMITED = "gh: API rate limit exceeded for user ID 1"
const answer = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", timedOut: false })
const reply = (result: unknown) => answer(JSON.stringify({ ok: true, result }))

// 정리 명령 한 번의 답. failures 와 stage 는 정리가 공유 폴더에 적는 파일이고, slept 는 도는 동안 잠든 시간(ms)이다
type Sweep = Partial<RunResult> & { failures?: string[]; stage?: string; slept?: number; throws?: string }

function setup(t: TestContext) {
  const world = cloudWorld()
  const now = Date.now
  let ahead = 0
  // 벽시계만 앞으로 옮긴다. 단조 시계는 그대로라 그동안 잠든 것처럼 보인다
  Date.now = () => now() + ahead
  t.after(() => {
    Date.now = now
    world.close()
  })
  const c = {
    repo: world.repo,
    runs: [{ run: "run_a", specsDir: null }] as StepContext["runs"],
    // worker 목록을 읽지 못하는 Run
    unread: [] as string[],
    // Run 마다 차례로 쓰는 정리의 답. 다 쓰면 아무 일 없이 끝난다
    sweeps: {} as Record<string, Sweep[]>,
    noticeFails: false,
    noticeDelay: 0,
    awake: () => null as number | null,
    previous: {} as Record<string, string | null>,
    prs: { ok: false, error: "읽지 않음" } as StepState["prs"],
    github: {} as Record<string, unknown>,
    // 정리에 넘긴 인자와 worker 목록, 공유 폴더
    swept: [] as { group?: boolean; args: string[]; known: unknown; cache: string }[],
    sent: [] as { run: string; kind: string; body: string }[],
    tick: async (edit: Partial<StepContext> = {}, waiting: StepState["waiting"] = new Map()) => {
      c.swept = []
      world.github = memoryOf({ state: { prs: c.github as never } })
      const { errors } = await world.run(() =>
        withRunAsync(
          async (argv, opts) => {
            const cache = opts!.env!.ORCH_SWEEP_CACHE!
            const args = argv.slice(argv.indexOf("--repo"))
            c.swept.push({ group: opts?.group, args, known: JSON.parse(readFileSync(join(cache, "known-workers.json"), "utf8")), cache })
            const { failures, stage, slept = 0, throws, ...done } = c.sweeps[args.includes("--run") ? args[args.indexOf("--run") + 1] : ""]?.shift() ?? {}
            if (throws) throw new Error(throws)
            if (failures) writeFileSync(join(cache, "failures.json"), JSON.stringify(failures))
            if (stage) writeFileSync(join(cache, "stage"), stage)
            ahead += slept
            return { ...answer(), ...done }
          },
          () => {
            const ctx = stepContext(context(world.repo, "run_a", undefined), 1)
            return sweepRuns(
              { ...ctx, runs: c.runs, primary: c.runs[0].run, previous: c.previous, lookup: { runs: c.runs, rows: new Map() }, ...edit },
              { ...initialState(), prs: c.prs, waiting },
              c.awake,
            )
          },
        ),
      )
      c.previous = errors ?? {}
      return c.previous
    },
    // 모아 보내려고 쌓아 둔 알림
    queued: (run = "run_a") =>
      ((world.run(() => jsonOf(stateFile(world.repo, "notice-digest", `${runKey(run)}.json`))) as { items?: { kind: string; text: string }[] } | null)?.items ?? []).map(
        (item) => `${item.kind} ${item.text}`,
      ),
    file: (...names: string[]) => world.run(() => stateFile(world.repo, ...names)),
  }
  world.extra = (argv) => {
    if (basename(argv[0]) !== "orca") return null
    const opt = (name: string) => argv[argv.indexOf(name) + 1]
    if (argv[2] === "worker-list") return c.unread.includes(opt("--run")) ? answer("", 1) : reply({ workers: [{ taskId: `t-${opt("--run")}`, dispatchId: "d1", dispatchStatus: "running" }], page: {} })
    if (argv[2] !== "send") return reply({})
    ahead += c.noticeDelay
    if (c.noticeFails) return answer("", 1)
    c.sent.push({ run: opt("--to"), kind: JSON.parse(opt("--payload")).kind, body: opt("--body") })
    return reply({ message: { id: "m" } })
  }
  return c
}

const two = [
  { run: "run_a", specsDir: "/specs/a" },
  { run: "run_b", specsDir: null },
]
const SHARED = ["--remote-branches", "--orphans"]

test("Run 마다 그 Run 의 범위로 정리하고, 저장소가 함께 쓰는 정리는 주 Run 의 차례에서만 한다", async (t) => {
  const c = setup(t)
  c.runs = two
  const known = new Map([
    ["run_a", { ok: true, rows: [{ taskId: "t1" }] }],
    ["run_z", { ok: false, error: "읽지 못했다" }],
  ]) as unknown as StepContext["lookup"]["rows"]
  await c.tick({ lookup: { runs: two, rows: known } })
  const base = ["--repo", c.repo, "--kill-holders"]
  assert.deepEqual(
    c.swept.map((one) => one.args),
    [
      [...base, ...SHARED, "--apply", "--run", "run_a", "--specs-dir", "/specs/a"],
      [...base, "--apply", "--run", "run_b"],
    ],
  )
  assert.deepEqual(c.swept[0].known, { run_a: [{ taskId: "t1" }] })
  assert.equal(existsSync(c.swept[0].cache), false)
  c.runs = [{ run: null, specsDir: null }]
  await c.tick()
  assert.deepEqual(
    c.swept.map((one) => one.args),
    [[...base, ...SHARED, "--apply"]],
  )
})

test("루프가 꺼진 동안 다른 저장소의 루프가 지우고 알리지 못한 것을 주 Run 에 한 번 알리고, 보내지 못하면 다음 틱에 다시 보낸다", async (t) => {
  const c = setup(t)
  c.runs = two
  saveText(c.file("orphan-removed.json"), JSON.stringify({ items: [{ at: "2026-12-01T00:00:00Z", path: null, branch: "a", tip: "abc", reason: "주인이 없다" }] }))
  const removed = () => [...c.sent.filter((one) => one.kind === "ORPHAN-REMOVED").map((one) => [one.run, one.body]), ...["run_a", "run_b"].flatMap((run) => c.queued(run).map((line) => [run, line]))]
  c.noticeFails = true
  await c.tick()
  c.noticeFails = false
  await c.tick()
  await c.tick()
  assert.equal(removed().filter(([, body]) => body.includes("branch a abc")).length, 1, JSON.stringify(removed()))
  assert.match(removed()[0][0], /run_a/)
})

test("worker 목록을 읽지 못한 Run 은 도는 worker 를 알 수 없어 정리하지 않고, 다른 Run 은 정리한다", async (t) => {
  const c = setup(t)
  c.runs = two
  c.unread = ["run_a"]
  const old = new Date(Date.now() - 2 * DAY).toISOString()
  saveText(c.file("orphans.json"), JSON.stringify({ entries: { "branch:feat/x": { verdict: "notify", reasons: ["주인 없음"], first_seen: old } } }))
  const errors = await c.tick()
  assert.deepEqual(
    c.swept.map((one) => one.args.at(-1)),
    ["run_b"],
  )
  assert.equal(typeof errors["cleanup@run_a"], "string")
  assert.equal(errors["cleanup@run_b"], null)
  assert.deepEqual([c.sent, c.queued("run_b")], [[], []], "주인 없는 것은 주 Run 의 차례에만 알린다")
  // 질문 단계가 같은 장애를 이미 알렸거나 빠른 틱이 알리면 정리 실패로 또 알리지 않는다
  for (const [edit, waiting] of [
    [{ kind: "slow" }, new Map()],
    [{}, new Map([["run_a", null]])],
  ] as const) {
    c.previous = {}
    assert.equal((await c.tick(edit, waiting))["cleanup@run_a"], null)
    assert.equal(c.swept.length, 1)
  }
  c.unread = []
  await c.tick()
  await c.tick()
  assert.deepEqual(
    c.sent.map(({ run, kind }) => [run, kind]),
    [["run:run_a", "ORPHAN-KEPT"]],
  )
})

test("마무리 빠짐은 그 줄을 낸 Run 에 PR 마다 한 번 알리고, 보내지 못한 것만 다음 틱에 다시 보낸다", async (t) => {
  const c = setup(t)
  c.runs = two
  const line = (pr: number) => `  FINISH-MISSING #${pr} feat-${pr}: 마무리가 돈 적이 없다`
  const told = () => c.sent.map(({ run, body }) => [run, /queue finish (.*)$/m.exec(body)?.[1]])
  const finish = (pr: number) => `${pr} --repo ${c.repo} --run run_b`
  c.sweeps.run_b = [{ stdout: `정리했다\n${line(7)}\n` }, { stdout: line(7) }, { stdout: `${line(7)}\n${line(8)}` }]
  c.noticeFails = true
  await c.tick()
  c.noticeFails = false
  await c.tick()
  assert.deepEqual(told(), [["run:run_b", finish(7)]])
  await c.tick()
  assert.deepEqual(told(), [
    ["run:run_b", finish(7)],
    ["run:run_b", finish(8)],
  ])
})

test("마무리 빠짐이나 만료 줄이 없는 정리는 알림 기록을 만들지 않고, 기록을 쓰지 못해도 정리 결과를 그대로 낸다", async (t) => {
  const c = setup(t)
  assert.equal((await c.tick())["cleanup@run_a"], null)
  assert.deepEqual(
    ["finish-missing.json", "approval-expired.json"].map((name) => c.file(name).read(existsSync)),
    [false, false],
  )
  for (const name of ["finish-missing.json", "approval-expired.json"]) c.file(name).write((file) => mkdirSync(`${file}.${process.pid}.tmp`, { recursive: true }))
  c.sweeps.run_a = [{ stdout: "FINISH-MISSING #7 feat-7: 없다\nAPPROVAL-EXPIRED card-1 run_a 배포" }]
  assert.equal((await c.tick())["cleanup@run_a"], null)
  assert.equal(c.sent.length, 1)
})

test("만료된 승인 카드는 카드의 Run 에 한 번만 알리고, 알린 지 7일이 지났거나 시각을 모르는 기록만 지운다", async (t) => {
  const c = setup(t)
  const at = (days: number) => new Date(Date.now() - days * DAY).toISOString()
  const kept = at(6.9)
  saveText(c.file("approval-expired.json"), JSON.stringify({ "card-1": kept, "card-old": at(7.1), "card-bad": 0, "card-word": "모름" }))
  await c.tick()
  assert.deepEqual(jsonOf(c.file("approval-expired.json")), { "card-1": kept })
  const lines = "APPROVAL-EXPIRED card-1 run_a 배포\n  APPROVAL-EXPIRED card-2 run_b 지식"
  c.sweeps.run_a = [{ stdout: lines }, { stdout: lines }]
  await c.tick()
  await c.tick()
  assert.deepEqual([c.queued("run_a").length, c.queued("run_b").length], [0, 1])
  assert.match(c.queued("run_b")[0], /^APPROVAL-EXPIRED 승인 카드 card-2\(지식\)/)
  assert.deepEqual(Object.keys(jsonOf(c.file("approval-expired.json")) as object), ["card-1", "card-2"])
})

test("GitHub 조회 한도 때문에만 건너뛴 정리는 알리지 않고, 다른 이유가 섞이면 그것을 알린다", async (t) => {
  const c = setup(t)
  c.previous = { "cleanup-slept@run_a": "종료 코드 124 (잠자기 16분)" }
  c.sweeps.run_a = [
    { code: 2, failures: [LIMITED] },
    { code: 2, failures: [LIMITED, "브랜치를 지우지 못했다"] },
  ]
  const quiet = await c.tick()
  assert.deepEqual([quiet["cleanup@run_a"], quiet["cleanup-slept@run_a"], typeof quiet["cleanup-limited@run_a"], c.queued()], [undefined, null, "string", []])
  assert.equal((await c.tick())["cleanup@run_a"], "종료 코드 2: 브랜치를 지우지 못했다")
  assert.match(c.queued()[0], /^WATCH-ERROR cleanup: 종료 코드 2: 브랜치를 지우지 못했다$/)
})

test("앞 Run 의 정리가 남긴 이유와 단계를 뒤 Run 의 실패에 붙이지 않는다", async (t) => {
  const c = setup(t)
  c.runs = two
  c.sweeps = {
    run_a: [
      { code: 2, failures: [LIMITED] },
      { code: 0, stage: "remote-branches" },
    ],
    run_b: [{ code: 2 }, { code: 124, timedOut: true }],
  }
  const first = await c.tick()
  assert.deepEqual([first["cleanup@run_a"], first["cleanup@run_b"]], [undefined, "종료 코드 2"])
  assert.equal((await c.tick())["cleanup@run_b"], "종료 코드 124 (시간 초과)")
})

test("정리 시간 초과 뒤 알림 중에 잠들어도 실패한 단계를 알리고 다음 틱에 같은 마무리 알림을 보내지 않는다", async (t) => {
  const c = setup(t)
  const stdout = "FINISH-MISSING #7 feat-7: 마무리가 돈 적이 없다"
  c.noticeDelay = 16 * 60_000
  c.sweeps.run_a = [{ code: 124, timedOut: true, stage: "worktrees", stdout }, { stdout }]
  const first = await c.tick()
  assert.equal(first["cleanup@run_a"], "종료 코드 124 (시간 초과, 단계 worktrees)")
  assert.equal(first["cleanup-slept@run_a"], undefined)
  assert.equal((await c.tick())["cleanup@run_a"], null)
  assert.equal(c.sent.filter(({ kind }) => kind === "FINISH-MISSING").length, 1)
})

test("두 시계가 함께 간 동안 잠자기로 끊긴 정리는 다시 실행하지 않고 다음 회차도 실패하면 알린다", async (t) => {
  const c = setup(t)
  const minute = 60_000
  const mono = process.hrtime.bigint
  const now = Date.now()
  t.mock.method(process.hrtime, "bigint", () => mono() + BigInt(Date.now() - now) * 1_000_000n)
  const readings = [0, minute, 2 * minute, 3 * minute]
  c.awake = () => readings.shift() ?? null
  const timeout = { code: 124, timedOut: true, slept: 13 * minute, stage: "orphans" }
  c.sweeps.run_a = [timeout, timeout]
  const first = await c.tick()
  assert.deepEqual([first["cleanup@run_a"], first["cleanup-slept@run_a"], c.swept.length], [undefined, "종료 코드 124 (잠자기 12분)", 1])
  assert.equal((await c.tick())["cleanup@run_a"], "종료 코드 124 (잠자기 뒤 다시 실패)")
  assert.equal(c.swept.length, 1)
})

test("절전과 겹쳐도 깨어 있던 시간이 제한에 닿으면 정리 단계를 붙여 알린다", async (t) => {
  const c = setup(t)
  const mono = process.hrtime.bigint
  const now = Date.now()
  t.mock.method(process.hrtime, "bigint", () => mono() + BigInt(Date.now() - now) * 1_000_000n)
  const readings = [0, SWEEP_TIMEOUT_MS]
  c.awake = () => readings.shift() ?? null
  c.sweeps.run_a = [{ code: 124, timedOut: true, slept: 1_800_000, stage: "docker" }]
  assert.equal((await c.tick())["cleanup@run_a"], "종료 코드 124 (시간 초과, 단계 docker)")
})

test("정리 시간이 끝나면 실행 중인 내부 명령에도 종료 신호를 보내도록 그룹으로 띄운다", async (t) => {
  const c = setup(t)
  await c.tick()
  assert.equal(c.swept[0].group, true)
})

test("잠자는 동안 끊긴 정리는 다음 회차에 넘기고, 다음 회차가 성공하면 지우고 또 실패하면 알린다", async (t) => {
  const c = setup(t)
  const slept = { code: 124, timedOut: true, slept: 16 * 60_000 }
  for (const [next, cleanup, queued] of [
    [{}, null, 0],
    [slept, "종료 코드 124 (잠자기 뒤 다시 실패)", 1],
  ] as const) {
    c.previous = {}
    c.sweeps.run_a = [slept, next]
    const first = await c.tick()
    assert.deepEqual([first["cleanup@run_a"], first["cleanup-slept@run_a"]], [undefined, "종료 코드 124 (잠자기 16분)"])
    const second = await c.tick()
    assert.deepEqual([second["cleanup@run_a"], second["cleanup-slept@run_a"], c.queued().length], [cleanup, null, queued])
  }
})

test("시간을 넘긴 정리는 그때 돌던 단계를 붙이고, 정리를 띄우지 못한 Run 이 있어도 다음 Run 을 정리한다", async (t) => {
  const c = setup(t)
  c.runs = two
  c.sweeps = { run_a: [{ code: 124, timedOut: true, stage: "remote-branches\n" }, { throws: "띄우지 못했다" }] }
  assert.equal((await c.tick())["cleanup@run_a"], "종료 코드 124 (시간 초과, 단계 remote-branches)")
  const errors = await c.tick()
  assert.deepEqual([errors["cleanup@run_a"], errors["cleanup@run_b"], c.swept.length], ["띄우지 못했다", null, 2])
})

test("실패한 정리의 이유는 끝까지 돌고 2 로 끝났을 때만 목록에서 읽고, 아니면 stderr 의 마지막 줄에서 읽는다", () => {
  const reasons = (code: number, failures: string[] | null, stderr = "", timedOut = false) => sweepReasons({ code, timedOut, stderr }, failures)
  const stderr = "cleanup-sweep: 앞 이유\ncleanup-sweep: 뒤 이유\nnode: 다른 줄\n"
  const none = { limited: null, other: null }
  assert.deepEqual(reasons(2, [LIMITED], stderr), { limited: LIMITED, other: null })
  assert.deepEqual(reasons(1, [LIMITED], stderr), { limited: null, other: "뒤 이유" })
  assert.deepEqual(reasons(2, null, stderr), { limited: null, other: "뒤 이유" })
  assert.deepEqual(reasons(2, null, "node: 다른 줄"), none)
  assert.deepEqual(reasons(0, null, stderr), none)
  assert.deepEqual(reasons(124, null, stderr, true), none)
})

test("열린 PR 목록을 읽은 틱에만 닫힌 PR 의 수정 요청 기록을 지우고, 확인하지 못하면 이유를 냈다가 확인한 틱에 지운다", async (t) => {
  const c = setup(t)
  const row = { dispatch: "d1", head: "a".repeat(40), nonce: "n", at: "2026-12-24T00:00:00Z" }
  const key = (pr: number) => `github.com/octo/app#${pr}`
  const file = c.file("fix-drafts.json")
  const left = () => Object.keys(jsonOf(file) as object)
  saveText(file, JSON.stringify({ [key(1)]: row, [key(2)]: row, [key(3)]: row }))
  const open = (number: number) => ({ number, url: `https://github.com/octo/app/pull/${number}`, branch: `feat-${number}` }) as never
  assert.deepEqual([(await c.tick())["fix-drafts@run_a"], left().length], [undefined, 3])
  c.prs = { ok: true, mine: [open(1)], others: [open(2)] }
  c.github = { 1: { state: "CLOSED" }, 2: { state: "CLOSED" }, 3: { state: "MERGED" } }
  assert.equal((await c.tick())["fix-drafts@run_a"], undefined)
  assert.deepEqual(left(), [key(1), key(2)])
  // 이유는 주 Run 이 없던 틱에 적은 것도 지운다
  c.prs = { ok: true, mine: [open(1)] }
  saveText(file, "깨진 글")
  for (const name of ["fix-drafts@run_a", "fix-drafts"]) {
    const why = (await c.tick())["fix-drafts@run_a"]
    assert.equal(typeof why, "string")
    c.previous = { [name]: why }
    const kept = c.file("fix-drafts.json")
    saveText(kept, "{}")
    assert.equal((await c.tick())["fix-drafts@run_a"], null)
    saveText(kept, "깨진 글")
  }
})
