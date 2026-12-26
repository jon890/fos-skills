// 묶음이 통과하지 못했을 때(steps/batch-failure.ts)를 큐 하나로 본다.
// CI 가 실패하면 실패한 잡을 한 번 다시 돌리고, 그래도 실패하면 반으로 나눠 원인 PR 만 뺀다.
// 묶음 PR 을 열지 못하거나 머지를 거절하면 나누지 않고 PR 을 원래 상태로 남긴다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { putBatch } from "../../../tests/fixtures/batch-record.ts"
import { recordEvents } from "../../../tests/fixtures/verification-events.ts"
import { batchWorld, FAILED, PASSED } from "../../../tests/helpers/batch-world.ts"
import { stopChildren } from "../../lib/proc.ts"

type World = ReturnType<typeof batchWorld>
const states = (w: World, ...prs: number[]) => prs.map((n) => String(w.pr(n).state))
const heads = (w: World, ...prs: number[]) => prs.map((n) => [w.pr(n).headRefOid, w.pr(n).isDraft, w.remote(`feat/${n}`)])
const FAILED_RUN = [{ ...FAILED[0], detailsUrl: "https://github.com/owner/repo/actions/runs/55/job/1" }]

const names = (w: World, oid: string): string[] => w.git("ls-tree", "-r", "--name-only", oid).split("\n").filter(Boolean)

// 기준 브랜치에 이미 있는 구성 파일은 세지 않는다. 앞 절반을 머지한 뒤의 묶음은 그 파일을 트리에 그대로 가진다
const addedMembers = (w: World, oid: string): string[] => {
  const base = new Set(names(w, w.remote("main")))
  return names(w, oid).filter((file) => /^modules\/m\d+\/a\.ts$/u.test(file) && !base.has(file))
}

function baseRuns(w: World, runs: { id: number; status?: string; conclusion: string | null }[]): void {
  const sha = w.remote("main")
  w.github.state.rest[`repos/owner/repo/commits/${sha}/check-runs?per_page=100`] = {
    total_count: runs.length,
    check_runs: runs.map((run) => ({ id: run.id, name: "Tests", status: run.status ?? "completed", conclusion: run.conclusion })),
  }
}

function baseChecks(w: World, conclusion: string): void {
  baseRuns(w, [{ id: 1, conclusion }])
}

function failsOn(w: World, file: string): void {
  w.checks = (pr) => (names(w, String(pr.headRefOid)).includes(file) ? FAILED : PASSED)
}

const check = (name: string, conclusion: string, run?: number) => ({
  ...PASSED[0],
  name,
  conclusion,
  ...(run === undefined ? {} : { detailsUrl: `https://github.com/owner/repo/actions/runs/${run}/job/1` }),
})

// gh 호출이 실패로 끝난 응답
const refused = (stderr: string) => ({ ok: false as const, failure: { kind: "exit" as const, code: 1, stdout: "", stderr: `${stderr}\n`, command: "gh" } })

// 실행을 읽을 때마다 몇 번째 조회인지 넘겨 답을 정한다. null 이면 읽지 못한 것이다
function onRun(w: World, answer: (nth: number, id: number) => { status: string; run_attempt: number } | null): () => number {
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  let reads = 0
  checks.run = (ref, id, read) => {
    reads += 1
    const row = answer(reads, Number(id))
    if (!row) return refused("HTTP 502")
    w.github.state.runs[String(id)] = row
    return readRun(ref, id, read)
  }
  return () => reads
}

// prs 만 함께 검사한 묶음 PR 번호
function pullOf(w: World, ...prs: number[]): number {
  const found = w.records()[0].past.find((pull) => pull.prs.join() === prs.join())?.pr
  assert.ok(found, `PR ${prs.join(" ")} 만 든 묶음 PR 이 없다`)
  return found
}

// n 의 STOP 줄이 이유와 할 일에 실패한 묶음 PR 번호를 적었는가
function assertFailedPull(stdout: string, n: number, pull: number): void {
  const line = stdout.split("\n").find((one) => one.startsWith(`STOP ${n} `)) ?? ""
  assert.ok(line.includes(`실패 로그는 orch ci log ${pull} 로 본다. 다음: \`orch ci log ${pull}\` 로 원인을 보고 고친 뒤, Draft 면 Ready 로 바꿔 \`orch queue merge ${n}\``), line)
}

// 아무 PR 도 머지되지 않았고 묶음의 흔적이 없는가
function assertUntouched(w: World, before: unknown, main: string, text: string, ...prs: number[]): void {
  assert.deepEqual(
    states(w, ...prs),
    prs.map(() => "OPEN"),
    text,
  )
  assert.deepEqual(heads(w, ...prs), before, text)
  assert.equal(w.remote("main"), main, "기준 브랜치가 바뀌었다")
  assert.deepEqual(w.batchBranches(), [], text)
  assert.deepEqual(
    w.opened.map((n) => w.pr(n).state),
    w.opened.map(() => "CLOSED"),
    text,
  )
}

test("증거가 없는 CI 실패는 혼자 실패한 PR 이 둘이 되면 멈추고 어느 PR 때문인지 적지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6], facts: { 1: { isDraft: true } } })
  const before = heads(w, 1, 2, 3, 4, 5, 6)
  const main = w.remote("main")
  w.checks = () => FAILED
  const after: string[] = []
  w.hook("after-merge", (raw) => {
    after.push(raw)
    return { code: 0 }
  })
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, main, r.text, 1, 2, 3, 4, 5, 6)
  assert.equal(w.opened.length, 4, r.text)
  assert.deepEqual(w.calls("pulls.merge"), [])
  assert.deepEqual(after, [])
  assert.match(r.stdout, /^STOP 1 묶음 \S+ 에서 뺐다: #1 을 혼자 검사해도 실패했지만 기본 브랜치가 정상이라는 증거는 없다/m)
  for (const n of [2, 3, 4, 5, 6]) assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 \\S+ 에서 뺐다: 혼자 실패한 PR 이 둘이고`, "m"))
  assertFailedPull(r.stdout, 1, pullOf(w, 1))
  // 멈춘 이유에는 멈추게 한 묶음, 곧 두 번째로 혼자 실패한 PR 의 묶음 PR 을 적는다
  for (const n of [2, 3, 4, 5, 6]) assertFailedPull(r.stdout, n, pullOf(w, 2))
  assert.doesNotMatch(r.stdout, /이 PR 의 변경 때문이다/)
  assert.match(r.stdout, /^QUEUE-HELD 1 2 3 4 5 6$/m)
  const [record] = w.records()
  assert.equal(
    record.members.every((one) => one.removed?.cause === "ci" && one.removed.notifiedAt !== null),
    true,
  )
  assert.equal(record.stopped?.notifiedAt !== null, true)
  assert.deepEqual([record.phase, record.owner, record.pending, record.current], ["waiting", null, [], null])

  w.checks = () => PASSED
  w.push(1, { "modules/m1/b.ts": "고침\n" })
  for (const n of [3, 4, 5, 6]) w.pr(n).state = "CLOSED"
  await w.run("6")
  assert.equal(w.records().length, 1, "PR 2 가 같은 HEAD 로 열려 있는데 기록을 지웠다")
  w.pr(2).state = "CLOSED"
  await w.run("6")
  assert.deepEqual(w.records(), [])
})

test("실패한 잡을 다시 돌려 통과하면 나누지 않고 모두 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  const checks = w.github.checks
  const rerunFailed = checks.rerunFailed.bind(checks)
  checks.rerunFailed = (ref, run, read) => {
    const result = rerunFailed(ref, run, read)
    const n = w.opened.at(-1)
    if (n) w.pr(n).statusCheckRollup = PASSED
    return result
  }
  const r = await w.run("--batch", "1", "2", "3", "4")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(w.github.state.reruns, ["55"])
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
})

test("다시 돌린 잡이 진행 중이면 옛 실패로 나누지 않고 새 시도가 통과하면 모두 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  let seen = 0
  checks.run = (ref, id, read) => {
    seen += 1
    const attempt = seen < 2 ? 1 : 2
    const status = seen === 1 ? "completed" : seen === 2 ? "in_progress" : "completed"
    w.github.state.runs[String(id)] = { status, run_attempt: attempt }
    if (seen >= 3) {
      const n = w.opened.at(-1)
      if (n) w.pr(n).statusCheckRollup = PASSED
    }
    return readRun(ref, id, read)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.equal(r.code, 0, r.text)
  assert.ok(seen >= 3, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(w.github.state.reruns, ["55"])
  assert.deepEqual(w.github.state.cancelled, [])
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
})

test("묶음 PR 의 체크를 한 번 읽지 못해도 옛 실패로 나누지 않고 새 시도가 통과하면 모두 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  const rollup = checks.rollup.bind(checks)
  let seen = 0
  let missed = false
  checks.run = (ref, id, read) => {
    seen += 1
    const attempt = seen < 2 ? 1 : 2
    const status = seen === 1 ? "completed" : seen === 2 ? "in_progress" : "completed"
    w.github.state.runs[String(id)] = { status, run_attempt: attempt }
    if (seen >= 3) {
      const n = w.opened.at(-1)
      if (n) w.pr(n).statusCheckRollup = PASSED
    }
    return readRun(ref, id, read)
  }
  checks.rollup = (n, head, opts) => {
    if (!missed && w.github.state.reruns.length > 0 && n === String(w.opened.at(-1))) {
      missed = true
      return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "일시 오류\n", command: "gh pr view" } }
    }
    return rollup(n, head, opts)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.equal(r.code, 0, r.text)
  assert.equal(missed, true, r.text)
  assert.ok(seen >= 3, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(w.github.state.reruns, ["55"])
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
})

test("다시 돌린 잡이 이미 실패로 끝났으면 한도까지 기다리지 않고 원인 PR 만 뺀다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = (pr) => (names(w, String(pr.headRefOid)).includes("modules/m1/a.ts") ? FAILED_RUN : PASSED)
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  const reads = new Map<string, number>()
  checks.run = (ref, id, read) => {
    const key = String(id)
    const nth = (reads.get(key) ?? 0) + 1
    reads.set(key, nth)
    // 홀수 조회는 다시 돌리기 직전이다. 짝수는 그 사이 이미 실패로 끝난 다음 시도다. 나뉜 묶음도 같은 실행 번호를 쓴다
    w.github.state.runs[key] = { status: "completed", run_attempt: nth % 2 === 1 ? 1 : 2 }
    return readRun(ref, id, read)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["OPEN", "MERGED", "MERGED", "MERGED"], r.text)
  assert.doesNotMatch(r.stdout, /새 시도를 기다린다/)
  assert.match(r.stdout, /이 PR 의 변경 때문이다/)
})

test("다시 돌린 실행을 읽지 못하면 새 시도가 끝난 것으로 보지 않고, 통과하면 모두 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  // 첫 조회는 다시 돌리기 직전이다. 그 뒤 두 번은 읽지 못한다
  onRun(w, (nth) => {
    if (nth === 1) return { status: "completed", run_attempt: 1 }
    if (nth <= 3) return null
    w.pr(w.opened.at(-1) as number).statusCheckRollup = PASSED
    return { status: "completed", run_attempt: 2 }
  })
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(w.github.state.reruns, ["55"], r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("직전 시도 번호를 모르면 처음 본 끝난 시도를 옛 시도로 보고 새 시도의 결과를 기다린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  // 다시 돌리기 전에는 실행을 읽지 못했다. 다시 돌린 직후에는 GitHub 가 아직 옛 시도를 준다
  onRun(w, (nth) => {
    if (nth === 1) return null
    if (nth <= 3) return { status: "completed", run_attempt: 1 }
    w.pr(w.opened.at(-1) as number).statusCheckRollup = PASSED
    return { status: "completed", run_attempt: 2 }
  })
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

for (const [name, first] of [
  ["끝난 옛 시도", { status: "completed", run_attempt: 1 }],
  ["진행 중인 새 시도", { status: "in_progress", run_attempt: 2 }],
] as const) {
  test(`직전 시도 번호를 모르고 ${name}를 먼저 봤어도 새 시도가 실패로 끝나면 한도까지 기다리지 않는다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2] })
    w.checks = (_pr, index) => (index === 0 ? FAILED_RUN : PASSED)
    const reads = onRun(w, (nth) => {
      if (nth === 1) return null
      return nth === 2 ? first : { status: "completed", run_attempt: 2 }
    })
    const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
    assert.match(r.stdout, /BATCH-SPLIT \S+ 1 \| 2/)
    assert.equal(reads(), 3, r.text)
  })
}

test("다시 돌린 잡이 통과했으면 실행 상태를 읽지 못해도 더 기다리지 않고 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  const reads = onRun(w, (nth) => {
    if (nth === 1) return { status: "completed", run_attempt: 1 }
    if (nth === 3) w.pr(w.opened.at(-1) as number).statusCheckRollup = PASSED
    return null
  })
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(reads(), 3, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("기준 브랜치를 합친 새 커밋이 실패하면 그 커밋의 실패한 잡을 한 번 더 돌린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  const repos = w.github.repos
  const behindBy = repos.behindBy.bind(repos)
  let moved = false
  repos.behindBy = (ref, base, head) => {
    const batchPr = w.opened.at(-1)
    if (!moved && batchPr !== undefined && w.pr(batchPr).headRefOid === head) {
      moved = true
      w.pushMain({ "src/later.ts": "나중\n" })
    }
    w.git("fetch", "-q", "origin", base)
    w.github.state.behind[`${base}...${head}`] = w.git("rev-list", "--count", `${head}..origin/${base}`)
    return behindBy(ref, base, head)
  }
  const checks = w.github.checks
  const rerunFailed = checks.rerunFailed.bind(checks)
  checks.rerunFailed = (ref, run, read) => {
    const result = rerunFailed(ref, run, read)
    const n = w.opened.at(-1)
    if (n) w.pr(n).statusCheckRollup = PASSED
    return result
  }
  const r = await w.run("--batch", "--require-up-to-date", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.equal(r.code, 0, r.text)
  assert.equal(moved, true, r.text)
  assert.deepEqual(w.github.state.reruns, ["55", "55"], r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
  assert.equal(w.opened.length, 1, r.text)
})

test("기준 커밋도 같은 체크가 실패하면 원인으로 적지 않고 멈춘다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  const before = heads(w, 1, 2, 3, 4)
  const main = w.remote("main")
  baseChecks(w, "failure")
  w.checks = () => FAILED
  const r = await w.run("--batch", "1", "2", "3", "4")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, main, r.text, 1, 2, 3, 4)
  assert.equal(w.opened.length, 1, r.text)
  assert.match(r.stdout, /기본 브랜치가 깨졌다/)
  for (const n of [1, 2, 3, 4]) assertFailedPull(r.stdout, n, pullOf(w, 1, 2, 3, 4))
  assert.doesNotMatch(r.stdout, /이 PR 의 변경 때문이다/)
  assert.match(w.records()[0].stopped?.reason ?? "", /기본 브랜치가 깨졌다/)
})

test("기준 커밋의 실패가 체크 실행이 아니라 커밋 상태에만 있어도 멈춘다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  baseRuns(w, [])
  w.github.state.commitStatuses[w.remote("main")] = { state: "failure", statuses: [{ context: "Tests", state: "failure" }] }
  w.checks = () => FAILED
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  assert.match(r.stdout, /기본 브랜치가 깨졌다/)
  assert.equal(w.opened.length, 1, r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
})

test("--allow-fail 체크는 기준 커밋에서 실패해도 묶음을 멈추지 않고 PR 탓의 이유에도 적지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.github.state.rest[`repos/owner/repo/commits/${w.remote("main")}/check-runs?per_page=100`] = {
    total_count: 2,
    check_runs: [
      { id: 1, name: "Tests", status: "completed", conclusion: "success" },
      { id: 2, name: "Flaky", status: "completed", conclusion: "failure" },
    ],
  }
  w.checks = (pr) => [check("Flaky", "FAILURE"), ...(names(w, String(pr.headRefOid)).includes("modules/m1/a.ts") ? FAILED : PASSED)]
  const r = await w.run("--batch", "--allow-fail", "Flaky", "1", "2")
  assert.deepEqual(states(w, 1, 2), ["OPEN", "MERGED"], r.text)
  assert.doesNotMatch(r.stdout, /기본 브랜치가 깨졌다/)
  assert.match(r.stdout, /^STOP 1 .*실패한 체크: Tests\. /m)
})

for (const bad of [1, 2, 3, 4]) {
  test(`네 PR 가운데 #${bad} 만 CI 를 깨면 그 PR 만 남고 나머지는 머지된다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2, 3, 4] })
    failsOn(w, `modules/m${bad}/a.ts`)
    const r = await w.run("--batch", "1", "2", "3", "4")
    assert.equal(r.code, 1, r.text)
    assert.deepEqual(
      states(w, 1, 2, 3, 4),
      [1, 2, 3, 4].map((n) => (n === bad ? "OPEN" : "MERGED")),
      r.text,
    )
    assert.deepEqual(w.batchBranches(), [], r.text)
    assertFailedPull(r.stdout, bad, pullOf(w, bad))
  })
}

test("따로는 통과하고 함께면 실패하면 앞 PR 을 머지하고 뒤 PR 이유에 앞 번호를 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (pr) => {
    const files = names(w, String(pr.headRefOid))
    return files.includes("modules/m1/a.ts") && files.includes("modules/m2/a.ts") ? FAILED : PASSED
  }
  const r = await w.run("--batch", "1", "2")
  assert.deepEqual(states(w, 1, 2), ["MERGED", "OPEN"], r.text)
  assert.match(r.stdout, /^STOP 2 묶음 \S+ 에서 뺐다: #1 과 함께 있으면 실패한다\. #2 을 혼자 검사해도 실패했다\. #1 은 먼저 머지했다/m)
  assert.match(r.stdout, /이 PR 의 변경 때문이다/)
  assertFailedPull(r.stdout, 2, pullOf(w, 2))
})

test("기준 커밋이 체크를 통과했을 때만 그 PR 의 변경 때문이라고 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  baseChecks(w, "success")
  failsOn(w, "modules/m1/a.ts")
  const r = await w.run("--batch", "1", "2")
  assert.deepEqual(states(w, 1, 2), ["OPEN", "MERGED"], r.text)
  assert.match(r.stdout, /^STOP 1 .*이 PR 의 변경 때문이다/m)
})

test("기준 커밋이 통과한 체크에서 둘 다 혼자 실패하면 멈추지 않고 둘 다 그 PR 의 변경 때문이라고 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  baseChecks(w, "success")
  w.checks = () => FAILED
  const r = await w.run("--batch", "1", "2")
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  assert.match(r.stdout, /^STOP 1 .*이 PR 의 변경 때문이다/m)
  assert.match(r.stdout, /^STOP 2 .*이 PR 의 변경 때문이다/m)
  assert.equal(w.records()[0].stopped, null)
})

test("기준 커밋의 체크를 일부만 읽었으면 보인 성공을 증거로 쓰지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  baseChecks(w, "success")
  const body = w.github.state.rest[`repos/owner/repo/commits/${w.remote("main")}/check-runs?per_page=100`] as { total_count: number }
  // 100개만 받았다. 나머지에 같은 이름의 최신 실패가 있을 수 있다
  body.total_count = 120
  w.checks = () => FAILED
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  assert.doesNotMatch(r.stdout, /이 PR 의 변경 때문이다/)
  assert.match(r.stdout, /^STOP 2 .*혼자 실패한 PR 이 둘이고/m)
})

test("기준 커밋의 체크가 건너뛰기면 그 체크만으로는 PR 의 변경 때문이라고 적지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  baseChecks(w, "skipped")
  w.checks = () => FAILED
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  assert.match(r.stdout, /^STOP 1 .*증거는 없다/m)
  assert.doesNotMatch(r.stdout, /이 PR 의 변경 때문이다/)
  assert.doesNotMatch(r.stdout, /기준 커밋에서도 같은 체크가 실패했다/)
})

test("기준 커밋의 최신 체크가 성공이면 옛 실패로 멈추지 않고 원인 PR 만 뺀다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  baseRuns(w, [
    { id: 1, conclusion: "failure" },
    { id: 2, conclusion: "success" },
  ])
  failsOn(w, "modules/m1/a.ts")
  const r = await w.run("--batch", "1", "2", "3", "4")
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["OPEN", "MERGED", "MERGED", "MERGED"], r.text)
  assert.match(r.stdout, /^STOP 1 .*이 PR 의 변경 때문이다/m)
  assert.doesNotMatch(r.stdout, /기본 브랜치가 깨졌다/)
})

test("GitHub 가 최신 체크를 먼저 줘도 뒤에 온 옛 실패로 멈추지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  baseRuns(w, [
    { id: 2, conclusion: "success" },
    { id: 1, conclusion: "failure" },
  ])
  failsOn(w, "modules/m1/a.ts")
  const r = await w.run("--batch", "1", "2")
  assert.deepEqual(states(w, 1, 2), ["OPEN", "MERGED"], r.text)
  assert.doesNotMatch(r.stdout, /기본 브랜치가 깨졌다/)
})

test("기준 커밋의 최신 체크가 실패면 옛 성공이 있어도 멈춘다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  const before = heads(w, 1, 2, 3, 4)
  const main = w.remote("main")
  baseRuns(w, [
    { id: 1, conclusion: "success" },
    { id: 2, conclusion: "failure" },
  ])
  w.checks = () => FAILED
  const r = await w.run("--batch", "1", "2", "3", "4")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, main, r.text, 1, 2, 3, 4)
  assert.equal(w.opened.length, 1, r.text)
  assert.match(r.stdout, /기본 브랜치가 깨졌다/)
})

test("기준 커밋의 최신 체크가 아직 돌고 있으면 옛 실패로 멈추지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  baseRuns(w, [
    { id: 1, conclusion: "failure" },
    { id: 2, status: "in_progress", conclusion: "failure" },
  ])
  w.checks = () => FAILED
  const r = await w.run("--batch", "1", "2", "3", "4")
  assert.equal(r.code, 1, r.text)
  assert.ok(w.opened.length > 1, r.text)
  assert.doesNotMatch(r.stdout, /기준 커밋에서도 같은 체크가 실패했다/)
})

test("뒤 묶음이 같은 기준 커밋을 통과하면 빼는 이유에 그 PR 의 변경이라고 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  failsOn(w, "modules/m1/a.ts")
  const r = await w.run("--batch", "1", "2", "3", "4")
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["OPEN", "MERGED", "MERGED", "MERGED"], r.text)
  assert.match(r.stdout, /^STOP 1 .*이 PR 의 변경 때문이다/m)
})

test("머지하지 못한 묶음에서 통과한 체크는 기본 브랜치가 정상이라는 증거로 적지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  // 함께 검사한 묶음은 Lint 만 실패하고, 하나씩 검사하면 Tests 가 실패한다
  w.checks = (_pr, index) => (index === 0 ? [check("Tests", "SUCCESS"), check("Lint", "FAILURE")] : FAILED)
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  assert.doesNotMatch(r.stdout, /이 PR 의 변경 때문이다/)
  assert.match(r.stdout, /^STOP 2 .*혼자 실패한 PR 이 둘이고/m)
  assert.deepEqual(w.records()[0].evidence, [])
})

test("기준 커밋을 만든 묶음이 건너뛴 체크는 더 앞 묶음의 통과로 대신하지 않고, 증거 없이 둘이 실패하면 멈춘다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6, 7, 8] })
  const both = [check("Tests", "SUCCESS"), check("Lint", "SUCCESS")]
  const noLint = [check("Tests", "SUCCESS"), check("Lint", "SKIPPED")]
  const lintFails = [check("Tests", "SUCCESS"), check("Lint", "FAILURE")]
  // 1~4 통과, 5~8 실패, 5와 6 은 Lint 를 건너뛰고 통과, 그 뒤 7과 8 은 함께도 혼자도 Lint 가 실패한다
  w.checks = (_pr, index) => [both, lintFails, noLint][index] ?? lintFails
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6", "7", "8")
  assert.deepEqual(states(w, 1, 2, 3, 4, 5, 6, 7, 8), ["MERGED", "MERGED", "MERGED", "MERGED", "MERGED", "MERGED", "OPEN", "OPEN"], r.text)
  assert.doesNotMatch(r.stdout, /이 PR 의 변경 때문이다/)
  assert.match(w.records()[0].stopped?.reason ?? "", /혼자 실패한 PR 이 둘이고/)
  assert.doesNotMatch(r.stdout, /^STOP [1-6] /m, "이미 머지한 PR 을 뺐다고 알렸다")
})

test("머지한 묶음의 통과한 체크를 다시 읽지 못해도 뒤 묶음을 이어서 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  const { checks } = w.github
  const rollup = checks.rollup.bind(checks)
  let missed = 0
  checks.rollup = (n, head, opts) => {
    if (n !== String(w.opened[0]) || w.pr(w.opened[0]).state !== "MERGED") return rollup(n, head, opts)
    missed += 1
    return refused("HTTP 502")
  }
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.ok(missed > 0, r.text)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 5, 6), ["MERGED", "MERGED"], r.text)
})

test("실행이 끝나기 전에는 실패한 잡을 다시 돌리지 않고, 끝난 뒤 다시 돌려 통과하면 모두 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "in_progress", run_attempt: 1 }
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  const rerunFailed = checks.rerunFailed.bind(checks)
  let polls = 0
  checks.run = (ref, id, read) => {
    polls += 1
    if (polls >= 3) w.github.state.runs[String(id)] = { status: "completed", run_attempt: 1 }
    return readRun(ref, id, read)
  }
  checks.rerunFailed = (ref, run, read) => {
    const row = w.github.state.runs[String(run)] as { status?: string } | undefined
    if (row?.status !== "completed") return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "This workflow is already running (HTTP 403)\n", command: "gh" } }
    const result = rerunFailed(ref, run, read)
    w.github.state.runs[String(run)] = { status: "completed", run_attempt: 2 }
    const n = w.opened.at(-1)
    if (n) w.pr(n).statusCheckRollup = PASSED
    return result
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.equal(r.code, 0, r.text)
  assert.ok(polls >= 3, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
  assert.deepEqual(w.github.state.reruns, ["55"], r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.match(r.stdout, /실행이 끝나기를 기다린다/)
})

test("실행이 끝나는 동안 실패가 사라지면 다시 돌리지 않고 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "in_progress", run_attempt: 1 }
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  let polls = 0
  checks.run = (ref, id, read) => {
    polls += 1
    if (polls >= 2) {
      w.github.state.runs[String(id)] = { status: "completed", run_attempt: 1 }
      const n = w.opened.at(-1)
      if (n) w.pr(n).statusCheckRollup = PASSED
    }
    return readRun(ref, id, read)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
  assert.deepEqual(w.github.state.reruns, [], r.text)
  assert.match(r.stdout, /실행이 끝나기를 기다린다/)
})

test("실행이 끝나는 동안 실패한 실행이 바뀌면 처음 본 실행이 아니라 지금 실패한 실행을 다시 돌린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  onRun(w, (nth, id) => {
    if (nth === 1) return { status: "in_progress", run_attempt: 1 }
    if (nth === 2) w.pr(w.opened.at(-1) as number).statusCheckRollup = [check("Tests", "FAILURE", 66)]
    return { status: "completed", run_attempt: w.github.state.reruns.includes(String(id)) ? 2 : 1 }
  })
  const checks = w.github.checks
  const rerunFailed = checks.rerunFailed.bind(checks)
  checks.rerunFailed = (ref, run, read) => {
    if (run === 66) w.pr(w.opened.at(-1) as number).statusCheckRollup = PASSED
    return rerunFailed(ref, run, read)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.deepEqual(w.github.state.reruns, ["66"], r.text)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("실행이 끝난 뒤 다시 돌릴 수 없는 외부 체크만 실패로 남으면 다시 돌리지 않고 나눈다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (_pr, index) => (index === 0 ? FAILED_RUN : PASSED)
  onRun(w, (nth) => {
    if (nth === 1) return { status: "in_progress", run_attempt: 1 }
    w.pr(w.opened[0]).statusCheckRollup = [check("Tests", "SUCCESS", 55), check("외부 검사", "FAILURE")]
    return { status: "completed", run_attempt: 1 }
  })
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.match(r.stdout, /BATCH-SPLIT \S+ 1 \| 2/)
  assert.deepEqual(w.github.state.reruns, [], r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("재실행 기록은 요청 전에 남고, 요청 직전에 꺼져도 같은 잡을 다시 돌리지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  w.killAt((method, _args, when) => method === "checks.rerunFailed" && when === "before")
  const first = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.match(first.stderr, /큐가 죽었다/, first.text)
  const rerun = w.records()[0]?.current?.rerun
  assert.deepEqual(rerun?.runs, [55], first.text)
  assert.deepEqual(w.github.state.reruns, [], first.text)
  const second = await w.run("--batch-resume", w.records()[0].id, "--poll-min-sec", "1", "--check-timeout", "1")
  // 꺼진 묶음 PR 은 같은 잡을 또 돌리지 않는다. 나눈 뒤의 새 묶음은 각자 한 번 다시 돌릴 수 있다
  const splitAt = second.stdout.indexOf("BATCH-SPLIT")
  assert.ok(splitAt >= 0, second.text)
  assert.equal(second.stdout.slice(0, splitAt).includes("한 번 다시 돌린다"), false, second.text)
  assert.match(second.stdout, /새 시도를 기다린다/)
})

test("다시 돌린 직후에 꺼져도 이어받은 큐는 옛 실패로 나누지 않고 새 시도를 기다려 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  w.killAt((method, args, when) => method === "checks.run" && when === "before" && w.github.state.reruns.length > 0 && args.length > 0)
  const first = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.match(first.stderr, /큐가 죽었다/, first.text)
  assert.deepEqual(w.github.state.reruns, ["55"], first.text)
  onRun(w, (nth) => {
    if (nth < 3) return { status: "in_progress", run_attempt: 2 }
    w.pr(w.opened[0]).statusCheckRollup = PASSED
    return { status: "completed", run_attempt: 2 }
  })
  const second = await w.run("--batch-resume", w.records()[0].id, "--poll-min-sec", "1", "--check-timeout", "1")
  assert.equal(second.code, 0, second.text)
  assert.doesNotMatch(second.stdout, /BATCH-SPLIT/)
  assert.deepEqual(w.github.state.reruns, ["55"], second.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], second.text)
})

test("다시 돌리기 전에 구성 PR 이 빠지면 다시 돌리지 않고 남은 PR 을 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "in_progress", run_attempt: 1 }
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  let polls = 0
  checks.run = (ref, id, read) => {
    polls += 1
    if (polls === 1) {
      const record = w.records()[0]
      const members = record.members.map((one) =>
        one.pr === 2 ? { ...one, removed: { reason: "수정 요청을 받았다", at: record.createdAt, notifiedAt: null, cause: "other" as const, after: [] } } : one,
      )
      putBatch(w.orch, { ...record, members })
      w.checks = () => PASSED
    }
    return readRun(ref, id, read)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.deepEqual(w.github.state.reruns, [], r.text)
  assert.equal(polls, 1, "구성 PR 이 빠졌는데 실행이 끝나기를 더 기다렸다")
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.equal(String(w.pr(2).state), "OPEN", r.text)
  assert.deepEqual(states(w, 1, 3, 4), ["MERGED", "MERGED", "MERGED"], r.text)
})

test("다시 돌린 뒤 구성 PR 에 새 커밋이 올라오면 새 시도를 기다리지 않고 남은 PR 을 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  w.checks = (_pr, index) => (index === 0 ? FAILED_RUN : PASSED)
  const reads = onRun(w, (nth) => ({ status: nth === 1 ? "completed" : "in_progress", run_attempt: nth === 1 ? 1 : 2 }))
  const checks = w.github.checks
  const rerunFailed = checks.rerunFailed.bind(checks)
  checks.rerunFailed = (ref, run, read) => {
    w.push(2, { "modules/m2/b.ts": "더\n" })
    return rerunFailed(ref, run, read)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2", "3")
  assert.equal(reads(), 1, r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.match(r.stdout, /^STOP 2 .*맡긴 뒤 HEAD 가 바뀌었다/m)
})

test("다시 돌려 통과한 묶음 PR 의 머지가 거절되면 구성 PR 을 모두 알리고 묶음을 치운다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const before = heads(w, 1, 2)
  w.checks = () => FAILED_RUN
  onRun(w, (nth) => {
    if (nth > 1) w.pr(w.opened[0]).statusCheckRollup = PASSED
    return { status: "completed", run_attempt: nth === 1 ? 1 : 2 }
  })
  w.github.failNext("pulls.merge", { kind: "exit", code: 1, stderr: "GraphQL: Pull Request is not mergeable (mergePullRequest)" })
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(w.github.state.reruns, ["55"], r.text)
  for (const n of [1, 2]) assert.match(r.stdout, new RegExp(`^STOP ${n} .*머지 실패`, "m"))
  assertUntouched(w, before, w.git("rev-parse", "main"), r.text, 1, 2)
})

const RUNNING = [{ ...FAILED_RUN[0], status: "IN_PROGRESS", conclusion: null }]

test("실패가 안 보인 재확인은 재실행 한 번으로 세지 않고, 실패가 다시 보이면 한 번 다시 돌린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  const checks = w.github.checks
  const rollup = checks.rollup.bind(checks)
  const readRun = checks.run.bind(checks)
  const rerunFailed = checks.rerunFailed.bind(checks)
  let sawRun = false
  let blanked = false
  checks.run = (ref, id, read) => {
    sawRun = true
    return readRun(ref, id, read)
  }
  checks.rollup = (n, head, opts) => {
    if (sawRun && !blanked && n === String(w.opened.at(-1))) {
      blanked = true
      return { ok: true, value: { statusCheckRollup: RUNNING, headRefOid: head } }
    }
    return rollup(n, head, opts)
  }
  checks.rerunFailed = (ref, run, read) => {
    const result = rerunFailed(ref, run, read)
    const opened = w.opened.at(-1)
    if (opened) w.pr(opened).statusCheckRollup = PASSED
    return result
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2", "3", "4")
  assert.equal(blanked, true, r.text)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
  assert.deepEqual(w.github.state.reruns, ["55"], r.text)
  assert.doesNotMatch(r.stdout, /한 번보다 더 다시 돌리려 했다/)
})

test("다시 돌리기 직전 롤업을 한 번 못 읽어도 알고 있는 실패를 다시 돌린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  const checks = w.github.checks
  const rollup = checks.rollup.bind(checks)
  const readRun = checks.run.bind(checks)
  const rerunFailed = checks.rerunFailed.bind(checks)
  let sawRun = false
  let missed = false
  checks.run = (ref, id, read) => {
    sawRun = true
    return readRun(ref, id, read)
  }
  checks.rollup = (n, head, opts) => {
    if (sawRun && !missed && n === String(w.opened.at(-1))) {
      missed = true
      return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "일시 오류\n", command: "gh pr view" } }
    }
    return rollup(n, head, opts)
  }
  checks.rerunFailed = (ref, run, read) => {
    const result = rerunFailed(ref, run, read)
    const opened = w.opened.at(-1)
    if (opened) w.pr(opened).statusCheckRollup = PASSED
    return result
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2", "3", "4")
  assert.equal(missed, true, r.text)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
  assert.deepEqual(w.github.state.reruns, ["55"], r.text)
})

test("기다리는 동안 기준 커밋이 성공하면 기다리기 전의 실패로 멈추지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  baseChecks(w, "failure")
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "in_progress", run_attempt: 1 }
  const repos = w.github.repos
  const rest = repos.rest.bind(repos)
  let reads = 0
  repos.rest = ((host, apiPath, read, refresh) => {
    if (String(apiPath).includes("/check-runs")) {
      reads += 1
      if (reads >= 2) baseChecks(w, "success")
    }
    return rest(host, apiPath, read, refresh)
  }) as typeof repos.rest
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.ok(reads >= 2, r.text)
  assert.doesNotMatch(r.stdout, /기본 브랜치가 깨졌다/, r.text)
  assert.match(r.stdout, /BATCH-SPLIT|이 PR 의 변경 때문이다/)
})

test("마지막 PR 을 기다리는 동안 기준 커밋이 통과하고 재실행이 거절되면 앞서 빠진 PR 의 이유도 그 증거로 다시 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (_pr, index) => (index === 2 ? FAILED_RUN : FAILED)
  onRun(w, (nth) => {
    // 세 번째 묶음(PR 2 혼자)의 실행을 기다리는 사이 기준 커밋의 체크가 끝난다
    if (nth === 2) baseChecks(w, "success")
    return { status: nth === 1 ? "in_progress" : "completed", run_attempt: 1 }
  })
  w.github.checks.rerunFailed = () => refused("HTTP 403")
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  assert.match(r.stdout, /^STOP 1 .*이 PR 의 변경 때문이다/m)
  assert.match(r.stdout, /^STOP 2 .*이 PR 의 변경 때문이다/m)
})

test("재실행 요청이 모두 거절되면 새 시도를 기다리지 않고 나눈다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  w.github.checks.rerunFailed = () => ({ ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "HTTP 403\n", command: "gh" } })
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.equal(r.code, 1, r.text)
  assert.match(r.stdout, /BATCH-SPLIT/)
  assert.doesNotMatch(r.stdout, /새 시도를 기다린다/)
  assert.deepEqual(w.github.state.reruns, [], r.text)
  // 요청 전에 남긴 기록은 거절 뒤에도 남는다. 지워지면 다음 큐가 같은 잡을 또 돌린다
  const noted = w.records()[0]?.past.find((pull) => pull.rerun)
  assert.deepEqual(noted?.rerun?.runs, [55], r.text)
  assert.equal((noted?.rerun as { before?: Record<string, number> } | undefined)?.before?.["55"], 1, r.text)
})

test("재실행 응답을 못 받아도 시도 번호가 올라가면 새 시도를 기다린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  let higherReads = 0
  checks.run = (ref, id, read) => {
    const row = w.github.state.runs[String(id)] as { status?: string; run_attempt?: number } | undefined
    if (row?.run_attempt === 2) {
      higherReads += 1
      if (higherReads >= 3) {
        w.github.state.runs[String(id)] = { status: "completed", run_attempt: 2 }
        const n = w.opened.at(-1)
        if (n) w.pr(n).statusCheckRollup = PASSED
      }
    }
    return readRun(ref, id, read)
  }
  checks.rerunFailed = () => {
    w.github.state.runs["55"] = { status: "in_progress", run_attempt: 2 }
    return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "HTTP 502\n", command: "gh" } }
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2", "3", "4")
  assert.equal(r.code, 0, r.text)
  assert.match(r.stdout, /새 시도를 기다린다/)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.deepEqual(w.github.state.reruns, [], r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
})

test("일부 실행만 다시 돌렸으면 거절된 실행의 새 시도는 기다리지 않는다", async (t) => {
  const both = [
    { ...FAILED[0], name: "Tests", detailsUrl: "https://github.com/owner/repo/actions/runs/55/job/1" },
    { ...FAILED[0], name: "Lint", detailsUrl: "https://github.com/owner/repo/actions/runs/66/job/2" },
  ]
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => both
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  w.github.state.runs["66"] = { status: "completed", run_attempt: 1 }
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  const rerunFailed = checks.rerunFailed.bind(checks)
  let polls = 0
  checks.run = (ref, id, read) => {
    polls += 1
    return readRun(ref, id, read)
  }
  checks.rerunFailed = (ref, run, read) => {
    if (run === 66) return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "HTTP 403\n", command: "gh" } }
    const result = rerunFailed(ref, run, read)
    const row = w.github.state.runs["55"] as { run_attempt?: number } | undefined
    w.github.state.runs["55"] = { status: "completed", run_attempt: (row?.run_attempt ?? 1) + 1 }
    const n = w.opened.at(-1)
    if (n) w.pr(n).statusCheckRollup = [both[1]]
    return result
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.ok(polls < 40, `${polls} ${r.text}`)
  assert.doesNotMatch(r.stdout, /끝나지 않았다/)
  assert.equal(w.github.state.reruns.includes("66"), false, r.text)
  assert.equal(w.github.state.reruns.includes("55"), true, r.text)
  assert.deepEqual((w.records()[0]?.past[0]?.rerun as { skipped?: number[] } | null)?.skipped, [66], r.text)
})

test("재실행 응답을 모두 못 받았고 한 실행만 시도 번호가 올라갔으면 오르지 않은 실행의 새 시도는 기다리지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (_pr, index) => (index === 0 ? [check("Tests", "FAILURE", 55), check("Lint", "FAILURE", 66)] : PASSED)
  const asked: number[] = []
  const reads = onRun(w, (_nth, id) => ({ status: "completed", run_attempt: id === 55 && asked.length > 0 ? 2 : 1 }))
  w.github.checks.rerunFailed = (_ref, run) => {
    asked.push(Number(run))
    return refused("HTTP 502")
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.deepEqual(asked, [55, 66], r.text)
  assert.ok(reads() < 10, `오지 않을 새 시도를 기다렸다(${reads()})`)
  assert.match(r.stdout, /BATCH-SPLIT/)
})

test("실행을 읽지 못한 재실행 거절은 바로 나누지 않고 실행이 끝난 뒤에 다시 돌린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = () => FAILED_RUN
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  const rerunFailed = checks.rerunFailed.bind(checks)
  let rejected = false
  checks.run = (ref, id, read) => {
    if (!rejected) return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "HTTP 502\n", command: "gh" } }
    if (!w.github.state.runs[String(id)]) w.github.state.runs[String(id)] = { status: "completed", run_attempt: 1 }
    return readRun(ref, id, read)
  }
  checks.rerunFailed = (ref, run, read) => {
    rejected = true
    const row = w.github.state.runs[String(run)] as { status?: string } | undefined
    if (row?.status !== "completed") return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "HTTP 403\n", command: "gh" } }
    const result = rerunFailed(ref, run, read)
    w.github.state.runs[String(run)] = { status: "completed", run_attempt: 2 }
    const n = w.opened.at(-1)
    if (n) w.pr(n).statusCheckRollup = PASSED
    return result
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2", "3", "4")
  assert.equal(r.code, 0, r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.deepEqual(w.github.state.reruns, ["55"], r.text)
  assert.deepEqual(w.github.state.cancelled, [], r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)
})

test("재실행이 거절되고 실행도 읽지 못하면 다시 읽힐 때까지 재실행을 되풀이해 요청하지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  // 첫 조회와 거절 직후 확인을 포함해 다섯 번은 읽지 못한다
  const reads = onRun(w, (nth) => (nth <= 5 ? null : { status: "completed", run_attempt: 1 }))
  const checks = w.github.checks
  const rerunFailed = checks.rerunFailed.bind(checks)
  let asked = 0
  let readBefore = 0
  checks.rerunFailed = (ref, run, read) => {
    asked += 1
    if (asked !== 2) return refused("HTTP 403")
    readBefore = reads()
    w.pr(w.opened.at(-1) as number).statusCheckRollup = PASSED
    return rerunFailed(ref, run, read)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.equal(asked, 2, r.text)
  assert.ok(readBefore > 5, `실행을 읽기 전에 다시 요청했다(${readBefore})`)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("재실행이 거절된 실행을 기다리는 시간 안에 끝내 읽지 못하면 다시 요청하지 않고 나눈다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (_pr, index) => (index === 0 ? FAILED_RUN : PASSED)
  onRun(w, () => null)
  let asked = 0
  w.github.checks.rerunFailed = () => {
    asked += 1
    // 거절을 끝없이 되풀이하면 여기서 끊어 요청한 횟수로 실패하게 한다
    if (asked > 5) throw new Error("재실행을 되풀이해 요청한다")
    return refused("HTTP 403")
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.equal(asked, 1, r.text)
  assert.match(r.stdout, /BATCH-SPLIT \S+ 1 \| 2/)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("재실행이 모두 거절됐고 시도 번호를 일부 실행만 읽었으면 거절로 보고 다시 요청하지 않고 나눈다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (_pr, index) => (index === 0 ? [check("Tests", "FAILURE", 55), check("Lint", "FAILURE", 66)] : PASSED)
  onRun(w, (nth, id) => (id === 66 && nth <= 4 ? null : { status: "completed", run_attempt: 1 }))
  const asked: number[] = []
  w.github.checks.rerunFailed = (_ref, run) => {
    asked.push(Number(run))
    return refused("HTTP 403")
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.deepEqual(asked, [55, 66], r.text)
  assert.match(r.stdout, /BATCH-SPLIT \S+ 1 \| 2/)
})

test("거절된 재실행의 실행이 끝나기를 기다리다 꺼져도 다시 돌린 것으로 적어 두지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  const { checks } = w.github
  const readRun = checks.run.bind(checks)
  let asked = 0
  let after = 0
  checks.rerunFailed = () => {
    asked += 1
    return refused("HTTP 403")
  }
  // 거절 직후 한 번은 시도 번호를 확인하는 조회다. 그다음부터가 실행이 끝나기를 기다리는 조회다
  checks.run = (ref, id, read) => (asked > 0 && ++after === 2 ? readRun(ref, id, read) : refused("HTTP 502"))
  w.killAt((method, _args, when) => method === "checks.run" && when === "before")
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.match(r.stderr, /큐가 죽었다/, r.text)
  assert.equal(asked, 1)
  assert.deepEqual([w.records()[0]?.current?.prs, w.records()[0]?.current?.rerun], [[1, 2], null])
})

test("실패가 사라졌다가 다른 체크가 실패해도 재실행 한 번을 넘겼다고 멈추지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "in_progress", run_attempt: 1 }
  const checks = w.github.checks
  const readRun = checks.run.bind(checks)
  const rollup = checks.rollup.bind(checks)
  const rerunFailed = checks.rerunFailed.bind(checks)
  let polls = 0
  let passedReads = 0
  checks.run = (ref, id, read) => {
    polls += 1
    if (polls === 2) {
      w.github.state.runs[String(id)] = { status: "completed", run_attempt: 1 }
      const n = w.opened.at(-1)
      if (n) w.pr(n).statusCheckRollup = PASSED
    }
    return readRun(ref, id, read)
  }
  checks.rollup = (...args) => {
    if (polls >= 2) {
      passedReads += 1
      const n = w.opened.at(-1)
      if (passedReads === 2 && n) w.pr(n).statusCheckRollup = [{ ...FAILED[0], name: "Lint", detailsUrl: "https://github.com/owner/repo/actions/runs/55/job/1" }]
    }
    return rollup(...args)
  }
  checks.rerunFailed = (ref, run, read) => {
    const result = rerunFailed(ref, run, read)
    w.github.state.runs[String(run)] = { status: "completed", run_attempt: 2 }
    const n = w.opened.at(-1)
    if (n) w.pr(n).statusCheckRollup = PASSED
    return result
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.doesNotMatch(r.stdout, /한 번보다 더 다시 돌리려 했다/)
  assert.deepEqual(w.github.state.reruns, ["55"], r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("실패한 체크가 없어졌다 나타나기를 한도보다 더 반복하면 큐가 멈춘다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  const checks = w.github.checks
  const rollup = checks.rollup.bind(checks)
  const readRun = checks.run.bind(checks)
  let arm = false
  let blanks = 0
  checks.run = (ref, id, read) => {
    arm = true
    return readRun(ref, id, read)
  }
  checks.rollup = (n, head, opts) => {
    if (arm && n === String(w.opened.at(-1))) {
      arm = false
      blanks += 1
      return { ok: true, value: { statusCheckRollup: PASSED, headRefOid: head } }
    }
    return rollup(n, head, opts)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.ok(blanks > 2 && blanks < 8, `${blanks}\n${r.text}`)
  assert.match(r.text, /없어졌다 나타나기를 한도보다 더 반복했다/)
})

test("나누기 직전 기준 커밋을 다시 읽지 못하면 기다리기 전에 본 실패로 멈춘다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  baseChecks(w, "failure")
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "in_progress", run_attempt: 1 }
  const baseSha = w.remote("main")
  const repos = w.github.repos
  const rest = repos.rest.bind(repos)
  let reads = 0
  repos.rest = ((host, apiPath, read, refresh) => {
    if (String(apiPath).includes(`/commits/${baseSha}/check-runs`)) {
      reads += 1
      if (reads >= 2) return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "HTTP 502\n", command: "gh" } }
    }
    return rest(host, apiPath, read, refresh)
  }) as typeof repos.rest
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.ok(reads >= 2, r.text)
  assert.match(r.stdout, /기본 브랜치가 깨졌다/, r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
})

test("#2 와 #4 만 CI 를 깨면 나머지 넷은 머지되고 둘은 이 PR 의 변경 때문이라고 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  w.checks = (pr) => {
    const files = names(w, String(pr.headRefOid))
    return files.includes("modules/m2/a.ts") || files.includes("modules/m4/a.ts") ? FAILED : PASSED
  }
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4, 5, 6), ["MERGED", "OPEN", "MERGED", "OPEN", "MERGED", "MERGED"], r.text)
  assert.match(r.stdout, /^STOP 2 .*이 PR 의 변경 때문이다/m)
  assert.match(r.stdout, /^STOP 4 .*이 PR 의 변경 때문이다/m)
  assert.match(r.stdout, /과 함께 있으면 실패한다/)
  assert.doesNotMatch(r.stdout, /기본 브랜치가 깨졌을 수 있다/)
})

test("나눈 뒤 앞 절반을 머지하고 꺼져도 이어 가면 뒤 절반을 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  // 앞 절반이 머지되면 그 파일이 기준 브랜치에 남는다. 묶음 트리 전체를 세면 뒤 절반도 네 파일을 가진 것으로 보여 실패한다
  w.checks = (pr) => (addedMembers(w, String(pr.headRefOid)).length >= 3 ? FAILED : PASSED)
  w.killAt((method, args, when) => method === "pulls.merge" && when === "after" && w.opened.includes(Number(args[0])))
  const first = await w.run("--batch", "1", "2", "3", "4")
  assert.match(first.stderr, /큐가 죽었다/, first.text)
  assert.deepEqual(w.records()[0]?.pending, [[3, 4]], first.text)
  const second = await w.run("--batch-resume", w.records()[0].id)
  assert.equal(second.code, 0, second.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], second.text)
})

test("앞 절반을 머지한 직후에 꺼져도 뒤 절반은 남은 순서에 남는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.checks = (pr) => (names(w, String(pr.headRefOid)).filter((file) => /^modules\/m\d+\/a\.ts$/u.test(file)).length >= 3 ? FAILED : PASSED)
  w.killAt((method, args, when) => method === "pulls.merge" && when === "after" && w.opened.includes(Number(args[0])))
  await w.run("--batch", "1", "2", "3", "4")
  assert.deepEqual(w.records()[0]?.pending, [[3, 4]])
})

test("합친 사본의 검사가 실패해도 CI 실패처럼 묶음을 치운다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const before = heads(w, 1, 2)
  w.hook("verify-merged", () => ({ code: 1 }))
  const r = await w.run("--batch", "--verify-merged-when", "always", "1", "2")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, w.git("rev-parse", "main"), r.text, 1, 2)
  assert.deepEqual(
    w.records()[0].members.map((one) => one.removed?.cause),
    ["ci", "ci"],
  )
})

test("합친 사본의 검사를 한 PR 만 깨면 그 PR 만 남기고 나머지를 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4] })
  w.hook("verify-merged", (raw) => ({ code: (JSON.parse(raw) as { batch_prs: number[] }).batch_prs.includes(2) ? 1 : 0 }))
  const r = await w.run("--batch", "--verify-merged-when", "always", "1", "2", "3", "4")
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "OPEN", "MERGED", "MERGED"], r.text)
  assert.match(r.stdout, /^STOP 2 .*실패한 체크: verify-merged/m)
  assert.deepEqual(w.github.state.reruns, [], r.text)
})

test("실패한 체크를 다시 읽지 못해 나누지 못하고 함께 빼도 묶음 PR 번호로 실패 로그를 보라고 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED
  const { checks } = w.github
  const rollup = checks.rollup.bind(checks)
  // 캐시 없이 읽는 것은 큐가 실패를 본 뒤 나누려고 다시 읽을 때(failedViews)뿐이다
  let missed = 0
  checks.rollup = (n, head, opts) => {
    if (opts.cache !== false) return rollup(n, head, opts)
    missed += 1
    return { ok: false, failure: { kind: "exit", code: 1, stdout: "", stderr: "일시 오류\n", command: "gh pr view" } }
  }
  const r = await w.run("--batch", "1", "2")
  assert.equal(missed, 1, r.text)
  assert.equal(r.code, 1, r.text)
  for (const n of [1, 2]) {
    assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 \\S+ 에서 뺐다: #1, #2 를 함께 검사한 묶음이 통과하지 못했다`, "m"))
    assertFailedPull(r.stdout, n, pullOf(w, 1, 2))
  }
})

test("필수 체크가 건너뛰기라 막혔고 실패한 체크가 없으면 나누지 않고 모두 그대로 남긴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4], config: { queue: { batch: { enabled: true, risky_paths: "deploy/**" }, required: ["Tests"], block_skipped_required: true } } })
  w.checks = () => [check("Tests", "SKIPPED")]
  const reads = onReread(w, () => {})
  const r = await w.run("--batch", "1", "2", "3", "4")
  assert.equal(r.code, 1, r.text)
  assert.equal(reads(), 1, "건너뛴 필수 체크 때문에 막힌 묶음을 다시 봤다")
  assert.equal(w.opened.length, 1, r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["OPEN", "OPEN", "OPEN", "OPEN"], r.text)
  for (const n of [1, 2, 3, 4]) assert.match(r.stdout, new RegExp(`^STOP ${n} .*어느 PR 때문인지는 모른다`, "m"))
})

test("묶음 PR 을 열지 못하면 올린 임시 브랜치를 지우고 CI 때문이 아니라고 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const before = heads(w, 1, 2)
  w.github.failNext("pulls.create", { kind: "exit", code: 1, stderr: "HTTP 422: Validation Failed" })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, w.git("rev-parse", "main"), r.text, 1, 2)
  assert.match(r.stdout, /^STOP 1 묶음 \S+ 에서 뺐다: 묶음 PR 을 열지 못했다.*422/m)
  assert.equal(w.records()[0].members[0].removed?.cause, "other")
})

test("앞 묶음을 만들지 못하면 뒤 묶음의 PR 도 검사하지 않았다고 알리고 남긴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  w.github.failNext("pulls.create", { kind: "exit", code: 1, stderr: "HTTP 422: Validation Failed" })
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.equal(r.code, 1, r.text)
  for (const n of [1, 2, 3, 4]) assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 \\S+ 에서 뺐다: 묶음 PR 을 열지 못했다`, "m"))
  for (const n of [5, 6]) assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 \\S+ 에서 뺐다: 앞 묶음이 끝나지 못해 검사하지 않았다`, "m"))
  assert.match(r.stdout, /^QUEUE-HELD 1 2 3 4 5 6$/m)
})

test("PR 을 합친 커밋을 만들지 못하면 그 묶음의 PR 에는 그 까닭을, 뒤 묶음의 PR 에는 검사하지 않았다고 알린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  const before = heads(w, 1, 2, 3, 4, 5, 6)
  const run = w.model.run.bind(w.model)
  w.model.run = (argv, opts) => (argv.includes("commit-tree") ? { code: 128, stdout: "", stderr: "fatal: 디스크가 찼다", timedOut: false } : run(argv, opts))
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, w.git("rev-parse", "main"), r.text, 1, 2, 3, 4, 5, 6)
  for (const n of [1, 2, 3, 4]) assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 \\S+ 에서 뺐다: .*머지 커밋을 만들지 못했다`, "m"))
  for (const n of [5, 6]) assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 \\S+ 에서 뺐다: 앞 묶음이 끝나지 못해 검사하지 않았다`, "m"))
})

test("GitHub 가 머지를 거절하면 구성 PR 의 검증 기록에 실패를 적고 묶음을 치운다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const before = heads(w, 1, 2)
  w.github.failNext("pulls.merge", { kind: "exit", code: 1, stderr: "GraphQL: Pull Request is not mergeable (mergePullRequest)" })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  assertUntouched(w, before, w.git("rev-parse", "main"), r.text, 1, 2)
  assert.match(r.stdout, /^STOP 1 묶음 \S+ 에서 뺐다: 묶음 PR #3 머지 실패/m)
  for (const n of [1, 2]) {
    const steps = recordEvents(w.orch, `feat/${n}`).flatMap((event) => (event.type === "merge" ? [event.step] : []))
    assert.equal(steps.includes("done"), false, `PR ${n} 이 머지된 것으로 적혔다: ${steps.join(", ")}`)
    assert.equal(steps.at(-1), "failed")
  }
})

test("치우지 못한 일은 남기고 다음 머지 큐가 마저 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  baseChecks(w, "failure")
  w.checks = () => FAILED
  w.github.failNext("pulls.close", { kind: "exit", code: 1, stderr: "HTTP 502" })
  const r = await w.run("--batch", "1", "2")
  assert.match(r.stdout, /^경고: 묶음 PR #3 의 PR 을 닫지 못했다\. 다음 머지 큐가 다시 한다: HTTP 502/m)
  assert.equal(w.pr(3).state, "OPEN")
  assert.equal(w.batchBranches().length, 1, "닫지 못한 PR 의 브랜치를 먼저 지웠다")
  w.pr(1).state = "CLOSED"
  const again = await w.run("1")
  assert.equal(w.pr(3).state, "CLOSED", again.text)
  assert.deepEqual(w.batchBranches(), [], again.text)
})

// 큐가 실패를 본 뒤 묶음 PR 의 실패한 체크를 캐시 없이 다시 읽을 때(failedViews) act 를 부른다. 부른 횟수를 돌려준다
function onReread(w: World, act: (nth: number, pull: number) => void): () => number {
  let nth = 0
  w.github.onEveryCall((method, args) => {
    if (method === "checks.rollup" && (args[2] as { cache?: boolean }).cache === false) act(++nth, Number(args[0]))
  })
  return () => nth
}

// 기록에서 구성 PR n 을 뺀다. 기다리는 동안 수정 요청을 받은 것과 같다
function removeMember(w: World, n: number): void {
  const [record] = w.records()
  const removed = { reason: "수정 요청을 받았다", at: record.createdAt, notifiedAt: null, cause: "other" as const, after: [] }
  putBatch(w.orch, { ...record, members: record.members.map((one) => (one.pr === n ? { ...one, removed } : one)) })
}

test("다시 돌려 통과한 묶음이 그때마다 겹치는 변경으로 다시 묶여도 다섯 번까지만 다시 묶는다", async (t) => {
  // 한도가 없으면 끝나지 않는다. ROUNDS 번 뒤에는 통과시켜, 멈추지 않고 연 횟수로 실패하게 한다
  const ROUNDS = 12
  const files = Object.fromEntries(Array.from({ length: ROUNDS }, (_, i) => [`modules/m1/f${i}.ts`, `${i}\n`]))
  const w = batchWorld(t, { prs: [1, 2], files: { 1: files } })
  w.checks = (_pr, index) => (index < ROUNDS ? FAILED_RUN : PASSED)
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  const checks = w.github.checks
  const rerunFailed = checks.rerunFailed.bind(checks)
  checks.rerunFailed = (ref, run, read) => {
    const result = rerunFailed(ref, run, read)
    const index = w.opened.length - 1
    w.pr(w.opened[index]).statusCheckRollup = PASSED
    w.pushMain({ [`modules/m1/f${index}.ts`]: `${index}\n` })
    return result
  }
  const r = await w.run("--batch", "--stop-on-overlap", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.equal(w.opened.length, 6, r.text)
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  for (const n of [1, 2]) assert.match(r.stdout, new RegExp(`^STOP ${n} .*다시 묶기를 5번 했는데도`, "m"))
  assert.deepEqual(w.batchBranches(), [], r.text)
})

test("실패한 체크를 읽지 못하는 사이 구성 PR 이 빠지면 남은 PR 을 말없이 두지 않고 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  w.checks = (_pr, index) => (index === 0 ? FAILED : PASSED)
  onReread(w, (nth) => {
    if (nth !== 1) return
    removeMember(w, 2)
    w.github.failNext("checks.rollup", { kind: "exit", code: 1, stderr: "HTTP 502" })
  })
  const r = await w.run("--batch", "1", "2", "3")
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.equal(w.opened.length, 2, r.text)
})

test("실패한 체크를 다시 읽다 API 한도에 걸리면 모두 빼지 않고, 풀리기를 기다렸다가 다시 돌려 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  onReread(w, (nth) => {
    if (nth === 1) w.github.failNext("checks.rollup", { kind: "rateLimit" })
  })
  const checks = w.github.checks
  const rerunFailed = checks.rerunFailed.bind(checks)
  checks.rerunFailed = (ref, run, read) => {
    w.pr(w.opened[0]).statusCheckRollup = PASSED
    return rerunFailed(ref, run, read)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.match(r.stdout, /^.*API-WAIT 3 .*실패한 체크를 조회하지 못했다/m)
  assert.deepEqual(w.github.state.reruns, ["55"], r.text)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("실패한 체크를 다시 읽는 한도가 풀리지 않으면 정한 횟수만 기다리고 나누지 않은 채 모두 남긴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED
  // 한도가 없어도 끝나도록 스무 번 뒤에는 읽힌다
  const reads = onReread(w, (nth) => {
    if (nth <= 20) w.github.failNext("checks.rollup", { kind: "rateLimit" })
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(reads(), 4, r.text)
  assert.equal(r.stdout.match(/API-WAIT 3 /g)?.length, 3, r.text)
  assert.equal(r.code, 1, r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  for (const n of [1, 2]) assert.match(r.stdout, new RegExp(`^STOP ${n} .*어느 PR 때문인지는 모른다`, "m"))
  assert.deepEqual(w.batchBranches(), [], r.text)
})

test("실패한 체크의 한도를 기다리는 동안 구성 PR 이 빠지면 더 기다리지 않고 남은 PR 을 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  w.checks = (_pr, index) => (index === 0 ? FAILED_RUN : PASSED)
  const reads = onReread(w, (nth) => {
    if (nth !== 1) return
    removeMember(w, 2)
    w.github.failNext("checks.rollup", { kind: "rateLimit" })
  })
  const r = await w.run("--batch", "1", "2", "3")
  assert.equal(reads(), 1, r.text)
  assert.deepEqual(w.github.state.reruns, [], r.text)
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
})

test("실패를 본 직후 다시 읽을 때 실패가 사라졌으면 모두 빼지 않고 같은 묶음 PR 을 다시 봐 머지한다", async (t) => {
  // 통과로 바뀌었거나, 다른 곳에서 다시 돌려 진행 중이다
  for (const seen of [PASSED, RUNNING]) {
    const w = batchWorld(t, { prs: [1, 2] })
    w.checks = () => FAILED_RUN
    onReread(w, (nth, pull) => {
      if (nth === 1) w.pr(pull).statusCheckRollup = seen
    })
    w.github.onEveryCall((method, args) => {
      // 진행 중이던 체크는 큐가 다시 볼 때 끝나 있다
      if (method === "checks.rollup" && (args[2] as { cache?: boolean }).cache !== false && w.opened.length > 0 && w.pr(w.opened[0]).statusCheckRollup === RUNNING)
        w.pr(w.opened[0]).statusCheckRollup = PASSED
    })
    const r = await w.run("--batch", "1", "2")
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
    assert.equal(w.opened.length, 1, r.text)
    assert.deepEqual(w.github.state.reruns, [], r.text)
  }
})

test("이미 다시 돌린 묶음에서 실패가 바로 사라져도 두 번 돌리려 했다고 멈추지 않고 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  onRun(w, (_nth, id) => ({ status: "completed", run_attempt: w.github.state.reruns.includes(String(id)) ? 2 : 1 }))
  // 1 과 2 는 다시 돌리기 전, 3 은 새 시도를 기다릴 때다. 새 시도도 실패로 보였다가 4 에서 사라진다
  onReread(w, (nth, pull) => {
    if (nth === 4) w.pr(pull).statusCheckRollup = PASSED
  })
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.deepEqual(w.github.state.reruns, ["55"], r.text)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("실패와 통과가 번갈아 보이면 같은 묶음 PR 을 두 번까지만 다시 보고 끝낸다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED
  // 한도가 없어도 끝나도록 열두 번 뒤에는 통과로 둔다
  let passed = false
  const reads = onReread(w, (nth, pull) => {
    w.pr(pull).statusCheckRollup = PASSED
    passed = nth > 12
  })
  w.github.onEveryCall((method, args) => {
    if (method === "checks.rollup" && (args[2] as { cache?: boolean }).cache !== false && !passed && w.opened.length > 0) w.pr(w.opened[0]).statusCheckRollup = FAILED
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(reads(), 3, r.text)
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  for (const n of [1, 2]) assert.match(r.stdout, new RegExp(`^STOP ${n} .*없어졌다 나타나기를 한도보다 더 반복했다`, "m"))
  assert.deepEqual([w.pr(w.opened[0]).state, w.batchBranches()], ["CLOSED", []], r.text)
})

// 묶음 PR 의 HEAD 를 기준 브랜치와 견줄 때마다 main 을 한 커밋씩 움직인다. times 번까지만 움직인다
function moveMain(w: World, times: number): void {
  const repos = w.github.repos
  const behindBy = repos.behindBy.bind(repos)
  let moved = 0
  repos.behindBy = (ref, base, head) => {
    const pull = w.opened.at(-1)
    if (pull !== undefined && w.pr(pull).headRefOid === head && moved < times) w.pushMain({ "src/later.ts": `${++moved}\n` })
    w.git("fetch", "-q", "origin", base)
    w.github.state.behind[`${base}...${head}`] = w.git("rev-list", "--count", `${head}..origin/${base}`)
    return behindBy(ref, base, head)
  }
}

// 새 커밋마다 CI 가 처음에 실패했다가 통과로 바뀌는 두 길. 한도가 없어도 끝나도록 main 은 열두 번만 움직인다
for (const [label, flip, reruns] of [
  [
    "다시 돌려 통과하고",
    (w: World) => {
      const checks = w.github.checks
      const rerunFailed = checks.rerunFailed.bind(checks)
      checks.rerunFailed = (ref, run, read) => {
        w.pr(w.opened[0]).statusCheckRollup = PASSED
        return rerunFailed(ref, run, read)
      }
    },
    6,
  ],
  ["다시 읽을 때 사라지고", (w: World) => void onReread(w, (_nth, pull) => (w.pr(pull).statusCheckRollup = PASSED)), 0],
] as const) {
  test(`새 커밋마다 실패가 ${label} 그때마다 기준 브랜치가 움직여도 커밋이 다섯 번 바뀔 때까지만 다시 검사한다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2] })
    w.checks = () => FAILED_RUN
    w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
    moveMain(w, 12)
    flip(w)
    const r = await w.run("--batch", "--require-up-to-date", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
    assert.equal(w.calls("pulls.updateBranch").length, 6, r.text)
    assert.equal(w.github.state.reruns.length, reruns, r.text)
    assert.equal(r.code, 1, r.text)
    assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
    for (const n of [1, 2]) assert.match(r.stdout, new RegExp(`^STOP ${n} .*묶음 PR 의 커밋이 5번보다 더 바뀌었다`, "m"))
    assert.deepEqual([w.pr(w.opened[0]).state, w.batchBranches()], ["CLOSED", []], r.text)
  })
}

test("빠지는 PR 없이 다섯 번 다시 묶은 뒤라도 PR 이 빠지면 그만두지 않고 남은 PR 을 다시 묶는다", async (t) => {
  const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`modules/m1/f${i}.ts`, `${i}\n`]))
  const w = batchWorld(t, { prs: [1, 2, 3], files: { 1: files } })
  w.checks = (_pr, index) => {
    if (index < 5) w.pushMain({ [`modules/m1/f${index}.ts`]: `${index}\n` })
    return PASSED
  }
  let removed = false
  w.github.onEveryCall((method, args) => {
    if (removed || method !== "checks.rollup" || w.opened.length !== 6 || args[0] !== String(w.opened[5])) return
    removed = true
    removeMember(w, 3)
  })
  const r = await w.run("--batch", "--stop-on-overlap", "1", "2", "3")
  assert.equal(removed, true, r.text)
  assert.equal(w.opened.length, 7, r.text)
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "MERGED", "OPEN"], r.text)
  assert.doesNotMatch(r.stdout, /^STOP [12] /m)
})

test("실패한 체크의 한도를 기다리는 마지막 대기에서 구성 PR 이 빠져도 남은 PR 을 혼자 실패한 것으로 빼지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (_pr, index) => (index === 0 ? FAILED : PASSED)
  // 두 번째 읽기는 대기를 마친 직후다
  const reads = onReread(w, (nth) => {
    if (nth === 1) w.github.failNext("checks.rollup", { kind: "rateLimit" })
    if (nth === 2) removeMember(w, 2)
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(reads(), 2, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "OPEN"], r.text)
  assert.doesNotMatch(r.stdout, /혼자 검사해도|^STOP 1 /m)
})

test("체크 대기 시간을 넘긴 묶음은 실패한 체크가 없어도 다시 기다리지 않고 모두 남긴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => RUNNING
  const reads = onReread(w, () => {})
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.equal(reads(), 1, r.text)
  assert.equal(r.code, 1, r.text)
  for (const n of [1, 2]) assert.match(r.stdout, new RegExp(`^STOP ${n} .*체크 대기 1분 초과`, "m"))
})

// 신호는 프로세스에 남는다. 이 파일의 마지막 테스트로 둔다
test("실행이 끝나기를 기다리다 끝내는 신호를 받으면 다시 돌리지도 나누지도 않고 묶음을 남긴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => FAILED_RUN
  onRun(w, (nth) => {
    if (nth === 1) void stopChildren("SIGTERM", 0)
    return { status: nth === 1 ? "in_progress" : "completed", run_attempt: 1 }
  })
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.deepEqual(w.github.state.reruns, [], r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.equal(w.pr(w.opened[0]).state, "OPEN", r.text)
  assert.deepEqual(w.records()[0]?.current?.prs, [1, 2], r.text)
  assert.doesNotMatch(r.stderr, /at /, "신호로 끝낸 것을 예상 못 한 오류로 알렸다")
})
