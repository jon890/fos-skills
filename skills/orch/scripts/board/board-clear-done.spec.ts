import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { main as entry } from "../../bin/orch.ts"
import { repo, file, save, inEntry } from "../../tests/helpers/board-edit-world.ts"
import { unmatchedMerge } from "../core/board.ts"
import { itemSteps } from "../lib/board/board.ts"
import { main as sync } from "./board-sync.ts"

async function orch(args: string[]) {
  return inEntry((start) => entry(["board", ...args], start), repo)
}

const line = (text: string, done = false) => ({ text, done })
const items = () => JSON.parse(readFileSync(file, "utf8")).items

function saveApprovedStep() {
  const approvals = join(repo, ".orch/state/approvals.json")
  mkdirSync(dirname(approvals), { recursive: true })
  const at = new Date().toISOString()
  const card = {
    id: "step-a-1",
    version: 1,
    kind: "step",
    title: "구현",
    state: "approved",
    run: "R",
    terminal: null,
    preview: null,
    item: "a",
    step: 1,
    then: null,
    real: null,
    command: null,
    createdAt: at,
    closedAt: at,
    press: null,
    note: null,
    reason: null,
  }
  writeFileSync(approvals, JSON.stringify({ seq: 1, entries: [card] }))
  return approvals
}

test("끝난 단계의 승인 카드를 닫고 남은 단계에 그 승인이 옮겨가지 않게 한다", async () => {
  save([{ id: "a", status: "doing", details: [line("1. 구현", true), line("2. 배포"), line("3. 확인")] }])
  const approvals = saveApprovedStep()
  const other = join(repo, "other-board.json")
  writeFileSync(other, readFileSync(file, "utf8"))
  const separate = await orch(["clear-done", "a", "--board", other])
  assert.equal(separate.code, 0, separate.err)
  assert.equal(JSON.parse(readFileSync(approvals, "utf8")).entries[0].state, "approved")
  const result = await orch(["clear-done", "a"])
  assert.equal(result.code, 0, result.err)
  assert.deepEqual(items()[0].details, [line("1. 배포"), line("2. 확인")])
  assert.equal(JSON.parse(readFileSync(approvals, "utf8")).entries[0].state, "cancelled")
})

test("여러 항목을 한꺼번에 정리하면 서로 기다리는 번호를 옛 번호 기준으로 맞춘다", async () => {
  save([
    { id: "a", status: "doing", details: [line("1. 준비", true), line("3. [wait: b 7번 완료] 확인"), line("10. [wait: 3번 머지] 작업")] },
    { id: "b", status: "doing", details: [line("1. 준비", true), line("7. [wait: a 10번 완료] 검토"), line("8. [wait: a 1번 완료] 배포")] },
    { id: "c", status: "doing", next: [line("1. [wait: b 7번 완료] 운영"), line("2. 글의 a 10번은 참고")] },
  ])
  const result = await orch(["clear-done", "--all"])
  assert.equal(result.code, 0, result.err)
  assert.deepEqual(
    items().map(({ details, next }: { details?: unknown; next?: unknown }) => details ?? next),
    [
      [line("1. [wait: b 1번 완료] 확인"), line("2. [wait: 1번 머지] 작업")],
      [line("1. [wait: a 2번 완료] 검토"), line("2. [wait: 정리된 단계 a 1번 완료] 배포")],
      [line("1. [wait: b 1번 완료] 운영"), line("2. 글의 a 10번은 참고")],
    ],
  )
  assert.match(result.out, /BOARD-RENUMBER a 3->1 10->2/)
  assert.match(result.err, /b 2번.*a 1번.*지웠다/)
})

test("머지 사건으로 끝난 줄을 지워도 같은 PR을 다시 못 맞춘 머지로 보지 않는다", async () => {
  save([{ id: "a", status: "doing", pr: "7", details: [line("1. 구현 (#7 merge)", true), line("2. 확인")] }])
  const result = await orch(["clear-done", "a"])
  assert.equal(result.code, 0, result.err)
  const [item] = items()
  assert.equal(unmatchedMerge(item, itemSteps(item), "7"), false)
  assert.equal(unmatchedMerge(item, itemSteps(item), "8"), true)
})

test("worker를 띄우는 중에는 지시서에서 읽은 번호를 확인할 수 없어 해당 항목의 정리를 건너뛴다", async () => {
  const details = [line("1. 준비", true), line("2. [auto] 배포")]
  save([
    { id: "a", status: "doing", details },
    { id: "b", status: "doing", details },
  ])
  const assignments = join(repo, ".orch/state/work-assignments.json")
  const spec = join(repo, "spec.md")
  mkdirSync(dirname(assignments), { recursive: true })
  const text = "board:\n  id: a\n  step: 2\n"
  writeFileSync(spec, text)
  writeFileSync(
    assignments,
    JSON.stringify([
      {
        work_id: "work-a",
        spec: "spec.md",
        board: { item: "a", step: 2, pr_row: null },
        tasks: [],
        dispatches: [],
        pending: { token: "starting" },
      },
    ]),
  )
  const before = readFileSync(file, "utf8")
  const result = await orch(["clear-done", "a"])
  assert.equal(result.code, 1)
  assert.match(result.err, /worker 를 띄우는 중이라 번호 연결을 확인할 수 없다/)
  assert.equal(readFileSync(file, "utf8"), before)
  const all = await orch(["clear-done", "--all"])
  assert.equal(all.code, 0, all.err)
  assert.match(all.err, /a:.*worker 를 띄우는 중/)
  assert.deepEqual(
    items().map(({ details }: { details: unknown }) => details),
    [details, [line("1. [auto] 배포")]],
  )
  assert.equal(readFileSync(spec, "utf8"), text)
})

test("띄운 기록이 새 번호에서 다른 단계와 겹치면 보드와 카드 기록을 같이 보존한다", async () => {
  save([{ id: "a", status: "doing", details: [line("1. [auto] 배포", true), line("2. [auto] 배포"), line("3. 확인")] }])
  const launches = join(repo, ".orch/state/step-launches.jsonl")
  mkdirSync(dirname(launches), { recursive: true })
  const old = JSON.stringify({ item: "a", number: 2, step: "2. [auto] 배포", dispatch: "ctx_2", branch: "fix/b" }) + "\n"
  writeFileSync(launches, old)
  const before = readFileSync(file, "utf8")
  const result = await orch(["clear-done", "a"])
  assert.equal(result.code, 1)
  assert.match(result.err, /다른 단계의 띄운 기록이 섞일 수 있어/)
  assert.equal(readFileSync(file, "utf8"), before)
  assert.equal(readFileSync(launches, "utf8"), old)
})

test("같은 글의 자동 단계가 함께 이동하면 각 worker 기록은 그 단계의 새 번호에만 이어진다", async () => {
  save([{ id: "a", status: "doing", details: [line("1. 준비", true), line("2. [auto] 검토"), line("3. 구현", true), line("4. [auto] 검토")] }])
  const launches = join(repo, ".orch/state/step-launches.jsonl")
  mkdirSync(dirname(launches), { recursive: true })
  writeFileSync(launches, [2, 4].map((number) => JSON.stringify({ item: "a", number, step: `${number}. [auto] 검토`, dispatch: `ctx_${number}`, branch: null }) + "\n").join(""))
  const result = await orch(["clear-done", "a"])
  assert.equal(result.code, 0, result.err)
  const rows = readFileSync(launches, "utf8")
    .trim()
    .split("\n")
    .map((raw) => JSON.parse(raw))
  assert.deepEqual(
    rows.filter((row) => row.number === 1).map((row) => row.dispatch),
    ["ctx_2"],
  )
  assert.deepEqual(
    rows.filter((row) => row.number === 2).map((row) => row.dispatch),
    ["ctx_4"],
  )
})

test("자동 단계 번호를 옮긴 뒤 승인 파일 저장이 실패하면 옛 보드와 띄운 기록을 함께 유지한다", async () => {
  save([{ id: "a", status: "doing", details: [line("1. 준비", true), line("2. [auto] 검토"), line("3. 구현", true), line("4. [auto] 검토")] }])
  const approvals = saveApprovedStep()
  mkdirSync(`${approvals}.${process.pid}.tmp`)
  const launches = join(repo, ".orch/state/step-launches.jsonl")
  const oldLaunches = [2, 4].map((number) => JSON.stringify({ item: "a", number, step: `${number}. [auto] 검토`, dispatch: `ctx_${number}`, branch: null }) + "\n").join("")
  writeFileSync(launches, oldLaunches)
  const oldBoard = readFileSync(file, "utf8")
  const oldApprovals = readFileSync(approvals, "utf8")
  const result = await orch(["clear-done", "a"])
  assert.equal(result.code, 1)
  assert.match(result.err, /approvals\.json.*\.tmp/)
  assert.equal(readFileSync(file, "utf8"), oldBoard)
  assert.equal(readFileSync(launches, "utf8"), oldLaunches)
  assert.equal(readFileSync(approvals, "utf8"), oldApprovals)
})

test("돌고 있던 worker 의 완료 보고는 정리 뒤에도 맡은 단계만 끝낸다", async () => {
  save([
    {
      id: "a",
      status: "doing",
      details: [line("1. 준비", true), line("2. 결과 작성"), line("3. 사람이 확인")],
      workers: [{ role: "impl", worktree: "work-a", dispatch: "d1", status: "working", "todo-steps": "1=1,2=2" }],
    },
  ])
  assert.equal((await orch(["clear-done", "a"])).code, 0)
  const result = await inEntry(() => Promise.resolve(sync(["--board", file, "--repo", repo, "--worker-steps", '{"d1":{"steps":[2],"noPr":true}}'])))
  assert.equal(result.code, 0, result.err)
  assert.deepEqual(items()[0].details, [line("1. 결과 작성", true), line("2. 사람이 확인")])
})
