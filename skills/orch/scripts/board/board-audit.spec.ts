// orch board audit 이 유형마다 무엇을 고치고 무엇을 후보로만 내는지 본다. 준비 도구는 board-sync-world.ts 에 있다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import type { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { git, gitRepo, run, states, step, tmp, type Json } from "../../tests/helpers/board-sync-world.ts"
import { boardWriteSeam } from "../lib/board/board-file.ts"
import { notifyAuto } from "../lib/board/board-auto-notice.ts"
import { github } from "../lib/github/port.ts"
import { auditText, main, type AuditReport } from "./board-audit.ts"
import { main as editMain } from "./board-edit.ts"
import { main as syncMain } from "./board-sync.ts"

const NOW = new Date("2026-12-26T12:00:00+09:00")
let file: string
beforeEach(() => {
  gitRepo()
  states.repoUrl = "https://github.com/octo-owner/shop"
  file = join(tmp, ".orch/board.json")
  mkdirSync(join(tmp, ".orch"), { recursive: true })
})

const save = (...items: Json[]) => {
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  writeFileSync(file, JSON.stringify({ items }))
}
const config = (value: Json) => writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify(value))
const items = (): Json[] => JSON.parse(readFileSync(file, "utf8")).items
const byId = (id: string) => items().find((item) => item.id === id)!
const linesOf = (id: string) => (byId(id).details as { text: string; done: boolean }[]).map(({ text, done }) => `${done ? "✓ " : ""}${text}`)
const item = (id: string, status: string, lines: (string | Json)[], rest: Json = {}): Json => ({
  id,
  title: `일 ${id}`,
  status,
  createdAt: "2026-12-26T09:00:00+09:00",
  stepAt: "2026-12-26T09:00:00+09:00",
  details: lines.map((line) => (typeof line === "string" ? step(line, false) : line)),
  ...rest,
})

async function call(args: string[], command = (argv: string[]) => main(argv, () => NOW)) {
  let calls: string[] = []
  const wrapped = (argv: string[]): number => {
    try {
      return command(argv)
    } finally {
      calls = (github() as unknown as MemoryGitHub).calls.map(({ method }) => method)
    }
  }
  const result = await run(args, { command: wrapped, env: { ORCH_MACHINE_CONFIG: join(tmp, "machine.json") } })
  return { ...result, calls }
}
const where = () => ["--repo", tmp, "--board", file]
const text = async (...args: string[]) => {
  const got = await call([...args, ...where()])
  assert.equal(got.code, 0, got.stdout + got.stderr)
  return got.stdout
}
const audit = async (...args: string[]): Promise<AuditReport> => JSON.parse(await text("--json", ...args))
const fixes = (report: AuditReport) => report.fixes.map(({ id, kind, step }) => [id, kind, step])
const candidates = (report: AuditReport, kind: string) => report.candidates.filter((one) => one.kind === kind).map(({ id, step, reason }) => [id, step, reason])

// 여러 유형이 한 보드에 든 자료
function mixed(): void {
  Object.assign(states, { 7: "OPEN", 5: "MERGED", 6: "CLOSED", "issue:12": "CLOSED" })
  save(
    item("pay", "doing", ["1. PR #7 머지"], { pr: 7 }),
    item("alarm", "doing", ["1. [wait: PR #7 머지]", "2. [wait: 운영 팀 회신]"]),
    item("report", "wait", ["1. [wait: PR #7 머지] 통계 화면을 붙인다"]),
    item("login", "doing", ["1. 이슈 #12 가 고쳐졌는지 다시 확인한다", "중간 과정: PR #6 CI 고치기"]),
    item("search", "wait", ["1. [wait: PR #5 머지] 검색 색인을 새로 만든다"]),
    item("plan", "decide", ["보관 기간을 정한다"]),
    item("deploy", "wait", ["1. [ask] 배포할지 묻는다", "2. 배포한다"]),
  )
}

describe("한 보드의 전체 출력", () => {
  test("읽기만 하면 네 묶음과 고칠 것을 내고 보드를 바꾸지 않는다", async () => {
    mixed()
    const before = readFileSync(file, "utf8")
    assert.equal(
      await text(),
      `BOARD-AUDIT 사용자 2, 막힘 3, 진행 3, 고칠 것 4, 후보 2, 읽지 못함 0
사용자가 할 것 2
  plan "일 plan": (줄 1) 보관 기간을 정한다
  deploy "일 deploy": 1. [ask] 배포할지 묻는다
막고 있는 것 3
  PR #7 머지 (열림, 항목 pay) <- alarm 1번, report 1번
  운영 팀 회신 <- alarm 2번
  PR #5 머지 (머지됨) <- search 1번
진행 중 3
  pay "일 pay" 0/1: 1. PR #7 머지
  alarm "일 alarm" 0/2: 1. [wait: PR #7 머지]
  login "일 login" 0/1: 1. 이슈 #12 가 고쳐졌는지 다시 확인한다
정리할 것 6
  고칠 것 alarm 상태: doing -> wait: 열린 단계가 모두 기다리는 단계이고 도는 작업과 열린 PR 이 없다
  고칠 것 login 중간 과정 끝냄: 중간 과정: PR #6 CI 고치기 (PR #6 머지 없이 닫힘)
  고칠 것 search 대기 풀림: PR #5 가 머지돼 대기 표시를 뗀다: 1. 검색 색인을 새로 만든다
  고칠 것 search 상태: wait -> doing: 할 수 있는 단계나 도는 작업, 열린 PR 이 있다
  후보 alarm 풀리지 않는 대기: 조건이 PR 머지, 시각, 등록한 사건이 아니라 저절로 풀리지 않는다: 2. [wait: 운영 팀 회신]
  후보 login 끝난 번호: 가리키는 이슈 #12 닫힘: 1. 이슈 #12 가 고쳐졌는지 다시 확인한다
고칠 것은 확실한 것만이다. 다음: orch board audit --apply
후보(끝난 번호). 다음: 일이 끝났으면 orch board step <항목> <번호> done, 할 일이 남았으면 text 로 글을 고친다. 번호 없는 줄은 board.ts mark <항목> <줄>
후보(풀리지 않는 대기). 다음: 풀렸으면 orch board step <항목> <번호> done, 아니면 wait "<조건>" 으로 PR 머지, 시각, 사건을 적는다
`,
    )
    assert.equal(readFileSync(file, "utf8"), before)
  })

  test("--apply 는 확실한 것만 고치고, 다시 돌리면 바뀌는 것이 없다", async () => {
    mixed()
    const report = await audit("--apply")
    assert.equal(report.applied, true)
    assert.deepEqual(fixes(report), [
      ["alarm", "status", null],
      ["login", "interim", null],
      ["search", "wait", 1],
      ["search", "status", null],
    ])
    assert.deepEqual(
      items().map(({ id, status }) => [id, status]),
      [
        ["pay", "doing"],
        ["alarm", "wait"],
        ["report", "wait"],
        ["login", "doing"],
        ["search", "doing"],
        ["plan", "decide"],
        ["deploy", "wait"],
      ],
    )
    assert.deepEqual(linesOf("login"), ["1. 이슈 #12 가 고쳐졌는지 다시 확인한다", "✓ 중간 과정: PR #6 CI 고치기"])
    assert.deepEqual(linesOf("search"), ["1. 검색 색인을 새로 만든다"])
    // 묶음은 고친 뒤의 보드다
    assert.deepEqual(
      report.doing.map(({ id }) => id),
      ["pay", "login", "search"],
    )
    assert.deepEqual(
      report.blocking.map((one) => [one.text, one.waits.length]),
      [
        ["PR #7 머지", 2],
        ["운영 팀 회신", 1],
      ],
    )
    const after = readFileSync(file, "utf8")
    assert.deepEqual(fixes(await audit("--apply")), [])
    assert.equal(readFileSync(file, "utf8"), after)
  })

  test("고친 뒤 보드 동기화가 돌아도 상태가 되돌아가지 않는다", async () => {
    mixed()
    await audit("--apply")
    const statuses = () => items().map(({ id, status }) => [id, status])
    const before = statuses()
    const synced = await call(where(), syncMain)
    assert.equal(synced.code, 0, synced.stderr)
    assert.deepEqual(statuses(), before)
  })

  test("고친 것은 항목마다 undo 한 번으로 되돌리고, 주 Run 에 다시 알리지 않는다", async () => {
    mixed()
    const before = items()
    await audit("--apply")
    const env = process.env.ORCH_MACHINE_CONFIG
    process.env.ORCH_MACHINE_CONFIG = join(tmp, "machine.json")
    try {
      assert.deepEqual(
        notifyAuto(tmp, file, "run-1", () => assert.fail("알리지 않는다")),
        [],
      )
    } finally {
      if (env === undefined) delete process.env.ORCH_MACHINE_CONFIG
      else process.env.ORCH_MACHINE_CONFIG = env
    }
    for (const id of ["alarm", "login", "search"]) {
      const undone = await call(["undo", id, ...where()], editMain)
      assert.equal(undone.stdout, `BOARD-UNDO ${id} audit\n`)
      const { stepAt: _now, ...now } = byId(id)
      const { stepAt: _then, ...then } = before.find((one) => one.id === id)!
      assert.deepEqual(now, then)
    }
  })

  test("PR 과 이슈의 상태는 번호가 여럿이어도 묶음 조회 한 번으로 읽는다", async () => {
    mixed()
    const { calls } = await call(["--apply", ...where()])
    assert.deepEqual(calls, ["repos.info", "pulls.refsByNumbers"])
  })
})

describe("--apply 가 고치지 않는 것", () => {
  test("번호를 읽지 못하면 그 번호에 기대는 것을 고치지 않고 읽지 못했다고 낸다", async () => {
    states.refsFails = true
    save(
      item("a", "doing", ["1. [wait: PR #5 머지]", "중간 과정: PR #5 리뷰 반영"], { pr: 9 }),
      item("b", "wait", ["1. [wait: PR #5 머지] 이어 한다"]),
      // 이미 머지됐으면 doing 이 맞으므로 기다리는 PR 을 모르면 내리지 않는다
      item("c", "doing", ["1. [wait: PR #5 머지]"]),
      item("d", "doing", ["1. 앞 작업 머지 (#5 merge)"]),
      item("e", "wait", ["1. 구현"], { pr: 9 }),
    )
    const report = await audit("--apply")
    assert.deepEqual([report.fixes, report.candidates], [[], []])
    assert.deepEqual(report.unread, ["#5 의 상태 (a 1번, a 의 중간 과정, b 1번, c 1번, d 1번)", "#9 의 상태 (a 의 PR, e 의 PR)"])
  })

  test("설정을 읽지 못하면 상태와 등록한 사건을 정하지 않는다", async () => {
    writeFileSync(join(tmp, ".orch/config.json"), "{")
    save(item("a", "doing", ["1. [wait: 사건 build-done]"]))
    const report = await audit("--apply")
    assert.deepEqual([report.fixes, report.candidates], [[], []])
    assert.match(report.unread[0], /^설정: /)
  })

  test("동기화가 먼저 반영할 것이 있으면 상태와 대기 표시를 두고 알린다", async () => {
    Object.assign(states, { 5: "MERGED", 8: "MERGED" })
    save(
      item("linked", "wait", ["1. PR #5 머지", "2. [wait: PR #8 머지] 이어 한다"], { pr: 5 }),
      item("tag", "doing", ["1. 앞 작업 머지 (#8 merge)"]),
      item("time", "doing", ["1. [wait: 2026-12-25 09:00]", "2. [wait: 사용자]"]),
    )
    const report = await audit("--apply")
    assert.deepEqual(report.fixes, [])
    assert.deepEqual(candidates(report, "sync"), [
      ["linked", null, "연결된 PR #5 가 머지됐는데 반영되지 않았다"],
      ["tag", null, "1번 단계의 사건(#8 merge)이 일어났다"],
      ["time", null, "1번 단계가 기다리던 시각이 지났다"],
    ])
    assert.deepEqual(candidates(report, "ended"), [])
  })

  test("끝난 번호를 가리키는 단계는 끝내지 않고 후보로 낸다. 근거와 다른 저장소의 번호는 보지 않는다", async () => {
    Object.assign(states, { 5: "MERGED", 6: "CLOSED", "issue:12": "CLOSED", 7: "OPEN" })
    save(
      item("a", "doing", [
        "1. PR #5 결과를 문서에 적는다",
        "2. [wait: PR #6 머지]",
        "3. [wait: 이슈 #12 닫힘]",
        "4. 앞 작업 배포 (#6 deploy)",
        "5. [auto] 구현 (앞 사건: #5 merge)",
        "6. shop-api#5 를 확인한다",
        "7. PR #7 을 본다",
      ]),
    )
    const report = await audit("--apply")
    assert.deepEqual(report.fixes, [])
    assert.deepEqual(candidates(report, "ended"), [
      ["a", 4, "기다리는 PR #6 머지 없이 닫힘"],
      ["a", 1, "가리키는 PR #5 머지됨"],
      ["a", 2, "가리키는 PR #6 머지 없이 닫힘"],
      ["a", 3, "가리키는 이슈 #12 닫힘"],
    ])
  })

  test("중간 과정 줄은 번호가 모두 끝난 PR 일 때만 끝낸다. 이슈가 섞였거나 번호가 없거나 항목 상태가 함께 바뀌면 후보다", async () => {
    Object.assign(states, { 5: "MERGED", 6: "CLOSED", 7: "OPEN", "issue:12": "CLOSED" })
    save(
      item("both", "doing", ["1. 구현", "중간 과정: PR #5, #6 충돌 풀기"]),
      item("open", "doing", ["1. 구현", "중간 과정: PR #5, #7 충돌 풀기"]),
      item("issue", "doing", ["1. 구현", "중간 과정: PR #5 이슈 #12 반영"]),
      item("bare", "doing", ["1. 구현", "중간 과정: 리뷰 반영"], { pr: 6 }),
      item("last", "decide", [step("방향을 정한다", true), "중간 과정: PR #5 리뷰 반영"]),
    )
    const report = await audit("--apply")
    assert.deepEqual(fixes(report), [["both", "interim", null]])
    assert.deepEqual(candidates(report, "ended"), [
      ["issue", null, "PR #5 머지됨, 이슈 #12 닫힘"],
      ["bare", null, "PR #6 머지 없이 닫힘"],
      ["last", null, "PR #5 머지됨"],
    ])
    assert.equal(byId("last").status, "decide")
  })

  test("살아 있는 worker, 다른 저장소의 worker 줄이 있는 항목은 내리지 않는다", async () => {
    git(tmp, "worktree", "add", "-q", "-b", "feat/a", join(tmp, "wt"))
    save(item("live", "doing", ["1. [wait: 사용자]"], { branch: "feat/a" }), item("other", "doing", ["1. [wait: PR #5 머지]"], { "feature-repo": "/elsewhere" }))
    states["5"] = "MERGED"
    const report = await audit("--apply")
    assert.deepEqual(report.fixes, [])
    assert.deepEqual(report.skipped, ["other"])
  })

  test("조사하는 사이 바뀐 항목은 쓰지 않고 알리며, 나머지는 고친다", async () => {
    save(item("a", "doing", ["1. [wait: 사용자]"]), item("b", "doing", ["1. [wait: 사용자]"]))
    let first = true
    boardWriteSeam.before = () => {
      if (!first) return
      first = false
      const board = JSON.parse(readFileSync(file, "utf8"))
      board.items[0].title = "사람이 고친 제목"
      writeFileSync(file, JSON.stringify(board))
    }
    try {
      const got = await call(["--apply", ...where()])
      assert.equal(got.code, 1)
      assert.match(got.stdout, /고치지 못함 a: 조사하는 사이 항목이 바뀌어 고치지 않았다/)
      assert.match(got.stdout, /다음: orch board audit --apply 를 다시 부른다/)
    } finally {
      delete boardWriteSeam.before
    }
    assert.deepEqual([byId("a").status, byId("a").title, byId("b").status], ["doing", "사람이 고친 제목", "wait"])
  })
})

describe("후보와 묶음", () => {
  test("저절로 풀리지 않는 대기를 찾고, 사용자 차례와 저절로 풀리는 조건은 빼 둔다", async () => {
    Object.assign(states, { 7: "OPEN", "issue:13": "OPEN" })
    config({ board: { wait_events: { "build-done": { command: "true" } } } })
    save(
      item("a", "wait", [
        "1. [wait: 디자인 답]",
        "2. [wait] 회신을 받는다",
        "3. [wait: 사건 build-done]",
        "4. [wait: 사건 no-such]",
        "5. [wait: PR #13 머지]",
        "6. [wait: PR #7 머지]",
        "7. [wait: 2027-01-01 09:00]",
        "8. [wait: 사용자 확인]",
        "9. [wait] 앞 작업 머지 (#7 merge)",
      ]),
    )
    assert.deepEqual(candidates(await audit(), "wait"), [
      ["a", 1, "조건이 PR 머지, 시각, 등록한 사건이 아니라 저절로 풀리지 않는다"],
      ["a", 2, "기다리는 조건이 적혀 있지 않다"],
      ["a", 4, "사건 no-such 이 설정 board.wait_events 에 없다"],
      ["a", 5, "#13 은 PR 이 아니라 이슈라 머지로 풀리지 않는다"],
    ])
  })

  test("사흘 넘게 바뀌지 않은 항목을 찾는다. 바뀐 시각이 없으면 만든 시각으로 본다", async () => {
    save(
      item("fresh", "wait", ["1. 구현"], { stepAt: "2026-12-23T12:00:01+09:00" }),
      item("old", "wait", ["1. 구현"], { stepAt: "2026-12-23T12:00:00+09:00" }),
      item("made", "decide", ["정한다"], { stepAt: undefined, createdAt: "2026-12-16T12:00:00+09:00" }),
      item("done", "done", [step("1. 구현", true)], { stepAt: "2026-12-01T12:00:00+09:00" }),
    )
    assert.deepEqual(candidates(await audit(), "old"), [
      ["old", null, "3일 동안 상태와 단계가 바뀌지 않았다"],
      ["made", null, "10일 동안 상태와 단계가 바뀌지 않았다"],
    ])
  })

  test("앞 단계가 남은 사용자 차례는 아직 사용자가 할 것에 넣지 않는다", async () => {
    save(item("a", "wait", ["1. [wait: 사용자] 문구 확인", "2. [ask] 배포할지 묻는다", "3. 배포", "4. [ask] 공지할지 묻는다"]))
    const { user } = await audit()
    assert.deepEqual(
      user.map(({ step }) => step),
      [1, 2],
    )
  })

  test("진행 중 항목은 기다리는 단계보다 지금 할 수 있는 단계를 보인다", async () => {
    save(item("a", "doing", [step("1. 구현", true), "2. [wait: 디자인 답]", "3. 운영 지표를 확인한다"]), item("b", "doing", []))
    const { doing } = await audit()
    assert.deepEqual(
      doing.map(({ id, step, progress }) => [id, step, progress]),
      [
        ["a", 3, "1/3"],
        ["b", null, null],
      ],
    )
  })

  test("막힘은 항목이 많은 원인부터 내고 항목 하나인 원인도 낸다", async () => {
    states["7"] = "OPEN"
    save(item("a", "wait", ["1. [wait: 디자인 답]"]), item("b", "wait", ["1. [wait: PR #7 머지]"]), item("c", "doing", ["1. 구현", "2. [wait: PR #7 머지]"]))
    const { blocking } = await audit()
    assert.deepEqual(
      blocking.map(({ text, state, waits }) => [text, state, waits]),
      [
        [
          "PR #7 머지",
          "OPEN",
          [
            { id: "b", step: 1 },
            { id: "c", step: 2 },
          ],
        ],
        ["디자인 답", null, [{ id: "a", step: 1 }]],
      ],
    )
  })

  test("글 출력은 JSON 과 같은 자료로 만든다", async () => {
    mixed()
    const report = await audit()
    assert.equal((await text()).trimEnd(), auditText(report).join("\n"))
  })
})

test("보드가 없으면 건너뛰고, 모르는 옵션은 사용법 오류다", async () => {
  rmSync(file, { force: true })
  writeFileSync(join(tmp, "state.json"), "{}")
  assert.match(await text("--apply"), /보드가 없어 건너뛴다/)
  assert.equal((await call(["--nope"])).code, 2)
  assert.equal((await call(["extra"])).code, 2)
  assert.match((await call(["--help"])).stdout, /orch board audit/)
})
