// 보드 창의 「끝난 업무 맞추기」 가 부르는 bin/refresh.ts 의 답을 본다. 회차와 메인 확인은 실제 코드이고 GitHub 와 Orca 만 가짜다.
// 스펙: docs/features/board/board-refresh/spec.md REQ10
//
// 실행: node --test extensions/work-board/tests/refresh-bin.spec.ts

import assert from "node:assert/strict"
import { mock, test } from "node:test"
import { captureOutput } from "../../../modules/testkit/capture.ts"
import { main as refreshBoard } from "../../../skills/orch/scripts/board/board-refresh.ts"
import { saveSummary } from "../../../skills/orch/scripts/lib/board/refresh-summary.ts"
import type { ClaimFixture } from "../../../skills/orch/tests/helpers/claims-fixture.ts"
import { fixture, NOW, readOnly, within, world, type World } from "../../../skills/orch/tests/helpers/conditions-world.ts"
import { main, runRefresh } from "../bin/refresh.ts"

// 실행기도 stdout 을 쓰므로 회차 명령의 글은 console 에서 모은다
async function round(argv: string[]) {
  const said = { out: "", err: "" }
  const log = mock.method(console, "log", (line: string) => void (said.out += line + "\n"))
  const error = mock.method(console, "error", (...lines: string[]) => void (said.err += lines.join(" ") + "\n"))
  try {
    await refreshBoard(argv)
  } finally {
    log.mock.restore()
    error.mock.restore()
  }
  return said
}

const press = (f: ClaimFixture, w: World) => within(f, w, () => runRefresh(f.repo, round))

async function clocked(act: () => Promise<void>, now = NOW) {
  mock.timers.enable({ apis: ["Date"], now })
  try {
    await act()
  } finally {
    mock.timers.reset()
  }
}

test("끝난 회차는 이 실행이 돌렸다는 표시와 요약을 주고, 겹친 실행은 앞 회차의 요약을 준다", () =>
  clocked(async () => {
    const f = fixture()
    const w = world({ run: "run_main", prs: { 9: { body: "표식 없는 PR 의 본문" } } })
    const first = await press(f, w)
    assert.deepEqual([first.own, first.reason, first.summary?.comparing], [true, null, 1])
    const second = await press(f, w)
    assert.deepEqual(second, { ...first, own: false })
    assert.equal(w.notices.length, 1)
    readOnly(f, w)
  }))

test("돌다가 실패한 회차는 이유가 든 요약을 준다", () =>
  clocked(async () => {
    const got = await press(fixture(), world({ run: "run_main", fetchFails: true }))
    assert.deepEqual([got.own, got.reason], [true, null])
    assert.match(got.summary!.error!, /기본 브랜치를 새로 받지 못해/)
  }))

test("worker 의 창이거나 worker 인지 확인하지 못하면 회차를 시작하지 않고 이유를 준다", () =>
  clocked(async () => {
    for (const [extra, why] of [
      [{ workers: ["term_w"] }, /^worker 는 새로 고침을 부르지 않는다/],
      [{ orcaFails: ["worker-list"] }, /^이 터미널이 worker 인지 확인하지 못해/],
    ] as [Partial<World>, RegExp][]) {
      const f = fixture()
      f.env.ORCA_TERMINAL_HANDLE = "term_w"
      const got = await press(f, world({ run: "run_main", ...extra }))
      assert.deepEqual([got.own, got.summary], [false, null])
      assert.match(got.reason!, why)
    }
  }))

const said =
  (out: string, err = "", act = () => {}) =>
  async () => {
    act()
    return { out, err }
  }

test("메인 확인의 거절은 명령 이름과 Run 번호 대신 창에서 볼 말로 준다", async () => {
  const f = fixture()
  const answer = (text: string) => within(f, world(), () => runRefresh(f.repo, said("", text)))
  assert.equal((await answer("NOT-MAIN main=run_a caller=run_b repo=/r command=board refresh\n  다음 줄\n")).reason, "메인 세션의 창이 아니다. 메인 세션에서 누른다")
  assert.equal((await answer("MAIN-UNKNOWN 목록을 읽지 못했다\n")).reason, "메인 세션인지 확인하지 못했다: 목록을 읽지 못했다")
})

for (const earlier of [false, true]) {
  test(`시작하지 못했거나 요약을 남기지 않은 회차를 성공으로 주지 않는다: 앞 회차의 요약이 ${earlier ? "있다" : "없다"}`, async () => {
    const f = fixture()
    if (earlier) await clocked(() => within(f, world(), async () => saveSummary(f.repo, null, { round: "앞 회차", closed: 3 })))
    await clocked(async () => {
      for (const [out, why] of [
        ['{"skipped":"실행 시한"}\n', /^실행 시한 때문에/],
        ['{"skipped":"겹친 회차"}\n', /겹쳤는데 그 결과가 남지 않았다/],
        ['{"state":{}}\n', /결과 요약을 읽지 못했다/],
        ["", /결과 없이 끝났다/],
        ["보드가 없어 건너뛴다\n", /^보드가 없어 건너뛴다$/],
      ] as const) {
        const got = await within(f, world(), () => runRefresh(f.repo, said(out)))
        assert.deepEqual([got.own, got.summary], [false, null], out)
        assert.match(got.reason!, why)
      }
    }, NOW + 60_000)
  })
}

test("오류를 던지고 끝난 회차도 그 회차가 요약에 남긴 이유를 준다", async () => {
  const f = fixture()
  const save = () => saveSummary(f.repo, null, { round: "r1", error: "시간이 모자라 끝내지 못했다. 연결이 끊겼다" })
  const got = await within(f, world(), () => runRefresh(f.repo, said("", "board refresh: 연결이 끊겼다\n", save)))
  assert.deepEqual([got.own, got.reason, got.summary?.round], [true, null, "r1"])
})

test("회차는 끝났지만 보드 항목을 고치지 못했으면 요약과 함께 그 수를 이유로 준다", async () => {
  const f = fixture()
  const out = '{"applied":{"failed":[{"id":"a","reason":"바뀌었다"}]}}\n'
  const got = await within(f, world(), () =>
    runRefresh(
      f.repo,
      said(out, "", () => saveSummary(f.repo, null, { round: "r1" })),
    ),
  )
  assert.deepEqual([got.own, got.reason, got.summary?.round], [true, "보드 항목 1개를 고치지 못했다", "r1"])
})

test("저장소를 주지 않거나 모르는 인자를 주면 2 로 끝난다", async () => {
  for (const argv of [[], ["--repo"], ["--what"]]) {
    let code: Promise<number> = Promise.resolve(-1)
    const { stderr } = captureOutput(() => {
      code = main(argv)
    })
    assert.equal(await code, 2)
    assert.match(stderr, /사용법/)
  }
})

for (const field of ["error", "unlisted"]) {
  test(`메인 확인 중 앞 회차가 성공해도 요약을 못 남긴 이번 회차의 ${field} 오류를 보인다`, async () => {
    const f = fixture()
    const save = () => saveSummary(f.repo, null, { round: "앞 회차" })
    const got = await within(f, world(), () => runRefresh(f.repo, said(JSON.stringify({ [field]: "조회 실패" }), "", save)))
    assert.deepEqual([got.summary, got.reason], [null, "조회 실패"])
  })
}
