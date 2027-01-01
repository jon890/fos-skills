// `orch queue merge --batch` 를 큐 하나로 끝까지 돌린다(묶음 머지 스펙 REQ1, REQ2, REQ5). 프로세스를 띄우지 않는다.
// git 과 GitHub 는 tests/helpers/batch-world.ts 의 메모리 모델이 답한다. 통과하지 못한 묶음은 batch-failure.spec.ts, 꺼진 뒤의 이어받기는 batch-after.spec.ts 가 본다.
// 고르는 규칙의 갈래는 core/batch.spec.ts 와 queue/batch-check.spec.ts 가 본다.

import { withReviewSource } from "../../lib/pr/fallback-review.ts"
import { evidence, trust } from "../../../tests/fixtures/fallback-review.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { batchMember, batchRecord, putBatch } from "../../../tests/fixtures/batch-record.ts"
import { addToRecord, assign, fail, recordEvents, request } from "../../../tests/fixtures/verification-events.ts"
import { batchWorld, FAILED, PASSED } from "../../../tests/helpers/batch-world.ts"
import type { PrFacts } from "../../lib/github/types.ts"
import { stopChildren } from "../../lib/proc.ts"
import { leaveBatches } from "../../lib/queue/batch-guard.ts"

type World = ReturnType<typeof batchWorld>
type Hook = { pr: { number: number; head: string }; batch_head?: string; batch_prs?: number[]; merge_commit?: string }
const RUNNING = [{ ...PASSED[0], status: "IN_PROGRESS", conclusion: null, completedAt: null }]

const states = (w: World, ...prs: number[]) => prs.map((n) => String(w.pr(n).state))
const labelsOf = (pr: PrFacts) => (pr.labels as { name: string }[]).map((one) => one.name)

// 부른 핸들러의 입력을 모은다
function collect(w: World, event: string, code = (_input: Hook) => 0) {
  const seen: Hook[] = []
  w.hook(event, (raw) => {
    const input = JSON.parse(raw) as Hook
    seen.push(input)
    return { code: code(input) }
  })
  return seen
}

// 구성 PR 을 캐시 없이 다시 읽은 뒤, 머지를 요청하기 전에 묶음 PR 의 체크를 마지막으로 볼 때 act 를 부른다. last 는 묶음의 마지막 구성 PR 이다
function atLastLook(w: World, last: number, act: (nth: number, pull: number) => void): () => number {
  let reread = false
  let nth = 0
  w.github.onEveryCall((method, args) => {
    const pull = w.opened.at(-1)
    if (pull === undefined) return
    if (method === "pulls.unresolvedThreads" && (args[1] as { number: number }).number === last) reread = true
    if (method !== "checks.rollup" || args[0] !== String(pull) || !reread) return
    reread = false
    act(++nth, pull)
  })
  return () => nth
}

// 구성 PR 의 검증 기록에 남은 머지 단계
const mergeSteps = (w: World, n: number) => recordEvents(w.orch, `feat/${n}`).flatMap((event) => (event.type === "merge" ? [event.step] : []))

// 큐가 끝났을 때 임시 브랜치, 열린 묶음 PR, 기록이 남지 않았는가
function assertClean(w: World, text: string): void {
  assert.deepEqual(w.batchBranches(), [], text)
  assert.deepEqual(
    w.opened.filter((n) => w.pr(n).state === "OPEN"),
    [],
    text,
  )
}

test("묶음 머지 직전에 기준 브랜치에 필수 검사가 추가되면 결과가 없는 구성 PR을 막는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3], config: { queue: { batch: { enabled: true, risky_paths: ["src/auth/**"] } } } })
  let changed = false
  collect(w, "before-merge", () => {
    changed = true
    return 0
  })
  const r = await withReviewSource(
    {
      trust,
      read: (_, n) => {
        const e = evidence(n, String(w.pr(n).headRefOid), "feat/" + n)
        e.requiredChecks.push({ name: "Tests", head: e.current.head, conclusion: "SUCCESS" })
        if (n === 2 && changed) w.github.state.requiredChecks.main = ["Tests", "integration"]
        if (n !== 2) e.requiredChecks.push({ name: "integration", head: e.current.head, conclusion: "SUCCESS" })
        return e
      },
    },
    () => w.run("--batch", "1", "2", "3"),
  )
  assert.equal(changed, true, r.text)
  assert.equal(w.pr(2).state, "OPEN", r.text)
  assert.match(r.stdout, /현재 PR의 필수 검사 결과가 빠졌다/, r.text)
})

test("묶음 머지 직전 한 구성 PR의 차단 지적이 다시 열리면 해당 PR을 뺀다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  let reopened = false
  collect(w, "before-merge", () => {
    reopened = true
    return 0
  })
  const r = await withReviewSource(
    {
      trust,
      read: (_, n) => {
        const e = evidence(n, String(w.pr(n).headRefOid), "feat/" + n)
        e.requiredChecks.push({ name: "Tests", head: e.current.head, conclusion: "SUCCESS" })
        if (n === 2 && reopened) e.blockingFindings++
        return e
      },
    },
    () => w.run("--batch", "1", "2", "3"),
  )
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.match(r.stdout, /차단 지적/, r.text)
})

test("겹치지 않는 PR 넷을 묶음 PR 하나의 CI 한 번으로 함께 머지하고 PR 마다 뒤처리를 한 번씩 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4], facts: { 1: { labels: [{ name: "a" }], isDraft: true }, 2: { labels: [{ name: "a" }, { name: "b" }] } } })
  const heads = Object.fromEntries([1, 2, 3, 4].map((n) => [n, String(w.pr(n).headRefOid)]))
  const before = collect(w, "before-merge")
  const after = collect(w, "after-merge")
  const queue: string[] = []
  w.hook("after-queue", (raw) => {
    queue.push(raw)
    return { code: 0 }
  })
  const r = await w.run("--batch", "1", "2", "3", "4")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "MERGED", "MERGED"], r.text)

  // 전체 CI 는 묶음 PR 하나에서만 돈다. 확인한 HEAD 를 지정해 머지 커밋으로 머지한다
  assert.equal(w.opened.length, 1)
  const [n] = w.opened
  const batch = w.pr(n)
  assert.deepEqual(w.calls("pulls.merge"), [[String(n), { method: "merge", matchHead: batch.headRefOid }]])
  assert.match(String(batch.headRefName), /^orch\/batch\/.+-1$/)
  assert.deepEqual(labelsOf(batch), ["a", "b"])
  assert.doesNotMatch(String(batch.body), /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b/i)

  // PR 마다 번호가 적힌 머지 커밋이 기본 브랜치 기록에 있다
  const history = w.git("log", "--format=%s", "origin/main").split("\n")
  for (const pr of [1, 2, 3, 4]) assert.ok(history.includes(`Merge pull request #${pr} from owner/feat/${pr}`), history.join("\n"))

  assert.deepEqual(
    before.map((one) => [one.pr.number, one.batch_head]),
    [1, 2, 3, 4].map((pr) => [pr, batch.headRefOid]),
  )
  assert.deepEqual(
    after.map((one) => [one.pr.number, one.pr.head, one.merge_commit]),
    [1, 2, 3, 4].map((pr) => [pr, heads[pr], (w.pr(pr).mergeCommit as { oid: string }).oid]),
  )
  assert.equal(queue.length, 1, r.text)
  assert.deepEqual(JSON.parse(queue[0]).merged_prs, [1, 2, 3, 4])
  for (const pr of [1, 2, 3, 4]) {
    assert.equal(w.remote(`feat/${pr}`), "", `feat/${pr} 가 남았다`)
    const steps = recordEvents(w.orch, `feat/${pr}`).flatMap((event) => (event.type === "merge" ? [event.step] : []))
    assert.deepEqual(steps, ["attempt", "done"])
  }
  assertClean(w, r.text)
  assert.deepEqual(w.records(), [], r.text)
})

test("다섯을 맡기면 넷까지만 먼저 묶고, 앞 묶음이 끝난 뒤 하나 남은 PR 은 묶지 않고 알린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5] })
  const r = await w.run("--batch", "1", "2", "3", "4", "5")
  assert.match(r.stdout, /^BATCH-NEXT 5 /m)
  assert.deepEqual(states(w, 1, 2, 3, 4, 5), ["MERGED", "MERGED", "MERGED", "MERGED", "OPEN"], r.text)
  assert.equal(w.opened.length, 1)
  assert.match(r.stdout, /^STOP 5 묶음 \S+ 에서 뺐다: 묶을 수 있는 PR 이 이것 하나라 묶지 않는다\. 다음: Draft 면 Ready 로 바꾼 뒤 `orch queue merge 5` 로 혼자 머지한다$/m)
  assert.equal(r.code, 1, r.text)
  assert.notEqual(w.remote("feat/5"), "")
  assertClean(w, r.text)
})

test("여섯을 맡기면 앞 묶음을 머지한 기준 브랜치에서 뒤 묶음을 새로 만들어 검사한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  let merged: string[] = []
  w.checks = (_pr, index) => {
    if (index === 1) merged = states(w, 1, 2, 3, 4)
    return PASSED
  }
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(merged, ["MERGED", "MERGED", "MERGED", "MERGED"], "앞 묶음이 끝나기 전에 뒤 묶음을 열었다")
  assert.equal(w.opened.length, 2)
  assert.deepEqual(states(w, 5, 6), ["MERGED", "MERGED"], r.text)
  assert.equal(w.git("merge-base", String(w.pr(w.opened[1]).headRefOid), String((w.pr(w.opened[0]).mergeCommit as { oid: string }).oid)), (w.pr(w.opened[0]).mergeCommit as { oid: string }).oid)
  assertClean(w, r.text)
  assert.deepEqual(w.records(), [])
})

test("앞 묶음을 검사하는 동안 혼자 머지된 뒤 묶음의 PR 은 합치지 않고, 남은 둘을 한 번에 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6, 7] })
  w.checks = (_pr, index) => {
    if (index === 0) w.pr(5).state = "MERGED"
    return PASSED
  }
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6", "7")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 6, 7), ["MERGED", "MERGED"], r.text)
  assert.equal(w.opened.length, 2, r.text)
  assert.doesNotMatch(r.stdout, /^STOP/m)
})

test("저장소가 squash 를 써도 묶음 PR 은 머지 커밋으로 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const r = await w.run("--batch", "--method", "squash", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(
    w.calls("pulls.merge").map(([, how]) => (how as { method: string }).method),
    ["merge"],
  )
})

test("기본 브랜치 기록에서 PR 하나의 머지 커밋만 되돌려도 나머지 PR 의 변경은 남는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  const r = await w.run("--batch", "1", "2", "3")
  assert.equal(r.code, 0, r.text)
  w.git("fetch", "-q", "origin")
  const { oid } = w.pr(2).mergeCommit as { oid: string }
  // git revert -m 1 <머지 커밋> 과 같은 계산이다. 메모리 git 은 revert 를 모른다
  const tree = w.git("merge-tree", "--write-tree", "--name-only", "--no-messages", `--merge-base=${oid}`, "origin/main", `${oid}^1`)
  const undone = w.git("commit-tree", tree, "-p", "origin/main", "-m", "Revert #2")
  assert.deepEqual(w.git("ls-tree", "-r", "--name-only", undone).split("\n"), ["README.md", "modules/m1/a.ts", "modules/m3/a.ts", "src/base.ts"])
})

// 묶음 PR 을 연 직후 PR 2 를 바꾼다. 그 PR 은 머지되지 않고 나머지는 새 묶음으로 다시 검사해 머지한다
const changes: [name: string, change: (w: World) => void, reason: RegExp, left: string][] = [
  ["새 커밋이 올라온", (w) => void w.push(2, { "modules/m2/b.ts": "더\n" }), /맡긴 뒤 HEAD 가 바뀌었다/, "OPEN"],
  ["닫힌", (w) => void (w.pr(2).state = "CLOSED"), /열린 PR 이 아니다\(CLOSED\)/, "CLOSED"],
  ["새 리뷰 지적이 달린", (w) => void (w.github.state.threads["2"] = "1"), /스레드/, "OPEN"],
  ["독립 검증이 실패한", (w) => addToRecord(w.orch, "feat/2", request(2), assign(2), fail(2, String(w.pr(2).headRefOid), "r1", "found")), /독립 검증|검증/, "OPEN"],
  ["기준 브랜치가 바뀐", (w) => void (w.pr(2).baseRefName = "release"), /기준 브랜치가 기본 브랜치\(main\)가 아니다: release/, "OPEN"],
  ["Ready 에서 Draft 로 바뀐", (w) => void (w.pr(2).isDraft = true), /Ready 로 맡긴 PR 이 Draft 로 바뀌었다/, "OPEN"],
  ["자기 CI 가 실패한", (w) => void (w.pr(2).statusCheckRollup = FAILED), /CI|Tests/, "OPEN"],
]
for (const [name, change, reason, left] of changes) {
  test(`묶은 뒤 ${name} PR 은 빼고 앞 CI 결과를 쓰지 않는다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2, 3] })
    w.checks = (_pr, index) => {
      if (index === 0) change(w)
      return PASSED
    }
    const r = await w.run("--batch", "1", "2", "3")
    assert.deepEqual(states(w, 1, 2, 3), ["MERGED", left, "MERGED"], r.text)
    const stopped = /^STOP 2 묶음 \S+ 에서 뺐다: (.+)$/m.exec(r.stdout)
    assert.match(stopped?.[1] ?? "", reason, r.text)
    assert.equal(r.stdout.match(/^STOP 2 /gm)?.length, 1, "빠진 이유를 두 번 알렸다")
    assert.equal(r.code, 1, r.text)
    // 앞 묶음 PR 은 머지하지 않고 닫는다. 새 묶음 PR 의 CI 를 다시 기다린다
    assert.equal(w.opened.length, 2, r.text)
    assert.equal(w.pr(w.opened[0]).state, "CLOSED")
    assert.equal(w.pr(w.opened[1]).state, "MERGED")
    assert.notEqual(w.remote("feat/2"), "")
    assertClean(w, r.text)
  })
}

test("묶은 뒤 혼자 머지된 PR 은 보류로 알리지 않고 나머지를 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  w.checks = (_pr, index) => {
    if (index === 0) w.pr(2).state = "MERGED"
    return PASSED
  }
  const r = await w.run("--batch", "1", "2", "3")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 3), ["MERGED", "MERGED"], r.text)
  assert.equal(w.opened.length, 2)
  assert.doesNotMatch(r.stdout, /^STOP/m)
  assert.deepEqual(w.records(), [])
})

test("기다리는 동안 수정 요청으로 빠진 PR 이 있으면 남은 CI 를 기다리지 않고 취소한 뒤 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  w.checks = (pr, index) => {
    if (index > 0) return PASSED
    // 첫 묶음의 CI 는 끝나지 않는다
    w.github.state.headRuns[String(pr.headRefOid)] = { total_count: 2, workflow_runs: [run(71, "in_progress"), run(72, "completed")] }
    return RUNNING
  }
  let asked = 0
  w.github.onEveryCall((method, args) => {
    // 빠진 뒤에도 끝나지 않는 CI 를 계속 읽으면 바로 다시 묶지 않은 것이다
    if (method !== "checks.rollup" || args[0] !== String(w.opened[0]) || ++asked !== 2) return
    leaveBatches(w.repo, { url: "https://github.com/owner/repo/pull/2", number: 2 }, "수정 요청을 받았다")
  })
  const r = await w.run("--batch", "1", "2", "3")
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.match(r.stdout, /^STOP 2 묶음 \S+ 에서 뺐다: 수정 요청을 받았다\./m)
  assert.ok(asked < 5, `빠진 뒤에도 CI 를 기다렸다(${asked})`)
  assert.deepEqual(w.github.state.cancelled, ["71"], "끝난 실행은 취소하지 않는다")
  assert.equal(w.pr(w.opened[0]).state, "CLOSED")
  assertClean(w, r.text)
})

// 묶음 PR 이 열리는 차례마다 할 일. moved 는 누가 묶음 PR 에 push 한 것이고 drop 은 구성 PR 3 이 닫힌 것이다
const plans: [name: string, plan: ("moved" | "drop" | "split" | "pass")[], prs: number[], opened: number, left: string[]][] = [
  ["빠진 PR 없이 다섯 번 다시 묶었는데도 또 바뀌면 남은 PR 을 모두 원래대로 두고 끝낸다", [], [1, 2], 6, ["OPEN", "OPEN"]],
  ["PR 이 빠져 다시 묶은 뒤에는 다시 묶은 횟수를 새로 센다", ["moved", "moved", "moved", "moved", "drop", "moved", "pass"], [1, 2, 3], 7, ["MERGED", "MERGED", "CLOSED"]],
  ["묶음 하나를 머지한 뒤에는 다시 묶은 횟수를 새로 센다", ["moved", "moved", "moved", "pass", "moved", "moved", "moved", "pass"], [1, 2, 3, 4, 5, 6], 8, Array(6).fill("MERGED")],
  ["CI 가 실패해 나눈 뒤에는 다시 묶은 횟수를 새로 센다", ["moved", "moved", "moved", "moved", "split", "moved", "moved", "pass", "pass"], [1, 2], 9, ["MERGED", "MERGED"]],
]
for (const [name, plan, prs, opened, left] of plans) {
  test(name, async (t) => {
    const w = batchWorld(t, { prs })
    w.checks = (pr, index) => {
      // 한도가 사라져도 테스트가 멈추지 않게, 열두 번을 넘기면 통과시켜 연 횟수로 실패하게 한다
      const step = plan[index] ?? (index < 12 ? "moved" : "pass")
      if (step === "moved") pr.headRefOid = "c".repeat(40)
      if (step === "drop") w.pr(3).state = "CLOSED"
      return step === "split" ? FAILED : PASSED
    }
    const r = await w.run("--batch", ...prs.map(String))
    assert.equal(w.opened.length, opened, r.text)
    assert.deepEqual(states(w, ...prs), left, r.text)
    if (plan.length === 0) for (const n of prs) assert.match(r.stdout, new RegExp(`^STOP ${n} .*다시 묶기를 5번 했는데도`, "m"))
    assertClean(w, r.text)
  })
}

test("묶음의 체크가 실패로 끝날 때 빠진 PR 이 있으면 실패를 나누지 않고 남은 PR 로 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  w.checks = (_pr, index) => (index === 0 ? FAILED : PASSED)
  let left = false
  w.github.onEveryCall((method, args) => {
    if (left || method !== "checks.rollup" || args[0] !== String(w.opened[0])) return
    left = true
    leaveBatches(w.repo, { url: "https://github.com/owner/repo/pull/2", number: 2 }, "수정 요청을 받았다")
  })
  const r = await w.run("--batch", "1", "2", "3")
  assert.equal(left, true, r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.equal(w.opened.length, 2, r.text)
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
})

test("묶은 뒤 자기 CI 가 통과한 PR 을 혼자 머지할 PR 로 보고 빼지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  w.checks = (_pr, index) => {
    if (index > 0) return PASSED
    w.pr(3).state = "CLOSED"
    for (const n of [1, 2]) w.pr(n).statusCheckRollup = PASSED
    return PASSED
  }
  const r = await w.run("--batch", "1", "2", "3")
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
  assert.equal(w.opened.length, 2, r.text)
  assert.doesNotMatch(r.stdout, /^STOP [12] /m)
})

const run = (id: number, status: string) => ({
  id,
  workflow_id: id,
  status,
  conclusion: status === "completed" ? "success" : null,
  name: "CI",
  head_sha: "",
  html_url: "",
  run_attempt: 1,
  event: "pull_request",
})

test("둘을 묶은 뒤 하나가 빠지면 남은 하나만 든 묶음 PR 로 다시 검사한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (_pr, index) => {
    if (index === 0) w.pr(2).state = "CLOSED"
    return PASSED
  }
  const r = await w.run("--batch", "1", "2")
  assert.deepEqual(states(w, 1), ["MERGED"], r.text)
  assert.equal(w.opened.length, 2)
  assertClean(w, r.text)
})

test("before-merge 가 거부한 PR 만 빼고, 뒤 PR 의 핸들러는 버릴 묶음 때문에 부르지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  const seen = collect(w, "before-merge", (input) => (input.pr.number === 2 ? 10 : 0))
  const r = await w.run("--batch", "1", "2", "3")
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  const [first, second] = w.opened.map((n) => w.pr(n).headRefOid)
  assert.deepEqual(
    seen.map((one) => [one.pr.number, one.batch_head]),
    [
      [1, first],
      [2, first],
      [1, second],
      [3, second],
    ],
  )
  assert.match(r.stdout, /^STOP 2 묶음 \S+ 에서 뺐다: HOOK-REJECT/m)
  assertClean(w, r.text)
})

test("before-merge 가 기준 브랜치 합치기를 요청한 PR 은 그대로 머지하지 않고 뺀다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  collect(w, "before-merge", (input) => (input.pr.number === 2 ? 11 : 0))
  const r = await w.run("--batch", "1", "2", "3")
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.match(r.stdout, /^STOP 2 묶음 \S+ 에서 뺐다: before-merge 가 기준 브랜치 합치기를 요청했다/m)
  assertClean(w, r.text)
})

test("묶은 뒤 들어온 변경과 충돌하면 지금 기준 브랜치에서 다시 합쳐 충돌한 PR 만 뺀다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  w.checks = (pr, index) => {
    if (index === 0) {
      w.pushMain({ "modules/m2/a.ts": "다른 값\n" })
      pr.mergeable = "CONFLICTING"
    }
    return PASSED
  }
  const r = await w.run("--batch", "1", "2", "3")
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.match(r.stdout, /^CONFLICT 2 .*충돌 파일: modules\/m2\/a\.ts/m)
  assert.doesNotMatch(r.stdout, /^STOP 2/m)
  assert.equal(w.git("show", "origin/main:modules/m2/a.ts"), "다른 값")
  assertClean(w, r.text)
})

// PR 2 와 같은 내용이 먼저 들어오면 충돌하지 않고 파일만 겹친다
test("묶은 뒤 겹치는 변경이 기준 브랜치에 들어오면 verify-merged 에 구성 PR 번호를 모두 넘기고, 핸들러가 없으면 다시 묶는다", async (t) => {
  for (const handled of [true, false]) {
    const w = batchWorld(t, { prs: [1, 2] })
    const seen = handled ? collect(w, "verify-merged") : []
    w.checks = (_pr, index) => {
      if (index === 0) w.pushMain({ "modules/m2/a.ts": "2\n" })
      return PASSED
    }
    const r = await w.run("--batch", "--stop-on-overlap", "1", "2")
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
    assert.deepEqual(
      seen.map((one) => [one.pr.number, one.batch_prs]),
      handled ? [[1, [1, 2]]] : [],
      r.text,
    )
    assert.equal(w.opened.length, handled ? 1 : 2, r.text)
    assertClean(w, r.text)
  }
})

test("겹침 검사를 켜지 않은 저장소는 겹치는 변경이 들어와도 다시 묶지 않고 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (_pr, index) => {
    if (index === 0) w.pushMain({ "modules/m2/a.ts": "2\n" })
    return PASSED
  }
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(w.opened.length, 1, r.text)
})

test("묶음이 문서만 바꿨으면 겹쳐도 합친 사본 검사 없이 머지하고, 늘 검사하게 하면 문서여도 검사한다", async (t) => {
  for (const always of [false, true]) {
    const w = batchWorld(t, { prs: [1, 2], files: { 1: { "docs/a.md": "1\n" }, 2: { "docs/b.md": "2\n" } } })
    const seen = collect(w, "verify-merged")
    w.checks = (_pr, index) => {
      if (index === 0) w.pushMain({ "docs/b.md": "2\n" })
      return PASSED
    }
    const r = await w.run("--batch", "--docs-glob", "docs/**", ...(always ? ["--verify-merged-when", "always"] : []), "1", "2")
    assert.equal(r.code, 0, r.text)
    assert.equal(seen.length, always ? 1 : 0, r.text)
  }
})

test("묶음과 기준 브랜치가 겹치는지 읽지 못하면 겹치지 않은 것으로 보고 머지하지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const run = w.model.run.bind(w.model)
  w.model.run = (args, opts) => {
    const pull = w.opened.at(-1)
    if (pull !== undefined && args[0] === "merge-base" && args[1] === "origin/main" && args[2] === w.pr(pull).headRefOid) return { code: 128, stdout: "", stderr: "fatal\n", timedOut: false }
    return run(args, opts)
  }
  const r = await w.run("--batch", "--stop-on-overlap", "1", "2")
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  assert.match(r.stdout, /^STOP 1 .*겹침 판정 실패/m)
  assertClean(w, r.text)
})

test("합친 사본을 검사하는 동안 기준 브랜치가 움직이면 통과한 검사는 버리고 다시 묶되, 실패한 검사는 실패로 다룬다", async (t) => {
  for (const code of [0, 1]) {
    const w = batchWorld(t, { prs: [1, 2] })
    let calls = 0
    w.hook("verify-merged", () => {
      calls += 1
      if (calls > 1) return { code: 0 }
      w.pushMain({ "src/later.ts": "나중\n" })
      return { code }
    })
    const r = await w.run("--batch", "--verify-merged-when", "always", "1", "2")
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
    // 실패면 나눠서 하나씩 검사하고, 움직이기만 했으면 둘을 함께 다시 묶는다
    assert.equal(w.opened.length, code === 0 ? 2 : 3, r.text)
    assert.equal(/BATCH-SPLIT/.test(r.stdout), code === 1, r.text)
  }
})

test("합친 사본을 만들지 못한 것을 기준 브랜치가 움직인 것으로 보고 다시 묶기를 되풀이하지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  collect(w, "verify-merged")
  const run = w.model.run.bind(w.model)
  w.model.run = (args, opts) => (args[0] === "worktree" && args[1] === "add" ? { code: 128, stdout: "", stderr: "fatal\n", timedOut: false } : run(args, opts))
  const r = await w.run("--batch", "--verify-merged-when", "always", "1", "2")
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  assert.match(r.stdout, /^STOP 1 .*사본을 만들지 못했다/m)
})

test("합친 사본을 만들다 충돌하면 실패로 끝내지 않고 지금 기준 브랜치에서 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const seen = collect(w, "verify-merged")
  w.mergeCopy = () => 1
  w.checks = (_pr, index) => {
    if (index === 0) w.pushMain({ "modules/m2/a.ts": "2\n" })
    return PASSED
  }
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
  assert.equal(w.opened.length, 2)
  assert.deepEqual(seen, [])
  assert.equal(w.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1, "합친 사본이 남았다")
})

test("판정한 뒤 독립 검증 기록이 바뀌면 머지하지 않고 PR 을 다시 읽는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  let reads = 0
  // PR 2 의 before-merge 가 끝나고 PR 을 다시 읽은 뒤, 묶음 PR 의 체크를 마지막으로 볼 때 기록이 바뀐다
  w.github.onEveryCall((method, args) => {
    if (method === "pulls.unresolvedThreads" && (args[1] as { number: number }).number === 2) reads += 1
    if (method === "checks.rollup" && args[0] === String(w.opened[0]) && reads === 2) {
      reads = 99
      addToRecord(w.orch, "feat/2", request(2))
    }
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(reads >= 99, true, `기록을 바꾸지 못했다(${reads})\n${r.text}`)
  assert.equal(w.pr(2).state, "OPEN", r.text)
  assert.equal(w.pr(1).state, "MERGED", r.text)
})

test("머지 직전에 기준 브랜치가 움직이면 앞 합친 사본 검사로 머지하지 않고 새 기준에서 다시 검사한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const seen = collect(w, "verify-merged")
  atLastLook(w, 2, (nth) => {
    if (nth === 1) w.pushMain({ "src/later.ts": "나중\n" })
  })
  const r = await w.run("--batch", "--verify-merged-when", "always", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(seen.length, 2, r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("머지 직전마다 기준 브랜치가 움직이면 다섯 번까지만 다시 판정하고 머지하지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  collect(w, "verify-merged")
  const looks = atLastLook(w, 2, (nth) => void w.pushMain({ [`src/later-${nth}.ts`]: "나중\n" }))
  const r = await w.run("--batch", "--verify-merged-when", "always", "1", "2")
  assert.equal(r.code, 1, r.text)
  assert.equal(looks(), 5, r.text)
  assert.deepEqual(w.calls("pulls.merge"), [], r.text)
  assert.match(r.stdout, /^STOP 1 .*다시 판정을 5번 했는데도/m)
})

test("머지 직전에 묶음 PR 의 체크가 실패로 바뀌면 머지하지 않고 나눠서 검사한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  atLastLook(w, 2, (nth, pull) => {
    if (nth === 1 && pull === w.opened[0]) w.pr(pull).statusCheckRollup = FAILED
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.match(r.stdout, /BATCH-SPLIT \S+ 1 \| 2/)
  assert.equal(w.pr(w.opened[0]).state, "CLOSED", r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("머지 직전에 충돌과 체크 실패가 함께 보이면 나누지 않고 지금 기준 브랜치에서 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  atLastLook(w, 2, (nth, pull) => {
    if (nth === 1) Object.assign(w.pr(pull), { mergeable: "CONFLICTING", statusCheckRollup: FAILED })
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT/)
  assert.equal(w.opened.length, 2, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("머지 직전에 머지 큐 잠금을 잃었으면 머지하지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const looks = atLastLook(w, 2, () => writeFileSync(join(w.orch, "state", "merge-queue.lock"), "다른 큐"))
  const r = await w.run("--batch", "1", "2")
  assert.equal(looks(), 1, r.text)
  assert.deepEqual(w.calls("pulls.merge"), [], r.text)
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  assert.match(r.stdout, /^STOP 1 .*머지 큐 잠금을 잃었다/m)
})

test("묶음 PR 을 읽은 뒤 판정하는 사이 HEAD 가 바뀌면 묶음을 그만두지 않고 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  atLastLook(w, 2, (nth, pull) => {
    if (nth === 1) w.pr(pull).headRefOid = "c".repeat(40)
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(w.opened.length, 2, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("기준 브랜치가 움직여 머지가 거절되면 묶음을 그만두지 않고 새 기준으로 다시 판정해 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  let refused = false
  w.github.onEveryCall((method) => {
    if (refused || method !== "pulls.merge") return
    refused = true
    w.pushMain({ "src/later.ts": "나중\n" })
    w.github.failNext("pulls.merge", { kind: "exit", code: 1, stderr: "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)" })
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(refused, true, r.text)
  assert.equal(r.code, 0, r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("머지 호출은 성공했는데 묶음 PR 이 열려 있으면 구성 PR 의 검증 기록을 머지됨으로 두지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.github.pulls.merge = () => ({ ok: true, value: { stdout: "", stderr: "" } })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  for (const n of [1, 2]) assert.equal(mergeSteps(w, n).at(-1), "failed", r.text)
  assertClean(w, r.text)
})

test("머지 커밋이 바로 읽히지 않으면 읽힐 때까지 다시 보고 뒤처리를 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  let reads = 0
  const view = w.github.pulls.view
  w.github.pulls.view = ((...args: Parameters<typeof view>) => {
    const pull = w.opened[0]
    if (args[0] !== String(pull) || args[1] !== "mergeCommit" || ++reads > 2) return view(...args)
    const pr = w.pr(pull)
    const { mergeCommit } = pr
    pr.mergeCommit = null
    const got = view(...args)
    pr.mergeCommit = mergeCommit
    return got
  }) as typeof view
  const r = await w.run("--batch", "1", "2")
  assert.equal(reads, 3, r.text)
  assert.equal(r.code, 0, r.text)
  assert.equal(w.remote("feat/1"), "", r.text)
  assertClean(w, r.text)
})

test("사람이 머지한 묶음 PR 의 머지 커밋을 끝내 읽지 못하면 머지 요청 단계로 남기고 다음 큐가 뒤처리한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  let commit: unknown = null
  w.github.onEveryCall((method) => {
    if (commit || method === "pulls.create" || w.opened.length === 0) return
    commit = "머지하는 중"
    w.github.pulls.merge(w.opened[0], { method: "merge", matchHead: String(w.pr(w.opened[0]).headRefOid) })
    commit = w.pr(w.opened[0]).mergeCommit
    w.pr(w.opened[0]).mergeCommit = null
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  for (const n of [1, 2]) assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 PR #3 의 머지를 요청했지만 결과를 확인하지 못했다`, "m"))
  assert.equal(w.records()[0]?.phase, "merging", r.text)
  assert.notEqual(w.remote("feat/1"), "", r.text)
  w.pr(w.opened[0]).mergeCommit = commit as { oid: string }
  const next = await w.run("1")
  assert.equal(w.remote("feat/1"), "", next.text)
  assertClean(w, next.text)
})

test("묶지 못하는 PR 은 이유를 알리고 그대로 두며 다른 호출이 바로 걸 수 있게 놓는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4], files: { 3: { "src/auth/login.ts": "x\n" } } })
  putBatch(w.orch, { ...batchRecord([batchMember(4, String(w.pr(4).headRefOid))]), repository: "github.com/owner/repo" })
  const r = await w.run("--batch", "1", "2", "3", "4")
  assert.deepEqual(states(w, 1, 2, 3, 4), ["MERGED", "MERGED", "OPEN", "OPEN"], r.text)
  assert.match(r.stdout, /^BATCH-REJECT 3 혼자 검사할 위험 경로를 고쳤다: src\/auth\/login\.ts\. 다음: Draft 면 Ready 로 바꾼 뒤 `orch queue merge 3` 로 혼자 머지한다$/m)
  assert.match(r.stdout, /^BATCH-REJECT 4 이미 묶음 b1 에 들어 있다/m)
  assert.equal(r.code, 1)
  const alone = await w.run("3")
  assert.doesNotMatch(alone.text, /실행권|이미 다른/, alone.text)
})

test("묶지 않은 PR 의 보류 알림에 이유가 들어 있다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2], files: { 2: { "src/auth/login.ts": "x\n" } } })
  const r = await w.run("--batch", "1", "2")
  // 상주 루프는 차례 기록의 held 를 읽어 QUEUE-DROPPED 로 코디네이터에게 알린다
  const { held } = JSON.parse(readFileSync(join(w.orch, "state", "queue-turn", `${process.pid}.json`), "utf8"))
  assert.deepEqual(
    held,
    [
      { pr: 1, reason: "묶지 않았다: 묶을 수 있는 PR 이 하나뿐이라 묶지 않는다" },
      { pr: 2, reason: "묶지 않았다: 혼자 검사할 위험 경로를 고쳤다: src/auth/login.ts" },
    ],
    r.text,
  )
})

test("큐를 걸 때 HEAD 를 읽지 못한 PR 은 묶지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  let armed = false
  w.github.onEveryCall((method, args) => {
    if (armed || method !== "pulls.view") return
    const [n, fields] = args as [string, string]
    if (n === "2" && fields.includes("headRefOid")) {
      armed = true
      w.github.failNext("pulls.view", { kind: "exit", code: 1, stderr: "HTTP 502" })
    }
  })
  const r = await w.run("--batch", "1", "2", "3")
  assert.equal(armed, true, r.text)
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.match(r.stdout, /^BATCH-REJECT 2 큐를 걸 때 HEAD 를 읽지 못했다/m)
})

test("큐를 건 뒤 묶기 전에 새 커밋이 올라온 PR 은 읽지 않은 커밋이라 묶지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  let pushed = false
  // 큐는 시작할 때 맡은 차례대로 HEAD 를 읽는다. PR 3 을 처음 읽을 때는 PR 2 의 HEAD 를 이미 읽었다
  w.github.onEveryCall((method, args) => {
    if (pushed || method !== "pulls.view" || args[0] !== "3" || !String(args[1]).includes("headRefOid")) return
    pushed = true
    w.push(2, { "modules/m2/b.ts": "더\n" })
  })
  const r = await w.run("--batch", "1", "2", "3")
  assert.equal(pushed, true, r.text)
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.match(r.stdout, /^BATCH-REJECT 2 맡긴 뒤 HEAD 가 바뀌었다/m)
})

test("맡기기 전에 이미 머지된 PR 은 거절로 알리지 않고 나머지만 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3], facts: { 2: { state: "MERGED" } } })
  const r = await w.run("--batch", "1", "2", "3")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 3), ["MERGED", "MERGED"], r.text)
  assert.doesNotMatch(r.stdout, /^(STOP|BATCH-REJECT) 2/m)
})

test("API 한도가 풀리지 않아 끝내 읽지 못한 PR 은 이유와 함께 거절하고 나머지를 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  let started = false
  w.github.onEveryCall((method, args) => {
    if (method === "repos.rest") started = true
    if (started && method === "pulls.view" && args[0] === "2") w.github.failNext("pulls.view", { kind: "rateLimit" })
  })
  const r = await w.run("--batch", "1", "2", "3")
  assert.match(r.stdout, /^BATCH-REJECT 2 .*GitHub API 한도로 머지 조건을 조회하지 못했다/m)
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
})

test("묶음 PR 의 HEAD 가 합친 커밋과 다르면 그 커밋으로는 머지하지 않고 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (pr, index) => {
    if (index === 0) pr.headRefOid = "c".repeat(40)
    return PASSED
  }
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(w.opened.length, 2, r.text)
  assert.equal(w.pr(w.opened[0]).state, "CLOSED", r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("묶을 수 있는 PR 이 하나뿐이면 묶음 PR 을 열지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2], files: { 2: { "src/auth/login.ts": "x\n" } } })
  const r = await w.run("--batch", "1", "2")
  assert.match(r.stdout, /^BATCH-ALONE 1 /m)
  assert.doesNotMatch(r.stdout, /BATCH-START/)
  assert.deepEqual(w.opened, [])
  assert.deepEqual(w.records(), [])
  assert.equal(r.code, 1)
})

test("저장소 규칙이 묶어서 머지하기를 막으면 아무 PR 도 묶지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2], state: { rest: { "repos/owner/repo": { default_branch: "main", allow_merge_commit: false } } } })
  const r = await w.run("--batch", "1", "2")
  assert.match(r.stdout, /^BATCH-OFF /m)
  assert.deepEqual(w.opened, [])
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"])
  assert.equal(r.code, 1)
})

test("묶기를 켜지 않은 저장소나 worker 워크트리에서는 시작하지 않는다", async (t) => {
  const off = batchWorld(t, { prs: [1, 2], config: { queue: { required: ["Tests"] } } })
  const refused = await off.run("--batch", "1", "2")
  assert.equal(refused.code, 2, refused.text)
  assert.match(refused.stderr, /묶어서 머지하기를 켜지 않았다/)
  const w = batchWorld(t, { prs: [1, 2] })
  const linked = join(w.dir, "linked")
  w.git("worktree", "add", "-q", "--detach", linked, "main")
  mkdirSync(join(linked, ".orch"), { recursive: true })
  const r = await w.run("--repo", linked, "--batch", "1", "2")
  assert.equal(r.code, 2, r.text)
  assert.match(r.stderr, /worker 워크트리에서는/)
  assert.deepEqual(w.opened, [])
})

test("사람이 묶음 PR 을 직접 머지했으면 구성 PR 의 뒤처리를 이어 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  let merged = false
  const queue: { merged_prs: number[] }[] = []
  w.hook("after-queue", (raw) => {
    queue.push(JSON.parse(raw))
    return { code: 0 }
  })
  w.github.onEveryCall((method) => {
    if (merged || method === "pulls.create" || w.opened.length === 0) return
    merged = true
    w.github.pulls.merge(w.opened[0], { method: "merge", matchHead: String(w.pr(w.opened[0]).headRefOid) })
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(w.calls("pulls.merge").length, 1)
  assert.deepEqual(
    queue.map((one) => one.merged_prs),
    [[1, 2]],
    "직접 머지한 묶음의 구성 PR 이 after-queue 에서 빠졌다",
  )
  assert.equal(w.remote("feat/1"), "")
  assertClean(w, r.text)
})

test("도는 동안 차례 기록에는 묶음 PR 이 아니라 구성 PR 번호와 묶음 처리 단계를 적는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const turns: { pr: number | null; phase: string }[] = []
  w.hook("before-merge", () => {
    turns.push(JSON.parse(readFileSync(join(w.orch, "state", "queue-turn", `${process.pid}.json`), "utf8")))
    return { code: 0 }
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(
    turns.map(({ pr, phase }) => [pr, phase]),
    [
      [1, "묶음 처리"],
      [2, "묶음 처리"],
    ],
    r.text,
  )
})

test("CI 를 건너뛴 Draft 는 건너뛴 필수 체크를 막는 저장소에서도 묶고, 묶음 PR 의 건너뛴 체크는 막는다", async (t) => {
  const skipped = [{ ...PASSED[0], conclusion: "SKIPPED" }]
  const world = () => {
    const facts = { isDraft: true, statusCheckRollup: skipped }
    return batchWorld(t, { prs: [1, 2], facts: { 1: facts, 2: facts }, config: { queue: { batch: { enabled: true, risky_paths: "deploy/**" }, required: ["Tests"], block_skipped_required: true } } })
  }
  const passed = world()
  const r = await passed.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual([passed.pr(1).state, passed.pr(2).state], ["MERGED", "MERGED"])

  const held = world()
  held.checks = () => skipped
  const no = await held.run("--batch", "1", "2")
  assert.equal(no.code, 1, no.text)
  assert.deepEqual([held.pr(1).state, held.pr(2).state, held.batchBranches()], ["OPEN", "OPEN", []], no.text)
})

test("도는 중에 묶기를 끄면 맡은 PR 은 끝까지 하고 새 묶음은 받지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6, 7, 8] })
  w.checks = () => {
    writeFileSync(join(w.orch, "config.json"), JSON.stringify({ queue: { required: ["Tests"] } }))
    return PASSED
  }
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.equal(r.code, 0, r.text)
  assert.equal(w.opened.length, 2)
  for (const n of [1, 2, 3, 4, 5, 6]) assert.equal(w.pr(n).state, "MERGED", r.text)
  const next = await w.run("--batch", "7", "8")
  assert.equal(next.code, 2, next.text)
})

test("필수 체크를 정하지 않은 저장소에서 묶음 PR 에 체크가 아직 붙지 않았으면 없다고 멈추지 않고 붙기를 기다린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2], config: { queue: { batch: { enabled: true, risky_paths: ["src/auth/**"] } } }, state: { requiredChecks: { main: [] } } })
  w.checks = () => []
  let reads = 0
  w.github.onEveryCall((method, args) => {
    if (method === "checks.rollup" && args[0] === String(w.opened[0]) && ++reads === 3) w.pr(w.opened[0]).statusCheckRollup = PASSED
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("최신화를 켠 저장소에서 큐가 기준 브랜치를 합친 묶음 PR 은 새 커밋으로 기록을 맞춰 그대로 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const repos = w.github.repos
  const behindBy = repos.behindBy.bind(repos)
  repos.behindBy = (ref, base, head) => {
    w.git("fetch", "-q", "origin", base)
    w.github.state.behind[`${base}...${head}`] = w.git("rev-list", "--count", `${head}..origin/${base}`)
    return behindBy(ref, base, head)
  }
  w.checks = (_pr, index) => {
    if (index === 0) w.pushMain({ "src/later.ts": "나중\n" })
    return PASSED
  }
  const r = await w.run("--batch", "--require-up-to-date", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(w.calls("pulls.updateBranch").length, 1, r.text)
  assert.equal(w.opened.length, 1, "기준 브랜치를 합친 묶음 PR 을 버리고 다시 묶었다")
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("라벨로만 위험한 PR 이 든 묶음은 위험한 PR 만 최신화하는 저장소에서도, 묶은 뒤 기준 브랜치가 움직이면 합친 뒤 머지한다", async (t) => {
  const carry = { enabled: true, reverify_paths: ["src/auth/**"], reverify_labels: ["security"] }
  const queue = { batch: { enabled: true, risky_paths: ["src/auth/**"] }, required: ["Tests"], verification_carry_over: carry }
  const w = batchWorld(t, { prs: [1, 2], config: { queue }, facts: { 1: { labels: [{ name: "security" }] } } })
  const repos = w.github.repos
  const behindBy = repos.behindBy.bind(repos)
  repos.behindBy = (ref, base, head) => {
    w.git("fetch", "-q", "origin", base)
    w.github.state.behind[`${base}...${head}`] = w.git("rev-list", "--count", `${head}..origin/${base}`)
    return behindBy(ref, base, head)
  }
  w.checks = (_pr, index) => {
    if (index === 0) w.pushMain({ "src/later.ts": "나중\n" })
    return PASSED
  }
  const r = await w.run("--batch", "--require-up-to-date", "--up-to-date-when", "risky", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(w.calls("pulls.updateBranch").length, 1, r.text)
  assert.match(r.stdout, /갱신 필요\(묶음 PR 이다\)/)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("문서만 바꾼 구성 PR 은 after-queue 의 코드 PR 목록에 넣지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2], files: { 2: { "docs/a.md": "2\n" } } })
  const queue: { merged_prs: number[]; code_prs: number[] }[] = []
  w.hook("after-queue", (raw) => {
    queue.push(JSON.parse(raw))
    return { code: 0 }
  })
  const r = await w.run("--batch", "--docs-glob", "docs/**", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(
    queue.map((one) => [one.merged_prs, one.code_prs]),
    [[[1, 2], [1]]],
    r.text,
  )
})

test("검사하는 동안 설정 파일이 깨지면 묶음을 치우고 설정 오류로 끝낸다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = () => {
    writeFileSync(join(w.orch, "config.json"), "{")
    return PASSED
  }
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 2, r.text)
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  assertClean(w, r.text)
})

test("뒤처리하다 설정 파일이 깨지면 뒤 묶음을 검사하지 않고 알린 뒤, 다음 큐가 이어 가게 기록을 남긴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  w.hook("after-merge", () => {
    writeFileSync(join(w.orch, "config.json"), "{")
    return { code: 0 }
  })
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.notEqual(r.code, 0, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4, 5, 6), ["MERGED", "MERGED", "MERGED", "MERGED", "OPEN", "OPEN"], r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.match(r.stdout, /^경고: 묶음 PR #7 은 머지됐지만 뒤처리를 마치지 못했다/m)
  assert.doesNotMatch(r.stdout, /BATCH-SPLIT|에서 뺐다/)
  for (const n of [5, 6]) assert.match(r.stdout, new RegExp(`^STOP ${n} 앞 묶음의 뒤처리를 마치지 못해 검사하지 않았다`, "m"))
  assert.doesNotMatch(r.stdout, /^STOP [1-4] /m, "이미 머지한 PR 을 검사하지 않았다고 알렸다")
  assert.match(r.stdout, /^QUEUE-HELD 5 6$/m)
  assert.equal(w.records()[0]?.phase, "merged", r.text)
})

test("뒤 묶음이 없어도 머지한 뒤처리를 마치지 못했으면 성공으로 끝내지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.hook("after-merge", () => {
    writeFileSync(join(w.orch, "config.json"), "{")
    return { code: 0 }
  })
  const r = await w.run("--batch", "1", "2")
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
  assert.equal(r.code, 3, r.text)
  assert.doesNotMatch(r.stdout, /^STOP/m)
})

test("도는 중에 묶음 기록이 깨지면 머지하지 않은 PR 만 모두 이유와 함께 알린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6, 7], files: { 7: { "src/auth/login.ts": "x\n" } } })
  w.checks = (_pr, index) => {
    if (index === 0) return PASSED
    const folder = join(w.orch, "state", "batches")
    for (const name of readdirSync(folder).filter((one) => one.endsWith(".json"))) writeFileSync(join(folder, name), "{")
    return PASSED
  }
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6", "7")
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2, 3, 4, 5, 6), ["MERGED", "MERGED", "MERGED", "MERGED", "OPEN", "OPEN"], r.text)
  const { held } = JSON.parse(readFileSync(join(w.orch, "state", "queue-turn", `${process.pid}.json`), "utf8")) as { held: { pr: number; reason: string }[] }
  assert.deepEqual(
    held.map(({ pr }) => pr),
    [7, 5, 6],
    r.text,
  )
  assert.match(held[1].reason, /묶음을 처리하지 못했다/)
})

// 묶음 PR 의 머지 요청을 처음 times 번 API 한도로 거절한다. 거절할 때마다 act 를 부른다. 요청한 횟수를 돌려준다
function limitMerges(w: World, times: number, act: (nth: number, pull: number) => void = () => {}): () => number {
  let nth = 0
  w.github.onEveryCall((method, args) => {
    if (method !== "pulls.merge" || ++nth > times) return
    act(nth, Number(args[0]))
    w.github.failNext("pulls.merge", { kind: "rateLimit" })
  })
  return () => nth
}

test("머지 요청이 API 한도로 거절되면 PR 을 빼지 않고, 풀리기를 기다려 다시 판정한 뒤 같은 묶음 PR 을 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const before = collect(w, "before-merge")
  const asked = limitMerges(w, 1)
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.match(r.stdout, /API-WAIT 3 .*머지 결과를 확인하지 못했다/)
  assert.equal(asked(), 2, r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
  for (const n of [1, 2]) assert.deepEqual(mergeSteps(w, n), ["attempt", "failed", "attempt", "done"], r.text)
  assert.equal(before.length, 2, "같은 커밋에서 before-merge 를 다시 냈다")
  assertClean(w, r.text)
})

test("한도로 거절된 머지 요청이 실제로는 머지됐으면 다시 요청하지 않고 뒤처리를 한 번 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const after = collect(w, "after-merge")
  const { merge } = w.github.pulls
  let asked = 0
  w.github.pulls.merge = (...args) => {
    asked += 1
    const landed = merge(...args)
    assert.equal(landed.ok, true)
    w.github.failNext("pulls.merge", { kind: "rateLimit" })
    return merge(...args)
  }
  const r = await w.run("--batch", "1", "2")
  assert.equal(asked, 1, r.text)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(
    after.map((one) => one.pr.number),
    [1, 2],
    r.text,
  )
  assertClean(w, r.text)
})

test("한도로 거절된 머지 요청이 다시 판정하기 직전에 반영되면 다시 요청하지 않고, 머지하기 전에 정한 문서 PR 구분을 쓴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2], files: { 2: { "docs/a.md": "2\n" } } })
  const queue: { merged_prs: number[]; code_prs: number[] }[] = []
  w.hook("after-queue", (raw) => {
    queue.push(JSON.parse(raw))
    return { code: 0 }
  })
  const { merge } = w.github.pulls
  let asked = 0
  let land: (() => void) | null = null
  w.github.pulls.merge = (...args) => {
    asked += 1
    land = () => void merge(...args)
    w.github.failNext("pulls.merge", { kind: "rateLimit" })
    return merge(...args)
  }
  // 세 번 열려 있는 것을 확인하면 구성 PR 의 기록을 되돌린다. 그 뒤 처음 묶음 PR 을 읽을 때 머지됨으로 바뀐다
  w.github.onEveryCall((method, args) => {
    if (!land || method !== "pulls.view" || args[0] !== String(w.opened[0]) || mergeSteps(w, 2).at(-1) !== "failed") return
    const now = land
    land = null
    now()
  })
  const r = await w.run("--batch", "--docs-glob", "docs/**", "1", "2")
  assert.equal(land, null, r.text)
  assert.equal(asked, 1, r.text)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(
    queue.map((one) => [one.merged_prs, one.code_prs]),
    [[[1, 2], [1]]],
    r.text,
  )
})

test("머지 요청의 한도를 기다리는 동안 구성 PR 에 새 커밋이 올라오면 앞 판정으로 머지하지 않고 그 PR 을 뺀다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3] })
  limitMerges(w, 1, () => void w.push(2, { "modules/m2/b.ts": "더\n" }))
  const r = await w.run("--batch", "1", "2", "3")
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.equal(w.opened.length, 2, r.text)
  assert.equal(w.pr(w.opened[0]).state, "CLOSED", r.text)
  assert.match(r.stdout, /^STOP 2 .*맡긴 뒤 HEAD 가 바뀌었다/m)
})

test("머지 요청의 한도를 기다리는 동안 묶음 PR 의 HEAD 가 바뀌면 그 커밋을 머지하지 않고 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  limitMerges(w, 1, (_nth, pull) => {
    w.pr(pull).headRefOid = "c".repeat(40)
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(w.opened.length, 2, r.text)
  assert.notEqual(w.pr(w.opened[0]).state, "MERGED", r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("머지 요청의 한도를 기다리는 동안 기준 브랜치가 움직이면 합친 사본을 다시 검사한 뒤 요청한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const seen = collect(w, "verify-merged")
  const asked = limitMerges(w, 1, () => void w.pushMain({ "src/later.ts": "나중\n" }))
  const r = await w.run("--batch", "--verify-merged-when", "always", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(seen.length, 2, r.text)
  assert.equal(asked(), 2, r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("머지 요청의 한도를 기다리는 동안 묶음 PR 의 CI 가 실패로 바뀌면 다시 요청하지 않고 나눠서 검사한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  limitMerges(w, 1, (_nth, pull) => {
    w.pr(pull).statusCheckRollup = FAILED
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.match(r.stdout, /BATCH-SPLIT \S+ 1 \| 2/)
  assert.equal(w.pr(w.opened[0]).state, "CLOSED", r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("머지 요청이 계속 API 한도로 거절되면 정한 횟수만 다시 요청하고 이유를 알린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  // 한도가 없어도 끝나도록 열두 번 뒤에는 받아들인다
  const asked = limitMerges(w, 12)
  const r = await w.run("--batch", "1", "2")
  assert.equal(asked(), 4, r.text)
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["OPEN", "OPEN"], r.text)
  for (const n of [1, 2]) assert.match(r.stdout, new RegExp(`^STOP ${n} .*GitHub API 한도로 머지를 요청하지 못했다`, "m"))
  assertClean(w, r.text)
})

test("머지 요청도 결과 확인도 한도로 계속 거절되면 머지 요청 단계로 남기고, 다음 큐가 머지된 것을 확인해 뒤처리한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const { merge } = w.github.pulls
  let asked = false
  let limited = true
  // 한도로 보지 않는 코드는 상태를 읽을 때까지 되풀이한다. 스무 번 뒤에는 읽혀 테스트가 멈추지 않고 실패한다
  let reads = 0
  w.github.pulls.merge = (...args) => {
    merge(...args)
    asked = true
    w.github.failNext("pulls.merge", { kind: "rateLimit" })
    return merge(...args)
  }
  w.github.onEveryCall((method, args) => {
    if (asked && limited && method === "pulls.view" && args[0] === String(w.opened[0]) && ++reads <= 20) w.github.failNext("pulls.view", { kind: "rateLimit" })
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 1, r.text)
  assert.equal(r.stdout.match(/API-WAIT 3 /g)?.length, 3, r.text)
  for (const n of [1, 2]) assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 PR #3 의 머지를 요청했지만 결과를 확인하지 못했다`, "m"))
  assert.equal(w.records()[0]?.phase, "merging", r.text)
  limited = false
  const next = await w.run("1")
  assert.equal(w.remote("feat/1"), "", next.text)
  assertClean(w, next.text)
})

test("머지 커밋을 읽다 API 한도에 걸리면 풀리기를 기다렸다가 읽어 뒤처리를 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  let limited = 0
  w.github.onEveryCall((method, args) => {
    if (method !== "pulls.view" || args[0] !== String(w.opened[0]) || args[1] !== "mergeCommit" || limited > 0) return
    limited += 1
    w.github.failNext("pulls.view", { kind: "rateLimit" })
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(limited, 1, r.text)
  assert.match(r.stdout, /API-WAIT 3 .*머지 커밋을 조회하지 못했다/)
  assert.equal(r.code, 0, r.text)
  assertClean(w, r.text)
})

// after-merge 와 after-queue 가 받은 PR 번호를 모은다
function settledBy(w: World): { merged: number[]; queue: [number[], number[]][] } {
  const seen = { merged: [] as number[], queue: [] as [number[], number[]][] }
  w.hook("after-merge", (raw) => {
    seen.merged.push((JSON.parse(raw) as Hook).pr.number)
    return { code: 0 }
  })
  w.hook("after-queue", (raw) => {
    const { merged_prs, code_prs } = JSON.parse(raw) as { merged_prs: number[]; code_prs: number[] }
    seen.queue.push([merged_prs, code_prs])
    return { code: 0 }
  })
  return seen
}

// 1 과 2 의 뒤처리를 한 번씩 했다. 둘 다 코드 PR 이다
const SETTLED = { merged: [1, 2], queue: [[1, 2]].map((prs) => [prs, prs]) }

// 첫 머지 요청을 한도로 거절해 둔다. 열려 있는 것을 확인한 큐가 다시 판정하는 동안 when 이 참이 되면 머지로 드러난다.
// reread 는 거절된 뒤 묶음 PR 을 열린 것으로 다시 읽었는가다. 요청한 횟수와 드러났는지를 준다
function landLate(w: World, when: (method: string, args: unknown[], reread: boolean) => boolean): { asked: number; landed: boolean } {
  const seen = { asked: 0, landed: false }
  const { merge } = w.github.pulls
  let land: (() => void) | null = null
  w.github.pulls.merge = (...args) => {
    seen.asked += 1
    if (seen.asked > 1) return merge(...args)
    land = () => void merge(...args)
    w.github.failNext("pulls.merge", { kind: "rateLimit" })
    return merge(...args)
  }
  let reread = false
  w.github.onEveryCall((method, args) => {
    if (!land || mergeSteps(w, 2).at(-1) !== "failed") return
    if (method === "checks.rollup" && args[0] === String(w.opened[0])) reread = true
    if (!when(method, args, reread)) return
    const now = land
    land = null
    seen.landed = true
    now()
  })
  return seen
}

for (const [label, when] of [
  ["구성 PR 을 다시 읽을 때", (method: string, args: unknown[], reread: boolean) => reread && method === "pulls.view" && args[0] === "1"],
  ["앞 구성 PR 을 읽고 뒤 구성 PR 을 읽을 때", (method: string, args: unknown[], reread: boolean) => reread && method === "pulls.view" && args[0] === "2"],
] as const) {
  test(`한도로 거절된 머지 요청이 묶음 PR 을 다시 읽은 뒤 ${label} 반영되면 빼지 않고 뒤처리를 한다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2], files: { 2: { "docs/a.md": "2\n" } } })
    const settled = settledBy(w)
    const late = landLate(w, when)
    const r = await w.run("--batch", "--docs-glob", "docs/**", "1", "2")
    assert.deepEqual(late, { asked: 1, landed: true }, r.text)
    assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
    assert.deepEqual(settled, { merged: [1, 2], queue: [[[1, 2], [1]]] }, r.text)
    assert.equal(r.code, 0, r.text)
    assert.deepEqual([w.remote("feat/1"), w.remote("feat/2")], ["", ""], r.text)
    assert.doesNotMatch(r.stdout, /^STOP/m)
    assertClean(w, r.text)
  })
}

for (const [label, place] of [
  ["구성 PR 을 다시 읽을 때", "member"],
  ["before-merge 를 내는 동안", "hook"],
  ["마지막으로 체크를 볼 때", "checks"],
] as const) {
  test(`묶음 PR 을 읽은 뒤 ${label} 사람이 직접 머지하면 구성 PR 을 빼지 않고 뒤처리를 한다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2] })
    const settled = settledBy(w)
    let merged = 0
    const byHand = () => {
      if (merged++ === 0) w.github.pulls.merge(w.opened[0], { method: "merge", matchHead: String(w.pr(w.opened[0]).headRefOid) })
    }
    if (place === "hook") {
      w.hook("before-merge", () => {
        byHand()
        return { code: 1 }
      })
    } else if (place === "checks") atLastLook(w, 2, byHand)
    else {
      let read = false
      w.github.onEveryCall((method, args) => {
        if (w.opened.length === 0) return
        if (method === "checks.rollup" && args[0] === String(w.opened[0])) read = true
        if (read && method === "pulls.view" && args[0] === "1") byHand()
      })
    }
    const r = await w.run("--batch", "1", "2")
    const { text } = r
    assert.ok(merged > 0, text)
    assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], text)
    assert.deepEqual(settled, SETTLED, text)
    assert.equal(r.code, 0, text)
    assert.doesNotMatch(r.stdout, /^STOP/m, text)
    assertClean(w, text)
  })
}

test("실패한 잡을 다시 돌리는 사이 사람이 묶음 PR 을 머지하면 구성 PR 을 빼지 않고 뒤처리를 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const settled = settledBy(w)
  w.checks = () => [{ ...FAILED[0], detailsUrl: "https://github.com/owner/repo/actions/runs/55/job/1" }]
  w.github.state.runs["55"] = { status: "completed", run_attempt: 1 }
  const checks = w.github.checks
  const rerunFailed = checks.rerunFailed.bind(checks)
  checks.rerunFailed = (ref, run, read) => {
    const [pull] = w.opened
    w.github.pulls.merge(pull, { method: "merge", matchHead: String(w.pr(pull).headRefOid) })
    w.github.state.runs["55"] = { status: "in_progress", run_attempt: 2 }
    return rerunFailed(ref, run, read)
  }
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
  assert.deepEqual(settled, SETTLED, r.text)
  assert.doesNotMatch(r.stdout, /새 시도를 기다린다/, "이미 머지된 묶음의 CI 를 기다렸다")
  assert.equal(r.code, 0, r.text)
  assertClean(w, r.text)
})

// 묶음 PR 을 사람이 한 번 직접 머지한다
function handMerge(w: World): { by: () => void; done: () => boolean } {
  let done = false
  const by = (): void => {
    if (done) return
    done = true
    w.github.pulls.merge(w.opened[0], { method: "merge", matchHead: String(w.pr(w.opened[0]).headRefOid) })
  }
  return { by, done: () => done }
}

const FAILED_RUN = [{ ...FAILED[0], detailsUrl: "https://github.com/owner/repo/actions/runs/55/job/1" }]
// 큐가 CI 실패를 나누려고 묶음 PR 의 체크를 다시 읽는 호출인가
const rereads = (w: World, method: string, args: unknown[]): boolean => method === "checks.rollup" && args[0] === String(w.opened[0]) && (args[2] as { cache?: boolean }).cache === false

// 구성 PR n 에 수정 요청을 넣는다
const askFix = (w: World, n: number): void => void leaveBatches(w.repo, { url: `https://github.com/owner/repo/pull/${n}`, number: n }, "수정 요청을 받았다")

// PR 2 를 끝없이 다시 읽는 큐를 끊는다. 끊었으면 단언에서 실패한다
function assertEnds(w: World): (text: string) => void {
  const LIMIT = 60
  let reads = 0
  w.github.onEveryCall((method, args) => {
    if (method === "pulls.view" && args[0] === "2" && ++reads > LIMIT) throw new Error("큐가 끝나지 않는다")
  })
  return (text) => assert.ok(reads <= LIMIT, `PR 2 를 ${LIMIT}번 넘게 읽었다\n${text}`)
}

// CI 실패를 어떻게 다룰지 정한 큐가 묶음 PR 이 이미 머지됐는지 읽을 때 act 를 한 번 부른다. nth 는 실패를 몇 번째 다시 읽은 뒤인지다
function whenDecided(w: World, act: () => void, nth = 1): () => boolean {
  let read = 0
  let acted = false
  w.github.onEveryCall((method, args) => {
    if (w.opened.length === 0) return
    if (rereads(w, method, args)) read += 1
    if (acted || read < nth || method !== "pulls.view" || args[0] !== String(w.opened[0])) return
    acted = true
    act()
  })
  return () => acted
}

// 사람이 직접 머지한 묶음의 구성 PR 을 빼거나 나누지 않고 뒤처리를 한 번씩 했는가
function assertLanded(w: World, settled: ReturnType<typeof settledBy>, r: Awaited<ReturnType<World["run"]>>): void {
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
  assert.deepEqual(settled, SETTLED, r.text)
  assert.doesNotMatch(r.stdout, /^(STOP|QUEUE-HELD|BATCH-SPLIT)/m, r.text)
  assert.equal(r.code, 0, r.text)
  assertClean(w, r.text)
}

// CI 가 실패한 뒤 그 실패를 다루는 동안 사람이 머지하는 자리. act 가 그 자리에서 머지하게 해 둔다
const WHILE_FAILING: [string, unknown[], (w: World, merge: () => void) => void][] = [
  [
    "실패한 체크의 한도가 끝내 풀리지 않는 사이",
    FAILED,
    (w, merge) => {
      let nth = 0
      w.github.onEveryCall((method, args) => {
        if (!rereads(w, method, args)) return
        if (++nth === 2) merge()
        // 한도가 없어도 끝나도록 스무 번 뒤에는 읽힌다
        if (nth <= 20) w.github.failNext("checks.rollup", { kind: "rateLimit" })
      })
    },
  ],
  [
    "실패한 실행이 기다리는 시간 안에 끝나지 않는 사이",
    FAILED_RUN,
    (w, merge) => {
      w.github.state.runs["55"] = { status: "in_progress", run_attempt: 1 }
      w.github.onEveryCall((method) => {
        if (method === "checks.run") merge()
      })
    },
  ],
  [
    "기준 커밋도 실패해 묶기를 멈추기 직전에",
    FAILED,
    (w, merge) => {
      const row = { id: 1, name: "Tests", status: "completed", conclusion: "failure" }
      w.github.state.rest[`repos/owner/repo/commits/${w.remote("main")}/check-runs?per_page=100`] = { total_count: 1, check_runs: [row] }
      w.github.onEveryCall((method) => {
        if (method === "checks.commitStatuses" && w.opened.length > 0) merge()
      })
    },
  ],
  [
    "실패와 통과가 번갈아 보여 그만두기 직전에",
    FAILED,
    (w, merge) => {
      let nth = 0
      w.github.onEveryCall((method, args) => {
        if (method !== "checks.rollup" || w.opened.length === 0 || args[0] !== String(w.opened[0])) return
        const again = rereads(w, method, args)
        w.pr(w.opened[0]).statusCheckRollup = again ? PASSED : FAILED
        if (again && ++nth === 3) merge()
      })
    },
  ],
  [
    "한도를 기다리다 구성 PR 이 수정 요청으로 빠지고",
    FAILED,
    (w, merge) => {
      let nth = 0
      w.github.onEveryCall((method, args) => {
        if (!rereads(w, method, args) || ++nth > 1) return
        w.github.failNext("checks.rollup", { kind: "rateLimit" })
        askFix(w, 2)
        merge()
      })
    },
  ],
]
for (const [label, checks, arrange] of WHILE_FAILING) {
  test(`CI 가 실패한 뒤 ${label} 사람이 묶음 PR 을 머지하면 나누거나 빼지 않고 뒤처리를 한다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2] })
    const settled = settledBy(w)
    w.checks = () => checks
    const hand = handMerge(w)
    arrange(w, hand.by)
    const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
    assert.equal(hand.done(), true, r.text)
    assertLanded(w, settled, r)
  })
}

test("한도로 거절된 머지 요청이 CI 가 실패로 바뀐 뒤 실패를 다시 읽을 때 반영되면 나누지 않고, 머지하기 전에 정한 문서 PR 구분을 쓴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2], files: { 2: { "docs/a.md": "2\n" } } })
  const settled = settledBy(w)
  const late = landLate(w, (method, args) => {
    w.pr(w.opened[0]).statusCheckRollup = FAILED
    return rereads(w, method, args)
  })
  const r = await w.run("--batch", "--docs-glob", "docs/**", "1", "2")
  assert.deepEqual(late, { asked: 1, landed: true }, r.text)
  assert.deepEqual(settled, { merged: [1, 2], queue: [[[1, 2], [1]]] }, r.text)
  assert.doesNotMatch(r.stdout, /^(STOP|QUEUE-HELD|BATCH-SPLIT)/m, r.text)
  assert.equal(r.code, 0, r.text)
  assertClean(w, r.text)
})

for (const [label, prs, limited] of [
  ["PR 이 둘이면", [1, 2], false],
  ["PR 이 둘이고 그 조회가 API 한도에 걸려도", [1, 2], true],
  ["PR 이 넷이면", [1, 2, 3, 4], false],
] as const) {
  test(`나누기로 정한 뒤 묶음 PR 을 읽는 사이 구성 PR 이 수정 요청을 받았을 때 ${label} 그 PR 만 빼고 나머지를 머지한다`, async (t) => {
    const w = batchWorld(t, { prs: [...prs] })
    w.checks = (_pr, index) => (index === 0 ? FAILED : PASSED)
    const ends = assertEnds(w)
    const acted = whenDecided(w, () => {
      askFix(w, 2)
      if (limited) w.github.failNext("pulls.view", { kind: "rateLimit" })
    })
    const r = await w.run("--batch", ...prs.map(String))
    ends(r.text)
    assert.equal(acted(), true, r.text)
    assert.deepEqual(
      states(w, ...prs),
      prs.map((n) => (n === 2 ? "OPEN" : "MERGED")),
      r.text,
    )
    assert.match(r.stdout, /^STOP 2 묶음 \S+ 에서 뺐다: 수정 요청을 받았다/m)
    assert.doesNotMatch(r.stdout, /^STOP [134] |^BATCH-SPLIT/m)
    assert.equal(w.opened.length, 2, r.text)
    assertClean(w, r.text)
  })
}

test("실패와 통과가 번갈아 보여 그만두기로 정한 뒤 구성 PR 이 수정 요청을 받으면 나머지를 함께 빼지 않고 다시 묶는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  w.checks = (_pr, index) => (index === 0 ? FAILED : PASSED)
  w.github.onEveryCall((method, args) => {
    if (method === "checks.rollup" && w.opened.length === 1 && args[0] === String(w.opened[0])) w.pr(w.opened[0]).statusCheckRollup = rereads(w, method, args) ? PASSED : FAILED
  })
  const acted = whenDecided(w, () => askFix(w, 2), 3)
  const r = await w.run("--batch", "1", "2")
  assert.equal(acted(), true, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "OPEN"], r.text)
  assert.doesNotMatch(r.stdout, /^STOP 1 /m, r.text)
  assertClean(w, r.text)
})

// 다른 프로세스가 묶음 기록을 잠근 채 수정 요청을 적는 동안 큐는 잠금을 기다린다. 기다리는 순간(Atomics.wait)에 요청을 적고 잠금을 놓는다
for (const [label, fixed, opened, left] of [
  ["나누려고", 2, 1, { 1: "MERGED", 2: "OPEN" }],
  ["혼자 실패한 PR 을 빼려고", 1, 2, { 1: "OPEN", 2: "MERGED" }],
] as const) {
  test(`${label} 기록의 잠금을 기다리는 사이 구성 PR 이 수정 요청을 받으면 정한 대로 하지 않고 그 이유로 뺀다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2] })
    w.checks = (_pr, index) => (index < opened ? FAILED : PASSED)
    const ends = assertEnds(w)
    const folder = join(w.orch, "state", "batches")
    let lock = ""
    let read = false
    w.github.onEveryCall((method, args) => {
      const pull = String(w.opened[opened - 1])
      if (method === "checks.rollup" && args[0] === pull && (args[2] as { cache?: boolean }).cache === false) read = true
      if (!read || lock !== "" || method !== "pulls.view" || args[0] !== pull) return
      lock = join(folder, `${w.records()[0].id}.json.lock`)
      mkdirSync(lock)
      writeFileSync(join(lock, "owner"), `${process.pid} other`)
    })
    let waited = 0
    t.mock.method(Atomics, "wait", () => {
      waited += 1
      rmSync(lock, { recursive: true })
      askFix(w, fixed)
      return "timed-out"
    })
    const r = await w.run("--batch", "1", "2")
    ends(r.text)
    assert.equal(waited, 1, r.text)
    assert.deepEqual({ 1: w.pr(1).state, 2: w.pr(2).state }, left, r.text)
    assert.match(r.stdout, new RegExp(`^STOP ${fixed} 묶음 \\S+ 에서 뺐다: 수정 요청을 받았다`, "m"))
    assertClean(w, r.text)
  })
}

test("CI 실패를 다룬 뒤 묶음 PR 의 상태를 읽다 API 한도에 걸리면 풀리기를 기다려 읽고, 이미 머지됐으면 뒤처리를 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const settled = settledBy(w)
  w.checks = () => FAILED
  const hand = handMerge(w)
  const acted = whenDecided(w, () => {
    hand.by()
    w.github.failNext("pulls.view", { kind: "rateLimit" })
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(acted(), true, r.text)
  assert.match(r.stdout, /API-WAIT 3 .*묶음 PR 의 상태를 확인하지 못했다/)
  assertLanded(w, settled, r)
})

test("한도를 기다리는 동안 사람이 머지하고 수정 요청이 온 뒤 묶음 PR 조회도 한도로 거절되면, 풀리기를 기다려 읽고 뒤처리를 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const settled = settledBy(w)
  const hand = handMerge(w)
  w.github.onEveryCall((method, args) => {
    if (hand.done() || method !== "checks.rollup" || w.opened.length === 0 || args[0] !== String(w.opened[0])) return
    w.github.failNext("checks.rollup", { kind: "rateLimit" })
    askFix(w, 2)
    hand.by()
    w.github.failNext("pulls.view", { kind: "rateLimit" })
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(hand.done(), true, r.text)
  assertLanded(w, settled, r)
})

test("머지 직전에 API 한도를 기다렸어도 바뀐 것이 없으면 한 번만 다시 판정하고 같은 묶음 PR 을 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const looks = atLastLook(w, 2, (nth) => nth === 1 && w.github.failNext("checks.rollup", { kind: "rateLimit" }))
  const r = await w.run("--batch", "1", "2")
  assert.equal(looks(), 2, r.text)
  assert.equal(r.code, 0, r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

for (const [label, place] of [
  ["묶음 PR 의 체크를", "pull"],
  ["뒤 구성 PR 을", "member"],
] as const) {
  test(`머지 직전에 ${label} 읽다 API 한도를 기다리는 동안 앞 구성 PR 에 새 리뷰 스레드가 달리면 그 PR 을 빼고 머지한다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2] })
    let limited = false
    let looks = 0
    const limit = (method: "checks.rollup" | "pulls.view"): void => {
      limited = true
      w.github.state.threads["1"] = "1"
      w.github.failNext(method, { kind: "rateLimit" })
    }
    if (place === "pull") atLastLook(w, 2, (nth) => nth === 1 && limit("checks.rollup"))
    else {
      w.github.onEveryCall((method, args) => {
        if (w.opened.length === 0) return
        if (method === "pulls.unresolvedThreads" && (args[1] as { number: number }).number === 1) looks += 1
        if (!limited && looks > 0 && method === "pulls.view" && args[0] === "2") limit("pulls.view")
      })
    }
    const r = await w.run("--batch", "1", "2")
    assert.equal(limited, true, r.text)
    assert.deepEqual(states(w, 1, 2), ["OPEN", "MERGED"], r.text)
    assert.match(r.stdout, /^STOP 1 .*미해결 리뷰 스레드/m)
  })
}

// 검사가 멈춘 바로 그때 묶음 PR 을 다시 읽는지 본다. 멈춘 뒤에 CI 실패를 다루는 쪽이 대신 알아채지 않게, 체크를 다시 읽지 않은 것까지 본다
for (const [label, checks, act] of [
  ["CI 가 실패로 끝나는 순간", PASSED, (w: World) => void (w.pr(w.opened[0]).statusCheckRollup = FAILED)],
  ["체크 대기 시간을 넘기는 동안", RUNNING, () => {}],
  ["수정 요청으로 구성 PR 이 빠지는 순간", RUNNING, (w: World) => askFix(w, 2)],
] as const) {
  test(`${label} 사람이 묶음 PR 을 머지하면 실패를 다시 읽지 않고 바로 뒤처리를 한다`, async (t) => {
    const w = batchWorld(t, { prs: [1, 2] })
    const settled = settledBy(w)
    w.checks = () => checks
    const hand = handMerge(w)
    let again = 0
    w.github.onEveryCall((method, args) => {
      if (rereads(w, method, args)) again += 1
      if (hand.done() || method !== "checks.rollup" || w.opened.length === 0 || args[0] !== String(w.opened[0])) return
      act(w)
      hand.by()
    })
    const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "1", "1", "2")
    assert.equal(hand.done(), true, r.text)
    assertLanded(w, settled, r)
    assert.equal(again, 0, r.text)
  })
}

test("큐가 꺼진 사이 구성 PR 이 수정 요청으로 빠지고 사람이 묶음 PR 을 머지했으면 이어받은 큐가 다시 묶지 않고 뒤처리를 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const settled = settledBy(w)
  w.killAt((method, args) => method === "checks.rollup" && w.opened.length > 0 && args[0] === String(w.opened[0]))
  const dead = await w.run("--batch", "1", "2")
  askFix(w, 2)
  handMerge(w).by()
  const r = await w.run("--batch-resume", w.records()[0].id)
  assert.deepEqual(settled, SETTLED, `${dead.text}\n${r.text}`)
  assert.equal(w.opened.length, 1, r.text)
  assertClean(w, r.text)
})

test("앞 구성 PR 이 새 리뷰 스레드로 빠진 직후 사람이 묶음 PR 을 머지하면 뒤처리한 PR 을 보류로 알리지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const settled = settledBy(w)
  const hand = handMerge(w)
  let looked = false
  w.github.onEveryCall((method, args) => {
    if (method === "checks.rollup" && w.opened.length > 0 && args[0] === String(w.opened[0])) {
      looked = true
      w.github.state.threads["1"] = "1"
    }
    // 1 을 뺀 뒤 2 를 읽을 때다
    if (looked && method === "pulls.view" && args[0] === "2") hand.by()
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(hand.done(), true, r.text)
  assertLanded(w, settled, r)
})

test("묶음 PR 의 상태를 읽지 못하면 머지됐다고 보지 않고, 걸린 구성 PR 을 뺀 나머지만 머지한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const settled = settledBy(w)
  let refused = false
  let unread = 0
  w.hook("before-merge", (raw) => {
    if ((JSON.parse(raw) as Hook).pr.number !== 1) return { code: 0 }
    refused = true
    return { code: 1 }
  })
  w.github.onEveryCall((method, args) => {
    if (!refused || w.opened.length !== 1 || method !== "pulls.view" || args[0] !== String(w.opened[0])) return
    unread += 1
    w.github.failNext("pulls.view", { kind: "exit", stderr: "HTTP 502" })
  })
  const r = await w.run("--batch", "1", "2")
  assert.ok(unread > 0, r.text)
  assert.deepEqual(states(w, 1, 2), ["OPEN", "MERGED"], r.text)
  assert.deepEqual(settled, { merged: [2], queue: [[[2], [2]]] }, r.text)
  assert.match(r.stdout, /^STOP 1 .*HOOK-FAIL/m)
  assert.equal(r.code, 1, r.text)
  assertClean(w, r.text)
})

test("늦게 반영된 머지의 커밋을 읽다 큐가 죽어도 다음 큐가 after-queue 까지 마저 한다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const settled = settledBy(w)
  const late = landLate(w, (method, args) => method === "pulls.view" && args[0] === String(w.opened[0]))
  w.killAt((method, args) => late.landed && method === "pulls.view" && args[0] === String(w.opened[0]) && args[1] === "mergeCommit")
  const r = await w.run("--batch", "1", "2")
  assert.equal(late.landed, true, r.text)
  assert.deepEqual([settled, w.records()[0]?.phase], [{ merged: [], queue: [] }, "merging"], r.text)
  const next = await w.run("1")
  assert.deepEqual(settled, SETTLED, `${r.text}\n${next.text}`)
  assertClean(w, next.text)
})

test("머지됐지만 머지 커밋을 읽지 못하면 뒤 묶음의 PR 에는 머지를 요청했다고 알리지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  w.github.onEveryCall((method, args) => {
    if (method === "pulls.view" && args[0] === String(w.opened[0]) && args[1] === "mergeCommit") w.pr(w.opened[0]).mergeCommit = null
  })
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.equal(r.code, 1, r.text)
  assert.equal(w.opened.length, 1, r.text)
  for (const n of [1, 2, 3, 4]) assert.match(r.stdout, new RegExp(`^STOP ${n} 묶음 PR #7 의 머지를 요청했지만 결과를 확인하지 못했다`, "m"))
  for (const n of [5, 6]) assert.match(r.stdout, new RegExp(`^STOP ${n} 앞 묶음의 머지 결과를 확인하지 못해 검사하지 않았다`, "m"))
  assert.doesNotMatch(r.stdout, /^STOP [56] .*요청했/m)
})

test("머지 뒤 한도를 기다리는 동안 차례 기록에는 머지한 구성 PR 을 직접 다시 걸라고 적지 않는다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  let limited = false
  w.github.onEveryCall((method, args) => {
    if (limited || method !== "pulls.view" || args[0] !== String(w.opened[0]) || args[1] !== "mergeCommit") return
    limited = true
    w.github.failNext("pulls.view", { kind: "rateLimit" })
  })
  // 큐가 자는 동안 죽으면 그때의 차례 기록이 그대로 남는다
  const seen = new Map<number, string>()
  const timer = globalThis.setTimeout
  t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof timer>) => {
    const folder = join(w.orch, "state", "queue-turn")
    if (existsSync(folder)) {
      for (const name of readdirSync(folder).filter((one) => /^\d+\.json$/.test(one))) {
        const { waiting = [] } = JSON.parse(readFileSync(join(folder, name), "utf8")) as { waiting?: { pr: number; reason: string }[] }
        for (const { pr, reason } of waiting) seen.set(pr, reason)
      }
    }
    return timer(...args)
  }) as typeof timer)
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.equal(limited, true, r.text)
  assert.equal(r.code, 0, r.text)
  assert.deepEqual([...seen.keys()], [1, 2, 3, 4, 5, 6], r.text)
  for (const n of [1, 2, 3, 4]) assert.match(seen.get(n) ?? "", /머지 요청은 이미 보냈다/, `${n}`)
  for (const n of [5, 6]) assert.match(seen.get(n) ?? "", /다시 건다/, `${n}`)
})

test("머지 직전에 본 실패가 바로 사라졌으면 같은 묶음 PR 을 다시 봐 머지하고, 실패 없이 건너뛴 필수 체크로 막혔으면 다시 보지 않는다", async (t) => {
  const failed = batchWorld(t, { prs: [1, 2] })
  atLastLook(failed, 2, (nth, pull) => {
    if (nth === 1) failed.pr(pull).statusCheckRollup = FAILED
  })
  // 머지 직전의 확인 바로 다음에 실패한 체크를 다시 읽을 때는 통과해 있다
  failed.github.onEveryCall((method, args) => {
    if (method === "checks.rollup" && (args[2] as { cache?: boolean }).cache === false) failed.pr(Number(args[0])).statusCheckRollup = PASSED
  })
  const r = await failed.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(failed.opened.length, 1, r.text)
  assert.deepEqual(states(failed, 1, 2), ["MERGED", "MERGED"], r.text)

  const skipped = batchWorld(t, { prs: [1, 2], config: { queue: { batch: { enabled: true, risky_paths: "deploy/**" }, required: ["Tests"], block_skipped_required: true } } })
  let rereads = 0
  atLastLook(skipped, 2, (nth, pull) => {
    if (nth === 1) skipped.pr(pull).statusCheckRollup = [{ ...PASSED[0], conclusion: "SKIPPED" }]
  })
  skipped.github.onEveryCall((method, args) => {
    if (method === "checks.rollup" && (args[2] as { cache?: boolean }).cache === false) rereads += 1
  })
  const no = await skipped.run("--batch", "1", "2")
  assert.equal(rereads, 1, no.text)
  assert.equal(no.code, 1, no.text)
  for (const n of [1, 2]) assert.match(no.stdout, new RegExp(`^STOP ${n} .*어느 PR 때문인지는 모른다`, "m"))
})

test("머지 요청의 한도를 기다리는 동안 필수 체크가 늘었으면 새 체크가 나타나기를 기다려 머지한다", async (t) => {
  const required_rules = [{ when: { label: "full" }, require: "e2e" }]
  const w = batchWorld(t, { prs: [1, 2], config: { queue: { batch: { enabled: true, risky_paths: ["src/auth/**"] }, required: ["Tests"], required_rules } } })
  w.checks = (pr) => {
    pr.labels = []
    return PASSED
  }
  let labeled = false
  let reads = 0
  const asked = limitMerges(w, 1, (_nth, pull) => {
    w.pr(pull).labels = [{ name: "full" }]
    labeled = true
  })
  w.github.onEveryCall((method, args) => {
    if (labeled && method === "checks.rollup" && args[0] === String(w.opened[0]) && ++reads === 3) w.pr(w.opened[0]).statusCheckRollup = [...PASSED, { ...PASSED[0], name: "e2e" }]
  })
  const r = await w.run("--batch", "--poll-min-sec", "1", "--check-timeout", "5", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(asked(), 2, r.text)
  assert.equal(w.opened.length, 1, r.text)
  assert.deepEqual(states(w, 1, 2), ["MERGED", "MERGED"], r.text)
})

test("한도로 거절된 머지 요청이 늦게 반영돼도 로컬 변경을 넘긴 이유를 머지 기록에 남긴다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2] })
  const tree = join(w.dir, "worker")
  w.git("fetch", "-q", "origin")
  w.git("worktree", "add", "-q", "-b", "feat/1", tree, "origin/feat/1")
  writeFileSync(join(tree, "src", "base.ts"), "고치는 중\n")
  const refused = await w.run("--batch", "1", "2")
  const allow = /상태 ([0-9a-f]{12})/.exec(refused.stdout)?.[1]
  assert.ok(allow, refused.text)
  const late = landLate(w, (method, args) => method === "pulls.view" && args[0] === String(w.opened[0]))
  const r = await w.run("--batch", "--allow-local", `1:${allow}:메모만 고쳤다`, "1", "2")
  assert.deepEqual(late, { asked: 1, landed: true }, r.text)
  assert.equal(r.code, 0, r.text)
  assert.match(readFileSync(join(w.orch, "queue", "merge-1.log"), "utf8"), /LOCAL-WORK-ACK #1 [0-9a-f]{12} 메모만 고쳤다/)
})

// 신호는 프로세스에 남는다. 이 파일의 마지막 테스트로 둔다
test("머지 직전에 끝내는 신호를 받으면 머지하지 않고, 이어 갈 수 있게 묶음을 그대로 남긴 채 모두 알린다", async (t) => {
  const w = batchWorld(t, { prs: [1, 2, 3, 4, 5, 6] })
  atLastLook(w, 4, () => void stopChildren("SIGTERM", 0))
  const r = await w.run("--batch", "1", "2", "3", "4", "5", "6")
  assert.deepEqual(w.calls("pulls.merge"), [], r.text)
  for (const n of [1, 2, 3, 4, 5, 6]) assert.match(r.stdout, new RegExp(`^STOP ${n} 머지 큐가 신호를 받아 끝났다`, "m"))
  const { held } = JSON.parse(readFileSync(join(w.orch, "state", "queue-turn", `${process.pid}.json`), "utf8")) as { held: { pr: number }[] }
  assert.deepEqual(
    held.map(({ pr }) => pr),
    [1, 2, 3, 4, 5, 6],
    r.text,
  )
  // 묶음 PR 은 열린 채로 남고, 기록에는 끝난 큐가 주인으로 남아 이어 갈 묶음인 것을 안다
  assert.equal(w.pr(w.opened[0]).state, "OPEN")
  const [record] = w.records()
  assert.deepEqual([record.phase, record.current?.prs, record.pending, record.owner !== null], ["checking", [1, 2, 3, 4], [[5, 6]], true])
})
