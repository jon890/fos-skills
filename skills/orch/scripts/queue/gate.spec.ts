// gate.ts 의 인자 처리와, 검사하는 도중 PR 이 바뀌거나 값을 읽지 못할 때의 결과, 대기를 이어 세는 기록, 한도에서 멈출 때의 결과를 본다.
// 그 밖의 판정과 대기는 queue-gate.spec.ts 와 fb-gate-wait-state.spec.ts 가 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { BOT_SETTING } from "../../tests/fixtures/codex-review.ts"
import { portRunner } from "../../tests/fixtures/merge-queue-run.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { both, CI, pr, stepsWorld } from "../../tests/helpers/queue-steps.ts"
import type { Json } from "../../tests/helpers/queue-steps.ts"
import { renderHelp } from "../lib/help/format.ts"
import { GATE } from "../lib/help/queue.ts"
import { RunDeadline, runDeadlineLeft } from "../lib/proc.ts"
import { main } from "./gate.ts"

const SHA = "c".repeat(40)
const RUNNING = [{ name: "CI", status: "IN_PROGRESS" }]

// PR 1 을 머지 전 검사로 본다. 도는 동안의 변화는 w.before 와 상태의 transition 으로 꾸민다
function world(t: TestContext, config: Json = {}) {
  const w = stepsWorld(t, config)
  return {
    w,
    // 이어 갈 대기 기록의 파일. 상태 폴더의 배치는 보지 않는다
    saved: () =>
      readdirSync(join(w.dir, ".orch"), { recursive: true, encoding: "utf8" })
        .filter((name) => /gate-waits.*\.json$/.test(name))
        .map((name) => join(w.dir, ".orch", name)),
    gate: (given: Json, ...args: string[]) => w.within(given, () => main(["--repo", w.dir, "--threads-cmd", "echo 0", "--required-check", "CI", ...args, "1"], portRunner(false))),
  }
}

for (const argv of [["--help"], ["-h"], ["12", "--help"], ["12", "-h"], ["12", "--wait", "--help"], ["12", "--repo", "--help"]]) {
  test(`도움말만 내고 0 으로 끝난다: ${argv.join(" ")}`, async () => {
    const r = await inProcess(() => main(argv))
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `${renderHelp(GATE)}\n`)
    assert.equal(r.stderr, "")
    assert.deepEqual(r.spawned, [])
  })
}

test("PR 번호가 없으면 도움말을 표준 오류로 내고 2 로 끝난다", async () => {
  const r = await inProcess(() => main([]))
  assert.equal(r.code, 2)
  assert.equal(r.stdout, "")
})

test("--repo 를 주지 않으면 지금 폴더의 저장소와 그 설정으로 검사한다", async (t) => {
  const { w } = world(t, { queue: { allow_no_checks: true } })
  const r = await w.within({ 1: pr(1, { statusCheckRollup: [] }) }, () => {
    process.chdir(w.dir)
    return main(["1", "--threads-cmd", "echo 0"], portRunner(false))
  })
  assert.match(r.stdout, /^GATE-OK 1$/m, both(r))
  assert.equal(r.code, 0)
})

test("격리 점검은 보호를 확인하지 못해도 대기 옵션의 리뷰 댓글과 CI 재실행 없이 조건을 읽는다", async (t) => {
  const { w, saved } = world(t)
  const reports: string[] = []
  const result = await w.within({ 1: pr(1, { headRefOid: SHA, mergeable: "CONFLICTING", statusCheckRollup: [{ name: "CI", status: "COMPLETED", conclusion: "CANCELLED" }] }) }, () =>
    main(["--repo", w.dir, "--threads-cmd", "echo 0", "--required-check", "CI", "--wait", "1"], portRunner(false), {
      report: (line) => reports.push(line),
      review: async () => "",
      bind: () => null,
    }),
  )
  assert.equal(result.code, 1, both(result))
  assert.match(reports.join("\n"), /보호 확인 불가.*CONFLICTING.*변경 보류/)
  assert.equal(w.count("pulls.comment") + w.count("checks.rerunFailed"), 0)
  assert.deepEqual(saved(), [])
  assert.doesNotMatch(result.stdout + result.stderr, /orch queue|orch config/)
})

describe("검사하는 도중 바뀐 PR", () => {
  test("머지됐는데 머지 커밋을 읽지 못하면 GATE-OK 나 GATE-MERGED 로 끝내지 않는다", async (t) => {
    const { gate } = world(t)
    for (const mergeCommit of [undefined, { oid: "c0ffee" }]) {
      const r = await gate({ 1: pr(1, { state: "MERGED", mergeCommit }) })
      assert.match(r.stdout, /^GATE-FAIL 1\n {2}머지 커밋 조회 실패/, both(r))
      assert.equal(r.code, 1)
    }
  })

  test("체크를 기다리는 동안 PR 이 닫히면 체크가 통과해도 GATE-FAIL 이다", async (t) => {
    const { gate } = world(t)
    const r = await gate({ 1: pr(1, { statusCheckRollup: RUNNING }), transition: { after: 2, pr: { state: "CLOSED", statusCheckRollup: CI } } }, "--wait")
    assert.match(r.stdout, /^GATE-FAIL 1\n {2}state=CLOSED/m, both(r))
    assert.equal(r.code, 1)
  })

  test("새 커밋이 올라온 채 머지됐으면 HEAD 변경 실패가 아니라 GATE-MERGED 다", async (t) => {
    const { gate } = world(t)
    const merged = { state: "MERGED", headRefOid: "def", mergeCommit: { oid: SHA } }
    const r = await gate({ 1: pr(1, { statusCheckRollup: RUNNING }), transition: { after: 2, pr: merged } }, "--wait")
    assert.equal(r.stdout, `GATE-MERGED ${SHA}\n`, both(r))
    assert.equal(r.code, 0)
  })

  test("머지된 뒤 체크를 읽지 못하면 체크 조회 실패가 아니라 GATE-MERGED 다", async (t) => {
    const { w, gate } = world(t)
    w.fails = (method) => method === "checks.rollup"
    const r = await gate({ 1: pr(1), transition: { after: 1, pr: { state: "MERGED", mergeCommit: { oid: SHA } } } }, "--wait")
    assert.equal(r.stdout, `GATE-MERGED ${SHA}\n`, both(r))
    assert.equal(r.code, 0)
  })
})

test("묶기를 켠 저장소의 Draft 도 검사하는 어느 때든 새 커밋이 올라오면 앞 HEAD 의 판정으로 통과시키지 않는다", async (t) => {
  const { w, gate } = world(t, { queue: { required: ["CI"], block_skipped_required: true, batch: { enabled: true, risky_paths: ["deploy/**"] } } })
  // CI 를 건너뛴 Draft 라 체크 대기가 멈추고 조건 표로 다시 판정한다
  const given = { 1: pr(1, { isDraft: true, statusCheckRollup: [{ ...CI[0], conclusion: "SKIPPED" }] }) }
  let calls = 0
  let pushAt = Infinity
  w.before = () => {
    calls += 1
    // 가짜 GitHub 는 어떤 조회 뒤에 상태를 다시 쓴다. 올라온 커밋이 사라지지 않게 그 뒤의 조회마다 적는다
    if (calls >= pushAt) w.change(1, { headRefOid: "def" })
  }
  const quiet = await gate(given, "--wait")
  assert.match(quiet.stdout, /^GATE-OK 1$/m, both(quiet))
  const total = calls
  // 바꾼 상태는 다음 조회부터 보인다. 마지막 조회에서 바꾼 것은 읽는 조회가 없어 뺀다
  for (pushAt = 1; pushAt < total; pushAt++) {
    calls = 0
    const r = await gate(given, "--wait")
    assert.equal(r.code, 1, `${pushAt}/${total}번째 조회\n${both(r)}`)
  }
})

describe("GitHub 조회가 막힌 검사", () => {
  test("API 한도의 초기화 시각을 모르면 60초부터 두 배씩 늘려 기다리고, 전체 한도를 넘길 대기는 하지 않는다", async (t) => {
    const { gate } = world(t)
    const limit = { at: "pulls.view", secondary: true }
    const r = await gate({ 1: pr(1), limits: [limit, limit] }, "--wait", "--max-wait", "150")
    assert.match(r.stdout, /^GATE-PENDING 1\n {2}GitHub API 한도 초과\. 초기화 시각을 읽지 못했다/m, both(r))
    assert.equal(r.code, 3)
    assert.equal(r.stderr.match(/^API-WAIT 1 /gm)?.length, 1, r.stderr)
  })
})

describe("이어 갈 대기 기록", () => {
  const HALF = ["--wait", "--max-wait", "40", "--check-timeout", "1"]
  const waiting = { 1: pr(1, { statusCheckRollup: RUNNING }) }

  test("앞 검사가 기다린 시간을 이어 세고, 기록이 깨졌으면 처음부터 기다린다", async (t) => {
    const { gate, saved } = world(t)
    assert.equal((await gate(waiting, ...HALF)).code, 3)
    const [file, ...more] = saved()
    assert.deepEqual(more, [])
    const kept = readFileSync(file, "utf8")
    writeFileSync(file, kept.slice(0, -1))
    const broken = await gate(waiting, ...HALF)
    assert.match(broken.stdout, /^GATE-PENDING 1$/m, both(broken))
    assert.equal(broken.code, 3)
    writeFileSync(file, kept)
    const resumed = await gate(waiting, ...HALF)
    assert.match(resumed.stdout, /^GATE-FAIL 1\n {2}체크 대기 1분 초과/m, both(resumed))
  })

  test("한도까지 기다리고 실패한 뒤 다시 부르면 남은 기록으로 바로 실패하지 않고 처음부터 기다린다", async (t) => {
    const { gate, saved } = world(t)
    for (const code of [3, 1, 3]) assert.equal((await gate(waiting, ...HALF)).code, code)
    assert.equal(saved().length, 1)
  })

  test("검사하는 사이 다른 검사가 적은 대기 기록은 덮지 않는다", async (t) => {
    const { w, gate, saved } = world(t)
    assert.equal((await gate(waiting, ...HALF)).code, 3)
    const [file] = saved()
    const other = JSON.stringify({ head: "def", waited: { ci: 7, idle: 0, settle: 0, review: 0 } })
    // 이 검사가 기록을 읽은 뒤 체크를 조회할 때 다른 검사가 끝난다
    w.before = (method) => {
      if (method === "checks.rollup") writeFileSync(file, other)
    }
    await gate(waiting, ...HALF)
    assert.equal(readFileSync(file, "utf8"), other)
  })
})

describe("체크가 도는 채 한 번의 한도에서 멈춘 검사", () => {
  const flags = ["--wait", "--max-wait", "40"]
  const bots = { queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }

  test("체크가 끝나도 통과하지 못할 이유가 함께 있으면 더 기다리게 하지 않고 GATE-FAIL 로 모두 알린다", async (t) => {
    const { w, gate } = world(t)
    w.fails = (method) => method === "pulls.unresolvedThreads"
    const r = await gate({ 1: pr(1, { statusCheckRollup: RUNNING }) }, ...flags)
    assert.match(r.stdout, /^GATE-FAIL 1$/m, both(r))
    assert.match(r.stdout, /진행 중인 체크 1개/)
    assert.match(r.stdout, /스레드 조회 실패/)
    assert.equal(r.code, 1)
  })

  for (const [what, config, over] of [
    ["리뷰가 아직 없는 것", bots, { bot_review: { comments: [] } }],
    ["머지할 때 풀 보류(Draft)", {}, { isDraft: true }],
  ] as [string, Json, Json][]) {
    test(`${what}만 함께 있으면 실패로 끝내지 않고 GATE-PENDING 이다`, async (t) => {
      const { gate } = world(t, config)
      const r = await gate({ 1: pr(1, { statusCheckRollup: RUNNING, ...over }) }, ...flags)
      assert.match(r.stdout, /^GATE-PENDING 1$/m, both(r))
      assert.equal(r.code, 3)
    })
  }
})

describe("리뷰 워크플로를 기다리는 검사", () => {
  // 리뷰 워크플로가 끝나지 않는 PR
  function reviewing(t: TestContext) {
    const { w, gate } = world(t, { queue: { auto_review: { review_checks: ["review"], review_workflows: { review: "review.yml" } } } })
    const run = { id: 5, status: "in_progress", event: "pull_request", head_sha: "abc", display_title: "제목" }
    const checks = [...CI, { ...CI[0], name: "review" }]
    return { w, gate, given: { 1: pr(1, { title: "제목", statusCheckRollup: checks }), _workflow_runs: [run] } }
  }

  test("한 번의 한도에서 멈추면 실제로 기다린 만큼만 세고, 다음 검사가 이어 세어 리뷰 한도에서 끝낸다", async (t) => {
    const { gate, given } = reviewing(t)
    const flags = ["--wait", "--max-wait", "40", "--review-timeout", "1"]
    const first = await gate(given, ...flags)
    assert.match(first.stdout, /^GATE-PENDING 1\n {2}한 번의 전체 대기 한도\(40초\)에 도달했다/m, both(first))
    const second = await gate(given, ...flags)
    assert.match(second.stdout, /^GATE-PENDING 1\n {2}리뷰 워크플로를 1분 기다렸지만 끝나지 않았다/m, both(second))
  })

  test("--review-timeout 0 이면 리뷰가 돌고 있어도 기다리지 않고 지금 상태로 판정한다", async (t) => {
    const { gate, given } = reviewing(t)
    const r = await gate(given, "--wait", "--review-timeout", "0")
    assert.match(r.stdout, /^GATE-OK 1$/m, both(r))
    assert.equal(r.code, 0)
  })

  test("기다리는 동안 PR 이 머지되면 리뷰가 끝나기를 기다리지 않고 GATE-MERGED 다", async (t) => {
    const { w, gate, given } = reviewing(t)
    w.before = (method) => {
      if (method === "checks.reviewRuns") w.change(1, { state: "MERGED", mergeCommit: { oid: SHA } })
    }
    const r = await gate(given, "--wait", "--review-timeout", "1")
    assert.match(r.stdout, new RegExp(`^GATE-MERGED ${SHA}$`, "m"), both(r))
    assert.equal(r.code, 0)
  })
})

// 실제 시간으로 기다리는 검사(MERGE_QUEUE_SLEEP_SCALE=1)만 도는 길이다. 잠드는 대신 시계를 옮기고, 한도가 끝난 뒤의 GitHub 조회는 실제 gh 호출처럼 RunDeadline 을 던진다
describe("값을 읽는 도중 전체 한도가 끝난 검사", () => {
  function timed(t: TestContext) {
    const { w, gate } = world(t)
    w.env.MERGE_QUEUE_SLEEP_SCALE = "1"
    const now = performance.now.bind(performance)
    let over = false
    t.mock.method(performance, "now", () => now() + (over ? 3_600_000 : 0))
    // GitHub 의 method 를 부르는 때 한도가 끝난다. answered 면 그 호출까지는 답을 받는다
    const overAt = (at: string, answered = false) => {
      w.before = (method) => {
        const ended = over
        over ||= method === at
        if (ended || (over && !answered)) throw new RunDeadline()
      }
    }
    return { w, gate, overAt }
  }

  test("한도 안에 끝난 검사는 그대로 GATE-OK 이고, 도는 명령마다 남은 한도가 걸린다", async (t) => {
    const { w, gate } = timed(t)
    const left: (number | undefined)[] = []
    w.before = () => void left.push(runDeadlineLeft())
    const r = await gate({ 1: pr(1) }, "--wait")
    assert.match(r.stdout, /^GATE-OK 1$/m, both(r))
    assert.equal(r.code, 0)
    assert.ok(left.length > 0 && left.every((ms) => ms !== undefined && ms > 0 && ms <= 540_000), JSON.stringify(left))
  })

  test("--wait 를 주지 않은 검사에는 전체 한도를 걸지 않는다", async (t) => {
    const { w, gate } = timed(t)
    const left: (number | undefined)[] = []
    w.before = () => void left.push(runDeadlineLeft())
    const r = await gate({ 1: pr(1) })
    assert.match(r.stdout, /^GATE-OK 1$/m, both(r))
    assert.deepEqual([...new Set(left)], [undefined])
  })

  test("첫 체크를 읽다가 끝나면 오류나 통과가 아니라 GATE-PENDING 이다", async (t) => {
    const { gate, overAt } = timed(t)
    overAt("checks.rollup")
    const r = await gate({ 1: pr(1) }, "--wait")
    assert.match(r.stdout, /^GATE-PENDING 1\n {2}한 번의 전체 대기 한도\(540초\)에 도달했다/m, both(r))
    assert.equal(r.code, 3)
  })

  test("도는 체크를 본 뒤 끝나면 기다리던 체크를 GATE-PENDING 에 함께 알린다", async (t) => {
    const { gate, overAt } = timed(t)
    overAt("checks.rollup", true)
    const r = await gate({ 1: pr(1, { statusCheckRollup: RUNNING }) }, "--wait")
    assert.match(r.stdout, /^GATE-PENDING 1\n.*\n.*진행 중인 체크 1개/m, both(r))
    assert.equal(r.code, 3)
  })

  test("체크 실패를 확인한 뒤 끝나면 다시 기다리게 하지 않고 GATE-FAIL 이다", async (t) => {
    const { gate, overAt } = timed(t)
    overAt("pulls.unresolvedThreads")
    const r = await gate({ 1: pr(1, { statusCheckRollup: [{ ...CI[0], conclusion: "FAILURE" }] }) }, "--wait")
    assert.match(r.stdout, /^GATE-FAIL 1\n.*CI/m, both(r))
    assert.equal(r.code, 1)
  })
})
