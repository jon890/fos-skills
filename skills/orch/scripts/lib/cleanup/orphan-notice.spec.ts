// 루프가 꺼진 다른 저장소의 알림을 받을 코디네이터 고르기와, 여러 Run 으로 나눠 보내기를 본다.
// fx.repo 가 루프가 꺼진 저장소다. Orca 는 메모리 가짜다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { breakLaunch } from "../../../tests/fixtures/temp-worktrees.ts"
import { fx, inWorld, makeRepo, save } from "../../../tests/fixtures/cleanup-sweep.ts"
import { OrcaRuns } from "../../../tests/fixtures/orca-runs.ts"
import { ProcessTable } from "../../../tests/fixtures/process-table.ts"
import { loopFile, registerRun } from "../coordinator/loop.ts"
import { saveText } from "../fs.ts"
import { recordLaunch } from "../launch/launched.ts"
import { sendOrphanNotice, sendOtherRepoNotice, sendTempNotice } from "./orphan-notice.ts"
import { GRACE_MS, loadEntries, loadOrphans, saveEntries } from "./orphan-record.ts"
import type { Entries } from "./orphans.schema.ts"

let orca: OrcaRuns
let table: ProcessTable

beforeEach(() => {
  orca = new OrcaRuns().install()
  orca.coordinator("run_loop")
  table = new ProcessTable()
  table.add(process.pid, "node cleanup-sweep.ts")
  fx.answers.set(join(fx.bin, "ps"), (args) => table.ps(args))
})

function world<T>(action: () => T): T {
  save()
  const before = { ...process.env }
  Object.assign(process.env, fx.env, { ORCH_MACHINE_DIR: fx.tmp })
  delete process.env.ORCH_DIR
  const restore = () => {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]
    Object.assign(process.env, before)
  }
  const done = inWorld(() => table.within(action))
  if (done instanceof Promise) return done.finally(restore) as T
  restore()
  return done
}

const at = (name: string) => join(fx.repo, "worktrees", "repo", name)

// 유예가 지난 알림 대상을 기록에 적는다
function due(...names: string[]): void {
  const first_seen = new Date(Date.now() - GRACE_MS - 1000).toISOString()
  const all: Entries = Object.fromEntries(names.map((name) => [at(name), { verdict: "notify" as const, reasons: ["커밋 안 된 변경 1개"], path: at(name), branch: name, first_seen }]))
  world(() => saveEntries(fx.repo, all))
}

// main 이 undefined 면 메인 확인이 없던 옛 기록이다
function launched(name: string, run: string, main?: string | null): void {
  world(() =>
    recordLaunch(fx.repo, {
      dispatch: `ctx_${name}`,
      run,
      worktree: at(name),
      branch: name,
      ...(main === undefined ? {} : { main_guard: { version: 1 as const, main, caller_repo: fx.repo, target_repo: fx.repo } }),
    } as Parameters<typeof recordLaunch>[1]),
  )
}

const notify = () => world(() => sendOtherRepoNotice(fx.repo, "run_loop"))
const receivers = () => orca.sent.map((message) => message.run).sort()
const notified = (name: string) => world(() => loadEntries(fx.repo))[at(name)].notified_at !== undefined
const stoppedLoop = (state: Record<string, unknown>) => world(() => saveText(loopFile(fx.repo), JSON.stringify({ pid: 999, alive_at: "2026-12-01T00:00:00Z", ...state })))

describe("알릴 것 고르기", () => {
  test("지우려다 막힌 워크트리와 브랜치도 까닭과 함께 한 번 알리고, 지울 예정이기만 한 것은 알리지 않는다", async () => {
    due("stuck", "planned")
    world(() => {
      const all = loadEntries(fx.repo)
      for (const name of ["stuck", "planned"]) Object.assign(all[at(name)], { verdict: "delete", reasons: ["모든 조건을 통과했다"] })
      all[at("stuck")].blocked = "저장소 핸들러 거부"
      saveEntries(fx.repo, all)
    })
    await notify()
    await notify()
    assert.equal(orca.sent.length, 1)
    assert.deepEqual([notified("stuck"), notified("planned")], [true, false])
    assert.match(JSON.stringify(orca.sent), /지우려다 막혔다: 저장소 핸들러 거부/)
  })
})

describe("다른 저장소의 알림을 받을 코디네이터", () => {
  test("띄우기 기록을 읽지 못하면 지우지 않는다고 파일 경로와 함께 하루에 한 번 알린다", async () => {
    due("left")
    world(() => {
      const all = loadEntries(fx.repo)
      Object.assign(all[at("left")], { verdict: "keep", reasons: ["띄우기 기록 조회 실패"] })
      saveEntries(fx.repo, all)
    })
    launched("left", "run_loop")
    const file = breakLaunch("ctx_left")
    const own: string[] = []
    const send = (now: number) => world(() => sendOrphanNotice(fx.repo, "run_loop", now, (_kind, _pr, text) => void own.push(text)))
    const now = Date.now()
    assert.deepEqual([await send(now), await send(now + 1000), await send(now + GRACE_MS + 1000)], [1, 0, 1])
    world(() => saveEntries(fx.repo, {}))
    assert.equal(await send(now + 3 * GRACE_MS), 1, "남길 항목이 없어도 알린다")
    assert.ok(own[0].includes(file) && !own[0].includes("cleanup discard"), own[0])
    world(() => saveEntries(fx.repo, loadEntries(fx.repo), { records_notified_at: undefined }))
    assert.equal((await notify()).notified, 1)
    assert.ok(orca.sent[0].body.includes(file))
    assert.equal((await notify()).notified, 0)
  })

  test("메인이 없던 저장소에 띄운 Run 이 살아 있으면 그 Run 이 받는다", async () => {
    launched("a", orca.coordinator("run_owner"), null)
    stoppedLoop({ bound_run: orca.coordinator("run_main") })
    due("a")
    await notify()
    assert.deepEqual(receivers(), ["run_owner"])
  })

  test("띄운 Run 이 끝났으면 저장소의 메인이 받는다", async () => {
    launched("a", "run_ended", null)
    world(() => registerRun(fx.repo, orca.coordinator("run_main"), null))
    due("a")
    await notify()
    assert.deepEqual(receivers(), ["run_main"])
  })

  test("loop stop 으로 등록이 지워졌어도 남은 loop.json 의 Run 이 살아 있으면 메인으로 본다", async () => {
    stoppedLoop({ bound_run: "run_ended", run: orca.coordinator("run_main") })
    due("a")
    await notify()
    assert.deepEqual(receivers(), ["run_main"])
  })

  test("loop.json 도 없으면 띄우기 기록에 적힌 메인이 받는다", async () => {
    launched("a", "run_worker", orca.coordinator("run_main"))
    due("a")
    await notify()
    assert.deepEqual(receivers(), ["run_main"])
  })

  test("메인이 없으면 설정 main_repos 로 그 저장소를 맡은 메인이 받는다", async () => {
    const home = makeRepo("home")
    mkdirSync(join(home, ".orch"), { recursive: true })
    writeFileSync(join(home, ".orch", "config.json"), JSON.stringify({ pipeline: { main_repos: [fx.repo] } }))
    orca.repos = [home, fx.repo]
    world(() => registerRun(home, orca.coordinator("run_cover"), null))
    due("a")
    await notify()
    assert.deepEqual(receivers(), ["run_cover"])
  })

  test("아무도 없으면 지금 도는 루프의 주 Run 이 받는다", async () => {
    launched("a", "run_ended", null)
    due("a")
    await notify()
    assert.deepEqual(receivers(), ["run_loop"])
  })

  test("Orca 조회에 실패하면 보내지 않고 알린 시각도 적지 않아 다음 차례에 다시 정한다", async () => {
    launched("a", "run_ended", null)
    due("a")
    orca.runListFails = true
    const failed = await notify()
    assert.equal(failed.notified, 0)
    assert.equal(failed.failed.length, 1)
    assert.deepEqual(orca.sent, [])
    assert.equal(notified("a"), false)
    orca.runListFails = false
    assert.equal((await notify()).notified, 1)
    assert.equal(notified("a"), true)
  })
})

describe("여러 Run 으로 나눠 보내기", () => {
  test("받을 Run 이 같은 것은 한 알림으로 묶고, 저장소 경로와 --repo 를 붙인다", async () => {
    launched("a", orca.coordinator("run_owner"), null)
    due("a", "b", "c")
    await notify()
    assert.deepEqual(receivers(), ["run_loop", "run_owner"])
    const rest = orca.sent.find((message) => message.run === "run_loop")!.body
    assert.ok(rest.includes(`저장소 ${fx.repo}\n`), rest)
    assert.ok(rest.includes(at("b")) && rest.includes(at("c")) && !rest.includes(at("a")), rest)
    assert.ok(rest.includes(`--repo ${fx.repo}`), rest)
  })

  test("한 Run 에 보내지 못해도 다른 Run 의 것은 알린 시각이 남아 다음 차례에 실패한 것만 다시 보낸다", async () => {
    launched("a", orca.coordinator("run_owner"), null)
    due("a", "b")
    orca.refuses.add("run_owner")
    const first = await notify()
    assert.equal(first.notified, 1)
    assert.equal(first.failed.length, 1)
    assert.deepEqual([notified("a"), notified("b")], [false, true])
    orca.refuses.clear()
    await notify()
    assert.deepEqual(receivers(), ["run_loop", "run_owner"])
  })
})

describe("하루 셈", () => {
  const START = Date.parse("2026-12-28T00:00:00Z")
  const old = new Date(START - GRACE_MS - 1000).toISOString()
  const temp = { run: null, reason: null, left: [], rest: 0, why: "work" as const, unowned_since: old }
  const branchEntry = (name: string, over: Partial<Entries[string]>): Entries => ({
    [`branch:${name}`]: { verdict: "notify", reasons: ["까닭"], path: null, branch: name, first_seen: old, notified_at: old, ...over },
  })
  const put = (entries: Entries, patch: Parameters<typeof saveEntries>[2] = {}) => world(() => saveEntries(fx.repo, entries, patch))
  const saved = () => world(() => loadOrphans(fx.repo))
  let texts: string[]
  // 셈을 시작한 때부터 days 일 뒤에 보낸다
  const send = (days: number, fail = false) =>
    world(() =>
      sendTempNotice(fx.repo, "run_loop", START + days * GRACE_MS, (_kind, _pr, text) => {
        if (fail) throw new Error("보내지 못했다")
        texts.push(text)
      }),
    )

  beforeEach(() => {
    texts = []
  })

  test("지운 수와 남긴 수를 까닭마다 묶어 한 줄로 내고, 보관한 커밋의 되살리는 명령을 붙인다. 하루에 한 번이고 다음 날은 새로 센다", async () => {
    put({
      ...branchEntry("a", { cause: "changes" }),
      ...branchEntry("b", { cause: "commits" }),
      ...branchEntry("c", { cause: "commits" }),
      ...branchEntry("fresh", { cause: "commits", first_seen: new Date(START).toISOString() }),
      ...branchEntry("planned", { verdict: "delete" }),
      ...branchEntry("stuck", { verdict: "delete", blocked: "거부" }),
    })
    assert.equal(await send(0), 0)
    put(
      world(() => loadEntries(fx.repo)),
      { removed: { base: 2, remote: 1, local: 0, restore: ["git fetch x"] } },
    )
    assert.equal(await send(0.5), 0)
    await assert.rejects(send(1, true))
    assert.equal(await send(1), 1)
    assert.equal(await send(1.1), 0)
    assert.deepEqual(texts[0].split("\n"), [
      "하루 셈: 지움 3개(기준 브랜치에 있던 커밋 2, 원격에 있던 커밋 1), 남김 5개(고친 파일 1, 이 컴퓨터에만 있는 커밋 3, 지우려다 막힘 1)",
      "보관한 커밋 되살리기:",
      "- git fetch x",
    ])
    assert.equal(saved().removed, undefined)
    assert.equal(await send(2), 0, "지운 것도 늘어난 것도 없으면 보내지 않는다")
    assert.equal(texts.length, 1)
  })

  test("지운 것이 없고 남긴 것이 전날보다 늘었으면 그 사실을 적는다. 그대로거나 줄었으면 알리지 않는다", async () => {
    put({ ...branchEntry("a", { cause: "changes" }), ...branchEntry("b", { cause: "changes" }) })
    await send(0)
    put(branchEntry("a", { cause: "changes" }))
    assert.equal(await send(1), 0)
    put({ ...branchEntry("a", { cause: "changes" }), ...branchEntry("b", { cause: "commits" }) })
    assert.equal(await send(1.5), 0)
    assert.equal(await send(2), 1)
    assert.deepEqual(texts, ["하루 셈: 지움 0개, 남김 2개(고친 파일 1, 이 컴퓨터에만 있는 커밋 1). 지운 것은 없고 남긴 것이 전날보다 1개 늘었다"])
  })

  test("남긴 임시 워크트리의 알림이 있는 날은 그 알림에 함께 넣어 하나만 보낸다", async () => {
    const path = join(fx.repo, "worktrees", "repo", "temp-a")
    put({ [path]: { verdict: "notify", reasons: ["커밋 안 된 변경 1개"], path, branch: "", cause: "changes", temp } })
    assert.equal(await send(0), 1)
    assert.ok(!texts[0].includes("하루 셈"), "하루를 세기 전이다")
    assert.equal(await send(1), 1)
    assert.equal(texts.length, 2)
    assert.match(texts[1], /^하루 셈: 지움 0개, 남김 1개\(고친 파일 1\)\n임시 워크트리 1개를/)
  })

  test("셈을 시작한 때와 임시 워크트리를 알린 때가 달라도 하루 셈이 빠지지 않고, 알림은 하루에 하나다", async () => {
    const path = join(fx.repo, "worktrees", "repo", "temp-a")
    put({ [path]: { verdict: "notify", reasons: ["커밋 안 된 변경 1개"], path, branch: "", cause: "changes", temp } }, { temp_notified_at: new Date(START - GRACE_MS / 2).toISOString() })
    for (let hour = 0; hour < 24 * 5; hour++) await send(hour / 24)
    assert.equal(texts.length, 5)
    assert.deepEqual(
      texts.map((text) => text.startsWith("하루 셈")),
      [false, true, true, true, true],
    )
  })

  test("루프가 꺼진 저장소의 셈은 저장소의 알림을 받을 Run 하나에 보낸다", async () => {
    put(branchEntry("a", { cause: "changes" }))
    const other = (days: number) => world(() => sendOtherRepoNotice(fx.repo, "run_loop", START + days * GRACE_MS))
    assert.equal((await other(0)).notified, 0)
    put(
      world(() => loadEntries(fx.repo)),
      { removed: { base: 1, remote: 0, local: 0, restore: [] } },
    )
    assert.equal((await other(1)).notified, 1)
    assert.equal((await other(1)).notified, 0)
    assert.deepEqual(receivers(), ["run_loop"])
    assert.ok(orca.sent[0].body.includes("하루 셈: 지움 1개"), orca.sent[0].body)
  })
})
