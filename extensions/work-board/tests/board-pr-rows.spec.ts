// PR 줄을 다루는 보드 동작을 임시 보드로 본다(docs/features/board/board-feature-pr-rows 의 REQ2 ~ REQ9)
// 상태 규칙은 저장소 interface(tx)로, 출력 글(list, steps, view, 결과 JSON, 거절 글, 사용법 오류)은 runIn 으로 본다
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { linesRev, prRowsRev } from "../../../modules/work-board/item.ts"
import { tempBoard } from "./board-run.ts"
import { runIn } from "./board-main-run.ts"
import { itemOf, kindOf, seed, tx, valueOf, type BoardOp, type TxResult } from "./board-tx.ts"

type Row = {
  id: string
  number: number | null
  was?: number
  name: string
  status: string
  wait?: string
  after: string[]
  prs: { repo: string; number: number; merged?: boolean }[]
  progress?: { text: string; status: string }
  "wait-note"?: string
}
type Advance = Extract<BoardOp, { kind: "feature-advance" }>
type Add = Extract<BoardOp, { kind: "worker-add" }>
type PrRow = Omit<Extract<BoardOp, { kind: "pr-row" }>, "kind" | "id">
type Value = Record<string, any>

const step = (text: string, done = false) => ({ text, done })
const table = (...rows: [number, string, number[]][]) => rows.map(([number, name, predecessors]) => ({ number, name, requirements: [`REQ${number}`], predecessors }))
const THREE = table([1, "저장", []], [2, "화면", [1]], [3, "알림", [1, 2]])
const designItem = () => ({
  id: "a",
  status: "doing",
  feature: "docs/features/a",
  "feature-repo": "/repo",
  pr: 77,
  workers: [{ worktree: "d", role: "impl", pr: 77, "feature-steps": "2", status: "done" }],
  details: [step("1. 기능 spec", true), step("2. 기능 technical-design")],
})
const saved = (file: string, id = "a") => itemOf(file, id)!
const rows = (file: string, id = "a") => (saved(file, id)["pr-rows"] ?? []) as Row[]
const workerOf = (file: string, worktree: string) => (saved(file).workers as Record<string, unknown>[]).find((one) => one.worktree === worktree)!
const value = (result: TxResult) => (valueOf(result) ?? {}) as Value
const ok = (file: string, ...ops: BoardOp[]) => {
  const r = tx(file, ...ops)
  assert.equal(kindOf(r), "ok", JSON.stringify(r))
  return r
}
// 거절은 종류로 보고, 보드 파일이 그대로인지 본다
const refused = (file: string, op: BoardOp, kind = "invalid") => {
  const before = readFileSync(file, "utf8")
  const r = tx(file, op)
  assert.equal(kindOf(r), kind, JSON.stringify(r))
  assert.equal(readFileSync(file, "utf8"), before)
}
// 바뀐 것 없이 끝나 결과 값도 없다(CLI 의 빈 stdout)
const unchanged = (r: TxResult) => {
  assert.equal(r.ok && r.outcomes[0].changed, false)
  assert.equal(valueOf(r), undefined)
}
// 읽기 출력은 CLI 글이다
const read = (file: string, args: string[]) => {
  const r = runIn(file, args)
  assert.equal(r.code, 0, r.stderr)
  return r.stdout
}
const view = (file: string, id = "a") => JSON.parse(read(file, ["view", id]))
const stepNumbers = (file: string) => JSON.parse(read(file, ["steps", "a"])).map((one: { number: number }) => one.number)
const advance = (file: string, extra: Partial<Advance> = {}): Advance => ({
  kind: "feature-advance",
  id: "a",
  pr: "77",
  done: "2",
  status: "doing",
  guard: { rev: linesRev(saved(file)) },
  prRows: THREE,
  design: "c1",
  ...extra,
})
// 설계 PR #77 머지를 반영해 세 줄을 만든다
const applyDesign = (file: string, extra: Partial<Advance> = {}) => ok(file, advance(file, extra))
const impl = (file: string, worktree: string, stage: string | string[], extra: Partial<Omit<Add, "fields">> & { pr?: string } = {}) => {
  const { pr, ...rest } = extra
  return tx(file, {
    kind: "worker-add",
    id: "a",
    role: "impl",
    fields: { worktree, branch: `b-${worktree}`, ...(pr === undefined ? {} : { pr }) },
    dispatch: `d-${worktree}`,
    featureStages: typeof stage === "string" ? [stage] : stage,
    ...rest,
  })
}
const implOk = (file: string, worktree: string, stage: string, extra: Partial<Omit<Add, "fields">> & { pr?: string } = {}) => {
  const r = impl(file, worktree, stage, extra)
  assert.equal(kindOf(r), "ok", JSON.stringify(r))
  return r
}
const link = (file: string, worktree: string, pr: string, repo?: string) => ok(file, { kind: "worker-link", id: "a", worktree, pr, ...(repo === undefined ? {} : { repo }) })
const mergeOp = (pr: string, extra: Partial<Extract<BoardOp, { kind: "pr-row-merge" }>> = {}): BoardOp => ({ kind: "pr-row-merge", id: "a", pr, ...extra })
const prRow = (extra: PrRow): BoardOp => ({ kind: "pr-row", id: "a", ...extra })
const apply = (prRows: unknown, design: string, extra: Partial<Extract<BoardOp, { kind: "pr-rows-apply" }>> = {}): BoardOp => ({ kind: "pr-rows-apply", id: "a", prRows, design, ...extra })
const sync = (facts: unknown): BoardOp => ({ kind: "pr-row-sync", id: "a", facts })
const follow = (worktree: string, branch: string, dispatch: string, extra: Partial<Omit<Add, "fields">> & { pr?: string } = {}): BoardOp => {
  const { pr, ...rest } = extra
  return { kind: "worker-add", id: "a", role: "follow", fields: { worktree, branch, ...(pr === undefined ? {} : { pr }) }, dispatch, ...rest }
}
const withBoard = (body: (file: string) => void) => {
  const b = tempBoard()
  try {
    seed(b.file, designItem())
    body(b.file)
  } finally {
    b.cleanup()
  }
}

test("설계 머지를 반영하면 표의 PR 마다 줄이 표 순서로 생기고 앞 PR 이 남은 줄은 차례 전이다", () =>
  withBoard((file) => {
    const out = value(applyDesign(file))
    assert.deepEqual(
      out["pr-rows"].created.map((row: Row) => [row.number, row.name]),
      [
        [1, "저장"],
        [2, "화면"],
        [3, "알림"],
      ],
    )
    const made = rows(file)
    assert.deepEqual(
      made.map((row) => [row.id, row.status, row.wait ?? null]),
      [
        ["r1", "계획 전", null],
        ["r2", "차례 전", "PR1 머지"],
        ["r3", "차례 전", "PR1, PR2 머지"],
      ],
    )
    assert.deepEqual(made[2].after, ["r1", "r2"])
    const item = saved(file)
    assert.equal(item["pr-rows-design"], "c1")
    assert.equal(item["merged-pr"], 77)
    assert.equal(item.status, "doing")
    // 끝난 단계 둘과 PR 줄 셋. 구현 단계 줄은 따로 만들지 않는다
    assert.deepEqual(view(file).progress, [2, 5])
    assert.equal((item.details as unknown[]).length, 2)
  }))

test("같은 설계 머지를 다시 반영해도 줄을 두 번 만들지 않는다", () =>
  withBoard((file) => {
    applyDesign(file)
    const before = readFileSync(file, "utf8")
    // 지문이 틀려도 이미 반영한 설계면 지문을 보기 전에 바뀐 것 없이 끝난다
    unchanged(ok(file, advance(file, { guard: { rev: "x" } })))
    assert.equal(readFileSync(file, "utf8"), before)
    unchanged(ok(file, apply(THREE, "c1")))
  }))

test("pr-rows-apply --links 는 표의 줄에 PR을 걸고 머지된 줄은 머지로 적으며, 머지를 되돌리지 않는다", () =>
  withBoard((file) => {
    const links = [
      { number: 1, pr: 11, merged: true },
      { number: 2, pr: 12, merged: false },
      { number: 9, pr: 99, merged: true, repo: "/secret" },
    ]
    ok(file, apply(THREE, "c1", { links }))
    const made = rows(file)
    assert.deepEqual(made[0].prs, [{ repo: "", number: 11, merged: true }])
    assert.equal(made[0].status, "머지됨")
    assert.deepEqual(made[1].prs, [{ repo: "", number: 12 }])
    assert.notEqual(made[1].status, "머지됨")
    assert.equal(
      made.some((row) => row.prs.some((pr) => pr.number === 99)),
      false,
      "표에 없는 번호는 건너뛴다",
    )
    const again = ok(file, apply(THREE, "c1", { links: [{ number: 1, pr: 11, merged: false }] }))
    unchanged(again)
    assert.equal(rows(file)[0].prs[0].merged, true, "이미 머지된 PR 은 같은 설계를 다시 적용해도 되돌리지 않는다")
  }))

test("같은 설계를 다시 적용해도 --links 가 있으면 그 줄에 PR을 건다", () =>
  withBoard((file) => {
    ok(file, apply(THREE, "c1"))
    const linked = ok(file, apply(THREE, "c1", { links: [{ number: 2, pr: 12, merged: true }] }))
    assert.equal(value(linked)["pr-rows"].linked, true)
    assert.deepEqual(rows(file)[1].prs, [{ repo: "", number: 12, merged: true }])
    assert.equal(rows(file)[1].status, "머지됨")
  }))

// JSON 해석 실패의 글은 CLI 출력이다
test("틀린 --links 는 보드를 쓰지 않는다", () =>
  withBoard((file) => {
    const before = readFileSync(file, "utf8")
    const r = runIn(file, ["pr-rows-apply", "a", "--pr-rows", JSON.stringify(THREE), "--design", "c1", "--links", "nope"])
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stderr, /--links/)
    assert.equal(readFileSync(file, "utf8"), before)
  }))

test("설계와 구현을 함께 담은 머지가 PR1에 기록되면 다음 워커는 번호를 생략해도 PR2에 붙는다", () =>
  withBoard((file) => {
    const mirrored = value(applyDesign(file, { prRow: "1", repo: "/repo" }))
    assert.deepEqual(mirrored["pr-rows"].created[0].prs, [77])
    assert.deepEqual(
      rows(file).map((row) => row.status),
      ["머지됨", "계획 전", "차례 전"],
    )
    const next = implOk(file, "w2", "기능 implementation 2/3")
    assert.equal(value(next)["pr-row"].number, 2)
  }))

test("설계와 구현을 함께 담은 머지에서 존재하지 않는 줄을 지정하면 단계와 PR 기록을 모두 유지한다", () =>
  withBoard((file) => {
    const before = saved(file)
    refused(file, advance(file, { prRow: "9", repo: "/repo" }))
    assert.deepEqual(saved(file), before)
  }))

test("구현 워커를 띄우면 번호를 주지 않았을 때 설계 PR 나눔 번호(implementation N/M 의 N) 줄에, 줬을 때 그 줄에 붙고 결과에 줄이 보인다", () =>
  withBoard((file) => {
    applyDesign(file)
    const first = implOk(file, "w1", "기능 implementation 1/3")
    assert.deepEqual(value(first)["pr-row"], { id: "r1", number: 1, name: "저장", prs: [] })
    const second = implOk(file, "w2", "기능 implementation 2/3", { prRow: "2" })
    assert.deepEqual(value(second)["pr-row"].id, "r2")
    const item = saved(file)
    assert.equal(workerOf(file, "w1")["pr-row"], "r1")
    assert.equal(workerOf(file, "w1")["feature-steps"], undefined)
    // 구현 단계 줄을 만들지 않는다
    assert.equal((item.details as unknown[]).length, 2)
    assert.deepEqual(
      rows(file).map((row) => row.status),
      ["작업 중", "차례 전", "차례 전"],
    )
  }))

test("없는 PR 줄 번호와 이미 머지된 줄로는 워커를 띄우지 않고 있는 줄을 알린다", () =>
  withBoard((file) => {
    applyDesign(file)
    // 있는 줄을 알리는 글은 CLI 출력이라 runIn 으로 본다
    const none = runIn(file, ["worker-add", "a", "impl", "--worktree", "w1", "--branch", "b-w1", "--dispatch", "d-w1", "--feature-stage", "기능 implementation 1/3", "--pr-row", "9"])
    assert.equal(none.code, 1)
    assert.match(none.stderr, /PR 줄 9 가 없다\. 있는 줄: 1 저장, 2 화면, 3 알림/)
    assert.equal((saved(file).workers as unknown[]).length, 1)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101")
    ok(file, mergeOp("101"))
    const merged = impl(file, "w9", "기능 implementation 1/3", { prRow: "1" })
    assert.equal(kindOf(merged), "invalid")
    const mixed = impl(file, "w8", ["기능 technical-design", "기능 implementation 1/3"])
    assert.equal(kindOf(mixed), "invalid")
    assert.equal(
      (saved(file).workers as Record<string, unknown>[]).some((one) => ["w8", "w9"].includes(String(one.worktree))),
      false,
    )
  }))

test("지시서 번호도 브랜치 이름의 -prN 도 설계 나눔 번호도 없는 기능 단계 worker 는 줄에 붙이지 않고 worker 줄만 남긴 채 이유를 알린다", () =>
  withBoard((file) => {
    applyDesign(file)
    const r = ok(file, { kind: "worker-add", id: "a", role: "impl", fields: { worktree: "wv", branch: "jon890/a-verify" }, dispatch: "d-wv", featureStages: ["기능 verify"] })
    assert.match(value(r)["pr-row-unpicked"], /PR 줄을 고를 근거.*orch board pr-row a <번호> --assign wv/)
    const worker = workerOf(file, "wv")
    assert.deepEqual([worker.status, worker["pr-row"], worker["feature-steps"]], ["working", undefined, undefined])
    // 어느 줄도 작업 중이 되지 않는다. 예전에는 1번 줄에 붙었다
    assert.deepEqual(
      rows(file).map((row) => row.status),
      ["계획 전", "차례 전", "차례 전"],
    )
  }))

test("앞 PR 을 가진 워크트리를 새 브랜치의 근거 없는 기능 단계로 다시 띄우면 앞 PR 을 지워, 뒤에 pr-row --assign 으로 붙여도 그 PR 이 새 줄에 걸리지 않는다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101")
    ok(file, { kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w1", branch: "jon890/a-verify" }, dispatch: "d-w1b", featureStages: ["기능 verify"] })
    const worker = workerOf(file, "w1")
    assert.deepEqual([worker.pr, worker["pr-row"]], [null, undefined])
    // #101 은 1번 줄에 그대로 남고, 2번 줄에 붙여도 걸리지 않는다
    ok(file, prRow({ number: 2, assign: "w1" }))
    assert.deepEqual(
      rows(file).map((row) => row.prs.map((pr) => pr.number)),
      [[101], [], []],
    )
  }))

test("지시서 번호가 없으면 브랜치 이름의 -prN 줄에 붙고, 설계 나눔 번호보다 브랜치 이름이 앞선다", () =>
  withBoard((file) => {
    applyDesign(file)
    const r = ok(file, { kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w3", branch: "jon890/a-pr3" }, dispatch: "d-w3", featureStages: ["기능 implementation 2/3"] })
    assert.equal(value(r)["pr-row"].id, "r3")
  }))

test("잘못 붙어 머지됨이 된 줄에서 PR 을 떼면 줄이 머지 전으로 돌아가고 그 PR 을 맡은 worker 의 배정이 풀리며, 끝났던 항목이 진행 중으로 돌아간다", () =>
  withBoard((file) => {
    applyDesign(file, { prRows: table([1, "저장", []]) })
    implOk(file, "w1", "기능 implementation 1/1")
    link(file, "w1", "1682")
    ok(file, mergeOp("1682"))
    assert.equal(saved(file).status, "done")
    // 머지됨 줄의 다른 고침은 그대로 거절하고 떼기와 옮기기를 알린다. 알리는 글은 CLI 출력이다
    const wait = runIn(file, ["pr-row", "a", "1", "--wait", "확인"])
    assert.equal(wait.code, 1, wait.stdout)
    assert.match(wait.stderr, /머지된 PR 줄은 고치지 않는다.*--detach 나 --move/)
    const out = value(ok(file, prRow({ number: 1, detach: "1682" })))["pr-row"]
    assert.deepEqual([out.detached, out.status], [1682, "doing"])
    assert.deepEqual(
      rows(file).map((row) => [row.status, row.prs.length]),
      [["계획 전", 0]],
    )
    assert.equal(workerOf(file, "w1")["pr-row"], undefined)
    refused(file, prRow({ number: 1, detach: "1682" }))
  }))

test("PR 을 다른 줄로 옮기면 걸린 줄에서 떼어 옮기고, 어느 줄에도 없던 머지된 PR 은 머지로 걸어 그 줄을 머지됨으로 만든다", () =>
  withBoard((file) => {
    applyDesign(file)
    // handoff-screen 사례: 문서 PR #1682 가 1번 줄에 붙고 머지된 구현 PR #1665 는 어느 줄에도 없다
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "1682")
    ok(file, mergeOp("1682"))
    // #1665 는 머지를 항목에 반영했지만 줄을 찾지 못해 merged-pr 에만 남았다
    seed(file, { ...saved(file), "merged-pr": "77, 1682, 1665" })
    // --move 의 # 를 떼는 일과 결과 JSON 은 CLI 가 맡아 runIn 으로 본다
    const moving = runIn(file, ["pr-row", "a", "3", "--move", "#1682"])
    assert.equal(moving.code, 0, moving.stderr)
    const moved = JSON.parse(moving.stdout)["pr-row"]
    assert.deepEqual([moved.moved, moved.from.map((row: Row) => row.id)], [1682, ["r1"]])
    assert.equal(workerOf(file, "w1")["pr-row"], "r3")
    ok(file, prRow({ number: 1, move: "1665" }))
    assert.deepEqual(
      rows(file).map((row) => [row.status, row.prs.map((pr) => [pr.number, pr.merged === true])]),
      [
        ["머지됨", [[1665, true]]],
        ["계획 전", []],
        ["머지됨", [[1682, true]]],
      ],
    )
    refused(file, prRow({ number: 1, move: "1665" }))
  }))

test("PR 줄의 --detach 와 --move 는 PR 번호 하나만 받고 서로나 다른 고침 옵션과 함께 쓰지 않는다", () =>
  withBoard((file) => {
    applyDesign(file)
    for (const args of [
      ["--detach", "12", "--move", "13"],
      ["--detach", "x"],
      ["--move", "13", "--wait", "확인"],
    ]) {
      const r = runIn(file, ["pr-row", "a", "1", ...args])
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.stderr}`)
    }
    assert.equal(runIn(file, ["worker-add", "a", "impl", "--worktree", "w", "--detach", "12"]).code, 2)
  }))

test("워커의 PR 을 연결하면 그 줄에 걸리고, 자동 상태 갱신이 CI 대기, 리뷰 대기, 머지 대기, 사용자 결정 대기를 적는다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101", "/repo")
    assert.deepEqual(rows(file)[0].prs, [{ repo: "/repo", number: 101 }])
    ok(file, sync({ r1: { open: { status: "CI 대기", wait: "#101 Tests 실패" } } }))
    assert.deepEqual([rows(file)[0].status, rows(file)[0].wait], ["CI 대기", "#101 Tests 실패"])
    ok(file, sync({ r1: { open: { status: "리뷰 대기" } } }))
    assert.deepEqual([rows(file)[0].status, rows(file)[0].wait], ["리뷰 대기", undefined])
    ok(file, sync({ r1: { open: { status: "머지 대기" } } }))
    assert.equal(rows(file)[0].status, "머지 대기")
    ok(file, sync({ r1: { decision: true } }))
    assert.deepEqual([rows(file)[0].status, rows(file)[0].wait], ["사용자 결정 대기", "사용자 결정"])
    ok(file, sync({ r1: { decision: false } }))
    assert.equal(rows(file)[0].status, "머지 대기")
    // 조회에 실패한 줄은 사실에서 빠지고 마지막 상태가 남는다. 바뀐 것이 없으면 저장하지 않는다
    const stamp = saved(file).stepAt
    const same = ok(file, sync({}))
    assert.equal(same.ok && same.saved, false)
    assert.equal(rows(file)[0].status, "머지 대기")
    assert.equal(saved(file).stepAt, stamp)
    refused(file, sync({ r1: { open: { status: "아무 상태" } } }))
  }))

test("진행 문구와 기다림은 따로 적고 지우며, 문구를 적은 뒤 자동 상태가 바뀌면 지금 상태가 괄호로 붙는다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101")
    const first = value(ok(file, prRow({ number: 1, progress: "리뷰 지적 반영 중" })))["pr-row"]
    assert.equal(first.text, "PR1 저장 #101 · 리뷰 지적 반영 중")
    ok(file, sync({ r1: { open: { status: "머지 대기" } } }))
    ok(file, prRow({ number: 1, wait: "사용자 확인" }))
    assert.match(read(file, ["list"]), /- PR1 저장 #101 · 리뷰 지적 반영 중 \(머지 대기\) · 기다림: 사용자 확인\n/)
    // 기다림만 지우면 문구는 남고, 문구를 지우면 자동 상태가 보인다
    ok(file, prRow({ number: 1, wait: "" }))
    assert.match(read(file, ["list"]), /- PR1 저장 #101 · 리뷰 지적 반영 중 \(머지 대기\)\n/)
    ok(file, prRow({ number: 1, progress: "" }))
    assert.match(read(file, ["list"]), /- PR1 저장 #101 · 머지 대기\n/)
    refused(file, prRow({ number: 7, progress: "x" }))
  }))

test("줄에 걸린 PR 이 모두 머지되면 머지됨이 되고 덮어쓴 문구가 지워지며 다음 줄의 차례가 온다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101")
    link(file, "w1", "102")
    ok(file, prRow({ number: 1, progress: "둘로 나눠 올림", wait: "리뷰" }))
    // 실제 PR 둘 중 하나만 머지되면 줄은 아직 머지됨이 아니다
    ok(file, mergeOp("101"))
    assert.equal(rows(file)[0].status !== "머지됨", true)
    assert.equal(rows(file)[1].status, "차례 전")
    const done = value(ok(file, mergeOp("102")))["pr-row"]
    assert.deepEqual(
      done.merged.map((row: Row) => row.id),
      ["r1"],
    )
    const [one, two] = rows(file)
    assert.deepEqual([one.status, one.progress, one["wait-note"], one.wait], ["머지됨", undefined, undefined, undefined])
    assert.deepEqual([two.status, two.wait], ["계획 전", undefined])
    assert.equal(saved(file)["merged-pr"], "77, 101, 102")
    // 같은 머지를 다시 반영하면 쓰지 않는다
    unchanged(ok(file, mergeOp("102")))
    refused(file, mergeOp("999"))
  }))

test("모든 PR 줄이 머지되고 다른 미완료 단계가 없으면 항목이 done 이 되고 머지된 줄은 한 줄로 묶인다", () =>
  withBoard((file) => {
    applyDesign(file)
    for (const [worktree, row, pr] of [
      ["w1", "1", "101"],
      ["w2", "2", "102"],
      ["w3", "3", "103"],
    ]) {
      implOk(file, worktree, `기능 implementation ${row}/3`, { prRow: row })
      link(file, worktree, pr)
    }
    ok(file, mergeOp("101"))
    assert.match(read(file, ["list"]), /- PR1 저장 #101 · 머지됨\n/)
    ok(file, mergeOp("102"))
    assert.equal(saved(file).status, "doing")
    assert.match(read(file, ["list"]), /- 머지됨: PR1 #101, PR2 #102\n\s+- PR3 알림 #103/)
    assert.deepEqual(view(file).progress, [4, 5])
    const last = value(ok(file, mergeOp("103")))["pr-row"]
    assert.equal(last.status, "done")
    const item = saved(file)
    assert.equal(item.status, "done")
    assert.equal(item["feature-final-pr"], 103)
    assert.equal(item.worktree, undefined)
  }))

test("다른 미완료 단계가 남아 있으면 마지막 PR 줄이 머지돼도 항목을 끝내지 않는다", () =>
  withBoard((file) => {
    applyDesign(file)
    ok(file, { kind: "step-add", id: "a", text: "배포 뒤 확인" })
    ok(file, apply(table([1, "저장", []]), "c2"))
    implOk(file, "w1", "기능 implementation 1/1")
    link(file, "w1", "101")
    ok(file, mergeOp("101"))
    assert.equal(saved(file).status, "doing")
  }))

test("PR 줄이 모두 머지된 뒤 기능 docs-consolidate worker 를 띄우면 PR 줄 대신 남은 단계 줄을 이어받고, 구현 단계는 거절한다", () =>
  withBoard((file) => {
    applyDesign(file)
    ok(file, apply(table([1, "저장", []]), "c2"))
    ok(file, { kind: "step-add", id: "a", text: "기능 docs-consolidate" })
    implOk(file, "w1", "기능 implementation 1/1")
    link(file, "w1", "101")
    ok(file, mergeOp("101"))
    // 마지막 PR 머지 뒤 남은 기능 docs-consolidate 줄로 기능 전체 문서 정리 worker 를 붙인다
    implOk(file, "w2", "기능 docs-consolidate")
    const item = saved(file) as unknown as { status: string; details: { text: string; done: boolean }[]; workers: Record<string, unknown>[] }
    const worker = item.workers.find((row) => row.worktree === "w2")!
    assert.equal(worker["pr-row"], undefined)
    const line = item.details.find((one) => one.text.endsWith("기능 docs-consolidate"))!
    assert.equal(worker["feature-steps"], line.text.split(".")[0])
    assert.equal(item.details.filter((one) => one.text.endsWith("기능 docs-consolidate")).length, 1)
    assert.equal(item.status, "doing")
    // 구현 단계는 PR 줄이 모두 머지됐으면 그대로 거절한다
    refused(file, { kind: "worker-add", id: "a", role: "impl", fields: { worktree: "w3", branch: "b-w3" }, dispatch: "d-w3", featureStages: ["기능 implementation 1/1"] })
  }))

test("PR 나눔 표가 바뀌면 이름이 같은 줄은 워커와 PR 을 가진 채 새 번호로 옮기고, 열린 PR 이 걸린 빠진 줄은 끝에 남는다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101")
    ok(file, mergeOp("101"))
    implOk(file, "w2", "기능 implementation 2/3", { prRow: "2" })
    link(file, "w2", "102")
    implOk(file, "w3", "기능 implementation 3/3", { prRow: "3" })
    // 새 표: 저장이 빠지고(머지됨), 화면이 빠지고(열린 PR), 알림이 빠지고(PR 없음), 검색이 맨 앞에 끼어든다
    const next = table([1, "검색", []], [2, "보관", [1]])
    refused(file, apply(next, "c2", { guard: { design: "c0" } }), "stale")
    const out = value(ok(file, apply(next, "c2", { guard: { design: "c1" } })))["pr-rows"]
    assert.deepEqual(
      out.created.map((row: Row) => row.name),
      ["검색", "보관"],
    )
    assert.deepEqual(
      out.kept.map((row: Row) => [row.name, row.prs]),
      [["화면", [102]]],
    )
    assert.deepEqual(
      out.removed.map((row: Row) => row.name),
      ["알림"],
    )
    assert.deepEqual(out.unassigned, ["w3"])
    const now = rows(file)
    assert.deepEqual(
      now.map((row) => [row.id, row.number, row.was ?? null, row.name]),
      [
        ["r4", 1, null, "검색"],
        ["r5", 2, null, "보관"],
        ["r1", null, 1, "저장"],
        ["r2", null, 2, "화면"],
      ],
    )
    assert.equal(workerOf(file, "w2")["pr-row"], "r2")
    assert.equal(workerOf(file, "w3")["pr-row"], undefined)
    // 표에서 빠진 줄은 고정 식별자로 고친다
    assert.match(value(ok(file, prRow({ rowId: "r2", progress: "닫을지 확인" })))["pr-row"].text, /화면 #102 · 닫을지 확인/)
  }))

test("단계 없는 후속 worker 를 줄 번호로 배정하면서 준 PR 은 그 줄에 걸린다", () =>
  withBoard((file) => {
    applyDesign(file)
    ok(file, follow("f1", "bf", "df", { pr: "101", prRow: "1" }))
    assert.equal(workerOf(file, "f1")["pr-row"], "r1")
    assert.deepEqual(
      rows(file)
        .find((row) => row.id === "r1")!
        .prs.map((pr) => pr.number),
      [101],
    )
  }))

test("PR 줄에 배정했던 워크트리를 새 브랜치로 다른 줄에 다시 쓰면 앞 작업의 PR 을 새 줄에 걸지 않는다", () =>
  withBoard((file) => {
    applyDesign(file)
    ok(file, follow("f1", "bf", "df", { pr: "101", prRow: "1" }))
    ok(file, follow("f1", "bf-new", "df2", { prRow: "2" }))
    const worker = workerOf(file, "f1")
    assert.deepEqual([worker["pr-row"], worker.pr ?? null], ["r2", null])
    assert.deepEqual(
      rows(file).map((row) => row.prs.map((pr) => pr.number)),
      [[101], [], []],
    )
  }))

test("기능 단계를 맡았던 워크트리를 단계 없이 PR 줄에 다시 배정하면 앞 기능 단계 연결이 지워진다", () =>
  withBoard((file) => {
    implOk(file, "d1", "기능 technical-design")
    assert.equal(typeof workerOf(file, "d1")["feature-steps"], "string")
    applyDesign(file)
    ok(file, follow("d1", "impl", "d2", { prRow: "1", pr: "101" }))
    const worker = workerOf(file, "d1")
    assert.deepEqual([worker["pr-row"], worker["feature-steps"], worker["feature-report"]], ["r1", undefined, undefined])
    assert.deepEqual(
      rows(file)
        .find((row) => row.id === "r1")!
        .prs.map((pr) => pr.number),
      [101],
    )
  }))

test("PR 없는 보고를 맡았던 worker 를 pr-row --assign 으로 줄에 배정하면 기능 단계 연결과 보고 표시가 지워진다", () =>
  withBoard((file) => {
    applyDesign(file)
    const item = saved(file)
    seed(file, { ...item, workers: [...(item.workers as unknown[]), { worktree: "w", role: "impl", status: "working", dispatch: "dw", "feature-steps": "2", "feature-report": "pending" }] })
    ok(file, prRow({ number: 1, assign: "w" }))
    const worker = workerOf(file, "w")
    assert.deepEqual([worker["pr-row"], worker["feature-steps"], worker["feature-report"]], ["r1", undefined, undefined])
  }))

test("머지를 반영한 PR 이 남은 worker 를 pr-row --assign 으로 다른 줄에 옮기면 그 PR 을 새 줄에 걸지 않고 worker 의 PR 칸을 비운다", () =>
  withBoard((file) => {
    applyDesign(file)
    const item = saved(file)
    seed(file, { ...item, "merged-pr": "77, 101", workers: [...(item.workers as unknown[]), { worktree: "w", role: "impl", status: "working", dispatch: "dw", pr: 101, "pr-row": "r1" }] })
    ok(file, prRow({ number: 2, assign: "w" }))
    const worker = workerOf(file, "w")
    assert.deepEqual([worker["pr-row"], worker.pr ?? null], ["r2", null])
    assert.deepEqual(rows(file).find((row) => row.id === "r2")!.prs, [])
  }))

test("표에서 빠진 줄은 --drop 으로 치우고 배정된 worker 의 배정을 풀며, 표에 있는 줄과 머지된 PR 이 걸린 줄은 거절한다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w2", "기능 implementation 2/3", { prRow: "2" })
    link(file, "w2", "102")
    ok(file, apply(table([1, "저장", []]), "c2", { guard: { design: "c1" } }))
    refused(file, prRow({ rowId: "r1", drop: true }))
    const dropped = value(ok(file, prRow({ rowId: "r2", drop: true })))["pr-row"]
    assert.equal(dropped.dropped, true)
    assert.deepEqual(
      rows(file).map((row) => row.id),
      ["r1"],
    )
    const worker = workerOf(file, "w2")
    assert.deepEqual([worker["pr-row"], worker["pr-row-lost"]], [undefined, true])
    // 줄 번호와 --drop 을 함께 주는 것은 사용법 오류다
    assert.equal(runIn(file, ["pr-row", "a", "1", "--drop"]).code, 2)
  }))

test("이름이 같은 줄은 순서가 바뀌어도 식별자, PR, 문구를 그대로 가진다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w2", "기능 implementation 2/3", { prRow: "2" })
    link(file, "w2", "102")
    ok(file, apply(table([1, "화면", []], [2, "저장", [1]], [3, "알림", [2]]), "c2"))
    const now = rows(file)
    assert.deepEqual(
      now.map((row) => [row.id, row.number, row.name]),
      [
        ["r2", 1, "화면"],
        ["r1", 2, "저장"],
        ["r3", 3, "알림"],
      ],
    )
    assert.deepEqual(
      now[0].prs.map((pr) => pr.number),
      [102],
    )
    assert.deepEqual(now[1].after, ["r2"])
    assert.equal(now[1].status, "차례 전")
  }))

test("일반 줄에 PR 줄의 진행을 적으면 PR 줄 명령을 알리고 그대로 저장하며, 진행이 아닌 메모에는 알리지 않는다", () =>
  withBoard((file) => {
    applyDesign(file)
    // 알리는 글이 가리키는 명령(줄 번호)은 CLI 출력이라 runIn 으로 본다
    const warned = runIn(file, ["detail-add", "a", "PR1 #1060 머지"])
    assert.equal(warned.code, 0, warned.stderr)
    assert.match(warned.stderr, /orch board pr-row a 1 --progress/)
    const stepWarned = ok(file, { kind: "step-add", id: "a", text: "저장 PR 리뷰 통과" })
    assert.deepEqual(
      stepWarned.warnings.map((one) => one.kind),
      ["hand-line"],
    )
    // 사건 꼬리표 안내와 겹쳐 서로 다른 명령을 권하지 않는다
    assert.equal(
      stepWarned.warnings.some((one) => one.kind === "missing-event"),
      false,
    )
    const quiet = ok(file, { kind: "detail-add", id: "a", text: "PR2 뒤 배포 확인" })
    assert.deepEqual(quiet.warnings, [])
    const item = saved(file)
    const texts = [...(item.details as { text: string }[]), ...((item.next ?? []) as { text: string }[])].map((line) => line.text)
    assert.equal(
      texts.some((text) => text.includes("PR1 #1060 머지")),
      true,
    )
    assert.equal(
      texts.some((text) => text.includes("저장 PR 리뷰 통과")),
      true,
    )
    assert.equal(
      texts.some((text) => text.includes("PR2 뒤 배포 확인")),
      true,
    )
  }))

test("PR 줄이 있는 항목은 구현 이후 자동 단계 줄을 단계 목록과 진행률에서 빼고 끝난 단계 지우기를 건너뛴다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { ...designItem(), details: [step("1. 기능 spec", true), step("2. 기능 technical-design"), step("3. [ask] 기능 implementation 1/1")] })
    ok(b.file, advance(b.file, { prRows: table([1, "저장", []], [2, "화면", [1]]) }))
    assert.deepEqual(stepNumbers(b.file), [1, 2])
    assert.deepEqual(view(b.file).progress, [2, 4])
    const cleared = ok(b.file, { kind: "clear-done", id: "a" })
    assert.equal(cleared.ok && cleared.outcomes[0].changed, false)
    assert.match(String(value(cleared).skipped[0].reason), /PR 줄이 있는 항목은 끝난 단계를 지우지 않는다/)
    assert.equal((saved(b.file).details as unknown[]).length, 3)
  } finally {
    b.cleanup()
  }
})

test("decide 항목에 PR 줄을 만들 때 그 줄이 숨기는 [ask] 단계는 답하지 않은 결정으로 세지 않고, 보이는 [ask] 단계가 있으면 decide 로 둔다", () => {
  const cases: [string, "doing" | "decide"][] = [
    ["3. [ask] 기능 implementation 1/1", "doing"],
    ["3. [ask] 저장 방식 결정", "decide"],
  ]
  for (const [line, status] of cases) {
    const b = tempBoard()
    try {
      seed(b.file, { ...designItem(), status: "decide", progress: "A안과 B안", details: [step("1. 기능 spec", true), step("2. 기능 technical-design"), step(line)] })
      ok(b.file, advance(b.file))
      assert.deepEqual([saved(b.file).status, saved(b.file).progress, rows(b.file).length], [status, status === "decide" ? "A안과 B안" : undefined, 3])
    } finally {
      b.cleanup()
    }
  }
})

test("마지막 PR 줄이 머지돼도 끝나지 않은 기능 verify, docs-consolidate 줄이 있으면 항목은 진행 중이고 그 줄이 단계와 진행률에 다시 보이며, 끝내면 다시 숨는다", () => {
  const b = tempBoard()
  try {
    seed(b.file, {
      ...designItem(),
      details: [step("1. 기능 spec", true), step("2. 기능 technical-design"), step("3. [ask] 기능 implementation 1/1"), step("4. 기능 verify"), step("5. 기능 docs-consolidate")],
    })
    ok(b.file, advance(b.file, { prRows: table([1, "저장", []]) }))
    // PR 줄이 남아 있는 동안에는 구현 이후 단계를 모두 숨긴다
    assert.deepEqual(stepNumbers(b.file), [1, 2])
    implOk(b.file, "w1", "기능 implementation 1/1")
    link(b.file, "w1", "101")
    const merged = value(ok(b.file, mergeOp("101")))["pr-row"]
    assert.equal(merged.status, "doing")
    // 끝나지 않은 기능 verify, docs-consolidate 만 다시 보이고 구현 단계 줄은 계속 숨는다
    assert.deepEqual(stepNumbers(b.file), [1, 2, 4, 5])
    assert.deepEqual(view(b.file).progress, [3, 5])
    ok(b.file, { kind: "step", id: "a", number: 4 })
    assert.equal(saved(b.file).status, "doing")
    ok(b.file, { kind: "step", id: "a", number: 5 })
    // 끝낸 줄은 다시 숨겨 진행률이 PR 줄과 앞 단계로 돌아온다
    assert.deepEqual(stepNumbers(b.file), [1, 2])
    // 단계가 모두 끝났다. 항목을 done 으로 닫는 일은 보드 맞추기가 steps 를 읽고 한다
    assert.deepEqual(view(b.file).progress, [3, 3])
  } finally {
    b.cleanup()
  }
})

test("설계 머지의 자동 반영을 되돌리면 PR 줄이 사라지고, 줄 머지를 되돌리면 그 줄이 머지 전으로 돌아간다", () =>
  withBoard((file) => {
    applyDesign(file, { auto: { kind: "merge", pr: "77", extend: false } })
    ok(file, { kind: "undo", id: "a" })
    const undone = saved(file)
    assert.equal(undone["pr-rows"], undefined)
    assert.equal(undone["pr-rows-design"], undefined)
    assert.equal((undone.details as { done: boolean }[])[1].done, false)
  }))

test("설계 머지 반영 뒤 PR 줄에 배정된 worker 가 있으면 되돌릴 때 그 배정을 풀고 배정 풀림 표시를 남긴다", () =>
  withBoard((file) => {
    applyDesign(file, { auto: { kind: "merge", pr: "77", extend: false } })
    implOk(file, "w1", "기능 implementation 1/3")
    assert.equal(typeof workerOf(file, "w1")["pr-row"], "string")
    ok(file, { kind: "undo", id: "a" })
    assert.equal(saved(file)["pr-rows"], undefined)
    const after = workerOf(file, "w1")
    assert.equal(after["pr-row"], undefined)
    assert.equal(after["pr-row-lost"], true)
  }))

test("줄 머지의 자동 반영을 되돌리면 문구와 PR 이 머지 전으로 돌아가고, 반영 뒤 줄을 고쳤으면 거절한다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101")
    ok(file, prRow({ number: 1, progress: "리뷰 반영 중" }))
    ok(file, mergeOp("101", { auto: { kind: "merge", pr: "101", extend: false } }))
    // 자동 상태만 바뀐 것은 되돌리기를 막지 않는다
    ok(file, sync({ r2: { open: null } }))
    ok(file, { kind: "undo", id: "a" })
    const [one, two] = rows(file)
    assert.deepEqual(one.prs, [{ repo: "", number: 101 }])
    assert.equal(one.progress?.text, "리뷰 반영 중")
    assert.equal(one.status, "작업 중")
    assert.equal(two.status, "차례 전")
    assert.deepEqual(saved(file)["auto-undone"], ["101"])
    // 되돌린 PR 은 다시 반영하지 않는다
    unchanged(ok(file, mergeOp("101")))
    assert.equal(rows(file)[0].status, "작업 중")
  }))

test("반영이 바꾼 PR 줄을 그 뒤에 고쳤으면 되돌리기를 거절한다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101")
    link(file, "w1", "102")
    ok(file, mergeOp("101", { auto: { kind: "merge", pr: "101", extend: false } }))
    // 반영이 바꾼 줄(r1)에 문구를 적었다
    ok(file, prRow({ number: 1, progress: "둘째 PR 리뷰 중" }))
    refused(file, { kind: "undo", id: "a" })
    assert.equal(rows(file)[0].prs[0].merged, true)
  }))

test("읽은 뒤 PR 줄이 바뀌었으면 지문이 달라 머지 반영을 저장하지 않는다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101")
    const rev = prRowsRev(saved(file))
    // view 가 내는 pr-rev 가 저장소의 PR 줄 지문과 같다
    assert.equal(view(file)["pr-rev"], rev)
    ok(file, sync({ r1: { open: { status: "CI 대기" } } }))
    // 자동 상태 갱신은 지문을 바꾸지 않는다
    assert.equal(prRowsRev(saved(file)), rev)
    ok(file, prRow({ number: 1, wait: "확인" }))
    refused(file, mergeOp("101", { guard: { prRev: rev } }), "stale")
    ok(file, mergeOp("101", { guard: { prRev: prRowsRev(saved(file)) } }))
  }))

test("리뷰 워커는 대상 PR 이 한 줄에 걸려 있으면 그 줄에 붙고, 워커 줄을 직접 배정할 수도 있다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    link(file, "w1", "101")
    const review = value(ok(file, { kind: "worker-add", id: "a", role: "review", fields: { worktree: "rv", pr: "#101" } }))["pr-row"]
    assert.equal(review.id, "r1")
    ok(file, follow("f1", "bf", "df"))
    link(file, "f1", "150")
    ok(file, prRow({ number: 2, assign: "f1" }))
    assert.deepEqual(
      rows(file)[1].prs.map((pr) => pr.number),
      [150],
    )
    assert.equal(workerOf(file, "f1")["pr-row"], "r2")
    refused(file, prRow({ number: 2, assign: "없는워커" }))
  }))

test("PR 줄 명령의 잘못된 인자는 사용법 오류다", () =>
  withBoard((file) => {
    const three = JSON.stringify(THREE)
    for (const args of [
      ["pr-row", "a", "1"],
      ["pr-row", "a", "--progress", "x"],
      ["pr-row-merge", "a"],
      ["pr-rows-apply", "a", "--pr-rows", three],
      ["pr-row-sync", "a"],
      ["set", "a", "doing", "--pr-row", "1"],
      ["feature-advance", "a", "--pr", "77", "--done", "2", "--status", "doing", "--if-rev", "x", "--pr-rows", three, "--design", "c1", "--add", "[ask] 기능 implementation 1/1"],
    ]) {
      const result = runIn(file, args)
      assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`)
    }
    // 꼴 검사의 글은 CLI 출력이다
    const empty = runIn(file, ["feature-advance", "a", "--pr", "77", "--done", "2", "--status", "doing", "--if-rev", linesRev(saved(file)), "--pr-rows", "[]", "--design", "c1"])
    assert.equal(empty.code, 1, empty.stdout)
    assert.match(empty.stderr, /비지 않은 목록/)
    refused(file, prRow({ number: 1, progress: "x" }))
  }))

test("worker 를 띄울 때 준 PR 이 이미 다른 줄에 걸려 있으면 그 줄에 배정하고, 줄 번호와 어긋나면 거절한다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w2", "기능 implementation 2/3", { prRow: "2" })
    link(file, "w2", "102")
    const followed = ok(file, follow("w9", "b-w9", "d-w9", { featureStages: ["기능 implementation 2/3"], pr: "102" }))
    assert.equal(value(followed)["pr-row"].id, "r2")
    refused(file, follow("w8", "b-w8", "d-w8", { featureStages: ["기능 implementation 1/3"], pr: "102", prRow: "1" }))
  }))

test("줄에 배정하면서 준 worker 의 PR 은 같은 저장에서 그 줄에 걸린다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3", { pr: "101", repo: "/repo" })
    assert.deepEqual(rows(file)[0].prs, [{ repo: "/repo", number: 101 }])
    assert.equal(value(ok(file, mergeOp("101", { repo: "/repo" })))["pr-row"].merged[0].id, "r1")
  }))

test("PR 줄에 배정됐던 워크트리로 재설계 worker 를 띄우면 옛 줄 배정이 풀려 재설계 PR 이 구현 줄에 걸리지 않는다", () =>
  withBoard((file) => {
    applyDesign(file)
    implOk(file, "w1", "기능 implementation 1/3")
    implOk(file, "w1", "기능 technical-design")
    assert.equal(workerOf(file, "w1")["pr-row"], undefined)
    link(file, "w1", "201", "/repo")
    assert.deepEqual(rows(file)[0].prs, [])
  }))
