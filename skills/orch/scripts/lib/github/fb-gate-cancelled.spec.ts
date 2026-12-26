// 새 실행에 밀려 취소된 체크의 판정. 표본은 fos-assistant PR 의 실제 체크 목록(gh pr view --json statusCheckRollup)에서 줄였다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { actionsIds, ciState, failedNames, hasCancelled, parseHeadRuns, requiredCiState, rollupMissesCompletedRun, supersedeCancelled } from "../../core/checks.ts"
import type { GhOptions, GhResult } from "./gh.ts"
import { ghPort, withGhCall } from "./gh-port.ts"
import type { HeadRun } from "../../core/checks.ts"

const HEAD = "4e9f4c91"
const url = (run: number, job: number) => `https://github.com/o/r/actions/runs/${run}/job/${job}`

const row = (name: string, workflowName: string, conclusion: string | null, run: number, job: number, startedAt = "2026-12-04T07:39:48Z") => ({
  __typename: "CheckRun",
  name,
  workflowName,
  status: conclusion === null ? "QUEUED" : "COMPLETED",
  conclusion,
  startedAt,
  detailsUrl: url(run, job),
  headSha: HEAD,
})

const SIZE = 377227317
const CI = 368770617

test("Actions URL 에서 run 과 job 을 읽고 커밋 상태는 null 이다", () => {
  assert.deepEqual(actionsIds(url(47291018589, 144899177082)), { run: 47291018589, job: 144899177082 })
  assert.deepEqual(actionsIds("https://github.com/o/r/actions/runs/5"), { run: 5, job: null })
  assert.equal(actionsIds("https://ci.example.com/build/5"), null)
  assert.equal(actionsIds(null), null)
})

// #1247: 라벨을 붙여 PR 크기 워크플로가 새로 돌았고, 새 실행은 대기 중이라 체크 행이 아직 없다
test("같은 워크플로의 새 실행이 대기 중이면 취소를 실패로 세지 않고 기다린다", () => {
  const rollup = [row("pr-size", "PR 크기", "CANCELLED", 47291018589, 144899177082), row("unit", "CI", "SUCCESS", 47291018825, 144899953474)]
  const runs: HeadRun[] = [
    { id: 47291018589, workflowId: SIZE, status: "completed" },
    { id: 47291033895, workflowId: SIZE, status: "queued" },
    { id: 47291018825, workflowId: CI, status: "completed" },
  ]
  assert.equal(ciState(rollup, [], HEAD).state, "failed")
  const judged = ciState(rollup, [], HEAD, false, runs)
  assert.equal(judged.state, "pending")
  assert.deepEqual(
    judged.checks.find((check) => check.name === "pr-size"),
    { name: "pr-size", status: "QUEUED", conclusion: null, url: url(47291018589, 144899177082) },
  )
  assert.equal(requiredCiState(rollup, ["unit"], HEAD, false, runs), "passed")
})

// #1117: PR 을 다시 열어 CI 가 두 번 돌았고, 취소된 앞 실행의 `matrix` 체크는 이름이 펼쳐지지 않았다
test("새 실행이 끝났으면 이름이 다른 `matrix` 취소도 뺀다", () => {
  const rollup = [row("backend-${{ matrix.suite }}", "CI", "CANCELLED", 46950094552, 1, "2026-12-02T19:18:00Z"), row("backend-unit", "CI", "SUCCESS", 46950154310, 2, "2026-12-02T19:20:00Z")]
  const runs: HeadRun[] = [
    { id: 46950094552, workflowId: CI, status: "completed" },
    { id: 46950154310, workflowId: CI, status: "completed" },
  ]
  assert.equal(ciState(rollup, ["backend-unit"], HEAD).state, "failed")
  const judged = ciState(rollup, ["backend-unit"], HEAD, false, runs)
  assert.equal(judged.state, "passed")
  assert.deepEqual(
    judged.checks.map((check) => check.name),
    ["backend-unit"],
  )
})

test("이름이 정해지기 전에 취소된 뒤 같은 이름으로 두 번 성공하면 두 실행을 모두 확인한다", () => {
  const rollup = [
    row("merge-hold-${{ matrix.name }}", "머지 보류", "CANCELLED", 10, 1, "2026-12-04T07:38:00Z"),
    row("merge-hold", "머지 보류", "SUCCESS", 11, 2, "2026-12-04T07:39:00Z"),
    row("merge-hold", "머지 보류", "SUCCESS", 12, 3, "2026-12-04T07:40:00Z"),
  ]
  const runs: HeadRun[] = [10, 11, 12].map((id) => ({ id, workflowId: SIZE, status: "completed" }))
  assert.deepEqual(ciState(rollup, ["merge-hold"], HEAD, false, runs), {
    state: "passed",
    checks: [{ name: "merge-hold", status: "COMPLETED", conclusion: "SUCCESS", url: url(12, 3) }],
  })
  assert.equal(ciState([rollup[0], rollup[2]], ["merge-hold"], HEAD, false, runs).state, "pending")
})

// 롤업을 읽은 뒤 새 실행이 끝났지만, 그 체크는 아직 롤업에 없다. 끝났다는 이유만으로 빼면 실패를 놓친다
test("끝난 새 실행의 체크가 롤업에 없으면 취소를 빼지 않고 기다린다", () => {
  const rollup = [row("pr-size", "PR 크기", "CANCELLED", 100, 1), row("unit", "CI", "SUCCESS", 50, 2)]
  const runs: HeadRun[] = [
    { id: 100, workflowId: SIZE, status: "completed" },
    { id: 200, workflowId: SIZE, status: "completed" },
    { id: 50, workflowId: CI, status: "completed" },
  ]
  const rows = [rollup[0], rollup[1]]
  assert.equal(rollupMissesCompletedRun(rows, runs), true)
  const judged = ciState(rollup, ["pr-size"], HEAD, false, runs)
  assert.equal(judged.state, "pending")
  assert.equal(judged.checks.find((check) => check.name === "pr-size")?.status, "QUEUED")
  const arrived = [...rollup, row("pr-size", "PR 크기", "FAILURE", 200, 3)]
  assert.equal(rollupMissesCompletedRun(arrived, runs), false)
  assert.equal(ciState(arrived, ["pr-size"], HEAD, false, runs).state, "failed")
})

// #1203: GitHub 장애로 단계 없이 취소됐고 같은 워크플로의 새 실행은 없다
test("새 실행이 없거나 다른 워크플로의 새 실행뿐이면 취소를 그대로 실패로 센다", () => {
  const cancelled = row("merge-hold", "머지 보류", "CANCELLED", 47237912083, 144722088271)
  const runs: HeadRun[] = [
    { id: 47237912083, workflowId: 435358081, status: "completed" },
    { id: 47237999999, workflowId: CI, status: "queued" },
  ]
  assert.equal(ciState([cancelled], [], HEAD, false, runs).state, "failed")
  // 실행 목록에 없는 run 과 실패(FAILURE)는 건드리지 않는다
  const failure = row("quality", "CI", "FAILURE", 46950094552, 3)
  const newer: HeadRun[] = [
    { id: 46950094552, workflowId: CI, status: "completed" },
    { id: 46950154310, workflowId: CI, status: "queued" },
  ]
  assert.deepEqual(supersedeCancelled([failure], newer), [failure])
  const unknown = row("pr-size", "PR 크기", "CANCELLED", 1, 1)
  assert.deepEqual(supersedeCancelled([unknown], newer), [unknown])
})

// 다른 저장소의 PR: 본문 수정과 push 가 겹쳐 같은 HEAD 에서 머지 보류 워크플로가 두 번 돌았고, 앞 실행은 동시 실행 제한으로 취소됐다.
// 앞 실행의 always() 후속 job 은 체크 결론이 FAILURE 지만 실행 결론은 cancelled 다
test("취소된 실행의 always() 후속 job 실패는 새 실행이 끝나 롤업에 있으면 뺀다", () => {
  const HOLD = 435358081
  // 취소 뒤에 시작한 후속 job 이 새 실행의 job 보다 늦게 시작해, 시작 시각으로 고르면 실패 행이 남는다
  const rollup = [row("merge-hold", "머지 보류", "FAILURE", 47642880987, 1, "2026-12-04T07:40:10Z"), row("merge-hold", "머지 보류", "SUCCESS", 47642880990, 2, "2026-12-04T07:39:50Z")]
  const runs: HeadRun[] = [
    { id: 47642880987, workflowId: HOLD, status: "completed", conclusion: "cancelled" },
    { id: 47642880990, workflowId: HOLD, status: "completed", conclusion: "success" },
  ]
  // 실행 목록이 없으면 시작 시각으로 골라 앞 실행의 실패가 남는다
  assert.equal(ciState(rollup, ["merge-hold"], HEAD).state, "failed")
  const judged = ciState(rollup, ["merge-hold"], HEAD, false, runs)
  assert.equal(judged.state, "passed")
  assert.deepEqual(
    judged.checks.map((check) => check.url),
    [url(47642880990, 2)],
  )
})

// PR 리뷰: run 10 과 run 11 이 돈 뒤 run 10 을 재실행했다. 재실행의 실행 결론은 새 attempt 의 것이라 cancelled 가 아니다
test("앞 run 을 재실행해 실패했으면 run id 가 작아도 그 실패를 숨기지 않는다", () => {
  const HOLD = 435358081
  const rollup = [row("merge-hold", "머지 보류", "FAILURE", 10, 3, "2026-12-04T07:50:00Z"), row("merge-hold", "머지 보류", "SUCCESS", 11, 2, "2026-12-04T07:39:50Z")]
  const runs: HeadRun[] = [
    { id: 10, workflowId: HOLD, status: "completed", conclusion: "failure" },
    { id: 11, workflowId: HOLD, status: "completed", conclusion: "success" },
  ]
  const judged = ciState(rollup, ["merge-hold"], HEAD, false, runs)
  assert.equal(judged.state, "failed")
  assert.deepEqual(
    judged.checks.map((check) => check.url),
    [url(10, 3)],
  )
  // 재실행이 진행 중이면 기다린다
  const running = [{ ...rollup[0], status: "IN_PROGRESS", conclusion: null }, rollup[1]]
  const inProgress: HeadRun[] = [{ ...runs[0], status: "in_progress", conclusion: null }, runs[1]]
  assert.equal(ciState(running, ["merge-hold"], HEAD, false, inProgress).state, "pending")
})

test("취소된 실행의 후속 job 실패는 새 실행이 아직 끝나지 않았으면 실패 대신 기다린다", () => {
  const HOLD = 435358081
  const failure = row("merge-hold", "머지 보류", "FAILURE", 10, 1)
  const runs: HeadRun[] = [
    { id: 10, workflowId: HOLD, status: "completed", conclusion: "cancelled" },
    { id: 11, workflowId: HOLD, status: "in_progress", conclusion: null },
  ]
  assert.equal(rollupMissesCompletedRun([failure], runs), false)
  const judged = ciState([failure], ["merge-hold"], HEAD, false, runs)
  assert.equal(judged.state, "pending")
  assert.equal(judged.checks[0]?.status, "QUEUED")
})

test("실행이 취소되지 않았거나 같은 워크플로의 새 실행이 없으면 후속 job 실패를 그대로 실패로 센다", () => {
  const HOLD = 435358081
  const failure = row("merge-hold", "머지 보류", "FAILURE", 10, 1)
  // 실행 자체가 failure 로 끝났다. 새 실행이 있어도 코드 실패일 수 있어 빼지 않는다
  const failedRun: HeadRun[] = [
    { id: 10, workflowId: HOLD, status: "completed", conclusion: "failure" },
    { id: 11, workflowId: HOLD, status: "completed", conclusion: "success" },
  ]
  assert.equal(ciState([failure], ["merge-hold"], HEAD, false, failedRun).state, "failed")
  // 실행은 취소됐지만 밀어낸 새 실행이 없다(사람이 취소했거나 장애)
  const alone: HeadRun[] = [
    { id: 10, workflowId: HOLD, status: "completed", conclusion: "cancelled" },
    { id: 12, workflowId: CI, status: "completed", conclusion: "success" },
  ]
  assert.equal(ciState([failure], ["merge-hold"], HEAD, false, alone).state, "failed")
})

test("롤업에 Actions 취소나 실패가 있을 때만 실행 목록을 읽는다", () => {
  assert.equal(hasCancelled([row("unit", "CI", "SUCCESS", 1, 1)]), false)
  assert.equal(hasCancelled([{ context: "ci/legacy", state: "ERROR", conclusion: "CANCELLED" }]), false)
  assert.equal(hasCancelled([row("unit", "CI", "CANCELLED", 1, 1)]), true)
  assert.equal(hasCancelled([row("merge-hold", "머지 보류", "FAILURE", 1, 1)]), true)
  assert.equal(hasCancelled(null), false)
})

test("실행 목록을 읽어 run, workflow, status, conclusion 만 남기고 읽지 못하면 null 이다", () => {
  const data = { workflow_runs: [{ id: 2, workflow_id: 9, status: "queued", name: "CI" }, { id: 3, workflow_id: 9, status: "completed", conclusion: "cancelled" }, { id: "x" }] }
  assert.deepEqual(parseHeadRuns(data), [
    { id: 2, workflowId: 9, status: "queued", conclusion: null },
    { id: 3, workflowId: 9, status: "completed", conclusion: "cancelled" },
  ])
  assert.equal(parseHeadRuns({}), null)
  assert.equal(parseHeadRuns(null), null)
})

test("gh 구현의 실행 목록 읽기는 HEAD 별 캐시 열쇠와 30초 공유로 actions/runs?head_sha= 를 부르고 읽지 못하면 실패 값이다", () => {
  const calls: { args: string[]; opts: GhOptions }[] = []
  const reply = (result: GhResult) => (args: string[], opts: GhOptions) => {
    calls.push({ args, opts })
    return result
  }
  const ok = withGhCall(reply({ code: 0, stdout: '{"workflow_runs":[]}', stderr: "", timedOut: false }), () =>
    ghPort.checks.headRuns({ host: "github.com", slug: "o/r" }, HEAD, { cwd: "/repo", refresh: true }),
  )
  assert.deepEqual(ok, { ok: true, value: { workflow_runs: [] } })
  assert.deepEqual(calls[0].args, ["api", "--hostname", "github.com", `repos/o/r/actions/runs?head_sha=${HEAD}&per_page=100`])
  assert.equal(calls[0].opts.cacheKey, JSON.stringify(["head-runs", "github.com", "o/r", HEAD]))
  assert.equal(calls[0].opts.refresh, true)
  assert.equal(typeof calls[0].opts.ttlSeconds === "function" && calls[0].opts.ttlSeconds({ code: 0, stdout: "", stderr: "", timedOut: false }), 30)
  const failed = withGhCall(reply({ code: 1, stdout: "", stderr: "boom", timedOut: false }), () => ghPort.checks.headRuns({ host: "github.com", slug: "o/r" }, HEAD, { cwd: "/repo" }))
  assert.equal(failed.ok, false)
})

test("실패 줄은 허용하지 않은 실패 체크의 이름과 결론을 붙인다", () => {
  const checks = [
    { name: "size-label", status: "COMPLETED", conclusion: "CANCELLED", url: null },
    { name: "merge-hold", status: "COMPLETED", conclusion: "FAILURE", url: null },
    { name: "lint", status: "ERROR", conclusion: null, url: null },
    { name: "unit", status: "COMPLETED", conclusion: "SUCCESS", url: null },
  ]
  assert.equal(failedNames(checks), "size-label(CANCELLED), merge-hold(FAILURE), lint(ERROR)")
  assert.equal(failedNames(checks, ["merge-hold", "lint"]), "size-label(CANCELLED)")
  assert.equal(failedNames([checks[3]]), "")
  assert.equal(failedNames([{ ...checks[1], name: "" }]), "")
})
