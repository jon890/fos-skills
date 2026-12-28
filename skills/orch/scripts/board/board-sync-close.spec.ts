// 보드 맞추기가 항목을 닫는 갈래마다 무엇이 남으면 닫지 않는지를 표로 본다. 준비 도구는 board-sync-world.ts 에 있다.
// 갈래마다 보는 것이 다르다. 표의 "닫는다" 줄은 그 갈래가 보지 않는 남은 일을 적은 것이라, 바뀌면 보드에 쓰는 결과가 달라진 것이다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { CLOSE_RULES, closeBlock, type CloseBasis } from "./board-sync.ts"
import { git, gitRepo, setStates, step, sync, tmp, worker, type Json } from "../../tests/helpers/board-sync-world.ts"

const NOTE = step("남은 일: PR #9", false)
const DUE_WAIT = "[wait: 2020-01-01 00:00] 확인"
const REPORT = "보고 받기(worker_done)"
const RULE = { task_pattern: "^\\[(P-[0-9]+)\\]" }
const MERGED = { "5": "MERGED", "info:5": { title: "[P-1] 일", headRefName: "feat/a" } }

type Row = {
  // 남은 일. 비었으면 아무것도 남지 않은 기준 줄이다
  left: string
  // 닫는 까닭이 이 갈래가 보지 않아서가 아닐 때 적는다
  why?: string
  closes: boolean
  item?: Json
  // 기준 항목의 단계 뒤에 더하는 줄
  more?: Json[]
  states?: Json
  args?: string[]
  request?: boolean
  // 다른 저장소가 띄운 줄의 PR #7 이 pr 칸에 남아 있다
  foreign?: boolean
}
type Branch = { name: string; item: Json; states?: Json; args?: string[]; config?: Json; deployed?: boolean; rows: Row[] }

const ended = ["--worker-ends", '{"d1":"done"}']
const reported = (noPr: boolean) => ["--worker-steps", JSON.stringify({ d1: { steps: null, noPr } })]
// 닫기를 붙잡는 것은 구현과 후속 worker 다. 리뷰와 검증은 어느 갈래에서도 붙잡지 않는다(board-item-workers 스펙 DECISION15)
const alive = { workers: [worker("impl", "w2", "d2")] }
const checking = { workers: [worker("review", "r", "d2"), worker("verify", "v", "d3")] }
const checkers = { left: "작업 중인 리뷰와 검증 worker", closes: true, item: checking }
const openPr = { item: { pr: "6" }, states: { "6": "OPEN" } }
const request = { left: "PR 마무리가 닫을 연동 요청", closes: false, request: true }
const foreign = { left: "다른 저장소의 PR", closes: false, foreign: true }
const absorbed = { left: "합친 항목의 번호 없는 다음 할 일", closes: false, item: { absorbed: ["b"], next: [step("비용 확인", false)] } }

// 줄이 모두 머지된 기능 항목이다. 단계를 모두 끝낸 갈래에 온다
const lastStage = {
  feature: "docs/features/a",
  "merged-pr": "5",
  "pr-rows": [{ id: "r1", number: 1, name: "PR 1", requirements: [], after: [], prs: [{ repo: "", number: 5, merged: true }], status: "머지됨" }],
}

const prRow = (id: string, number: number, pr?: number): Json => ({
  id,
  number,
  name: `PR ${number}`,
  requirements: "REQ1",
  after: "",
  prs: pr ? [{ repo: "", number: pr }] : [],
  status: pr ? "열림" : "계획 전",
})

const BRANCHES: Branch[] = [
  {
    name: "리뷰 항목의 대상 PR 머지",
    item: { id: "review-pr-5", details: [step("1. 리뷰", false)] },
    states: MERGED,
    rows: [
      { left: "", closes: true },
      { left: "이미 끝난 wait 단계", closes: true, more: [step("2. [wait: 사용자 확인] 답", true)] },
      { left: "이번 틱에 표시를 떼는 시각 wait 단계", closes: false, more: [step(`2. ${DUE_WAIT}`, false)] },
      { left: "남은 일 줄", closes: true, more: [NOTE] },
      { left: "작업 중 리뷰 worker", closes: true, item: { workers: [worker("review", "r", "d1")] } },
      { left: "번호 없는 다음 할 일", closes: true, item: { next: [step("비용 확인", false)] } },
      request,
      absorbed,
    ],
  },
  {
    name: "담당 worker 의 보고 받기 단계",
    item: { details: [step("1. 조사", true), step(`2. ${REPORT}`, false)], workers: [worker("impl", "w", "d1")] },
    args: ended,
    rows: [
      { left: "", closes: true },
      { left: "일반 단계", closes: false, more: [step("3. 확인", false)] },
      { left: "이번 틱에 표시를 떼는 시각 wait 단계", closes: false, more: [step(`3. ${DUE_WAIT}`, false)] },
      { left: "남은 일 줄", closes: true, more: [NOTE] },
      { left: "열린 PR", closes: true, ...openPr },
      request,
      absorbed,
    ],
  },
  {
    name: "PR 없는 일의 단계 번호 보고",
    item: { details: [step("1. 조사", false)], workers: [worker("impl", "w", "d1", { "todo-steps": "1=1" })] },
    args: reported(true),
    rows: [
      { left: "", closes: true },
      { left: "일반 단계", closes: false, more: [step("2. 확인", false)] },
      { left: "이번 틱에 표시를 떼는 시각 wait 단계", closes: false, more: [step(`2. ${DUE_WAIT}`, false)] },
      { left: "남은 일 줄", closes: true, more: [NOTE] },
      { left: "열린 PR", closes: true, ...openPr },
      { left: "PR 이 있는 일의 머지", closes: false, args: ["--worker-steps", '{"d1":{"steps":[1],"noPr":false}}'] },
      request,
      absorbed,
    ],
  },
  {
    name: "마지막 기능 단계의 보고",
    item: { feature: "docs/features/a", details: [step("1. 기능 docs-consolidate", false)], workers: [worker("impl", "w", "d1", { "feature-steps": "1", "feature-report": "pending" })] },
    args: ended,
    rows: [
      { left: "", closes: true },
      { left: "일반 단계", closes: false, more: [step("2. 확인", false)] },
      { left: "남은 일 줄", closes: true, more: [NOTE] },
      { left: "열린 PR", closes: true, ...openPr },
      { left: "합쳤지만 남은 일이 없음", closes: true, item: { absorbed: ["b"] } },
      request,
      absorbed,
    ],
  },
  {
    name: "마지막 기능 PR 의 머지",
    item: { feature: "docs/features/a", pr: "5", details: [step("1. 기능 docs-consolidate", false)], workers: [worker("impl", "w", "d1", { "feature-steps": "1", pr: 5, status: "done" })] },
    states: MERGED,
    rows: [
      { left: "", closes: true },
      { left: "일반 단계", closes: false, more: [step("2. 확인", false)] },
      { left: "남은 일 줄", closes: true, more: [NOTE] },
      { left: "합쳤지만 남은 일이 없음", closes: true, item: { absorbed: ["b"] } },
      absorbed,
    ],
  },
  {
    name: "마지막 PR 줄의 머지",
    item: { feature: "docs/features/a", pr: "5", details: [step("1. 기능 technical-design", true)], "pr-rows": [prRow("r1", 1, 5)] },
    states: MERGED,
    rows: [
      { left: "", closes: true },
      { left: "일반 단계", closes: false, more: [step("2. 확인", false)] },
      { left: "머지되지 않은 다른 PR 줄", closes: false, item: { "pr-rows": [prRow("r1", 1, 5), prRow("r2", 2)] } },
      { left: "남은 일 줄", closes: true, more: [NOTE] },
      { left: "번호 없는 다음 할 일", closes: true, item: { next: [step("비용 확인", false)] } },
      { left: "다른 열린 PR", closes: true, item: { pr: "5, 6" }, states: { "6": "OPEN" } },
      absorbed,
      { left: "합친 항목의 다른 열린 PR", closes: false, item: { absorbed: ["b"], pr: "5, 6" }, states: { "6": "OPEN" } },
      { left: "합친 항목의 남은 일 줄", closes: false, item: { absorbed: ["b"] }, more: [NOTE] },
      { left: "합친 항목의 작업 중 worker", closes: false, item: { absorbed: ["b"], ...alive } },
      { left: "합친 항목의 작업 중인 리뷰와 검증 worker", closes: true, item: { absorbed: ["b"], ...checking } },
      // 이 저장소의 같은 번호 #7 은 닫혔어도 다른 저장소의 #7 은 남은 일이다
      { left: "합친 항목의 다른 저장소 PR", closes: false, item: { absorbed: ["b"] }, states: { "7": "CLOSED" }, foreign: true },
    ],
  },
  {
    name: "이미 반영한 머지의 배포 성공",
    item: { pr: "5", "merged-pr": "5", stages: "merge=1,deploy=2", details: [step("1. 머지", true), step("2. 배포", false)] },
    states: MERGED,
    config: { board: { done_after: "deploy" }, finish: { deploy_workflow: "deploy.yml", deploy_branch: "main" } },
    deployed: true,
    rows: [
      { left: "", closes: true },
      { left: "배포 뒤 일반 단계", closes: false, more: [step("3. 확인", false)] },
      { left: "남은 일 줄", closes: true, more: [NOTE] },
      { left: "작업 중 worker", closes: true, item: alive },
      { left: "다른 열린 PR", closes: false, item: { pr: "5, 6" }, states: { "6": "OPEN" } },
      foreign,
    ],
  },
  {
    name: "이미 반영한 머지",
    item: { pr: "5", "merged-pr": "5", stages: "merge=1", details: [step("1. 머지", true)] },
    states: MERGED,
    rows: [
      { left: "", closes: true },
      { left: "다시 연 일반 단계", closes: false, more: [step("2. 확인", false)] },
      { left: "남은 일 줄", closes: false, more: [NOTE] },
      { left: "작업 중 worker", closes: false, item: alive },
      { left: "작업 중 후속 worker", closes: false, item: { workers: [worker("follow", "w2", "d2")] } },
      checkers,
      { left: "다른 열린 PR", closes: false, item: { pr: "5, 6" }, states: { "6": "OPEN" } },
      foreign,
      { left: "그 저장소가 이미 반영한 다른 저장소의 PR", closes: true, why: "남은 일이 아니어서 닫는다", item: { "merged-pr": "5, 7" }, foreign: true },
      { left: "이번 틱에 되살린 worker", closes: false, item: { workers: [worker("impl", "w2", "d2", { status: "lost" })] }, args: ["--worker-revivals", '{"d2":"working"}'] },
    ],
  },
  {
    name: "사람이 배포 단계를 먼저 끝낸 머지",
    item: { pr: "5", "merged-pr": "5", stages: "merge=1,deploy=2", details: [step("1. 머지", true)] },
    states: MERGED,
    config: { board: { done_after: "deploy" }, finish: { deploy_workflow: "deploy.yml", deploy_branch: "main" } },
    rows: [{ left: "배포 성공 확인", closes: true, more: [step("2. 배포", true)] }],
  },
  {
    name: "이미 반영했지만 배포를 확인하지 못한 머지",
    item: { pr: "5", "merged-pr": "5", stages: "merge=1,deploy=2", details: [step("1. 머지", true), step("2. 배포", false)] },
    states: MERGED,
    config: { finish: { deploy_workflow: "deploy.yml", deploy_branch: "main" } },
    rows: [{ left: "끝나지 않은 배포 단계", closes: false }],
  },
  {
    name: "마지막으로 판정한 PR 의 머지",
    item: { pr: "5", stages: "merge=1", details: [step("1. 머지", false)] },
    states: MERGED,
    config: { finish: RULE },
    rows: [
      { left: "", closes: true },
      { left: "일반 단계", closes: false, more: [step("2. 확인", false)] },
      { left: "남은 일 줄", closes: true, more: [NOTE] },
      { left: "작업 중 worker", closes: true, item: alive },
      { left: "같은 업무의 다른 PR", closes: false, states: { open: [{ number: 9, title: "[P-1] 뒤 PR" }] } },
      { left: "다른 열린 PR", closes: false, item: { pr: "5, 6" }, states: { "6": "OPEN" } },
    ],
  },
  {
    name: "마지막인지 판정하지 못한 PR 의 머지",
    item: { pr: "5", stages: "merge=1", details: [step("1. 머지", false)] },
    states: MERGED,
    rows: [
      { left: "", closes: true },
      { left: "일반 단계", closes: false, more: [step("2. 확인", false)] },
      { left: "남은 일 줄", closes: false, more: [NOTE] },
      { left: "작업 중 worker", closes: false, item: alive },
      { left: "작업 중 후속 worker", closes: false, item: { workers: [worker("follow", "w2", "d2")] } },
      checkers,
      { left: "이미 끝난 일반 단계", closes: true, more: [step("2. 확인", true)] },
      { left: "머지 뒤 배포 단계", closes: false, item: { stages: "merge=1,deploy=2" }, more: [step("2. 배포", false)] },
    ],
  },
  {
    name: "stages 가 없는 항목의 PR 머지",
    item: { pr: "5", details: [step("1. PR #5 머지", false)] },
    states: MERGED,
    config: { finish: RULE },
    rows: [
      { left: "", closes: true },
      { left: "일반 단계", closes: false, more: [step("2. 확인", false)] },
      { left: "이번 틱에 표시를 떼는 시각 wait 단계", closes: false, more: [step(`2. ${DUE_WAIT}`, false)] },
      { left: "남은 일 줄", closes: true, more: [NOTE] },
      { left: "작업 중 worker", closes: true, item: alive },
      { left: "같은 업무의 다른 PR", closes: false, states: { open: [{ number: 9, title: "[P-1] 뒤 PR" }] } },
      { left: "다른 열린 PR", closes: false, item: { pr: "5, 6" }, states: { "6": "OPEN" } },
      { left: "머지 없이 닫힌 다른 PR", closes: true, item: { pr: "5, 6" }, states: { "6": "CLOSED" } },
      { left: "이미 머지된 다른 PR", closes: true, why: "남은 일이 아니어서 닫는다", item: { pr: "5, 6" }, states: { "6": "MERGED" } },
      foreign,
    ],
  },
  {
    name: "단계를 모두 끝낸 doing 항목",
    item: { details: [step("1. 구현", true)] },
    rows: [
      { left: "", closes: true },
      { left: "일반 단계", closes: false, more: [step("2. 확인", false)] },
      { left: "남은 일 줄", closes: false, more: [NOTE] },
      { left: "열린 PR", closes: false, ...openPr },
      { left: "일반 항목의 작업 중 줄(워크트리와 브랜치 칸이 비었다)", closes: true, item: alive },
      checkers,
      { left: "기능 항목의 작업 중인 구현 worker", closes: false, item: { ...lastStage, ...alive } },
      { left: "기능 항목의 작업 중인 리뷰와 검증 worker", closes: true, item: { ...lastStage, ...checking } },
      { left: "번호 없는 다음 할 일", closes: true, item: { next: [step("비용 확인", false)] } },
      request,
      absorbed,
      foreign,
    ],
  },
]

async function closed(branch: Branch, row: Row): Promise<Json> {
  const states: Json = { ...branch.states, ...row.states }
  setStates(states)
  mkdirSync(join(tmp, ".orch/state/requests"), { recursive: true })
  writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify(branch.config ?? {}))
  if (branch.deployed) {
    gitRepo()
    const sha = git(tmp, "rev-parse", "HEAD")
    states["merge:5"] = sha
    states.runs = [{ headSha: sha, status: "completed", conclusion: "success" }]
  }
  const item: Json = { id: "a", title: "항목", status: "doing", ...branch.item, ...row.item }
  item.details = [...(branch.item.details as Json[]), ...(row.more ?? [])]
  if (row.request)
    writeFileSync(
      join(tmp, ".orch/state/requests/R1.json"),
      JSON.stringify({ id: "R1", number: 1, repo: tmp, title: "연동 요청", state: "accepted", from: { repo: tmp, run: "r" }, delivery_id: "approval", board: { to: item.id }, scope_version: 2 }),
    )
  const env: Record<string, string> = { ORCH_OUTPUT: "short" }
  if (row.foreign) {
    env.ORCH_DIR = join(tmp, "orch")
    mkdirSync(join(env.ORCH_DIR, "state"), { recursive: true })
    writeFileSync(join(env.ORCH_DIR, "config.json"), JSON.stringify(branch.config ?? {}))
    writeFileSync(join(env.ORCH_DIR, "state/launch-history.jsonl"), JSON.stringify({ at: "2026-01-01T00:00:00Z", dispatch: "mine", worktree: join(tmp, "wt/x"), spec: join(tmp, "x.md") }))
    item.pr = [item.pr, "7"].filter(Boolean).join(", ")
    item.workers = ["mine", "theirs"].map((id) => worker("impl", id, id, { pr: id === "theirs" ? 7 : null, branch: id, status: "done", endedAt: "2026-01-01T01:00:00Z" }))
  }
  const got = await sync([item], row.args ?? branch.args ?? [], { env })
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.result.stdout.includes(`BOARD ${item.id} done`), row.closes, got.result.stdout)
  return got.board[String(item.id)]
}

for (const branch of BRANCHES) {
  describe(`닫는 갈래: ${branch.name}`, () => {
    for (const row of branch.rows) {
      const name = row.left === "" ? "남은 일이 없으면 닫는다" : `${row.left}: ${row.closes ? (row.why ?? "이 갈래는 보지 않아 닫는다") : "남아 있으면 닫지 않는다"}`
      test(name, async () => {
        const got = await closed(branch, row)
        assert.equal(got.status === "done", row.closes, JSON.stringify(got))
      })
    }
  })
}

test("남은 일이 있는 합친 항목은 단계를 모두 끝냈어도 닫는다고 알리지 않는다", async () => {
  const got = await sync([{ id: "a", title: "항목", status: "doing", absorbed: ["b"], details: [step("1. 구현", true)], next: [step("비용 확인", false)] }])
  assert.equal(got.board.a.status, "doing")
  assert.doesNotMatch(got.result.stdout, /done 으로 바꾼다/)
})

test("요청에 연결돼 닫지 않는 항목은 단계를 모두 끝냈어도 닫는다고 알리지 않는다", async () => {
  mkdirSync(join(tmp, ".orch/state/requests"), { recursive: true })
  writeFileSync(
    join(tmp, ".orch/state/requests/R1.json"),
    JSON.stringify({ id: "R1", number: 1, repo: tmp, title: "연동 요청", state: "accepted", from: { repo: tmp, run: "r" }, delivery_id: "approval", board: { to: "a" }, scope_version: 2 }),
  )
  const item = { id: "a", title: "항목", status: "doing", details: [step("1. 구현", true)] }
  for (const tick of [1, 2, 3]) {
    const got = await sync([item])
    assert.equal(got.board.a.status, "doing", `${tick}번째`)
    assert.doesNotMatch(got.result.stdout, /done 으로 바꾼다/, `${tick}번째`)
  }
})

test("단계를 모두 끝내 닫는 항목은 닫는 이유를 한 번 알린다", async () => {
  const got = await sync([{ id: "a", title: "항목", status: "doing", details: [step("1. 구현", true)] }])
  assert.equal(got.board.a.status, "done")
  assert.equal(got.result.stdout.match(/a 는 단계를 모두 끝냈고 .* done 으로 바꾼다/g)?.length, 1)
})

// 갈래마다 하나만 남아도 닫지 않는 것. 규칙 표에서 이름이 빠지면 여기서 드러난다
const BLOCKS: Record<keyof typeof CLOSE_RULES, string[]> = {
  review: ["wait"],
  report: ["step"],
  workerSteps: ["prWork", "step"],
  feature: ["featureStage"],
  deployed: ["doneAfter"],
  reflected: ["openPr", "foreignPr", "note", "worker", "doneAfter", "reopened"],
  judged: ["doneAfter"],
  unjudged: ["unmet"],
  merged: ["absorbed", "laterPr", "openPr", "foreignPr", "step"],
  allDone: ["openPr", "foreignPr", "absorbed", "worker", "note", "step", "featureStage"],
  item: ["request", "absorbed"],
}

describe("닫는 규칙", () => {
  for (const [by, names] of Object.entries(BLOCKS)) {
    const block = (left: string | null) => closeBlock({ by, left: Object.fromEntries(names.map((name) => [name, name === left])) } as CloseBasis)
    test(`${by}: 남은 것이 없으면 닫고, ${names.join(", ")} 가운데 하나만 남아도 닫지 않는다`, () => {
      assert.equal(block(null), null)
      for (const name of names) assert.equal(block(name), name)
    })
  }
})
