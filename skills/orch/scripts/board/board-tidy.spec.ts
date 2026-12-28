// 아침 보드 정리(orch board tidy)와 되돌리기를 임시 저장소와 GitHub 메모리 모델로 본다. 앞뒤의 보드 맞추기는 실제 board-sync 다.
// 설계: docs/features/board/board-morning-tidy/design.md
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, test } from "node:test"
import { git, gitRepo, run, states, step, tmp, worker, type Json } from "../../tests/helpers/board-sync-world.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { repoRunner } from "../../tests/helpers/repo-git.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { withRun, type Runner } from "../lib/proc.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import { editCloudRecords } from "../lib/cloud/records.ts"
import { applyAdd, type AddInput } from "../core/approvals.ts"
import { updateApprovals } from "../lib/board/approvals.ts"
import { gitExec } from "../../../../modules/kit/git-exec.ts"
import { nightDate } from "../lib/records/night-log.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { defaultMilestones } from "../lib/board/board.ts"
import { main as followMain } from "./board-follow.ts"
import { main as tidyMain } from "./board-tidy.ts"

let file: string
beforeEach(() => {
  gitRepo()
  file = join(tmp, ".orch/board.json")
  mkdirSync(join(tmp, ".orch"), { recursive: true })
})

const save = (...items: Json[]) => {
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  writeFileSync(file, JSON.stringify({ items }))
}

const bytes = () => readFileSync(file, "utf8")
const items = (): Json[] => JSON.parse(bytes()).items
const byId = (id: string) => items().find((item) => item.id === id)
const stateFile = () => join(tmp, ".orch/state/board-tidy.json")
const readState = () => JSON.parse(readFileSync(stateFile(), "utf8"))
const command = (args: string[]) => run([...args, "--repo", tmp, "--board", file], { command: tidyMain })

const tidy = async () => {
  const result = await command([])
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return result.stdout
}

const undo = () => command(["undo"])

const syncOnce = async () => {
  const result = await run(["--repo", tmp, "--board", file])
  assert.equal(result.code, 0, result.stderr)
}

// 어제 정리한 것으로 바꿔 다음 날 아침을 만든다
const nextDay = () => writeFileSync(stateFile(), JSON.stringify({ ...readState(), date: "2026-01-01" }))
// worker 의 워크트리가 남아 있게 한다. 없으면 동기화가 끊긴 worker 로 본다
const liveWorktree = () => git(tmp, "worktree", "add", "-q", "-b", "wt", join(tmp, "wt"))
const plain = (list: Json[]) => list.map(({ stepAt: _stepAt, ...rest }) => rest)

const onPr = (id: string, rest: Json = {}): Json => ({
  id,
  title: `작업 ${id}`,
  status: "doing",
  createdAt: "2026-12-20T09:00:00+09:00",
  pr: 5,
  stages: "merge=1",
  details: [step("1. PR #5 머지", false)],
  ...rest,
})

const exclude = (id: string, ...prs: string[]) =>
  withRun(repoRunner, () => updateFollowState(tmp, (state) => prs.forEach((pr) => setRecord(state, id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null }))))

function addCard(item: string): void {
  const card = { id: `step-${item}-1`, kind: "step", title: "확인", run: "R", terminal: null, preview: null, item, step: 1, then: null, real: null, command: null, links: [] }
  updateApprovals(tmp, (current, now) => ({ file: applyAdd(current, card as unknown as AddInput, now).file, result: null }))
}

test("같은 PR 의 머지만 남은 두 항목을 하나로 합치고, 전후 항목 수와 바꾼 항목을 낸다", async () => {
  states["5"] = "OPEN"
  save(onPr("late", { createdAt: "2026-12-21T09:00:00+09:00", priority: 1, details: [step("1. 정리 PR #5 머지", false)] }), onPr("early", { priority: 3 }))
  const text = await tidy()
  assert.match(text, /BOARD-TIDY 2 -> 1/)
  assert.match(text, /합침: early .*late/)
  const [merged, ...rest] = items()
  assert.deepEqual(rest, [])
  assert.deepEqual([merged.id, merged.absorbed, merged.pr, merged.priority, merged.status], ["early", ["late"], 5, 1, "doing"])
  assert.deepEqual(
    (merged.details as { text: string }[]).map((line) => line.text),
    ["1. PR #5 머지", "합친 항목: 작업 late", "2. 작업 late: 정리 PR #5 머지"],
  )
})

test("합친 뒤 PR 이 머지되면 board-sync 가 옮겨 온 머지 단계까지 끝내고 항목을 닫는다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b", { details: [step("1. 정리 PR #5 머지", false)] }))
  await tidy()
  writeFileSync(join(tmp, "state.json"), JSON.stringify({ 5: "MERGED" }))
  await syncOnce()
  assert.ok((byId("a")!.details as { text: string; done: boolean }[]).filter((line) => /^\d/.test(line.text)).every((line) => line.done))
  await syncOnce()
  assert.equal(byId("a")!.status, "done")
})

test("한쪽이 그 PR 을 제외했으면 같은 PR 이어도 합치지 않고, 머지는 제외하지 않은 항목에만 반영된다", async () => {
  for (const [out, own] of [
    ["a", "b"],
    ["b", "a"],
  ]) {
    states["5"] = "OPEN"
    save(onPr("a"), onPr("b"))
    exclude(out, "5")
    assert.doesNotMatch(await tidy(), /합침|합치지 않았다|같은 일일 수 있음/)
    assert.deepEqual(
      items().map((item) => item.id),
      ["a", "b"],
    )
    writeFileSync(join(tmp, "state.json"), JSON.stringify({ 5: "MERGED" }))
    for (let tick = 0; tick < 3; tick++) await syncOnce()
    assert.equal(byId(own)!.status, "done", `${out} 가 제외`)
    assert.equal(byId(out)!.status, "doing", `${out} 가 제외`)
    // 다음 차례를 위해 기록을 비운다
    withRun(repoRunner, () => updateFollowState(tmp, (state) => void (state.prs = {})))
    nextDay()
  }
})

test("같은 PR 의 두 항목이어도 없어질 항목에 제외한 다른 PR 이 있으면 합치지 않고 알린다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  exclude("b", "7")
  assert.match(await tidy(), /합치지 않았다: b 에서 제외한 PR #7 의 기록을 옮기지 못한다/)
  assert.equal(items().length, 2)
})

test("제외 기록 때문에 합치지 않은 안내는 한 번만 내고, 이유가 바뀌면 다시 낸다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  exclude("b", "7")
  assert.match(await tidy(), /b 에서 제외한 PR #7 의 기록을 옮기지 못한다/)
  assert.match(await tidy(), /PR #7 의 기록/, "같은 날 다시 부르면 그날 결과를 그대로 낸다")
  for (let day = 0; day < 2; day++) {
    nextDay()
    assert.doesNotMatch(await tidy(), /합치지 않았다/)
    assert.equal(items().length, 2)
  }
  exclude("b", "8")
  nextDay()
  assert.match(await tidy(), /b 에서 제외한 PR #7, #8 의 기록을 옮기지 못한다/)
})

// 합치면 연결 확인이 보드에서 빠진 항목의 제외 기록을 지우고, 되돌리기는 항목만 되살린다. 기록을 함께 되살리지 않는 한 이 합치기를 열지 않는다
test("두 항목이 함께 제외한 PR 이 있어도 합치지 않아, 연결 확인과 되돌리기 뒤에 머지돼도 제외가 유지된다", async () => {
  states["5"] = "OPEN"
  states["7"] = "OPEN"
  // 연결 확인은 origin 을 받아야 기록을 정리하는 데까지 간다
  git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git")
  git(tmp, "remote", "add", "origin", join(tmp, "origin.git"))
  git(tmp, "push", "-q", "origin", "HEAD:main")
  save(onPr("a"), onPr("b", { pr: "5, 7" }))
  exclude("a", "7")
  exclude("b", "7")
  const text = await tidy()
  const follow = await run(["--repo", tmp, "--board", file], { command: followMain })
  assert.match(follow.stdout, /BOARD-FOLLOW-DONE/)
  assert.doesNotMatch(follow.stdout, /BOARD-FOLLOW-SKIP/)
  await undo()
  states["7"] = "MERGED"
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  for (let tick = 0; tick < 3; tick++) await syncOnce()
  const b = byId("b")!
  assert.equal(b["merged-pr"], undefined)
  assert.equal(b.status, "doing")
  assert.deepEqual(b.details, [step("1. PR #5 머지", false)])
  assert.match(text, /합치지 않았다: b 에서 제외한 PR #7 의 기록을 옮기지 못한다/)
})

test("단계를 모두 끝낸 항목은 제외한 PR 이 pr 칸에 남아 있어도 닫는다", async () => {
  states["5"] = "OPEN"
  exclude("a", "5")
  save(onPr("a", { stages: undefined, details: [step("1. 문서", true)] }))
  await tidy()
  assert.equal(byId("a")!.status, "done")
})

test("같은 날 다시 부르면 정리하지 않고 그날 결과를 다시 내고, 다음 날에는 다시 정리한다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  await tidy()
  save(onPr("c"), onPr("d"))
  const before = bytes()
  assert.match(await tidy(), /오늘은 이미 정리했다[\s\S]*BOARD-TIDY 2 -> 1[\s\S]*합침: a/)
  assert.equal(bytes(), before)
  nextDay()
  assert.match(await tidy(), /합침: c/)
})

test("정리한 날은 한국 시간 06시에 바뀐다", () => {
  assert.equal(nightDate(new Date("2026-12-24T05:59:00+09:00")), "2026-12-23")
  assert.equal(nightDate(new Date("2026-12-24T06:00:00+09:00")), "2026-12-24")
})

test("정리 직후 동기화가 한 번 돌아도 되돌릴 수 있고, 되돌리면 전 항목과 자리가 그대로 돌아오며 다음 날 다시 합치지 않는다", async () => {
  states["5"] = "OPEN"
  save(
    onPr("first", { pr: undefined, stages: undefined, details: [step("1. 문서", false)] }),
    onPr("a"),
    onPr("b"),
    onPr("last", { pr: undefined, stages: undefined, details: [step("1. 문서", false)] }),
  )
  await syncOnce()
  const before = items()
  await tidy()
  assert.equal(items().length, 3)
  const merged = bytes()
  await syncOnce()
  assert.equal(bytes(), merged, "동기화가 합친 항목을 바꾸지 않는다")
  const result = await undo()
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /BOARD-TIDY-UNDO 1/)
  assert.deepEqual(plain(items()), plain(before))
  assert.match((await undo()).stdout, /BOARD-TIDY-UNDO 0/)
  nextDay()
  assert.match(await tidy(), /BOARD-TIDY 4 -> 4/)
  assert.deepEqual(plain(items()), plain(before))
})

test("정리한 뒤 진행이 있었던 항목은 되돌리지 않고 알리며, 나머지 정리는 되돌린다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"), { id: "z", title: "끝난 일", status: "wait", details: [step("1. 확인", true)] })
  await tidy()
  assert.equal(byId("z")!.status, "done")
  const now = items()
  ;(now.find((item) => item.id === "a")!.details as Json[]).push(step("3. 새 단계", false))
  save(...now)
  const result = await undo()
  assert.equal(result.code, 1)
  assert.match(result.stdout, /BOARD-TIDY-UNDO 1[\s\S]*그대로 둠: a .*정리한 뒤 진행이 있었다/)
  assert.equal(byId("z")!.status, "wait")
  assert.deepEqual(byId("a")!.absorbed, ["b"])
})

test("흡수한 id 로 새 항목이 생겼으면 그 합치기는 되돌리지 않는다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  await tidy()
  save(...items(), { id: "b", title: "새 일", status: "wait", details: [] })
  const before = bytes()
  assert.equal((await undo()).code, 1)
  assert.equal(bytes(), before)
})

test("단계를 모두 끝냈는데 남아 있던 항목을 닫고, 되돌린 닫기는 항목이 바뀔 때까지 다시 하지 않는다", async () => {
  const finished = { id: "z", title: "끝난 일", status: "wait", stages: "merge=1", "merged-pr": 3, details: [step("1. PR #3 머지", true)] }
  save(finished)
  assert.match(await tidy(), /닫음: z/)
  assert.equal(byId("z")!.status, "done")
  assert.equal((await undo()).code, 0)
  assert.equal(byId("z")!.status, "wait")
  nextDay()
  await tidy()
  assert.equal(byId("z")!.status, "wait")
  nextDay()
  save({ ...finished, title: "바뀐 제목" })
  await tidy()
  assert.equal(byId("z")!.status, "done")
})

for (const [name, change, reason] of [
  ["정할 것이 남은(decide)", { status: "decide", progress: "A안과 B안 가운데 고르기" }, /확인: z: 단계를 모두 끝냈지만 닫지 않았다. 정할 것이 남았다/],
  ["번호 없는 다음 할 일이 끝나지 않은", { next: [step("사용자가 비용을 확인한다", false)] }, /확인: z: 단계를 모두 끝냈지만 닫지 않았다. 번호 단계 밖의 다음 할 일이 있다/],
] as [string, Json, RegExp][]) {
  test(`${name} 항목은 단계를 모두 끝냈어도 닫지 않고 알리며, 같은 PR 이어도 합치지 않는다`, async () => {
    states["5"] = "OPEN"
    save({ id: "z", title: "일", status: "wait", details: [step("1. 조사", true)], ...change }, onPr("a"), onPr("b", change))
    const before = items().map((item) => [item.id, item.status])
    const text = await tidy()
    assert.deepEqual(
      items().map((item) => [item.id, item.status]),
      before,
    )
    assert.match(text, reason)
    assert.match(text, /확인: a, b: .*합치지 않았다: (정할 것이 남았다|번호 단계 밖의 다음 할 일이 있다)/)
  })
}

test("이미 끝낸 다음 할 일 줄은 닫기를 막지 않는다", async () => {
  save({ id: "z", title: "일", status: "wait", details: [step("1. 조사", true)], next: [step("비용 확인", true)] })
  await tidy()
  assert.equal(byId("z")!.status, "done")
})

for (const [name, change] of [
  ["끝나지 않은 [wait] 줄", { details: [step("1. 확인", true), step("2. [wait: 사용자] 답", false)] }],
  ["작업 중인 worker 줄", { workers: [worker("impl", "wt", "d1")], worktree: "wt" }],
  ["인계 표시를 적은 칸", { handoff: "인계 중" }],
  ["사건 꼬리표가 붙은 끝난 줄", { details: [step("1. 반영 (#7 release)", true)] }],
  ["대표 브랜치를 연 작업 공간", { branch: "wt" }],
  ["끝난 worker 가 남긴 작업 공간", { worktree: "bare", workers: [worker("impl", "bare", "d1", { status: "done", branch: "gone" })] }],
  ["남은 일을 적은 줄", { details: [step("1. 확인", true), { text: "남은 일: PR #9", done: false }] }],
] as [string, Json][]) {
  test(`${name}이 있으면 닫지 않는다`, async () => {
    if (change.workers || change.branch) liveWorktree()
    if (change.worktree === "bare") git(tmp, "worktree", "add", "-q", "--detach", join(tmp, "bare"))
    save({ id: "z", title: "일", status: "wait", details: [step("1. 확인", true)], ...change })
    await tidy()
    assert.notEqual(byId("z")!.status, "done")
  })
}

for (const role of ["review", "verify"]) {
  test(`작업 중인 ${role} worker 만 있으면 단계를 모두 끝낸 항목은 닫고, 같은 PR 의 두 항목은 합치지 않는다`, async () => {
    states["5"] = "OPEN"
    liveWorktree()
    const workers = [worker(role, "wt", "d1", { branch: "wt", pr: 5 })]
    save({ id: "z", title: "일", status: "wait", details: [step("1. 확인", true)], workers }, onPr("a"), onPr("b", { workers }))
    const text = await tidy()
    assert.equal(byId("z")!.status, "done", text)
    assert.ok(byId("a") && byId("b"))
    assert.match(text, /합치지 않았다: worker 가 작업 중이다/)
  })
}

test("머지하지 않고 닫힌 PR 과 조회하지 못한 PR 의 항목은 바꾸지 않고 알린다", async () => {
  states["5"] = "CLOSED"
  save(onPr("a"), onPr("b"), onPr("c", { pr: 6, details: [step("1. PR #6 머지", false)] }), onPr("d", { pr: 6, details: [step("1. PR #6 머지", false)] }))
  const text = await tidy()
  assert.equal(items().length, 4)
  assert.ok(items().every((item) => item.status === "doing"))
  assert.match(text, /확인: a: PR #5 가 머지되지 않고 닫혔다/)
})

for (const [name, change, reason] of [
  ["worker 가 작업 중인", { workers: [worker("impl", "wt", "d1", { pr: 5 })] }, /worker 가 작업 중/],
  ["기능 폴더가 연결된", { feature: "docs/features/x" }, /기능 폴더/],
  ["맡음 표시가 있는", { claim: "맡음: 계정 / 맥" }, /맡음이나 인계/],
  ["배포 뒤 확인이 있는", { checks: [{ step: 1, run: "true", expect: "x", pr: 5 }] }, /배포 뒤 확인/],
  ["모르는 칸이 있는", { "new-field": "값" }, /옮기지 못하는 칸.*new-field/],
  ["업무 번호가 다른", { "task-ref": "P/2" }, /task-ref 값이 다르다/],
] as [string, Json, RegExp][]) {
  test(`${name} 항목은 같은 PR 이어도 합치지 않고 이유를 알린다`, async () => {
    states["5"] = "OPEN"
    if (change.workers) liveWorktree()
    save(onPr("a", { "task-ref": "P/1" }), onPr("b", change))
    const text = await tidy()
    assert.deepEqual(
      items().map((item) => item.id),
      ["a", "b"],
    )
    assert.match(text, reason)
  })
}

// 항목 밖의 기록이 이유인 것. 두 항목 가운데 b 를 가리킨다
const put = (name: string, text: string) => {
  mkdirSync(join(tmp, ".orch", name, ".."), { recursive: true })
  writeFileSync(join(tmp, ".orch", name), text)
}

const history = (dispatch: string, worktree: string, spec: string) =>
  put("state/launch-history.jsonl", `${JSON.stringify({ at: "2026-12-20T09:00:00+09:00", dispatch, spec, worktree: join(tmp, worktree), branch: "f" })}\n`)

const followup = (item: string, rest: Json = {}) =>
  put("state/followups.json", JSON.stringify({ items: [{ pr: 3, title: "t", text: "배포 확인", merge_commit: "c", deploy: "success", added_at: "2026-12-20", board_item: item, ...rest }] }))

const handoff = (item: string, issue = "") =>
  put(
    "state/handoffs/ho-20261224000000-a1.json",
    JSON.stringify({ version: 1, id: "ho-20261224000000-a1", role: "send", state: "sent", issue, item, peer: {}, branch: "f", commit: "c", summary: "", messages: [] }),
  )

const onRequest = (rest: Json = {}): Json[] => [
  { id: "req-x-1", title: "요청", status: "wait", "request-to": "/x", details: [step("1. PR 머지", false)] },
  { id: "b", title: "기다리는 일", status: "wait", details: [step("1. [wait: req-x-1 완료] 답 확인", false)], ...rest },
]

for (const [name, rows, prepare, reason] of [
  ["진행 중인 인계 기록이 가리키는", () => [onPr("a"), onPr("b")], () => handoff("b"), /합치지 않았다: 인계 중이다/],
  ["배포 뒤 할 일이 가리키는", () => [onPr("a"), onPr("b")], () => followup("b"), /합치지 않았다: 배포 뒤 할 일이 있다/],
  ["리뷰", () => onRequest({ id: "review-pr-9" }), () => {}, /합치지 않았다: 리뷰 항목이다/],
  ["다른 저장소에서 받은 요청", () => onRequest({ "request-from": "/other" }), () => {}, /합치지 않았다: 다른 저장소에서 받은 요청이다/],
  ["남은 일 줄이 있는", () => [onPr("a", { details: [step("1. PR #5 머지", false), { text: "남은 일: PR #9", done: false }] }), onPr("b")], () => {}, /합치지 않았다: 남은 일 줄이 있다/],
  ["머지할 단계에서 답을 기다리는", () => [onPr("a"), onPr("b", { details: [step("1. [wait: 사용자] PR #5 머지", false)] })], () => {}, null],
  ["머지할 단계를 하나로 정하지 못하는", () => [onPr("a"), onPr("b", { stages: undefined, details: [step("1. PR #5 머지", false), step("2. PR #5 배포", false)] })], () => {}, null],
  [
    "못 맞춘 머지 기록이 있는",
    () => [onPr("a"), onPr("b")],
    () => put("state/board-unmatched.json", JSON.stringify({ items: { b: { "9": { at: "2026-12-20T00:00:00Z", notified: [] } } } })),
    /합치지 않았다: 맞추지 못한 머지 기록이 있다/,
  ],
  // 다른 저장소의 작업은 처음부터 보지 않아 알림도 없다
  ["다른 저장소의 worker 줄이 있는", () => [onPr("a"), onPr("b", { workers: [worker("impl", "away", "theirs", { status: "done" })] })], () => history("mine", "own", "/none.md"), null],
] as [string, () => Json[], () => void, RegExp | null][]) {
  test(`${name} 항목은 중복이어도 합치지 않는다`, async () => {
    states["5"] = "OPEN"
    save(...rows())
    prepare()
    const text = await tidy()
    assert.equal(items().length, 2)
    if (reason) assert.match(text, reason)
    else assert.doesNotMatch(text, /합침|합치지 않았다/)
  })
}

test("판정한 뒤 보드에 쓰기 전에 생긴 승인 카드, 인계, 배포 뒤 할 일이 있으면 합치지도 닫지도 않는다", async () => {
  for (const [name, happen] of [
    ["카드", () => addCard("b")],
    ["인계", () => handoff("b")],
    ["할 일", () => followup("b")],
  ] as [string, () => void][]) {
    // 닫을 항목 앞에 다른 항목을 두어 정리할 항목의 기록만 보는지도 본다
    for (const rows of [
      [onPr("a"), onPr("b")],
      [
        { id: "first", title: "앞", status: "wait", details: [step("1. [wait: 사용자] 답", false)] },
        { id: "b", title: "끝난 일", status: "wait", details: [step("1. 확인", true)] },
      ],
    ]) {
      states["5"] = "OPEN"
      rmSync(join(tmp, ".orch/state"), { recursive: true, force: true })
      save(...rows)
      await syncOnce()
      const before = items().map((item) => [item.id, item.status])
      boardWriteSeam.before = () => {
        delete boardWriteSeam.before
        happen()
      }
      try {
        await tidy()
      } finally {
        delete boardWriteSeam.before
      }
      assert.deepEqual(
        items().map((item) => [item.id, item.status]),
        before,
        name,
      )
      assert.equal(readState().groups.length, 0, name)
    }
  }
})

test("앞 정리가 끊겨 남긴 잠금은 그 프로세스가 끝났으면 바로 넘겨받는다", async () => {
  save(onPr("a"))
  const lock = `${stateFile()}.lock`
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, "owner"), "99999999 token")
  await tidy()
  assert.equal(existsSync(lock), false)
})

test("승인 카드 기록을 읽지 못하면 아무것도 합치거나 닫지 않고, 열린 카드가 가리키는 항목은 합치지 않는다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"), { id: "z", title: "끝난 일", status: "wait", details: [step("1. 확인", true)] })
  const cards = join(tmp, ".orch/state/approvals.json")
  mkdirSync(join(tmp, ".orch/state"), { recursive: true })
  writeFileSync(cards, "{")
  assert.match(await tidy(), /승인 카드 기록을 읽지 못했다/)
  assert.deepEqual(
    items().map((item) => item.status),
    ["doing", "doing", "wait"],
  )
  rmSync(cards)
  addCard("b")
  nextDay()
  assert.match(await tidy(), /a, b: .*끝나지 않은 승인 카드/)
  assert.deepEqual(
    items().map((item) => [item.id, item.status]),
    [
      ["a", "doing"],
      ["b", "doing"],
      ["z", "done"],
    ],
  )
})

test("번호를 언급한 후속 작업이 있으면 자동으로 합치지 않고 명시한 머지만 남아 있으면 더 합친다", async () => {
  states["5"] = "OPEN"
  save(onPr("a", { stages: "merge=1", details: [step("1. PR #5 머지", false), step("2. PR #5 반영 뒤 문서 고치기", false)] }), onPr("b"))
  const result = await tidy()
  assert.doesNotMatch(result, /머지로 함께 끝나는 단계/)
  assert.match(result, /2\. PR #5 반영 뒤 문서 고치기/)
  assert.deepEqual(byId("a")!.details[1], step("2. PR #5 반영 뒤 문서 고치기", false))
  assert.equal(items().length, 2)
  nextDay()
  save(onPr("a"), onPr("b", { details: [step("1. 정리 PR #5 머지", false)] }), onPr("c", { details: [step("1. 문서 PR #5 머지", false)] }))
  await tidy()
  assert.deepEqual([items().length, byId("a")!.absorbed], [1, ["b", "c"]])
})

test("한 항목은 업무 번호만, 다른 항목은 업무 주소만 있으면 같은 PR 이어도 합치지 않고, 주소가 같으면 합친다", async () => {
  states["5"] = "OPEN"
  save(onPr("a", { "task-ref": "P/1" }), onPr("b", { task: "https://t/2" }))
  assert.match(await tidy(), /합치지 않았다: 업무 주소가 같은지 알 수 없다/)
  assert.equal(items().length, 2)
  nextDay()
  save(onPr("a", { "task-ref": "P/1", task: "https://t/2" }), onPr("b", { task: "https://t/2" }))
  await tidy()
  assert.deepEqual([items().length, byId("a")!["task-ref"], byId("a")!.task], [1, "P/1", "https://t/2"])
})

test("PR 만 같고 다른 할 일이 남은 두 항목은 합치지 않는다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b", { details: [step("1. PR #5 머지", false), step("2. 문서", false)] }))
  await tidy()
  assert.equal(items().length, 2)
})

test("동기화가 실패하면 정리하지 않고, 다음에 부르면 처음의 항목 수로 이어서 한다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  boardWriteSeam.before = () => ({ ok: false, refusal: { kind: "invalid", message: "거절" }, warnings: [] })
  let result
  try {
    result = await command([])
  } finally {
    delete boardWriteSeam.before
  }
  assert.equal(result.code, 1)
  assert.equal(items().length, 2)
  assert.equal(readState().finished, false)
  assert.match(await tidy(), /BOARD-TIDY 2 -> 1/)
})

test("보드에 쓴 뒤 끊겼으면 다음 실행이 끝남으로 적어 되돌릴 수 있고, 쓰기 전에 끊겼으면 다시 한다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  await tidy()
  const state = readState()
  state.finished = false
  state.groups[0].state = "writing"
  writeFileSync(stateFile(), JSON.stringify(state))
  assert.match(await tidy(), /합침: a/)
  assert.equal(readState().groups.length, 1)
  assert.equal(readState().groups[0].state, "done")
  assert.equal((await undo()).code, 0)
  assert.equal(items().length, 2)

  const again = readState()
  writeFileSync(stateFile(), JSON.stringify({ ...again, finished: false, declined: [], groups: [{ ...again.groups[0], state: "writing" }] }))
  await tidy()
  assert.equal(items().length, 1)
  assert.equal(readState().groups.length, 1)
})

test("보드가 없으면 건너뛰고, 모르는 동사는 사용법 오류다", async () => {
  assert.equal((await command([])).code, 0)
  assert.equal(existsSync(stateFile()), false)
  assert.equal((await command(["pick"])).code, 2)
})

test("정리 기록이 깨졌으면 사본을 덮지 않고 멈춘다", async () => {
  save(onPr("a"))
  mkdirSync(join(tmp, ".orch/state"), { recursive: true })
  writeFileSync(stateFile(), "{")
  assert.equal((await command([])).code, 1)
  assert.equal(readFileSync(stateFile(), "utf8"), "{")
})

for (const [name, change, want] of [
  ["stages 칸이 없고 단계 글에만 PR 번호가 적힌", { stages: undefined }, "merge=1"],
  ["머지 단계를 글이 아니라 stages 칸으로만 아는", { stages: "pr=1,merge=2", details: [step("1. PR", true), step("2. 머지", false)] }, "merge=2"],
] as [string, Json, string][])
  test(`${name} 항목도 같은 PR 의 머지만 남았으면 합치고, 그 머지 단계를 남긴다`, async () => {
    states["5"] = "OPEN"
    save(onPr("a", change), onPr("b", change))
    await tidy()
    assert.equal(items().length, 1)
    assert.equal(byId("a")!.stages, want)
    writeFileSync(join(tmp, "state.json"), JSON.stringify({ 5: "MERGED" }))
    await syncOnce()
    await syncOnce()
    assert.equal(byId("a")!.status, "done")
  })

// 쓰기 직전에 한 번 happen 을 부르고 정리한다
const tidyDuring = async (happen: () => ReturnType<NonNullable<typeof boardWriteSeam.before>>) => {
  boardWriteSeam.before = () => {
    delete boardWriteSeam.before
    return happen()
  }
  try {
    return await command([])
  } finally {
    delete boardWriteSeam.before
  }
}

test("판정한 뒤 보드에 쓰기 전에 없어질 항목의 PR 을 제외하면 합치지 않는다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  await syncOnce()
  const result = await tidyDuring(() => exclude("b", "7"))
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /합치지 않았다: b 에서 제외한 PR #7 의 기록을 옮기지 못한다/)
  assert.equal(items().length, 2)
})

test("합치기의 저장이 거절되면 되풀이하지 않고, 끝내지 않은 정리에서는 제안도 받지 않는다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  assert.equal((await tidyDuring(() => ({ ok: false, refusal: { kind: "invalid", message: "거절" }, warnings: [] }))).code, 1)
  assert.equal(items().length, 2)
  assert.deepEqual([readState().finished, readState().groups], [false, []])
  writeFileSync(join(tmp, "groups.json"), JSON.stringify([{ title: "묶음", items: ["a", "b"], reason: "이유" }]))
  assert.equal((await command(["propose", join(tmp, "groups.json")])).code, 1)
  assert.deepEqual(readState().proposals, [])
})

test("쓰기 직전마다 보드가 바뀌면 몇 번만 다시 읽고 멈춘다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  await syncOnce()
  let count = 0
  boardWriteSeam.before = () => {
    if (++count <= 20) save(...items().map((item) => (item.id === "b" ? { ...item, title: `바뀐 제목 ${count}` } : item)))
  }
  try {
    assert.equal((await command([])).code, 1)
  } finally {
    delete boardWriteSeam.before
  }
  assert.ok(count > 1 && count <= 10, `${count}번`)
  assert.deepEqual([items().length, readState().groups], [2, []])
})

test("닫기를 쓰기 전에 끊겼으면 닫은 것으로 적지 않고 다시 닫는다", async () => {
  const front = { id: "first", title: "앞", status: "wait", details: [step("1. [wait: 사용자] 답", false)] }
  const open = { id: "z", title: "끝난 일", status: "wait", details: [step("1. 확인", true)] }
  save(front, open)
  await tidy()
  const state = readState()
  assert.deepEqual([state.groups.length, byId("z")!.status], [1, "done"])
  const cut = { ...state, finished: false, groups: [{ ...state.groups[0], state: "writing" }] }
  writeFileSync(stateFile(), JSON.stringify(cut))
  save(front, open)
  await tidy()
  assert.deepEqual([readState().groups.length, byId("z")!.status], [1, "done"])
  // 쓴 뒤에 끊겼으면 끝난 것으로 적어 되돌릴 수 있다
  writeFileSync(stateFile(), JSON.stringify(cut))
  assert.match((await undo()).stdout, /BOARD-TIDY-UNDO 1/)
  assert.equal(byId("z")!.status, "wait")
})

test("되돌린 닫기는 앞에 다른 항목이 있어도 며칠이 지나도 다시 하지 않고, 항목이 없어지면 기록을 지운다", async () => {
  const front = { id: "first", title: "앞", status: "wait", details: [step("1. [wait: 사용자] 답", false)] }
  save(front, { id: "z", title: "끝난 일", status: "wait", stages: "merge=1", "merged-pr": 3, details: [step("1. PR #3 머지", true)] })
  await tidy()
  assert.deepEqual([byId("z")!.status, byId("z")!.stages], ["done", "merge=1"])
  await undo()
  for (let day = 0; day < 2; day++) {
    nextDay()
    await tidy()
    assert.equal(byId("z")!.status, "wait", `${day}`)
  }
  save(front)
  nextDay()
  await tidy()
  assert.deepEqual(readState().reopened, {})
})

test("한 번만 알릴 것이 아닌 확인은 다음 날에도 다시 알린다", async () => {
  states["5"] = "CLOSED"
  save(onPr("a"))
  assert.match(await tidy(), /확인: a: PR #5 가 머지되지 않고 닫혔다/)
  nextDay()
  assert.match(await tidy(), /확인: a: PR #5 가 머지되지 않고 닫혔다/)
})

test("보드를 되돌린 뒤 끊긴 되돌리기를 다시 부르면 진행이 있었다고 하지 않고 마친다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  await tidy()
  const state = readFileSync(stateFile(), "utf8")
  await undo()
  const before = bytes()
  writeFileSync(stateFile(), state)
  const again = await undo()
  assert.equal(again.code, 0, again.stdout)
  assert.equal(readState().groups[0].state, "undone")
  assert.equal(bytes(), before)
})

test("다른 세션이 연 PR 의 연결 기록을 읽지 못하면 연결할 PR 이 없는 것으로 보지 않고 알린다", async () => {
  save(onPr("a", { pr: undefined, stages: undefined, details: [step("1. 문서", false)] }))
  put("state/board-follow.json", "{")
  git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git")
  git(tmp, "remote", "add", "origin", join(tmp, "origin.git"))
  git(tmp, "push", "-q", "origin", "HEAD:main")
  assert.match(await tidy(), /확인: 다른 세션이 연 PR 의 연결을 확인하지 못했다/)
})

test("메인이 아닌 Run 은 동기화도 정리도 하지 못한다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  withRun(repoRunner, () => ["main", "other"].forEach((id, i) => registerRun(tmp, id, null, false, `t-${id}`, `2026-01-01T0${i}:00:00Z`)))
  const runs = ["main", "other"].map((id) => ({ id, coordinator_handle: `t-${id}` }))
  const terminals = runs.map((one) => ({ handle: one.coordinator_handle, agentIdentity: "codex" }))
  const orca: Runner = (argv, opts) => {
    if (argv[0] !== join(tmp, "orca")) return repoRunner(argv, opts)
    const result = argv.includes("run-list") ? { runs } : argv.includes("run-current") ? { run: { id: "other" } } : { terminals }
    return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false }
  }
  const args = ["--repo", tmp, "--board", file]
  const result = await run(args, { command: (argv) => withRun(orca, () => tidyMain(argv)), env: { ORCA_TERMINAL_HANDLE: "t-other" } })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /NOT-MAIN main=main caller=other/)
  assert.deepEqual([items().length, existsSync(stateFile())], [2, false])
})

test("모르는 동사나 남는 인자는 정리하지 않고 사용법 오류로 끝난다", async () => {
  save(onPr("a"))
  for (const args of [["none"], ["undo", "more"], ["pick", "1", "2"]]) assert.equal((await command(args)).code, 2, args.join(" "))
  assert.equal(existsSync(stateFile()), false)
})

// 요청 기록은 받는 저장소에 있다. 받은 요청의 항목이면 tmp, 보낸 요청의 항목이면 recv 다
const RECV = () => join(tmp, "recv")

const record = (repo: string, state: string, items: Json) => {
  mkdirSync(join(repo, ".orch/state/requests"), { recursive: true })
  writeFileSync(
    join(repo, ".orch/state/requests/R1.json"),
    JSON.stringify({
      id: "R1",
      number: 1,
      title: "요청",
      state,
      from: { repo: "/x", run: null },
      repo,
      body: "내용",
      reason: null,
      to_run: "r",
      board: { to: "x", from: "x", ...items },
      history: [{ at: "2026-12-20T00:00:00Z", state, reason: null, run: null }],
    }),
  )
}

const sentItem = (rest: Json): Json => ({ id: "req-recv-1", title: "요청", status: "wait", "request-to": RECV(), ...rest })

const recvRepo = () => {
  mkdirSync(RECV())
  gitRepo(RECV())
}

const target = () => step(`받는 곳: ${RECV()}`, false)

for (const [name, to, status] of [
  ["끝났으면 닫는다", "req-x-1", "done"],
  ["다른 항목의 것이면 닫지 않는다", "req-x-9", "wait"],
])
  test(`받은 요청의 항목은 단계를 모두 끝냈을 때 요청 기록이 ${name}`, async () => {
    save({ id: "req-x-1", title: "받은 요청", status: "wait", "request-from": "/x", details: [step("1. 점검", true)] })
    record(tmp, "done", { to })
    await tidy()
    assert.equal(byId("req-x-1")!.status, status)
  })

test("보낸 요청이 끝났으면 시작하지 않은 기본 단계는 빼고, 그 답을 기다리던 단계만 끝내 닫는다", async () => {
  recvRepo()
  const seed = withRun(repoRunner, () => defaultMilestones(tmp))!
  record(RECV(), "done", { from: "req-recv-1" })
  save(sentItem({ stages: seed.stages, details: [target(), ...seed.details.map((text) => step(text, false))] }))
  await tidy()
  assert.deepEqual([byId("req-recv-1")!.status, byId("req-recv-1")!.details, byId("req-recv-1")!.stages], ["done", [target()], undefined])
  nextDay()
  save(sentItem({ absorbed: ["work"], details: [target(), step("1. 문서", true), step("2. [wait: req-recv-1 완료] 답 확인", false)] }))
  await tidy()
  assert.deepEqual([byId("req-recv-1")!.status, byId("req-recv-1")!.details], ["done", [target(), step("1. 문서", true), step("2. [wait: req-recv-1 완료] 답 확인", true)]])
})

for (const [name, details] of [
  ["다른 일을 먼저 해야 하는", [step("1. 문서", false), step("2. [wait: req-recv-1 완료] 답 확인", false)]],
  ["그 답을 이미 확인한", [step("1. [wait: req-recv-1 완료] 답 확인", true), step("2. 문서", false)]],
] as [string, Json[]][])
  test(`보낸 요청의 항목은 ${name} 항목과 합치지 않는다`, async () => {
    recvRepo()
    const seed = withRun(repoRunner, () => defaultMilestones(tmp))!
    record(RECV(), "accepted", { from: "req-recv-1" })
    save(sentItem({ stages: seed.stages, details: [target(), ...seed.details.map((text) => step(text, false))] }), { id: "work", title: "일", status: "doing", details })
    await tidy()
    assert.equal(items().length, 2)
  })

// 아래 테스트가 지키는 조건이 틀리면 끝나지 않은 항목이 닫히거나, 되돌릴 사본을 잃거나, 결과를 틀리게 알린다
const finishedItem = (id: string, rest: Json = {}): Json => ({ id, title: `끝난 일 ${id}`, status: "wait", details: [step("1. 확인", true)], ...rest })
const todoItem = (id: string, rest: Json = {}): Json => ({ id, title: `할 일 ${id}`, status: "wait", details: [step("1. 문구 고치기", false)], ...rest })
const statuses = () => items().map((item) => [item.id, item.status])

const propose = (...groups: [title: string, items: string[]][]) => {
  writeFileSync(join(tmp, "groups.json"), JSON.stringify(groups.map(([title, list]) => ({ title, items: list, reason: "같은 화면을 고친다" }))))
  return command(["propose", join(tmp, "groups.json")])
}

const ok = async (result: Promise<{ code: number; stdout: string; stderr: string }>) => {
  const { code, stdout, stderr } = await result
  assert.equal(code, 0, stdout + stderr)
  return stdout
}

for (const [name, path] of [
  ["인계 기록", "state/handoffs/ho-20261224000000-a1.json"],
  ["클라우드 작업 기록", "state/cloud-sessions.json"],
  ["다른 세션 PR 연결 기록", "state/board-follow.json"],
  ["배포 뒤 할 일 기록", "state/followups.json"],
  ["못 맞춘 머지 기록", "state/board-unmatched.json"],
])
  test(`${name}을 읽지 못하면 막을 것이 없다고 보지 않고, 끝난 항목도 닫지 않고 중복도 합치지 않는다`, async () => {
    states["5"] = "OPEN"
    save(onPr("a"), onPr("b"), finishedItem("z"))
    put(path, "{")
    const text = await tidy()
    assert.deepEqual(statuses(), [
      ["a", "doing"],
      ["b", "doing"],
      ["z", "wait"],
    ])
    assert.match(text, new RegExp(`a, b: .*합치지 않았다: ${name}을 읽지 못했다`))
  })

for (const [name, path] of [
  ["배포 뒤 할 일 기록", "followups.json"],
  ["못 맞춘 머지 기록", "board-unmatched.json"],
])
  test(`깨진 ${name}은 정리가 옮기거나 고치지 않아, 다음 날에도 읽지 못한 것으로 보고 정리하지 않는다`, async () => {
    states["5"] = "OPEN"
    save(onPr("a"), onPr("b"), finishedItem("z"))
    put(`state/${path}`, "{")
    const kept = () => readdirSync(join(tmp, ".orch/state")).filter((file) => file.startsWith(path))
    for (let day = 0; day < 2; day++) {
      const text = await tidy()
      assert.match(text, /BOARD-TIDY 3 -> 3/)
      assert.match(text, new RegExp(`${name}을 읽지 못했다`))
      assert.deepEqual(kept(), [path])
      assert.equal(readFileSync(join(tmp, ".orch/state", path), "utf8"), "{")
      nextDay()
    }
    rmSync(join(tmp, ".orch/state", path))
    assert.match(await tidy(), /BOARD-TIDY 3 -> 1/)
  })

test("읽지 못한 기록이 닫기만 막아도 이유를 알리고, 합치지 않은 이유에 이미 나왔으면 되풀이하지 않는다", async () => {
  states["5"] = "OPEN"
  put("state/board-unmatched.json", "{")
  const told = async () => (await tidy()).match(/못 맞춘 머지 기록을 읽지 못했다/g)?.length
  save(finishedItem("z"))
  assert.equal(await told(), 1)
  assert.deepEqual(statuses(), [["z", "wait"]])
  nextDay()
  save(finishedItem("z"), onPr("a"), onPr("b"))
  assert.equal(await told(), 1)
})

test("다른 명령이 깨진 배포 뒤 할 일 기록을 옮겨 두었어도 할 일이 없는 것으로 보지 않는다", async () => {
  save(finishedItem("z"))
  put("state/followups.json.broken-2026-12-20T00-00-00-000Z", "{")
  assert.match(await tidy(), /배포 뒤 할 일 기록을 읽지 못했다/)
  assert.deepEqual(statuses(), [["z", "wait"]])
})

test("배포 뒤 할 일 기록과 못 맞춘 머지 기록의 파일이 없으면 기록이 없는 것으로 보고 정리한다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"), finishedItem("z"))
  const text = await tidy()
  assert.match(text, /BOARD-TIDY 3 -> 1/)
  assert.doesNotMatch(text, /읽지 못했다/)
  assert.deepEqual(statuses(), [
    ["a", "doing"],
    ["z", "done"],
  ])
  for (const name of ["followups.json", "board-unmatched.json"]) assert.equal(existsSync(join(tmp, ".orch/state", name)), false, name)
})

// 항목 id 가 아닌 다른 값으로 항목을 가리키는 기록. blocked 만 막고 other 는 닫는다
for (const [name, blocked, prepare] of [
  [
    "합치면서 없어진 항목의 id 로 클라우드에서 도는 작업",
    finishedItem("z", { absorbed: ["old"] }),
    () => withRun(repoRunner, () => editCloudRecords(tmp, (rows) => void rows.push(cloudRow("w", tmp, { state: "running", item: "old" })))),
  ],
  ["배포 뒤 할 일이 따로 만든 항목", finishedItem("followup-3"), () => followup("")],
  ["이슈 주소로만 맞는 인계 기록", finishedItem("z", { issue: "https://github.com/a/b/issues/1" }), () => handoff("elsewhere", "https://github.com/a/b/issues/1")],
  [
    "리뷰 지시서로 띄운 이력",
    finishedItem("z"),
    () => {
      writeFileSync(join(tmp, "review.md"), "# 리뷰\n보드 항목 id: z\n리뷰 PR: #7\n")
      history("d1", "wt", join(tmp, "review.md"))
    },
  ],
] as [string, Json, () => void][])
  test(`${name}이 있으면 단계를 모두 끝냈어도 닫지 않고, 상관없는 항목은 닫는다`, async () => {
    save(blocked, finishedItem("other"))
    prepare()
    await tidy()
    assert.deepEqual(statuses(), [
      [blocked.id, "wait"],
      ["other", "done"],
    ])
  })

test("끝난 배포 뒤 할 일과 이미 쓴 승인 카드는 닫기를 막지 않는다", async () => {
  save(finishedItem("a"), finishedItem("b"))
  followup("a", { done_at: "2026-12-21" })
  withRun(repoRunner, () => {
    addCard("b")
    updateApprovals(tmp, (current) => ({ file: { ...current, entries: current.entries.map((entry) => ({ ...entry, state: "used" as const })) }, result: null }))
  })
  await tidy()
  assert.deepEqual(statuses(), [
    ["a", "done"],
    ["b", "done"],
  ])
})

test("요청 기록이 깨져 끝났는지 모르면 단계를 모두 끝낸 요청 항목을 닫지 않고 알린다", async () => {
  save({ id: "req-x-1", title: "받은 요청", status: "wait", "request-from": "/x", details: [step("1. 점검", true)] })
  put("state/requests/R1.json", "{")
  assert.match(await tidy(), /확인: req-x-1: 요청 기록을 읽지 못해 끝났는지 모른다/)
  assert.equal(byId("req-x-1")!.status, "wait")
})

test("다음 날 첫 동기화가 실패하면 정리를 마친 것으로 적지 않고, 풀린 뒤 같은 날 다시 부르면 정리한다", async (t) => {
  states["5"] = "OPEN"
  save(todoItem("x"))
  await tidy()
  nextDay()
  save(onPr("a", { status: "wait" }), finishedItem("z"))
  // 다른 프로세스가 보드 잠금을 쥐고 있다. 기다리는 시간은 시계만 앞으로 돌린다
  writeFileSync(`${file}.lock`, "other")
  const now = Date.now
  let skew = 0
  t.mock.method(Date, "now", () => now() + skew)
  t.mock.method(Atomics, "wait", () => ((skew += 5001), "timed-out"))
  const failed = await command([])
  t.mock.restoreAll()
  assert.equal(failed.code, 1)
  assert.match(failed.stderr, /동기화가 실패해 정리하지 않았다/)
  assert.equal(readState().finished, false)
  rmSync(`${file}.lock`)
  assert.match(await tidy(), /닫음: z/)
})

test("어제 닫은 항목은 오늘 정리하기 전에도 뒤에도 되돌리기가 다시 열지 않고, 끝난 항목은 오늘의 항목 수에 들지 않는다", async () => {
  save(finishedItem("z"), todoItem("x"))
  await tidy()
  nextDay()
  assert.match(await ok(undo()), /오늘 한 정리가 없어/)
  assert.equal(byId("z")!.status, "done")
  assert.match(await tidy(), /BOARD-TIDY 1 -> 1/)
  assert.match(await ok(undo()), /BOARD-TIDY-UNDO 0/)
  assert.equal(byId("z")!.status, "done")
})

test("되돌린 뒤 같은 날 다시 부르면 되돌린 것으로 보이고 항목 수도 되돌아가며, 더 되돌릴 것이 있다고 하지 않는다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"), finishedItem("z"))
  await tidy()
  await ok(undo())
  const text = await tidy()
  assert.match(text, /BOARD-TIDY 3 -> 3/)
  assert.match(text, /합침: a .*\(되돌렸다\)/)
  assert.match(text, /닫음: z .*\(되돌렸다\)/)
  assert.doesNotMatch(text, /되돌리기: orch board tidy undo/)
})

test("정리에 앞선 동기화가 바꾼 항목은 그날 결과에만 보인다", async () => {
  states["5"] = "OPEN"
  save(todoItem("x"), onPr("a", { status: "wait" }))
  assert.match(await tidy(), /동기화: a "작업 a" wait -> doing/)
  nextDay()
  assert.doesNotMatch(await tidy(), /동기화: a "작업 a" wait -> doing/)
})

test("합친 뒤 워크트리가 정리돼 동기화가 그 칸을 비워도 되돌릴 수 있다", async () => {
  states["5"] = "OPEN"
  git(tmp, "worktree", "add", "-q", "--detach", join(tmp, "bare"))
  save(onPr("a", { worktree: "bare", workers: [worker("impl", "bare", "d1", { status: "done", pr: 5 })] }), onPr("b"))
  await tidy()
  assert.deepEqual([items().length, byId("a")!.worktree], [1, "bare"])
  git(tmp, "worktree", "remove", "--force", join(tmp, "bare"))
  await syncOnce()
  assert.ok(!byId("a")!.worktree, "동기화가 칸을 비운다")
  assert.match(await ok(undo()), /BOARD-TIDY-UNDO 1/)
  assert.deepEqual(
    items().map((item) => item.id),
    ["a", "b"],
  )
})

test("앞서 합친 항목이 든 합치기도 되돌리면 다음 날 다시 합치지 않는다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b", { absorbed: ["old"] }))
  await tidy()
  assert.equal(items().length, 1)
  await ok(undo())
  nextDay()
  await tidy()
  assert.equal(items().length, 2)
})

test("쓰기 직전에 합칠 항목이 없어지면 멈추지 않고 다시 판정해 정리를 마친다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  await syncOnce()
  const result = await tidyDuring(() => save(...items().filter((item) => item.id !== "b")))
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual([statuses(), readState().finished, readState().groups], [[["a", "doing"]], true, []])
})

test("보드를 함께 쓰는 다른 저장소에서 불러도 보드가 있는 저장소의 기록 하나만 쓴다", async () => {
  recvRepo()
  save(finishedItem("z"))
  await ok(run(["--repo", RECV(), "--board", file], { command: tidyMain }))
  assert.deepEqual([existsSync(stateFile()), existsSync(join(RECV(), ".orch"))], [true, false])
})

// 제안과 고르기(propose, pick)
test("고른 묶음의 저장이 거듭 거절돼도 그날 자동 정리의 사본은 남아 되돌릴 수 있다", async () => {
  save(finishedItem("z"), todoItem("a"), todoItem("b"))
  await tidy()
  await ok(propose(["묶음", ["a", "b"]]))
  let count = 0
  boardWriteSeam.before = () => save(...items().map((item) => (item.id === "b" ? { ...item, title: `바뀐 제목 ${++count}` } : item)))
  try {
    assert.equal((await command(["pick", "1"])).code, 1)
  } finally {
    delete boardWriteSeam.before
  }
  assert.match(await ok(undo()), /BOARD-TIDY-UNDO 1/)
  assert.equal(byId("z")!.status, "wait")
})

test("고른 묶음을 보드에 쓰기 전에 끊겼으면 합쳤다고 알리지 않고, 다시 고르면 한 번만 합친 것으로 적는다", async () => {
  save(todoItem("a"), todoItem("b"))
  await tidy()
  await ok(propose(["묶음", ["a", "b"]]))
  const before = bytes()
  const asked = readState()
  await ok(command(["pick", "1"]))
  const cut = JSON.stringify({ ...asked, groups: [{ ...readState().groups[0], state: "writing" }] })
  writeFileSync(file, before)
  writeFileSync(stateFile(), cut)
  const text = await tidy()
  assert.doesNotMatch(text, /합침/)
  assert.match(text, /BOARD-TIDY-PROPOSE 1/)
  writeFileSync(stateFile(), cut)
  await ok(command(["pick", "1"]))
  assert.equal(readState().groups.length, 1)
  assert.match(await ok(undo()), /BOARD-TIDY-UNDO 1/)
})

test("쓰기 직전에 고른 항목이 없어지면 그 묶음만 빼고 나머지 묶음은 합친다", async () => {
  save(todoItem("a"), todoItem("b"), todoItem("c"), todoItem("d"))
  await tidy()
  await ok(propose(["앞", ["a", "b"]], ["뒤", ["c", "d"]]))
  boardWriteSeam.before = () => {
    delete boardWriteSeam.before
    save(...items().filter((item) => item.id !== "b"))
  }
  let picked
  try {
    picked = await command(["pick", "1,2"])
  } finally {
    delete boardWriteSeam.before
  }
  assert.match(picked.stdout, /BOARD-TIDY-PICK 1[\s\S]*합치지 않음: 1\. 앞\. b: 보드에 없다/)
  assert.deepEqual(
    items().map((item) => item.id),
    ["a", "c"],
  )
})

test("끝난 줄에만 남은 사건 꼬리표는 고른 묶음을 막지 않고, 정할 것이 남았으면 묶기 전에 알린다", async () => {
  save(todoItem("a", { status: "decide", progress: "A안과 B안 가운데 고르기" }), todoItem("b", { details: [step("1. 반영 (#7 merge)", true), step("2. 문서", false)] }))
  await tidy()
  assert.match(await ok(propose(["묶음", ["a", "b"]])), /묶으면: .*정할 것이 남음/)
  await ok(command(["pick", "1"]))
  assert.deepEqual([items().length, byId("a")!.status], [1, "decide"])
})

test("다른 저장소의 작업은 이유를 알리고 제안에서 뺀다", async () => {
  history("mine", "own", "/none.md")
  save(todoItem("a"), todoItem("b", { workers: [worker("impl", "away", "theirs", { status: "done" })] }))
  await tidy()
  const refused = await propose(["묶음", ["a", "b"]])
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /제안에서 뺌: 묶음\. "할 일 b"\(b\): 다른 저장소의 작업이다/)
})

test("고르지 않은 두 항목만 남았으면 다음 날 후보로 다시 묻지 않고, 새 항목이 생기면 다시 묻는다", async () => {
  save(todoItem("a"), todoItem("b"))
  assert.match(await tidy(), /BOARD-TIDY-CANDIDATES 2/)
  await ok(propose(["묶음", ["a", "b"]]))
  await ok(command(["pick", "none"]))
  nextDay()
  assert.doesNotMatch(await tidy(), /CANDIDATES/)
  save(...items(), todoItem("c"))
  nextDay()
  assert.match(await tidy(), /BOARD-TIDY-CANDIDATES 3/)
})

// 아래 테스트가 지키는 조건이 틀리면 되돌릴 사본을 잃거나, 남의 PR 과 요청으로 단계를 끝내거나, 명령에 준 인자가 앞뒤의 보드 맞추기에 닿지 않는다
test("보낸 요청의 항목을 닫을 때 작업 공간 칸을 비우고, 되돌린 뒤 동기화가 그 칸을 비워도 다시 닫지 않는다", async () => {
  recvRepo()
  record(RECV(), "done", { from: "req-recv-1" })
  git(tmp, "worktree", "add", "-q", "--detach", join(tmp, "bare"))
  save(sentItem({ worktree: "bare", workers: [worker("impl", "bare", "d1", { status: "done", branch: "gone" })], details: [target(), step("1. 문서", true)] }))
  await tidy()
  assert.deepEqual([byId("req-recv-1")!.status, byId("req-recv-1")!.worktree], ["done", undefined])
  await ok(undo())
  assert.deepEqual([byId("req-recv-1")!.status, byId("req-recv-1")!.worktree], ["wait", "bare"])
  git(tmp, "worktree", "remove", "--force", join(tmp, "bare"))
  nextDay()
  await tidy()
  assert.ok(!byId("req-recv-1")!.worktree, "동기화가 칸을 비운다")
  assert.equal(byId("req-recv-1")!.status, "wait")
})

test("이미 반영한 PR 이 pr 칸에 남아 있어도 단계를 모두 끝낸 항목은 닫는다", async () => {
  save(finishedItem("z", { pr: 6, "merged-pr": 6 }))
  await tidy()
  assert.equal(byId("z")!.status, "done")
})

test("이미 합친 항목에 끝나지 않은 PR 이 둘 걸려 있으면 한 PR 이 같은 항목과 더 합치지 않는다", async () => {
  Object.assign(states, { 5: "OPEN", 7: "OPEN" })
  save(onPr("a", { pr: "5, 7", absorbed: ["old"] }), onPr("b"))
  await tidy()
  assert.equal(items().length, 2)
})

test("보드에 쓰기 전에 전 항목의 사본을 정리 기록에 남겨, 쓴 직후 끊겨도 되돌릴 수 있다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"), todoItem("c"), todoItem("d"))
  await syncOnce()
  const copies: unknown[] = []
  const copied = () => {
    delete boardWriteSeam.before
    copies.push(
      readState()
        .groups.filter((group: Json) => group.state === "writing")
        .map((group: { before: { item: Json }[] }) => group.before.map(({ item }) => item.id)),
    )
  }
  try {
    boardWriteSeam.before = copied
    await tidy()
    await ok(propose(["묶음", ["c", "d"]]))
    boardWriteSeam.before = copied
    await ok(command(["pick", "1"]))
  } finally {
    delete boardWriteSeam.before
  }
  assert.deepEqual(copies, [[["a", "b"]], [["c", "d"]]])
})

test("닫기를 쓰는 중에 끊기고 그 항목이 보드에서 없어졌으면 닫은 것으로 적지 않는다", async () => {
  save(finishedItem("z"), todoItem("x"))
  await tidy()
  const state = readState()
  writeFileSync(stateFile(), JSON.stringify({ ...state, finished: false, groups: [{ ...state.groups[0], state: "writing" }] }))
  save(todoItem("x"))
  assert.doesNotMatch(await tidy(), /닫음/)
  assert.deepEqual(readState().groups, [])
})

test("없어진 항목만 사람이 되살린 합치기는 되돌린 것으로 적지 않고, 합친 항목이 그대로라고 알린다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  await syncOnce()
  const [, b] = items()
  await tidy()
  save(...items(), b)
  const result = await undo()
  assert.equal(result.code, 1)
  assert.match(result.stdout, /BOARD-TIDY-UNDO 0[\s\S]*그대로 둠: a /)
  assert.deepEqual([byId("a")!.absorbed, readState().groups[0].state], [["b"], "done"])
})

test("보드를 되돌린 뒤 끊기고 그 사이 동기화가 작업 공간 칸을 비웠어도, 되돌리기를 다시 부르면 마친다", async () => {
  states["5"] = "OPEN"
  git(tmp, "worktree", "add", "-q", "--detach", join(tmp, "bare"))
  save(onPr("a", { worktree: "bare", workers: [worker("impl", "bare", "d1", { status: "done", pr: 5 })] }), onPr("b"))
  await tidy()
  const state = readFileSync(stateFile(), "utf8")
  await ok(undo())
  writeFileSync(stateFile(), state)
  git(tmp, "worktree", "remove", "--force", join(tmp, "bare"))
  await syncOnce()
  assert.ok(!byId("a")!.worktree, "동기화가 칸을 비운다")
  assert.match(await ok(undo()), /BOARD-TIDY-UNDO 1/)
  assert.equal(items().length, 2)
})

test("정리에 앞선 동기화가 상태는 두고 단계만 끝낸 항목도 결과에 보이고, 그대로인 항목은 보이지 않는다", async () => {
  states["5"] = "OPEN"
  save(onPr("a", { stages: "pr=1,merge=2", details: [step("1. PR", false), step("2. 머지", false)] }), todoItem("x", { status: "doing" }))
  const synced = (await tidy()).split("\n").filter((line) => line.includes("동기화:"))
  assert.deepEqual(synced, ['  동기화: a "작업 a" 내용을 맞췄다'])
})

// 가짜 Orca 는 등록한 Run 가운데 caller 가 부른 것으로 답하고, 보낸 메시지를 모은다
const asRun = async (args: string[], caller: string) => {
  withRun(repoRunner, () => ["main", "other"].forEach((id, i) => registerRun(tmp, id, null, false, `t-${id}`, `2026-01-01T0${i}:00:00Z`)))
  const runs = ["main", "other"].map((id) => ({ id, coordinator_handle: `t-${id}` }))
  const terminals = runs.map((one) => ({ handle: one.coordinator_handle, agentIdentity: "codex" }))
  const sends: string[][] = []
  const orca: Runner = (argv, opts = {}) => {
    // git 은 바깥 가짜(run 의 메모리 git)가 답한다
    if (argv[0] === "git") return { ...gitExec(argv.slice(1), { cwd: opts.cwd, env: opts.env }), timedOut: false }
    if (argv.includes("send")) sends.push(argv)
    const result = argv.includes("run-list") ? { runs } : argv.includes("run-current") ? { run: { id: caller } } : argv.includes("send") ? { message: { id: "m1" } } : { terminals }
    return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false }
  }
  const result = await run([...args, "--repo", tmp, "--board", file], { command: (argv) => withRun(orca, () => tidyMain(argv)), env: { ORCA_TERMINAL_HANDLE: `t-${caller}` } })
  return { ...result, sends }
}

test("메인이 아닌 Run 도 우회 이유를 주면 앞선 동기화와 연결 확인까지 그 이유로 돌아 정리를 마친다", async () => {
  states["5"] = "OPEN"
  save(onPr("a"), onPr("b"))
  const result = await asRun(["--not-main", "메인이 꺼져 있다"], "other")
  assert.equal(result.code, 0, result.stderr)
  assert.doesNotMatch(result.stdout + result.stderr, /NOT-MAIN main=|연결을 확인하지 못했다/)
  assert.deepEqual([items().length, readState().finished], [1, true])
})

test("--run 으로 준 Run 은 앞선 연결 확인에 전해져 아직 알리지 못한 보류를 그 Run 이 받는다", async () => {
  git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git")
  git(tmp, "remote", "add", "origin", join(tmp, "origin.git"))
  git(tmp, "push", "-q", "origin", "HEAD:main")
  save({ id: "feat", title: "기능", status: "doing", feature: "docs/features/x", "feature-repo": tmp, createdAt: "2026-12-20T09:00:00+09:00", details: [step("1. [ask] 기능 spec", false)] })
  const held = { state: "held" as const, reason: "stage-mismatch" as const, mergedAt: "2026-12-21T00:00:00Z", commit: "c", stages: ["technical-design" as const], stage: "spec", notified: null }
  withRun(repoRunner, () => updateFollowState(tmp, (state) => setRecord(state, "feat", "9", held)))
  const { code, stderr, sends } = await asRun(["--run", "main"], "main")
  assert.equal(code, 0, stderr)
  const hold = sends.filter((argv) => argv.some((arg) => arg.startsWith("BOARD-LINK-HOLD feat PR #9")))
  assert.deepEqual(
    hold.map((argv) => argv[argv.indexOf("--to") + 1]),
    ["run:main"],
  )
})

test("요청의 답보다 PR 머지를 먼저 기다리는 항목도 고르면 요청 항목과 합치고, 그 머지 단계를 옮긴다", async () => {
  recvRepo()
  states["5"] = "OPEN"
  const seed = withRun(repoRunner, () => defaultMilestones(tmp))!
  record(RECV(), "accepted", { from: "req-recv-1" })
  save(
    sentItem({ stages: seed.stages, details: [target(), ...seed.details.map((text) => step(text, false))] }),
    onPr("work", { details: [step("1. PR #5 머지", false), step("2. [wait: req-recv-1 완료] 답 확인", false)] }),
  )
  await tidy()
  assert.equal(items().length, 2)
  await ok(propose(["묶음", ["req-recv-1", "work"]]))
  await ok(command(["pick", "1"]))
  assert.deepEqual([items().length, byId("req-recv-1")!.absorbed, byId("req-recv-1")!.stages], [1, ["work"], "merge=1"])
})

test("다음 할 일의 단계에 아직 오지 않은 사건 꼬리표가 있으면 고른 묶음도 합치지 않는다", async () => {
  save(todoItem("a"), todoItem("b", { details: [step("문구를 고친다", false)], next: [step("1. 배포 확인 (#7 deploy)", false)] }))
  await tidy()
  const refused = await propose(["묶음", ["a", "b"]])
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /사건 꼬리표가 있다/)
})

test("제목이나 이유가 빈칸뿐이거나 제목이 두 줄인 제안은 받지 않고 앞선 제안을 그대로 둔다", async () => {
  save(todoItem("a"), todoItem("b"))
  await tidy()
  await ok(propose(["묶음", ["a", "b"]]))
  for (const title of ["  ", "앞\n뒤"]) {
    const refused = await propose([title, ["a", "b"]])
    assert.equal(refused.code, 1, JSON.stringify(title))
    assert.match(refused.stderr, /1번째 묶음: title 과 reason 을 한 줄 글로 적는다/)
  }
  assert.deepEqual(
    readState().proposals.map((one: Json) => one.title),
    ["묶음"],
  )
})

test("답을 기다리는 제안이 있으면 같은 날에는 후보를 다시 내지 않고 다음 날 첫 정리에서 함께 낸다", async () => {
  const many = ["조사", "문서", "화면"].map((text, i) => step(`${i + 1}. ${text}`, false))
  save(todoItem("a", { details: many }), todoItem("b", { details: [...many, step("4. 확인", false)] }))
  // 단계는 셋까지만 보이고 넘친 수를 적는다
  assert.match(await tidy(), /1\. 조사 \/ 2\. 문서 \/ 3\. 화면\n[\s\S]*1\. 조사 \/ 2\. 문서 \/ 3\. 화면 \/ 외 1개\n/)
  await ok(propose(["묶음", ["a", "b"]]))
  const same = await tidy()
  assert.match(same, /BOARD-TIDY-PROPOSE 1/)
  assert.doesNotMatch(same, /CANDIDATES/)
  nextDay()
  assert.match(await tidy(), /BOARD-TIDY-PROPOSE 1[\s\S]*BOARD-TIDY-CANDIDATES 2/)
})

test("쓰기 직전에 보드가 바뀌어 다시 판정해도 합치지 않은 묶음은 한 번만 알리고, 하나도 고르지 않으면 되돌리라고 하지 않는다", async () => {
  save(todoItem("a"), todoItem("b"), todoItem("c"), todoItem("d"))
  await tidy()
  await ok(propose(["앞", ["a", "b"]], ["뒤", ["c", "d"]]))
  save(...items().filter((item) => item.id !== "b"))
  boardWriteSeam.before = () => {
    delete boardWriteSeam.before
    save(...items().map((item) => (item.id === "c" ? { ...item, title: "바뀐 제목" } : item)))
  }
  let picked
  try {
    picked = await command(["pick", "1,2"])
  } finally {
    delete boardWriteSeam.before
  }
  assert.match(picked.stdout, /BOARD-TIDY-PICK 1/)
  assert.equal(picked.stdout.match(/합치지 않음: 1\. 앞/g)?.length, 1, picked.stdout)
  await ok(propose(["셋", ["a", "c"]]))
  assert.doesNotMatch(await ok(command(["pick", "none"])), /되돌리기/)
})

test("설정으로 정했거나 처음부터 있던 기본 단계만 남은 항목을 묶으면 어느 PR 도 끝내지 못할 그 단계는 옮기지 않는다", async () => {
  put("config.json", JSON.stringify({ board: { steps: ["[merge] 본선에 합치기"] } }))
  const seed = withRun(repoRunner, () => defaultMilestones(tmp))!
  assert.deepEqual(seed.details, ["1. 본선에 합치기"])
  // c 는 설정을 바꾸기 전에 만들어 처음 기본값의 단계가 남았다
  save(todoItem("a"), todoItem("b", { stages: seed.stages, details: seed.details.map((text) => step(text, false)) }), todoItem("c", { stages: "merge=1", details: [step("1. PR 머지", false)] }))
  await tidy()
  await ok(propose(["묶음", ["a", "b", "c"]]))
  await ok(command(["pick", "1"]))
  assert.doesNotMatch(JSON.stringify(byId("a")!.details), /본선에 합치기|PR 머지/)
})
