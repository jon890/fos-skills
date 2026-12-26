// `orch queue merge --batch` 를 큐 하나로 끝까지 돌린다(묶음 머지 스펙 REQ1, REQ2, REQ5). 프로세스를 띄우지 않는다.
// git 과 GitHub 는 tests/helpers/batch-world.ts 의 메모리 모델이 답한다. 통과하지 못한 묶음은 batch-failure.spec.ts, 꺼진 뒤의 이어받기는 batch-after.spec.ts 가 본다.
// 고르는 규칙의 갈래는 core/batch.spec.ts 와 queue/batch-check.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { batchMember, batchRecord, putBatch } from "../../../tests/fixtures/batch-record.ts"
import { addToRecord, assign, fail, recordEvents, request } from "../../../tests/fixtures/verification-events.ts"
import { batchWorld, FAILED, PASSED } from "../../../tests/helpers/batch-world.ts"
import type { PrFacts } from "../../lib/github/types.ts"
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

// 큐가 끝났을 때 임시 브랜치, 열린 묶음 PR, 기록이 남지 않았는가
function assertClean(w: World, text: string): void {
  assert.deepEqual(w.batchBranches(), [], text)
  assert.deepEqual(
    w.opened.filter((n) => w.pr(n).state === "OPEN"),
    [],
    text,
  )
}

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
    if (method !== "checks.rollup" || args[0] !== String(w.opened[0]) || ++asked !== 2) return
    leaveBatches(w.repo, { url: "https://github.com/owner/repo/pull/2", number: 2 }, "수정 요청을 받았다")
  })
  const r = await w.run("--batch", "1", "2", "3")
  assert.deepEqual(states(w, 1, 2, 3), ["MERGED", "OPEN", "MERGED"], r.text)
  assert.match(r.stdout, /^STOP 2 묶음 \S+ 에서 뺐다: 수정 요청을 받았다\./m)
  assert.deepEqual(w.github.state.cancelled, ["71"], "끝난 실행은 취소하지 않는다")
  assert.equal(w.pr(w.opened[0]).state, "CLOSED")
  assertClean(w, r.text)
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
  w.github.onEveryCall((method) => {
    if (merged || method === "pulls.create" || w.opened.length === 0) return
    merged = true
    w.github.pulls.merge(w.opened[0], { method: "merge", matchHead: String(w.pr(w.opened[0]).headRefOid) })
  })
  const r = await w.run("--batch", "1", "2")
  assert.equal(r.code, 0, r.text)
  assert.equal(w.calls("pulls.merge").length, 1)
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
