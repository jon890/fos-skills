// 회차가 끝날 때 남기는 요약과, 사람이 부른 회차의 확인과 시한을 본다. 스펙: docs/features/board/board-refresh/spec.md REQ3, REQ10
import assert from "node:assert/strict"
import { statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { mock, test } from "node:test"
import type { ClaimFixture } from "../../../tests/helpers/claims-fixture.ts"
import { command, fixture, NOW, readOnly, within, world, type World } from "../../../tests/helpers/conditions-world.ts"
import { moveFolder, startFolderMove } from "../../../tests/helpers/moved-folder.ts"
import { main, refresh } from "../../board/board-refresh.ts"
import { HOUR } from "../github/refresh-budget.ts"
import { RunDeadline } from "../proc.ts"
import { limitStateWait, StateUnavailable } from "../state-layout.ts"
import { readSummary, sentUnits } from "./refresh-summary.ts"
import { parseSummary } from "./refresh-summary.schema.ts"

const iso = (at: number) => new Date(at).toISOString()

async function clocked(act: () => Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ["Date"], now: NOW })
  try {
    await act()
  } finally {
    mock.timers.reset()
  }
}

type Way = { auto?: boolean; preview?: boolean; ask?: boolean }
const round = (f: ClaimFixture, w: World, { auto = false, preview = false, ask = false }: Way = {}) => within(f, w, () => refresh(f.repo, f.board, auto, preview, Date.now() + 30000, ask))
const summary = (f: ClaimFixture, w: World) => within(f, w, async () => readSummary(f.repo))

test("성공한 회차는 끝난 때와 메인이 대조 중인 PR 수를 요약에 남긴다", async () => {
  await clocked(async () => {
    const f = fixture()
    const w = world({ run: "run_main", prs: { 9: { body: "표식 없는 PR 의 본문" } } })
    await round(f, w)
    const { round: id, ...rest } = (await summary(f, w))!
    assert.match(id, /^[0-9a-f-]{36}$/)
    assert.deepEqual(rest, { at: iso(NOW), success: iso(NOW), closed: 0, checked: 0, comparing: 1, confirm: 0 })
    readOnly(f, w)
  })
})

test("설정을 끈 저장소의 회차도 요약을 남긴다", async () => {
  await clocked(async () => {
    const f = fixture({ config: {} })
    await round(f, world())
    assert.deepEqual([(await summary(f, world()))?.comparing, (await summary(f, world()))?.error], [0, undefined])
  })
})

test("이슈의 조건을 끝까지 읽지 못한 회차는 이유를 적고, 마지막으로 성공한 때는 앞 회차의 것을 남긴다", async () => {
  await clocked(async () => {
    const f = fixture()
    const w = world()
    await round(f, w)
    mock.timers.tick(HOUR)
    w.fetchFails = true
    await round(f, w)
    const got = (await summary(f, w))!
    assert.deepEqual([got.at, got.success], [iso(NOW + HOUR), iso(NOW)])
    assert.match(got.error!, /기본 브랜치를 새로 받지 못해/)
  })
})

test("회차가 오류를 던지고 끝나도 이유를 요약에 남긴다", async () => {
  await clocked(async () => {
    const f = fixture()
    const w = world()
    writeFileSync(f.board, "{")
    await assert.rejects(round(f, w))
    const got = (await summary(f, w))!
    assert.ok(got.error)
    assert.equal(got.success, undefined)
  })
})

test("GitHub 응답이 늦어 시한을 넘긴 회차는 시간이 모자랐다는 이유를 적고 성공으로 치지 않는다", async () => {
  await clocked(async () => {
    const f = fixture()
    const w = world()
    w.onAnswer = (page) => {
      mock.timers.tick(26_000)
      delete page.data
    }
    await round(f, w)
    const got = (await summary(f, w))!
    assert.match(got.error!, /^시간이 모자라 끝내지 못했다/)
    assert.equal(got.success, undefined)
  })
})

test("실행 시한으로 중단돼 오류 글이 비어 있어도 실패로 적는다", async () => {
  await clocked(async () => {
    const f = fixture()
    const w = world()
    w.onAnswer = () => {
      mock.timers.tick(30_000)
      throw new RunDeadline()
    }
    await round(f, w).catch(() => {})
    const got = (await summary(f, w))!
    assert.match(got.error!, /^시간이 모자라 끝내지 못했다/)
    assert.equal(got.success, undefined)
  })
})

test("시한이 남았는데 실패한 회차에는 시간이 모자랐다고 적지 않는다", async () => {
  await clocked(async () => {
    const f = fixture()
    const w = world({ fetchFails: true })
    await round(f, w)
    assert.doesNotMatch((await summary(f, w))!.error!, /시간이 모자라/)
  })
})

test("건너뛴 회차와 미리 보기는 앞 요약을 덮지 않는다", async () => {
  await clocked(async () => {
    const f = fixture()
    const w = world()
    await round(f, w, { auto: true })
    const before = await summary(f, w)
    mock.timers.tick(60_000)
    assert.match(String(((await round(f, w, { auto: true })) as { skipped?: string }).skipped), /한 시간 이내/)
    await round(f, w, { preview: true })
    assert.deepEqual(await summary(f, w), before)
  })
})

test("깨진 요약은 없는 것으로 읽는다", () => {
  assert.equal(parseSummary({ round: "a" }), null)
  assert.equal(parseSummary({ round: "a", at: "b", closed: 0, checked: 0, comparing: 0, confirm: "2" }), null)
})

test("작업 폴더를 옮기는 중이면 메인에 보낸 자료를 없다고 읽지 않고 오류로 알린다", async () => {
  const f = fixture()
  await within(f, world(), async () => {
    startFolderMove(f.repo)
    limitStateWait(50)
    try {
      assert.throws(() => sentUnits(f.repo), StateUnavailable)
    } finally {
      limitStateWait(30_000)
    }
  })
})

// ---- 사람이 부른 orch board refresh ----

const manual = (f: ClaimFixture, w: World, terminal: string | null, args: string[] = []) => {
  if (terminal) f.env.ORCA_TERMINAL_HANDLE = terminal
  return command(f, w, (argv) => main(argv), args)
}

test("메인 세션과 터미널 핸들이 없는 셸은 회차를 부를 수 있다", async () => {
  for (const terminal of ["term_main", null]) {
    const f = fixture()
    const w = world({ run: "run_main" })
    const got = await manual(f, w, terminal)
    assert.equal(got.code, 0, got.err)
    assert.ok(await summary(f, w))
  }
})

test("보드가 있는 저장소의 폴더가 메인 세션인지 확인하는 사이에 옮겨져도 회차를 끝내고 요약을 옮긴 폴더에 남긴다", async () => {
  const f = fixture()
  const w = world({ run: "run_main" })
  let moved = false
  w.onOrca = () => {
    if (!moved) moveFolder(f.repo)
    moved = true
  }
  const got = await manual(f, w, "term_main")
  assert.equal(got.code, 0, got.out + got.err)
  assert.equal(moved, true)
  assert.ok(statSync(join(f.repo, ".foreman", "state", "refresh-summary.json")).isFile())
  assert.ok(statSync(join(f.repo, ".orch")).isFile())
})

test("worker 이거나 worker 인지 확인하지 못한 터미널은 --not-main 을 줘도 회차를 시작하지 않는다", async () => {
  for (const [extra, why] of [
    [{ workers: ["term_w"] }, /worker 는 새로 고침을 부르지 않는다/],
    [{ orcaFails: ["worker-list"] }, /worker 인지 확인하지 못해/],
  ] as const) {
    const f = fixture()
    const w = world({ run: "run_main", ...extra, ...("workers" in extra ? { workers: [...extra.workers] } : { orcaFails: [...extra.orcaFails] }) })
    const got = await manual(f, w, "term_w", ["--not-main", "급하다"])
    assert.equal(got.code, 1)
    assert.match(got.err, why)
    assert.deepEqual([w.queries.length, await summary(f, w)], [0, null])
  }
})

test("확인에 45초가 걸려도 회차는 그 뒤부터 30초를 쓰고, 50초를 넘기면 시작하지 않고 이유를 낸다", async () => {
  for (const [ms, code] of [
    [45_000, 0],
    [51_000, 1],
  ]) {
    const f = fixture()
    const w = world({ run: "run_main" })
    let passed = 0
    // worker 확인은 혼자 33초까지만 기다리므로 두 확인에 나눠 늦춘다
    const slow: Record<string, number> = { "worker-list": 30_000, "run-current": ms - 30_000 }
    const now = performance.now.bind(performance)
    const clock = mock.method(performance, "now", () => now() + passed)
    mock.timers.enable({ apis: ["Date"], now: NOW })
    w.onOrca = (name) => {
      const wait = slow[name] ?? 0
      delete slow[name]
      passed += wait
      mock.timers.tick(wait)
    }
    try {
      const got = await manual(f, w, "term_main")
      assert.equal(got.code, code, got.out + got.err)
      if (code) assert.match(got.err, /50초를 넘겨/)
      assert.equal(w.queries.length > 0, !code)
      assert.equal(!!(await summary(f, w)), !code)
    } finally {
      clock.mock.restore()
      mock.timers.reset()
    }
  }
})

test("조회는 제때 끝났고 그 뒤 Orca 가 알림을 거절하면 시간이 모자랐다고 적지 않고 진짜 이유만 적는다", async () => {
  await clocked(async () => {
    const f = fixture()
    const w = world({ run: "run_main", prs: { 9: { body: "표식 없는 PR 의 본문" } }, noticeFails: "failed" })
    // 조회의 시한 25초와 회차의 시한 30초 사이에 거절한다
    w.onOrca = (name) => void (name === "send" && mock.timers.tick(27_000))
    await round(f, w)
    assert.equal((await summary(f, w))!.error, "메인 세션에 알리지 못했다. Orca 가 알림을 거절했다")
  })
})
