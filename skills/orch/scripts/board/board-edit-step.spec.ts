// orch board 의 단계 편집(step, add-step, --on 꼬리표, show, clear-done)을 진입점(bin/orch.ts)의 main 으로 본다. 프로세스를 띄우지 않는다. 준비 도구는 board-edit-world.ts 에 있다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { test } from "node:test"
import { main as entry } from "../../bin/orch.ts"
import { repo, file, save, item, inEntry } from "../../tests/helpers/board-edit-world.ts"
import { linkedWorktree } from "../../tests/helpers/repo-git.ts"
import { cloudFile, newCloudRecord } from "../lib/cloud/records.ts"
import { saveText } from "../lib/fs.ts"
import type { LaunchWait } from "../lib/launch/launch-wait-row.ts"

// 진입점을 부르는 도우미는 파일마다 둔다. scripts/test-runner/check-subcommand-tests.ts 가 같은 파일 안의 호출만 하위 명령 확인으로 센다
async function orch(args: string[], cwd = repo) {
  const result = await inEntry((start) => entry(["board", ...args], start), cwd)
  assert.deepEqual(result.spawned, [])
  return result
}

async function ok(args: string[], output: string, cwd = repo) {
  const result = await orch(args, cwd)
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, output + "\n")
  return result
}

async function refused(args: string[], reason: RegExp, code = 1) {
  const before = readFileSync(file, "utf8")
  const result = await orch(args)
  assert.equal(result.code, code, JSON.stringify(result))
  assert.equal(result.out, "")
  assert.match(result.err, reason)
  assert.equal(readFileSync(file, "utf8"), before)
}

test("step 은 번호로 끝내기·되돌리기·글 수정을 하고 자동 상태 전환을 보인다", async () => {
  save([
    item({
      status: "decide",
      details: [
        { text: "1. 구현", done: true },
        { text: "9) 리뷰", done: false },
      ],
    }),
  ])
  await ok(["step", "x", "9", "done"], "BOARD-STEP x 9 done status=done")
  await ok(["step", "x", "9", "undo"], "BOARD-STEP x 9 undo")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "done")
  await ok(["step", "x", "1", "text", "1. 바꾼 구현"], "BOARD-STEP x 1 text")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].details[0].done, true)
  await refused(["step", "x", "4", "done"], /4 번 단계가 없다.*1 9/)
  await refused(["step", "x", "9", "text", "10. 다른 번호"], /9/)
  save([item({ details: ["9. 첫 줄", "9) 둘째 줄"] })])
  await refused(["step", "x", "9", "done"], /둘 이상/)
  save([item({ details: ["9.붙임", "2 단계"] })])
  await refused(["step", "x", "9", "done"], /있는 번호: 2/)
  await ok(["step", "x", "2", "text", "2 바꾼 단계"], "BOARD-STEP x 2 text")
})
test("step 은 번호 뒤 자동 진행 표시만 바꾸고 사건 단계와 끝냄 상태를 지킨다", async () => {
  save([
    item({
      details: [
        { text: "1. [merge] 머지", done: false },
        { text: "2. [auto] PR4 API (계획: x)", done: true },
        { text: "3. 기획 답 (#665 merge)", done: false },
      ],
    }),
  ])
  await ok(["step", "x", "2", "ask"], "BOARD-STEP x 2 ask")
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).items[0].details[1], { text: "2. [ask] PR4 API (계획: x)", done: true })
  await ok(["step", "x", "3", "wait", "2026-11-10 19:00", "--only-then", "19시 회차"], "BOARD-STEP x 3 wait")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].details[2].text, "3. [wait: 2026-11-10 19:00] 기획 답 (그때만: 19시 회차) (#665 merge)")
  await ok(["step", "x", "3", "plain"], "BOARD-STEP x 3 plain")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].details[2].text, "3. 기획 답 (그때만: 19시 회차) (#665 merge)")
  await ok(["step", "x", "2", "ask", "--full"], "BOARD-STEP x 2 ask\n1. [merge] 머지\n✓ 2. [ask] PR4 API (계획: x)\n3. 기획 답 (그때만: 19시 회차) (#665 merge)")
  await refused(["step", "x", "1", "auto"], /사건 단계/)
  await refused(["step", "x", "9", "auto"], /9 번 단계가 없다.*1 2 3/)
  await ok(["step", "x", "3", "wait"], "BOARD-STEP x 3 wait")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].details[2].text, "3. [wait] 기획 답 (그때만: 19시 회차) (#665 merge)")
  await refused(["step", "x", "3", "wait", ""], /조건/)
  await refused(["step", "x", "3", "wait", "x] [Auto"], /조건/)
  save([item({ details: ["1. 구현", "2. 머지"], stages: "pr=1,merge=2" })])
  await refused(["step", "x", "2", "auto"], /사건 단계/)
})
test("step 과 add-step 은 단계를 쓴 뒤 상태를 동기화와 같은 규칙으로 바로 맞추고 GitHub 를 부르지 않는다", async () => {
  const status = () => JSON.parse(readFileSync(file, "utf8")).items[0].status
  save([item({ details: ["1. 구현", "2. 배포 확인"] })])
  await ok(["step", "x", "2", "wait", "PR #12 머지"], "BOARD-STEP x 2 wait")
  await ok(["step", "x", "1", "done"], "BOARD-STEP x 1 done status=wait")
  assert.equal(status(), "wait")
  await ok(["add-step", "x", "정리"], "BOARD-STEP-ADD x 3")
  assert.equal(status(), "wait", "첫 단계가 사람 차례이면 뒤 작업 단계만으로 올리지 않는다")
  await ok(["step", "x", "2", "plain"], "BOARD-STEP x 2 plain status=doing")
  await ok(["step", "x", "3", "done"], "BOARD-STEP x 3 done")
  await ok(
    ["step", "x", "2", "wait", "2099-01-01 00:00", "--no-alert", "운영 배포", "--full"],
    "BOARD-STEP x 2 wait status=wait\n✓ 1. 구현\n2. [wait: 2099-01-01 00:00] 배포 확인 (알림 없음: 운영 배포)\n✓ 3. 정리",
  )
  await ok(["step", "x", "2", "done"], "BOARD-STEP x 2 done status=doing")
  save([item({ details: ["1. 끝난 일"], status: "wait" })])
  await ok(["add-step", "x", "구현"], "BOARD-STEP-ADD x 2 status=doing")
  save([item({ details: [{ text: "1. 끝난 일", done: true }] })])
  await ok(["add-step", "x", "앞 작업 머지", "--on", "12 merge"], "BOARD-STEP-ADD x 2")
  assert.equal(status(), "doing", "add-step 은 내리지 않는다")
  save([item({ details: [], progress: "0/2" })])
  await ok(["add-step", "x", "[ask] 답"], "BOARD-STEP-ADD x 1")
  await ok(["add-step", "x", "[auto] 구현"], "BOARD-STEP-ADD x 2")
  assert.equal(status(), "doing", "기다리는 줄 뒤에 할 일을 더하는 동안 wait 로 내려가지 않는다")
})
test("상태를 정하려면 PR 이나 worker 를 알아야 하는 항목은 단계 명령이 상태를 두고 다음 동기화에 맡긴다", async () => {
  const waits = { details: ["1. 확인"] }
  const row = { role: "impl", worktree: basename(repo), dispatch: "d1", branch: "feat/a", pr: null, at: "2026-01-01", status: "working", endedAt: null }
  const cases: [string, Record<string, unknown>, string[]][] = [
    ["연결된 PR 이 있다", { ...waits, pr: 7 }, ["ask"]],
    ["살아 있는 worker 가 있다", { ...waits, workers: [row] }, ["ask"]],
    ["리뷰 항목이다", { ...waits, id: "review-pr-7" }, ["ask"]],
    ["다른 저장소의 항목이다", { ...waits, "feature-repo": "/other/repo" }, ["ask"]],
    ["자기 브랜치의 PR 일 수 있는 꼬리표가 있다", { details: ["1. 확인 (#9 merge)"], branch: "feat/a" }, ["ask"]],
    ["자동 진행 설정을 읽지 못한다", waits, ["ask"]],
  ]
  for (const [name, rest, args] of cases) {
    if (name.startsWith("자동")) writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ board: { auto_advance: "no" } }))
    const row = item(rest)
    save([row])
    await ok(["step", String(row.id), "1", ...args], `BOARD-STEP ${row.id} 1 ask`)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].status, "doing", name)
  }
})
test("클라우드 작업이 도는 항목은 단계 명령이 wait 로 내리지 않는다", async () => {
  save([item({ details: ["1. 확인"] })])
  const row = { id: "c1", item: "x" } as LaunchWait
  const record = newCloudRecord(row, { path: "spec.md", title: "작업", branch: "feat/a", model: "opus", effort: null }, 1)
  const write = (state: "running" | "ended") => inEntry(async () => (saveText(cloudFile(repo), JSON.stringify([{ ...record, state }])), 0))
  await write("running")
  await ok(["step", "x", "1", "ask"], "BOARD-STEP x 1 ask")
  await write("ended")
  await ok(["step", "x", "1", "wait"], "BOARD-STEP x 1 wait status=wait")
})
test("워크트리에서 부른 표시 변경도 주 checkout 의 보드를 고친다", async () => {
  const wt = join(repo, "wt")
  linkedWorktree(repo, wt)
  save([item({ details: ["1. [auto] 구현 (계획: x)"] })])
  await ok(["step", "x", "1", "ask"], "BOARD-STEP x 1 ask status=wait", wt)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].details[0].text, "1. [ask] 구현 (계획: x)")
  assert.equal(existsSync(join(wt, ".orch/board.json")), false)
})
test("next 단계의 글과 추가를 같은 쪽에 반영하고 최대 번호 다음을 고른다", async () => {
  save([item({ details: ["참고"], next: "1. 구현\n9. 머지" })])
  await ok(["step", "x", "9", "text", "9. 머지 확인"], "BOARD-STEP x 9 text")
  await ok(["add-step", "x", "리뷰 반영"], "BOARD-STEP-ADD x 10")
  await ok(["add-step", "x", "12. 수동 번호"], "BOARD-STEP-ADD x 12")
  const row = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.deepEqual(row.details, [{ text: "참고", done: false }])
  assert.equal(row.next.at(-1).text, "12. 수동 번호")
  await refused(["add-step", "x", "9. 중복"], /9/)
  await ok(["set", "x", "done"], "BOARD-SET x done")
  await refused(["add-step", "x", "추가"], /done/)
})
test("--on 꼬리표를 붙이고 교체하며 잘못된 값과 꼬리표 삭제를 거절한다", async () => {
  save([item()])
  await ok(["add-step", "x", "머지", "--on", "#1455 merge"], "BOARD-STEP-ADD x 10")
  await ok(["step", "x", "10", "text", "10. 배포 (#1455 merge)", "--on", "1456 deploy"], "BOARD-STEP x 10 text")
  let row = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(row.details.at(-1).text, "10. 배포 (#1456 deploy)")
  await refused(["step", "x", "10", "text", "10. 꼬리표 없음"], /꼬리표/)
  for (const event of ["abc merge", "1 bad", "0 merge", "01 merge"]) await refused(["add-step", "x", "오류", "--on", event], /사건|PR|꼬리표/)
  save([item({ details: ["1. [merge] 머지"] })])
  await refused(["step", "x", "1", "text", "1. 머지"], /꼬리표/)
  save([item({ progress: "1/3", stages: "pr=1,merge=9" })])
  const warned = await ok(["add-step", "x", "배포", "--on", "2 deploy"], "BOARD-STEP-ADD x 10")
  assert.match(warned.err, /progress/)
  assert.match(warned.err, /progress 값을 지우면 단계 수로 센다/)
  assert.match(warned.err, /stages/)
  row = JSON.parse(readFileSync(file, "utf8")).items[0]
  assert.equal(row.details.at(-1).done, false)
})
test("show 와 --full 은 진행률과 단계·참고 줄을 내고 보드를 쓰지 않는다", async () => {
  save([item(), item({ id: "empty", status: "wait", details: [] }), item({ id: "progress", progress: "7/8" })])
  const before = readFileSync(file, "utf8")
  await ok(["show", "x"], "BOARD x doing 1/2\n9) 리뷰")
  await ok(["show", "x", "--full"], "BOARD x doing 1/2\n✓ 1. 구현\n9) 리뷰\nL3 참고")
  await ok(["show", "empty"], "BOARD empty wait 진행률 없음")
  await ok(["show", "progress"], "BOARD progress doing 7/8\n9) 리뷰")
  await refused(["show", "missing"], /항목이 없다/)
  assert.equal(readFileSync(file, "utf8"), before)
  await ok(["step", "x", "9", "done", "--full"], "BOARD-STEP x 9 done\n✓ 1. 구현\n✓ 9) 리뷰\n참고")
})
test("#번호 와 머지 낱말이 있는데 --on 이 없으면 add-step 과 step text 가 경고하고 단계는 그대로 저장한다", async () => {
  save([item()])
  const added = await orch(["add-step", "x", "릴리스 #481 반영"])
  assert.equal(added.code, 0, added.err)
  assert.match(added.err, /orch board 에서는 --on "481 merge"/)
  const edited = await orch(["step", "x", "9", "text", "9) 머지 #481 확인"])
  assert.equal(edited.code, 0, edited.err)
  assert.match(edited.err, /9 번 단계 글에 #481.*orch board 에서는 --on "481 merge"/)
  const tagged = await orch(["add-step", "x", "릴리스 #481 확인", "--on", "481 release"])
  assert.equal(tagged.code, 0, tagged.err)
  assert.doesNotMatch(tagged.err, /사건 꼬리표가 없다/)
})
test("단계가 progress 의 전체 값보다 많아지면 add-step 이 progress 를 지운다", async () => {
  save([item({ progress: "1/2" })])
  const result = await orch(["add-step", "x", "리뷰 반영"])
  assert.equal(result.code, 0, result.err)
  assert.match(result.err, /progress 1\/2 를 지우고 단계 줄로 센다/)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].progress, undefined)
})

test("clear-done 은 끝난 단계를 지우고 번호를 다시 매기며 띄운 기록을 새 단계 글로 잇는다", async () => {
  save([
    {
      id: "a",
      status: "doing",
      title: "작업",
      details: [
        { text: "1. 구현", done: true },
        { text: "2. [auto] 검증 (#7 merge)", done: false },
        { text: "3. 정리", done: false },
      ],
    },
    { id: "b", status: "doing", details: [{ text: "1. 구현", done: false }] },
    { id: "c", status: "doing", progress: "17/18" },
  ])
  const launches = join(repo, ".orch/state/step-launches.jsonl")
  mkdirSync(dirname(launches), { recursive: true })
  writeFileSync(launches, JSON.stringify({ item: "a", number: 2, step: "2. [auto] 검증", dispatch: "ctx_1", branch: "feat/a" }) + "\n")
  await ok(["clear-done", "a"], "BOARD-CLEAR a 1 0/2\nBOARD-RENUMBER a 2->1 3->2")
  const rows = readFileSync(launches, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    rows.slice(1).map(({ at, ...rest }) => (assert.ok(at), rest)),
    [{ item: "a", number: 1, step: "1. [auto] 검증", dispatch: "ctx_1", branch: "feat/a" }],
  )
  await ok(["show", "a"], "BOARD a doing 0/2\n1. [auto] 검증 (#7 merge)\n2. 정리")
  const none = await orch(["clear-done", "b"])
  assert.equal(none.code, 0)
  assert.equal(none.out, "BOARD-NONE\n")
  assert.match(none.err, /b: 끝난 단계가 없다/)
  await ok(["clear-done", "--all"], "BOARD-CLEAR c 17 0/1")
  await ok(["clear-done", "--all"], "BOARD-NONE")
  for (const args of [["clear-done"], ["clear-done", "a", "--all"], ["clear-done", "a", "b"], ["clear-done", "a", "--json"], ["del", "a", "--all"]]) await refused(args, /사용법/, 2)
})

test("clear-done 은 열린 단계 승인이 있는 항목의 번호를 바꾸지 않는다", async () => {
  const steps = () => [
    { text: "1. 구현", done: true },
    { text: "2. [ask] 배포", done: false },
  ]
  save([
    { id: "a", status: "doing", details: steps() },
    { id: "b", status: "doing", details: steps() },
  ])
  const approvals = join(repo, ".orch/state/approvals.json")
  mkdirSync(dirname(approvals), { recursive: true })
  const entry = {
    id: "step-a-2",
    version: 1,
    kind: "step",
    title: "배포",
    state: "open",
    run: "R",
    terminal: null,
    preview: null,
    item: "a",
    step: 2,
    then: null,
    real: null,
    command: null,
    createdAt: "2026-11-21T00:00:00Z",
    closedAt: null,
    press: null,
    note: null,
    reason: null,
  }
  writeFileSync(approvals, JSON.stringify({ seq: 1, entries: [entry] }))
  await refused(["clear-done", "a"], /열린 단계 승인/)
  const all = await orch(["clear-done", "--all"])
  assert.equal(all.code, 0, all.err)
  assert.equal(all.out, "BOARD-CLEAR b 1 0/1\nBOARD-RENUMBER b 2->1\n")
  assert.match(all.err, /a: 열린 단계 승인이 있다/)
  await ok(["show", "a", "--full"], "BOARD a doing 1/2\n✓ 1. 구현\n2. [ask] 배포")
})

test("clear-done 은 단계 번호가 있고 아직 처리하지 않은 카드가 있으면 종류와 상태에 상관없이 번호를 바꾸지 않는다", async () => {
  const approvals = join(repo, ".orch/state/approvals.json")
  mkdirSync(dirname(approvals), { recursive: true })
  const card = { version: 1, title: "배포", run: "R", terminal: null, preview: null, item: "a", step: 2, then: null, real: null, command: null }
  const rest = { createdAt: "2026-11-21T00:00:00Z", press: null, note: null, reason: null }
  const next = {
    open: /열린 단계 승인.*approval cancel card/,
    approved: /승인됐지만 아직 쓰지 않은 카드.*승인 신호가 없어 새 카드에서 다시 승인받는다/,
    revise: /고쳐 달라고 한 카드.*approval add card/,
  }
  const entry = (kind: string, state: string, number: number | null, version = 1) => ({
    ...card,
    id: "card",
    kind,
    state,
    step: number,
    version,
    ...rest,
    closedAt: state === "open" ? null : "2026-11-21T01:00:00Z",
  })
  // 같은 id 로 다시 올린 카드는 옛 버전이 남는다. 최신 버전의 상태만 본다
  const cases: [ReturnType<typeof entry>[], keyof typeof next | null][] = [
    [[entry("step", "approved", 2)], "approved"],
    [[entry("step", "approved", 9)], "approved"],
    [[entry("step", "revise", 2)], "revise"],
    [[entry("post", "open", 2)], "open"],
    [[entry("post", "approved", 2)], "approved"],
    [[entry("post", "open", null)], null],
    [[entry("step", "used", 2)], null],
    [[entry("step", "revise", 2), entry("step", "used", 2, 2)], null],
    [[entry("step", "approved", 2), entry("step", "cancelled", 2, 2)], null],
    [[entry("step", "revise", 2), entry("step", "open", 2, 2)], "open"],
  ]
  for (const [entries, held] of cases) {
    const board = [
      {
        id: "a",
        status: "doing",
        details: [
          { text: "1. 구현", done: true },
          { text: "2. [ask] 배포", done: false },
        ],
      },
    ]
    save(board)
    writeFileSync(approvals, JSON.stringify({ seq: entries.length, entries }))
    if (held) await refused(["clear-done", "a"], next[held])
    else await ok(["clear-done", "a"], "BOARD-CLEAR a 1 0/1\nBOARD-RENUMBER a 2->1")
    save(board)
    const all = await orch(["clear-done", "--all"])
    assert.equal(all.code, 0, all.err)
    assert.equal(all.out, held ? "BOARD-NONE\n" : "BOARD-CLEAR a 1 0/1\nBOARD-RENUMBER a 2->1\n")
    if (held) assert.match(all.err, next[held])
  }
})
