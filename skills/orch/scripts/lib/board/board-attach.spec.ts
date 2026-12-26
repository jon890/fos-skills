import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, afterEach } from "node:test"
import { test } from "../../../tests/helpers/command-test.ts"
import { findBoardItem } from "../../core/board-find.ts"
import { registerBoard } from "./board.ts"
import { boardWriteSeam } from "./board-file.ts"
import type { BoardOp } from "../../../../../modules/work-board/ops.ts"
import { recordHistory } from "../launch/launch-history.ts"
import { fakeCommandRules } from "../../../tests/fixtures/fake-bin.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../github/port.ts"
import type { PrFacts } from "../github/types.ts"

let repo: string, file: string, spec: string, saved: NodeJS.ProcessEnv
// 리뷰 PR 의 head 브랜치. 어느 번호를 물어도 이 브랜치로 답하고, null 이면 조회가 실패한다
let headRef: string | null

class AttachGitHub extends MemoryGitHub {
  protected override pr(): PrFacts | undefined {
    return headRef === null ? undefined : { headRefName: headRef }
  }
}

// 보드 등록을 GitHub 메모리 모델 안에서 부른다
const register = (...args: Parameters<typeof registerBoard>) => withGitHub(new AttachGitHub(), () => registerBoard(...args))
beforeEach(() => {
  saved = { ...process.env }
  repo = realpathSync(mkdtempSync(join(tmpdir(), "board-attach-")))
  mkdirSync(join(repo, ".orch"), { recursive: true })
  mkdirSync(join(repo, ".orch"), { recursive: true })
  process.env.ORCH_DIR = join(repo, ".orch")
  process.env.HOME = repo
  process.env.GIT_CEILING_DIRECTORIES = repo
  file = join(repo, ".orch/board.json")
  spec = join(repo, "spec.md")
  headRef = "feat/a"
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  delete boardWriteSeam.before
  rmSync(repo, { recursive: true, force: true })
})

// 그 종류의 동작이 든 쓰기를 거절된 것으로 돌려준다. 다른 쓰기는 그대로 저장소로 간다
function refusedKind(plan: BoardOp[] | unknown, kind: BoardOp["kind"]) {
  return Array.isArray(plan) && plan.some((op: BoardOp) => op.kind === kind) ? { ok: false as const, refusal: { kind: "invalid" as const, message: "거절" }, warnings: [] } : undefined
}

const row = (role = "impl", worktree = "old") => ({ role, worktree, branch: "feat/a", dispatch: "d0", pr: null, status: "working", at: "2026-01-01", endedAt: null })
const orcaShape = { taskId: "task", agentTerminalHandle: "term", resource: { worktreeId: "repo::old", ownershipState: "agent_owned" } }
const base = (extra = {}) => ({ id: "a", status: "doing", pr: 7, worktree: "old", branch: "feat/a", details: [{ text: "1. 구현", done: false }], workers: [row()], ...extra })

function board(...items: object[]) {
  writeFileSync(file, JSON.stringify({ items }))
}

function items(): any[] {
  return JSON.parse(readFileSync(file, "utf8")).items
}

function launch(text: string, wt = "new", branch = "feat/new", dispatch = "d1") {
  writeFileSync(spec, "# 테스트\n" + text)
  return register(repo, spec, join(repo, wt), wt, branch, dispatch)
}

test("PR 없는 지시서는 보드에 보고 단계만 만든다", () => {
  for (const permission of ["허락: 없음. PR 은 열지 않는다.", "허락: 커밋·PR 없음", "- 커밋·PR 없음"]) {
    board()
    launch(`${permission}\n## 보드 단계\n1. [pr] PR\n2. [merge] 머지`)
    assert.equal(items()[0].stages, undefined)
    assert.deepEqual(items()[0].details, [{ text: "1. 보고 받기(worker_done)", done: false }])
  }
  board()
  launch("허락: PR 생성까지 허락한다.\n## 배경\n> 커밋·PR 없음")
  assert.equal(items()[0].stages, "merge=1")
  assert.deepEqual(items()[0].details, [{ text: "1. PR 머지", done: false }])

  board(base({ status: "done", pr: null, stages: "merge=1", details: [{ text: "1. 머지", done: true }] }))
  launch("보드 항목 id: a\n허락: PR 은 열지 않는다.")
  assert.ok(!items()[0].stages)
  assert.deepEqual(items()[0].details, [
    { text: "1. 머지", done: true },
    { text: "2. 보고 받기(worker_done)", done: false },
  ])
})

test("리뷰는 열린 항목과 완료 항목의 상태·단계·대표를 보존한다", () => {
  for (const status of ["doing", "done"]) {
    const original = base({ status, ...(status === "done" ? { pr: null, "merged-pr": 7 } : {}) })
    board(original)
    assert.deepEqual(launch("리뷰 PR: #7"), { item: "a", role: "review", attached: true })
    assert.equal(items().length, 1)
    assert.deepEqual({ ...items()[0], workers: original.workers }, original)
    assert.equal(items()[0].workers[1].pr, 7)
    assert.equal(items()[0].workers[1].role, "review")
  }
  board(base())
  assert.equal(launch("보드 항목 id: a\n리뷰 PR: #7")?.role, "review")
})

test("PR 필드 우선, 최근 항목 우선, head 브랜치 대체 찾기", () => {
  board(base({ id: "merged", pr: null, "merged-pr": 7 }), base({ id: "older", stepAt: "2026-01-01" }), base({ stepAt: "2026-02-01" }))
  assert.equal(launch("리뷰 PR: #7")?.item, "a")
  board(base({ pr: null }))
  assert.equal(launch("리뷰 PR: #7")?.item, "a")
  headRef = null
  board(base({ pr: null }))
  assert.equal(launch("리뷰 PR: #99")?.attached, false)
  assert.equal(items().length, 2)
  assert.equal(items()[1].workers[0].role, "review")
  assert.equal(items()[1].worktree, "new")
})

test("검증, 업무 후속, 같은 워크트리 재시도와 새 항목 요청", () => {
  board(base())
  assert.equal(launch("worker 역할: 검증", "verify", "feat/a")?.role, "verify")
  board(base({ "task-ref": "P/123" }))
  assert.deepEqual(launch("두레이 업무: P/123 「테스트」"), { item: "a", role: "follow", attached: true })
  assert.equal(items()[0].workers[0].dispatch, "d0")
  assert.equal(items()[0].worktree, "new")
  assert.equal(launch("", "old", "feat/a", "d9")?.attached, false)
  assert.equal(items()[0].workers.length, 2)
  assert.equal(items()[0].workers[0].dispatch, "d9")
  board(base({ "task-ref": "P/123" }))
  assert.equal(launch("보드 항목: 새로\n두레이 업무: P/123 「테스트」")?.attached, false)
  assert.equal(items().length, 2)
  launch("보드 항목: 새로\n두레이 업무: P/123 「테스트」")
  assert.equal(items().length, 2)
})

test("옛 대표를 보존하고 현재 리뷰 이력은 옛 역할 판정에서 뺀다", () => {
  const legacy: any = base()
  delete legacy.workers
  board(legacy)
  writeFileSync(spec, "# 리뷰\n보드 항목 id: a\n리뷰 PR: #7")
  recordHistory(repo, { at: "2026-01-01", dispatch: "d1", worktree: join(repo, "new"), spec } as any)
  register(repo, spec, join(repo, "new"), "new", "review/pr-7", "d1")
  assert.equal(items()[0].workers[0].role, "impl")
  assert.equal(items()[0].workers[0].status, "done")
  board(legacy)
  mkdirSync(join(repo, "old"))
  process.env.ORCA = fakeCommandRules(repo, "orca", [
    { stdout: JSON.stringify({ ok: true, result: { workers: [{ ...orcaShape, dispatchId: "old-dispatch", dispatchStatus: "running", workerState: "working" }] } }) },
  ]).path
  recordHistory(repo, { at: "2026-01-02", dispatch: "old-dispatch", worktree: join(repo, "old"), run: "run-old" } as any)
  launch("보드 항목 id: a")
  assert.equal(items()[0].workers[0].dispatch, "old-dispatch")
  assert.equal(items()[0].workers[0].status, "working")
  board({ ...legacy, id: "review-pr-480", pr: null })
  launch("보드 항목 id: review-pr-480\n리뷰 PR: #480")
  assert.equal(items()[0].workers[0].role, "review")
})

test("끝난 Orca dispatch 나 사라진 워크트리의 옛 대표를 되살리지 않는다", () => {
  const legacy: any = base()
  delete legacy.workers
  const old = join(repo, "old")
  mkdirSync(old)
  recordHistory(repo, { at: "2026-01-02", dispatch: "old-dispatch", worktree: old, run: "run-old" } as any)
  const orca = fakeCommandRules(repo, "orca", [])
  process.env.ORCA = orca.path
  for (const outcome of ["succeeded", "failed", null]) {
    board(legacy)
    orca.setRules([
      {
        stdout: JSON.stringify({
          ok: true,
          result: { workers: [{ ...orcaShape, dispatchId: "old-dispatch", dispatchStatus: outcome ? "completed" : "running", workerState: outcome ? "stopped" : "working", projection: { outcome } }] },
        }),
      },
    ])
    if (!outcome) rmSync(old, { recursive: true })
    launch("보드 항목 id: a")
    assert.equal(items()[0].workers[0].status, "done", String(outcome))
    assert.equal(items()[0].workers[0].dispatch, null)
  }
})

test("Orca 조회 실패와 형식 오류는 옛 대표를 작업 중으로 남겨 다시 확인한다", () => {
  const legacy: any = base()
  delete legacy.workers
  mkdirSync(join(repo, "old"))
  recordHistory(repo, { at: "2026-01-02", dispatch: "old-dispatch", worktree: join(repo, "old"), run: "run-old" } as any)
  const orca = fakeCommandRules(repo, "orca", [])
  process.env.ORCA = orca.path
  for (const rule of [{ code: 1, stderr: "조회 실패" }, { stdout: JSON.stringify({ ok: true, result: {} }) }]) {
    board(legacy)
    orca.setRules([rule])
    launch("보드 항목 id: a")
    assert.equal(items()[0].workers[0].status, "working")
    assert.equal(items()[0].workers[0].dispatch, "old-dispatch")
  }
})

test("worker-add 실패면 기존 대표 칸 쓰기로 돌아간다", () => {
  board(base())
  boardWriteSeam.before = (_file, plan) => refusedKind(plan, "worker-add")
  assert.equal(launch("보드 항목 id: a")?.attached, false)
  assert.equal(items()[0].worktree, "new")
})

test("PR 없는 지시서는 할 일의 번호 줄을 단계로 쓰고 기본 단계를 붙이지 않는다", () => {
  board()
  launch(
    "허락: PR 없음\n## 할 일\n\n1. **dev** 전체 회차를 돌린다. 결과를 표로 남긴다.\n   - 하위 줄은 단계가 아니다\n2. `orch` 결과를 보고한다\n```text\n3. 예시 블록 줄\n```\n## 완료 기준\n1. 다른 절의 번호 줄",
  )
  assert.equal(items()[0].stages, undefined)
  assert.deepEqual(items()[0].details, [
    { text: "1. dev 전체 회차를 돌린다.", done: false },
    { text: "2. orch 결과를 보고한다", done: false },
  ])
  assert.equal(items()[0].workers[0]["todo-steps"], "1=1,2=2")
  // 끝난 항목을 다시 열면 할 일 번호를 뒤로 밀린 단계 번호와 짝지어 담당 줄에 남긴다
  board(base({ status: "done", pr: null, details: [{ text: "1. 옛 일", done: true }] }))
  launch("보드 항목 id: a\n허락: PR 없음\n## 할 일\n1. 결과를 비교한다. A 로\n2. 결과를 비교한다. B 로")
  assert.deepEqual(
    items()[0].details.map((d: { text: string }) => d.text),
    ["1. 옛 일", "2. 결과를 비교한다.", "3. 결과를 비교한다."],
  )
  assert.equal(items()[0].workers.find((one: { worktree: string }) => one.worktree === "new")["todo-steps"], "1=2,2=3")
})

test("이미 있는 항목에 띄우면 제목을 지시서 머리줄로 덮지 않는다", () => {
  for (const status of ["doing", "done", "wait"]) {
    board(base({ title: "사용자가 정한 제목", status, stages: "merge=1", details: [{ text: "1. PR 머지", done: status === "done" }] }))
    launch("보드 항목 id: a\n허락: 커밋·PR 없음\n## 할 일\n1. 원인을 확인한다")
    assert.equal(items()[0].title, "사용자가 정한 제목", status)
  }
})

test("새 항목을 만드는 사이 같은 id 가 생기면 덮지 않고 기존 항목으로 붙인다", () => {
  board()
  // 첫 create-only 직전에 다른 프로세스가 같은 id 의 항목을 만들어 둔다(다른 쓰기와 경쟁한 상황)
  let raced = false
  boardWriteSeam.before = (target, plan) => {
    if (raced || !Array.isArray(plan) || !plan.some((op) => op.kind === "set" && op.createOnly)) return
    raced = true
    writeFileSync(target, JSON.stringify({ items: [{ id: "a", status: "wait", title: "먼저 생긴 제목" }] }))
  }
  launch("보드 항목 id: a")
  assert.equal(items().length, 1)
  assert.equal(items()[0].title, "먼저 생긴 제목")
})

test("기본 「PR 머지」 한 줄 항목에 새 브랜치 후속을 붙이면 머지 단계 한 줄만 더한다", () => {
  board(base({ "task-ref": "P/123", stages: "merge=1", details: [{ text: "1. PR #7 머지", done: false }] }))
  assert.deepEqual(launch("두레이 업무: P/123 「테스트」", "wb", "feat/b"), { item: "a", role: "follow", attached: true })
  const [item] = items()
  assert.deepEqual(texts(item), ["1. PR #7 머지", "2. PR 머지 (wb)"])
  assert.equal(item.stages, "merge=1")
  assert.equal(item.workers[1].stages, "merge=2")
})

const milestone = (extra = {}) =>
  base({
    stages: "pr=1,merge=2",
    details: [
      { text: "1. PR", done: true },
      { text: "2. 머지", done: false },
    ],
    workers: [row()],
    ...extra,
  })

const texts = (item: any) => item.details.map((d: any) => d.text)

test("앞 PR 이 열린 항목에 새 브랜치 후속을 붙이면 PR·머지 두 단계를 더하고 줄에 번호를 적는다", () => {
  board(milestone({ "task-ref": "P/123" }))
  assert.deepEqual(launch("두레이 업무: P/123 「테스트」", "wb", "feat/b"), { item: "a", role: "follow", attached: true })
  const [item] = items()
  assert.deepEqual(texts(item), ["1. PR", "2. 머지", "3. PR (wb)", "4. 머지 (wb)"])
  assert.equal(item.stages, "pr=1,merge=2")
  assert.equal(item.workers[1].role, "follow")
  assert.equal(item.workers[1].stages, "pr=3,merge=4")
  assert.equal(item.worktree, "wb")
  assert.equal(item.pr, 7)
})

test("같은 워크트리나 같은 브랜치로 다시 띄우거나 리뷰를 붙이면 단계를 더하지 않는다", () => {
  board(milestone({ "task-ref": "P/123" }))
  launch("두레이 업무: P/123 「테스트」", "wb", "feat/b")
  launch("두레이 업무: P/123 「테스트」", "wb", "feat/b", "d2")
  assert.equal(items()[0].details.length, 4)
  assert.equal(items()[0].workers.length, 2)
  // 대표 브랜치와 같은 브랜치(줄 없는 옛 항목의 원격 이어받기)
  board(milestone({ "task-ref": "P/123", workers: undefined }))
  launch("두레이 업무: P/123 「테스트」", "wc", "feat/a")
  assert.equal(items()[0].details.length, 2)
  assert.equal(items()[0].workers.find((one: any) => one.worktree === "wc").stages, undefined)
  // 리뷰는 단계를 더하지 않는다
  board(milestone())
  assert.equal(launch("리뷰 PR: #7", "review", "feat/a")?.role, "review")
  assert.equal(items()[0].details.length, 2)
})

test("앞 PR 이 없거나 머지된 항목은 단계를 더하지 않고 다시 열기는 지금처럼 마일스톤 전체를 붙인다", () => {
  board(milestone({ pr: undefined, "task-ref": "P/123" }))
  launch("두레이 업무: P/123 「테스트」", "wb", "feat/b")
  assert.equal(items()[0].details.length, 2)
  assert.equal(items()[0].workers.find((one: any) => one.worktree === "wb").stages, undefined)
  // 앞 PR 이 머지됐지만 단계가 남은 항목
  board(milestone({ pr: undefined, "merged-pr": 7, "task-ref": "P/123" }))
  launch("두레이 업무: P/123 「테스트」", "wb", "feat/b")
  assert.equal(items()[0].details.length, 2)
  // 단계를 모두 끝낸 doing 항목: 마일스톤 전체
  board(
    milestone({
      pr: undefined,
      "merged-pr": 7,
      "task-ref": "P/123",
      details: [
        { text: "1. PR", done: true },
        { text: "2. 머지", done: true },
      ],
    }),
  )
  launch("두레이 업무: P/123 「테스트」", "wb", "feat/b")
  assert.deepEqual(texts(items()[0]), ["1. PR", "2. 머지", "3. PR 머지"])
  assert.equal(items()[0].stages, "merge=3")
  assert.equal(items()[0].workers.find((one: any) => one.worktree === "wb").stages, undefined)
})

test("단계 항목이 아닌 옛 항목은 열린 PR 이 있어도 단계를 더하지 않는다", () => {
  board(base({ "task-ref": "P/123" }))
  launch("두레이 업무: P/123 「테스트」", "wb", "feat/b")
  assert.equal(items()[0].details.length, 1)
})

test("보드 단계 설정의 pr·merge 글을 쓰고 지시서 절이 있으면 그 글을 쓴다", () => {
  writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ board: { steps: ["[pr] 리뷰 요청", "[merge] 반영", "[deploy] 배포"] } }))
  board(
    milestone({
      "task-ref": "P/123",
      stages: "pr=1,merge=2,deploy=3",
      details: [
        { text: "1. 리뷰 요청", done: true },
        { text: "2. 반영", done: false },
        { text: "3. 배포", done: false },
      ],
    }),
  )
  launch("두레이 업무: P/123 「테스트」", "wb", "feat/b")
  assert.deepEqual(texts(items()[0]).slice(3), ["4. 리뷰 요청 (wb)", "5. 반영 (wb)"])
  assert.equal(items()[0].workers[1].stages, "pr=4,merge=5")
  board(milestone({ "task-ref": "P/123" }))
  launch("두레이 업무: P/123 「테스트」\n\n## 보드 단계\n1. [pr] 올림\n2. [merge] 합침", "wb", "feat/b")
  assert.deepEqual(texts(items()[0]).slice(2), ["3. 올림 (wb)", "4. 합침 (wb)"])
})

test("단계를 더하지 못하면 줄은 stages 없이 붙고 항목 단계는 그대로다", () => {
  boardWriteSeam.before = (_file, plan) => refusedKind(plan, "step-add")
  board(milestone({ "task-ref": "P/123" }))
  assert.deepEqual(launch("두레이 업무: P/123 「테스트」", "wb", "feat/b"), { item: "a", role: "follow", attached: true })
  assert.equal(items()[0].details.length, 2)
  assert.equal(items()[0].workers[1].worktree, "wb")
  assert.equal(items()[0].workers[1].stages, undefined)
})

test("기능 폴더를 저장하고 다음 단계 줄을 재사용한다", () => {
  board(base({ details: ["✓ 1. 기능 technical-design", "2. [ask] 기능 implementation 1/1 : 기존 응답 확인"] }))
  const text = "보드 항목 id: a\n기능 단계: implementation 1/3 verify\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)"
  launch(text)
  launch(text, "new", "feat/new", "retry")
  const [item] = items()
  assert.equal(item.feature, "docs/features/a")
  assert.equal(item["feature-repo"], repo)
  assert.equal(item.stages, undefined)
  assert.equal(item.workers[1]["feature-steps"], "2,3")
  assert.deepEqual(item.details, [
    { text: "1. 기능 technical-design", done: true },
    { text: "2. 기능 implementation 1/3 : 기존 응답 확인", done: false },
    { text: "3. 기능 verify", done: false },
  ])
})

test("머지 반영이 더한 [auto] 다음 단계 줄은 worker 가 표시를 떼고 이어받아 같은 단계 줄이 둘이 되지 않는다", () => {
  for (const line of ["2. [auto] 기능 implementation 1/1 (앞 사건: #7 merge)", "2. [auto] 기능 implementation 1/1 (앞 사건: 보고)"]) {
    board(base({ details: ["✓ 1. 기능 technical-design", line] }))
    launch("보드 항목 id: a\n기능 단계: implementation 1/3 verify\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)")
    const [item] = items()
    assert.equal(item.workers[1]["feature-steps"], "2,3", line)
    assert.deepEqual(
      item.details,
      [
        { text: "1. 기능 technical-design", done: true },
        { text: line.replace("[auto] ", "").replace("1/1", "1/3"), done: false },
        { text: "3. 기능 verify", done: false },
      ],
      line,
    )
  }
})

test("후속 worker 는 같은 이름의 미완료 기능 단계를 맡고 완료 단계는 새로 연다", () => {
  const details = [
    { text: "10. 기능 verify", done: true },
    { text: "11. 기능 implementation 4/13: 기존 응답 확인", done: false },
  ]
  board({ id: "a", title: "기능", status: "doing", details })
  const text = "보드 항목 id: a\n기능 단계: implementation 4/13 verify\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)"
  const r = launch(text, "follow", "feat/follow")
  assert.equal(r?.role, "follow")
  const [item] = items()
  assert.deepEqual(item.details, [...details, { text: "12. 기능 verify", done: false }])
  assert.equal(item.workers[0]["feature-steps"], "11,12")
  item.workers[0].pr = 42
  item["merged-pr"] = 42
  board(item)
  launch(text, "follow", "feat/follow", "retry")
  assert.equal(items()[0].workers[0].pr, 42)
  assert.deepEqual(items()[0].details, item.details)
})

test("새 스펙은 폴더 없이 기능 단계로 등록한다", () => {
  board()
  launch("기능 단계: spec\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)")
  const [item] = items()
  assert.equal(item.feature, undefined)
  assert.equal(item.status, "doing")
  assert.deepEqual(item.details, [{ text: "1. 기능 spec", done: false }])
  assert.equal(item.workers[0]["feature-steps"], "1")
})

test("설계 PR 머지 뒤 같은 워크트리에서 구현 PR 이 새 단계를 맡는다", () => {
  const text = "보드 항목 id: a\n기능 단계: implementation 1/1\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)"
  for (const branch of ["feat/impl", "feat/a"]) {
    board(base({ pr: undefined, "merged-pr": 7, details: ["✓ 1. 기능 technical-design", "2. [ask] 기능 implementation 1/1"], workers: [{ ...row(), status: "done", pr: 7, "feature-steps": "1" }] }))
    launch(text, "old", branch)
    const [item] = items()
    assert.equal(item["merged-pr"], 7)
    assert.equal(item.pr, undefined)
    assert.deepEqual(item.details, [
      { text: "1. 기능 technical-design", done: true },
      { text: "2. 기능 implementation 1/1", done: false },
    ])
    assert.equal(item.workers.length, 1)
    assert.equal(item.workers[0].pr, null)
    assert.equal(item.workers[0]["feature-steps"], "2")
    item.pr = 8
    item.workers[0].pr = 8
    board(item)
    launch(text, "old", branch, "retry")
    assert.equal(items()[0].workers[0].pr, 8)
    assert.equal(items()[0].workers[0]["feature-steps"], "2")
    assert.deepEqual(items()[0].details, item.details)
  }
})

test("PR 없는 기능 지시서는 성공 보고로 완료할 담당 단계를 기록한다", () => {
  board()
  launch("허락: PR 은 열지 않는다.\n기능 단계: spec\n## 할 일\n루프를 쓴다(스펙: 새로 쓴다)")
  const [item] = items()
  assert.deepEqual(item.details, [{ text: "1. 기능 spec", done: false }])
  assert.equal(item.workers[0]["feature-steps"], "1")
  assert.equal(item.workers[0]["feature-report"], "pending")
  assert.equal(item.workers[0].pr, null)
})

test("`보드 항목 없음:` 지시서는 항목을 만들지도 붙이지도 않는다", () => {
  board(base())
  assert.equal(launch("보드 항목 없음: 일회성 조사다\n브랜치: `feat/a`", "new", "feat/a"), null)
  assert.deepEqual(items(), [base()])
})

test("id 없는 기능 지시서는 같은 기능 폴더의 항목에 붙고, 다른 기능 항목은 같은 업무여도 고르지 않는다", () => {
  const ask = { text: "1. [ask] 기능 technical-design", done: false }
  board(
    { id: "feature-b", status: "doing", "task-ref": "P/1", feature: "docs/features/b", "feature-repo": repo, details: [ask] },
    { id: "feature-a", status: "doing", feature: "docs/features/a", "feature-repo": repo, details: [ask] },
  )
  const r = launch("두레이 업무: P/1\n기능 단계: technical-design\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)", "design-a", "docs/a-design")
  assert.equal(r?.item, "feature-a")
  const [b, a] = items()
  assert.equal(b.workers, undefined)
  assert.equal(a.workers[0].worktree, "design-a")
  assert.deepEqual(a.details[0], { text: "1. 기능 technical-design", done: false })
})

test("요청 항목에는 첫 작업 지시서에 맞는 단계만 추가하고 재시도할 때 중복하지 않는다", () => {
  const request = { id: "req-repo-1", status: "wait", "request-from": "sender", details: ["요청 기록"] }
  const head = "보드 항목 id: req-repo-1"
  board(request)
  const prSpec = head + "\n## 보드 단계\n1. [pr] PR 열기\n2. [merge] 머지 확인"
  launch(prSpec)
  launch(prSpec)
  const pr = items()[0]
  assert.equal(pr.status, "doing")
  assert.equal(pr.stages, "pr=1,merge=2")
  assert.deepEqual(
    pr.details.map((line: { text: string }) => line.text),
    ["요청 기록", "1. PR 열기", "2. 머지 확인"],
  )

  board(request)
  launch(head + "\n허락: PR 은 열지 않는다.\n## 할 일\n1. 요청 확인")
  const report = items()[0]
  assert.equal(report.status, "doing")
  assert.equal(report.stages, undefined)
  assert.deepEqual(
    report.details.map((line: { text: string }) => line.text),
    ["요청 기록", "1. 요청 확인"],
  )
  assert.equal(report.workers[0]["todo-steps"], "1=1")
})

// PR 줄이 있는 기능 항목에 구현 worker 를 띄우면 단계 줄이 아니라 PR 줄에 붙는다(docs/features/board/board-feature-pr-rows 의 REQ6)
const prRow = (id: string, number: number, name: string, after: string[] = []) => ({ id, number, name, requirements: [], after, status: after.length ? "차례 전" : "계획 전", prs: [] })

const rowsBoard = () =>
  board(
    base({
      pr: undefined,
      feature: "docs/features/a",
      "feature-repo": repo,
      details: [{ text: "1. 기능 technical-design", done: true }],
      "pr-rows": [prRow("r1", 1, "저장"), prRow("r2", 2, "화면", ["r1"])],
    }),
  )

test("지시서가 PR 줄 번호를 정하지 않으면 설계 PR 나눔 번호(implementation N/M 의 N) 줄에 붙고 붙은 줄을 돌려준다", () => {
  rowsBoard()
  const got = launch("보드 항목 id: a\n기능 단계: implementation 1/2 verify\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)")
  assert.deepEqual(got?.prRow, { number: 1, name: "저장" })
  const [item] = items()
  assert.equal(item.workers.at(-1)["pr-row"], "r1")
  assert.equal(item.workers.at(-1)["feature-steps"], undefined)
  // 구현 단계 줄을 만들지 않는다
  assert.equal(item.details.length, 1)
  assert.equal(item["pr-rows"][0].status, "작업 중")
})

test("줄을 고를 근거가 없는 기능 단계 worker 는 PR 줄에 붙이지 않고 worker 줄만 남기며 BOARD-PR-ROW-UNPICKED 로 알린다", () => {
  rowsBoard()
  const written: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => {
    written.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  let got
  try {
    got = launch("보드 항목 id: a\n기능 단계: verify\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)", "new", "feat/a-verify")
  } finally {
    process.stderr.write = original
  }
  assert.equal(got?.prRow, undefined)
  assert.match(written.join(""), /BOARD-PR-ROW-UNPICKED PR 줄을 고를 근거.*orch board pr-row a <번호> --assign new/)
  const [item] = items()
  assert.equal(item.workers.at(-1).worktree, "new")
  assert.equal(item.workers.at(-1)["pr-row"], undefined)
  assert.deepEqual(
    item["pr-rows"].map((one: { status: string }) => one.status),
    ["계획 전", "차례 전"],
  )
})

// 2026-12-18 에 두 구현 worker 를 stages: implementation 으로 함께 띄우자 생략한 차수가 1 로 읽혀 둘 다 1번 줄에 걸렸다
test("차수를 생략한 구현 worker 둘을 동시에 띄우면 둘 다 1번 줄에 붙이지 않고, 줄 번호를 적으면 각자 다른 줄에 붙는다", () => {
  const both = (first: string, second: string) => {
    board(base({ pr: undefined, workers: [], feature: "docs/features/a", "feature-repo": repo, details: [], "pr-rows": [prRow("r1", 1, "Docker 회수"), prRow("r2", 2, "대화 기록 회수")] }))
    const spec = (row: string) => `보드 항목 id: a\n기능 단계: implementation\n${row}## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)`
    const got = [launch(spec(first), "docker", "feat/reclaim-docker", "d1"), launch(spec(second), "loop", "feat/reclaim-loop", "d2")]
    return { got: got.map((one) => one?.prRow?.number), rows: items()[0].workers.map((one: Record<string, unknown>) => [one.worktree, one["pr-row"]]) }
  }
  assert.deepEqual(both("", ""), {
    got: [undefined, undefined],
    rows: [
      ["docker", undefined],
      ["loop", undefined],
    ],
  })
  assert.deepEqual(both("PR 줄: 1\n", "PR 줄: 2\n"), {
    got: [1, 2],
    rows: [
      ["docker", "r1"],
      ["loop", "r2"],
    ],
  })
})

test("PR 줄이 하나뿐인 기능은 구현 차수를 생략해도 그 줄에 붙는다", () => {
  board(base({ pr: undefined, feature: "docs/features/a", "feature-repo": repo, details: [], "pr-rows": [prRow("r1", 1, "저장")] }))
  const got = launch("보드 항목 id: a\n기능 단계: implementation verify\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)")
  assert.deepEqual(got?.prRow, { number: 1, name: "저장" })
})

test("지시서의 PR 줄 번호가 있으면 그 줄에 붙고, 없는 번호면 보드 줄을 쓰지 않고 이유를 알린다", () => {
  rowsBoard()
  const got = launch("보드 항목 id: a\n기능 단계: implementation 2/2\nPR 줄: 2\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)")
  assert.deepEqual(got?.prRow, { number: 2, name: "화면" })
  assert.equal(items()[0].workers.at(-1)["pr-row"], "r2")
  rowsBoard()
  assert.throws(() => launch("보드 항목 id: a\n기능 단계: implementation 2/2\nPR 줄: 9\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)"), /PR 줄 9 가 없다\. 있는 줄: 1 저장, 2 화면/)
  assert.equal(items()[0].workers.length, 1)
})

test("재설계 지시서는 PR 줄이 있는 항목에 새 설계 단계 줄을 만들어 맡는다", () => {
  rowsBoard()
  const got = launch("보드 항목 id: a\n기능 단계: technical-design\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md)")
  assert.equal(got?.prRow, undefined)
  const [item] = items()
  assert.deepEqual(item.details.at(-1), { text: "2. 기능 technical-design", done: false })
  assert.equal(item.workers.at(-1)["feature-steps"], "2")
})

// 인계와 요청이 기본 단계를 넣은 wait 항목
const received = (extra = {}) => ({
  id: "a",
  title: "받은 일",
  status: "wait",
  stages: "merge=1",
  "request-from": "sender",
  details: [
    { text: "보낸 곳: sender", done: false },
    { text: "1. PR 머지", done: false },
  ],
  ...extra,
})

const SPEC_STEPS = "보드 항목 id: a\n## 보드 단계\n1. [pr] PR 열기\n2. [merge] 머지"

test("받은 항목의 손대지 않은 기본 단계는 지시서의 보드 단계로 바꾼다", () => {
  board(received())
  launch(SPEC_STEPS)
  assert.equal(items()[0].stages, "pr=1,merge=2")
  assert.deepEqual(
    items()[0].details.map((line: { text: string }) => line.text),
    ["보낸 곳: sender", "1. PR 열기", "2. 머지"],
  )
  assert.equal(items()[0].status, "doing")
})

test("사람이 고치거나 더한 단계와 이미 끝난 단계는 지시서의 보드 단계로 바꾸지 않는다", () => {
  const edited = [{ text: "1. 배포까지 확인", done: false }]
  const added = [
    { text: "1. PR 머지", done: false },
    { text: "2. 운영 확인", done: false },
  ]
  const finished = [{ text: "1. PR 머지", done: true }]
  for (const details of [edited, added, finished]) {
    board(received({ details: [{ text: "보낸 곳: sender", done: false }, ...details] }))
    launch(SPEC_STEPS)
    assert.equal(items()[0].stages, "merge=1")
    assert.deepEqual(items()[0].details.slice(1), details)
  }
})

test("기능 지시서로 띄우면 손대지 않은 기본 단계를 빼 뒤의 기능 단계가 done 을 막지 않는다", () => {
  board(received())
  launch("보드 항목 id: a\n기능 단계: implementation\n\n## 할 일\n루프를 쓴다 (스펙: docs/features/x/spec.md)")
  assert.equal(items()[0].stages, undefined)
  assert.ok(!items()[0].details.some((line: { text: string }) => line.text === "1. PR 머지"))
})

// 합친 항목(absorbed 칸, orch board tidy). 합치기 전에 쓴 지시서의 id 는 흡수한 항목을 가리킨다
const joined = (extra = {}) =>
  base({
    absorbed: ["old-id"],
    pr: null,
    stages: "merge=2",
    workers: undefined,
    worktree: undefined,
    branch: undefined,
    details: ["1. 문서 확인", "2. PR 머지"].map((text) => ({ text, done: false })),
    ...extra,
  })

const joinedTexts = () => items()[0].details.map((one: { text: string }) => one.text)

test("흡수된 id 를 적은 지시서로 띄우면 새 항목을 만들지 않고 합친 항목에 붙는다", () => {
  board(joined())
  assert.equal(launch("보드 항목 id: old-id")?.item, "a")
  assert.deepEqual(
    items().map((one) => one.id),
    ["a"],
  )
  assert.equal(items()[0].workers[0].worktree, "new")
  assert.deepEqual(joinedTexts(), ["1. 문서 확인", "2. PR 머지"], "아직 PR 이 없으면 항목의 머지 단계를 쓴다")
  assert.equal(launch("보드 항목 id: old-id\n리뷰 PR: 7", "rev", "review/7", "d2")?.item, "a", "리뷰도 같은 항목에 붙는다")
  assert.deepEqual(findBoardItem(items(), { worktree: "", branch: "", ref: null, taskNumber: null, feature: null, explicit: "old-id" }), { item: items()[0] }, "띄우기 전 검사도 같은 항목을 찾는다")
})

test("그 id 의 항목이 따로 있으면 흡수한 항목이 아니라 그 항목에 붙는다", () => {
  board(joined(), base({ id: "old-id", worktree: "x", branch: "x", workers: [] }))
  assert.equal(launch("보드 항목 id: old-id")?.item, "old-id")
})

test("합친 항목은 앞 PR 이 머지돼 열린 PR 이 없어도 후속 worker 의 PR 머지 단계를 줄에 더한다", () => {
  const details = [
    { text: "1. 문서 확인", done: false },
    { text: "2. PR #5 머지", done: true },
  ]
  const { absorbed: _absorbed, ...plain } = joined({ "merged-pr": 5, details })
  board(plain)
  launch("보드 항목 id: a")
  assert.equal(items()[0].details.length, 2, "합치지 않은 항목은 지금처럼 더하지 않는다")
  board(joined({ "merged-pr": 5, details }))
  launch("보드 항목 id: a")
  assert.deepEqual(joinedTexts(), ["1. 문서 확인", "2. PR #5 머지", "3. PR 머지 (new)"])
  assert.equal(items()[0].workers[0].stages, "merge=3")
  assert.equal(items()[0].stages, "merge=2")
  launch("보드 항목 id: a")
  assert.equal(items()[0].details.length, 3, "같은 worker 를 다시 띄우면 더하지 않는다")
})

test("앞 worker 의 PR 이 아직 연결되지 않은 합친 항목에 새 worker 를 띄우면 머지 단계를 따로 더한다", () => {
  board(joined({ workers: [row("impl", "old")] }))
  launch("보드 항목 id: a")
  assert.equal(items()[0].workers.at(-1).stages, "merge=3")
})

test("stages 가 없는 합친 항목에는 후속 PR 의 머지 단계를 줄이 아니라 항목에 적는다", () => {
  board(joined({ stages: undefined, details: [{ text: "1. 문서 확인", done: false }] }))
  launch("보드 항목 id: a")
  assert.deepEqual(joinedTexts(), ["1. 문서 확인", "2. PR 머지 (new)"])
  assert.equal(items()[0].stages, "merge=2")
  assert.equal(items()[0].workers[0].stages, undefined)
  board(joined({ stages: undefined, pr: 7, details: [{ text: "1. PR #7 머지", done: false }] }))
  launch("보드 항목 id: a")
  assert.equal(items()[0].stages, undefined, "stages 없이 열린 PR 이 있으면 그 PR 이 새 단계를 끝내지 않게 더하지 않는다")
})
