// orch board audit 이 유형마다 무엇을 고치고 무엇을 후보로만 내는지 본다. 준비 도구는 board-sync-world.ts 에 있다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import type { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { main as boardMain } from "../../../../extensions/work-board/bin/board.ts"
import { git, gitRepo, run, states, step, tmp, worker, type Json } from "../../tests/helpers/board-sync-world.ts"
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

const head = (number: number, headRefName: string, state: string): Json => ({ number, headRefName, state, title: `PR ${number}` })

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
  plan "일 plan": L1 보관 기간을 정한다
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
후보(끝난 번호). 다음: 일이 끝났으면 orch board step <항목> <번호> done, 할 일이 남았으면 text 로 글을 고친다. L3 처럼 적힌 줄은 orch board mark <항목> L3 으로 끝낸다
후보(풀리지 않는 대기). 다음: 풀렸으면 orch board step <항목> <번호> done, 아니면 wait "<조건>" 으로 PR 머지, 시각, 사건을 적는다
`,
    )
    assert.equal(readFileSync(file, "utf8"), before)
  })

  test("후보에 적힌 줄 이름을 mark 에 그대로 넣으면 같은 번호의 단계가 아니라 그 줄이 끝난다", async () => {
    states["issue:12"] = "CLOSED"
    save(item("login", "doing", ["중간 과정: 이슈 #12 원인 찾기", "1. 구현한다", "2. 배포한다"]))
    const { stdout } = await call(where())
    const name = /후보 login 끝난 번호: .*: (L\d+) 중간 과정/.exec(stdout)?.[1]
    assert.equal(name, "L1", stdout)
    const marked = await call(["mark", "login", name, ...where()], editMain)
    assert.equal(marked.code, 0, marked.stderr)
    assert.deepEqual(linesOf("login"), ["✓ 중간 과정: 이슈 #12 원인 찾기", "1. 구현한다", "2. 배포한다"])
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
      ["linked", null, "연결된 PR #5 의 머지를 동기화가 반영할 차례다"],
      ["tag", null, "1번 단계의 사건(#8 merge)이 일어났다"],
      ["time", null, "1번 단계가 기다리던 시각이 지나 대기 표시를 뗄 차례다"],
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
      ["issue", null, "PR #5 머지됨, 이슈 #12 닫힘. 이 PR 의 일만 적은 줄인지 확실하지 않다"],
      ["bare", null, "PR #6 머지 없이 닫힘"],
      ["last", null, "PR #5 머지됨"],
    ])
    assert.equal(byId("last").status, "decide")
  })

  test("다른 저장소의 번호나 주소가 섞인 중간 과정 줄은 끝내지 않고 후보로 낸다", async () => {
    Object.assign(states, { 5: "MERGED", 6: "CLOSED" })
    const lines = [
      "중간 과정: PR #5 리뷰 반영, shop-api#12 CI 고치기",
      "중간 과정: PR #5 머지됨. octo-owner/shop-api#40 충돌 풀기",
      "중간 과정: PR #5 반영, https://github.com/octo-owner/shop/pull/7 CI 고치기",
      "중간 과정: PR #5 반영, octo-owner/shop-api/pull/8 리뷰",
      "중간 과정: PR #5 반영, 실행 기록 https://ci.example/runs/9 확인",
      "중간 과정: PR #5 반영 (앞 사건: #6 merge)",
      "중간 과정: PR #5 반영, octo/pr#6 확인",
    ]
    save(...lines.map((line, i) => item(`i${i}`, "doing", ["1. 구현", line])))
    const report = await audit("--apply")
    assert.deepEqual(report.fixes, [])
    assert.deepEqual(
      candidates(report, "ended").map(([id]) => id),
      lines.map((_, i) => `i${i}`),
    )
    assert.equal(candidates(report, "ended")[0][2], "PR #5 머지됨. 이 PR 의 일만 적은 줄인지 확실하지 않다")
  })

  test("중간 과정 줄은 PR 번호로 시작하고 뒤에 숫자, #, 주소가 없을 때만 끝낸다. 나머지는 모두 후보다", async () => {
    Object.assign(states, { 5: "MERGED", 6: "CLOSED", 7: "OPEN", 12: "MERGED" })
    // 앞의 둘은 충돌 지시서의 제목(lib/pr/conflicts.ts)과 띄우기가 남기는 줄의 꼴이다
    const done = ["PR #5 의 base 충돌 풀기", "PR #5 CI 고치기", "PR #5", "PR #5, #6 충돌 풀기", "PR #5: 리뷰 반영", "PR #5의 리뷰 반영"]
    const kept = [
      "PR #5 리뷰 반영, shop-api PR #12 CI 고치기",
      "PR #5 리뷰 반영, shop-api #12 CI 고치기",
      "PR #5 리뷰 반영, 정산서버#12 CI 고치기",
      "PR #5, 7 CI 고치기",
      ...["PR 7", "PR7", "GH-7", "shop-api!7", "pulls/7", "PR ７", "PR ＃7"].map((name) => `PR #5 머지됨, ${name} 충돌 풀기`),
      "PR #5 반영, https://ci.example/runs 확인",
      "PR #5 반영, github.com/octo-owner/shop/pulls 확인",
      "PR #5a 반영",
      "리뷰 반영 PR #5",
      "#5 리뷰 반영",
      "shop-api PR #5 리뷰 반영",
    ]
    save(...[...done, ...kept].map((line, i) => item(`i${i}`, "doing", ["1. 구현", `중간 과정: ${line}`])))
    const report = await audit("--apply")
    assert.deepEqual(
      report.fixes.map(({ id }) => id),
      done.map((_, i) => `i${i}`),
    )
    assert.deepEqual(
      candidates(report, "ended").map(([id]) => id),
      // `#5a` 는 번호로 읽지 않아 끝났는지 모른다
      kept.flatMap((line, i) => (line.startsWith("PR #5a") ? [] : [`i${done.length + i}`])),
    )
  })

  test("머지 없이 닫힌 PR 의 (#N pr) 단계는 사건이 일어난 것이 아니다. 상태를 맞추고 후보로 낸다", async () => {
    Object.assign(states, { 6: "CLOSED", 7: "OPEN" })
    save(item("a", "doing", ["1. 앞 작업 (#6 pr)"]), item("b", "doing", ["1. 앞 작업 (#7 pr)"]))
    const report = await audit("--apply")
    assert.deepEqual(candidates(report, "sync"), [["b", null, "1번 단계의 사건(#7 pr)이 일어났다"]])
    assert.deepEqual(candidates(report, "ended"), [["a", 1, "기다리는 PR #6 머지 없이 닫힘"]])
    assert.deepEqual(fixes(report), [["a", "status", null]])
  })

  test("브랜치의 PR 이 아직 연결되지 않았으면 상태와 대기 표시를 두고 동기화 전 후보로 낸다", async () => {
    Object.assign(states, { 7: "OPEN", 8: "MERGED", list: [head(7, "feat/open", "OPEN"), head(8, "feat/merged", "MERGED")] })
    save(
      item("open", "doing", ["1. [wait: 사용자]"], { branch: "feat/open" }),
      item("merged", "doing", ["1. [wait: PR #8 머지]"], { branch: "feat/merged" }),
      item("none", "doing", ["1. [wait: 사용자]"], { branch: "feat/none" }),
    )
    const { calls } = await call(["--json", ...where()])
    assert.deepEqual(calls, ["repos.info", "pulls.byHeads", "pulls.refsByNumbers"])
    const report = await audit("--apply")
    assert.deepEqual(candidates(report, "sync"), [
      ["open", null, "브랜치 feat/open 의 PR #7 이 연결되지 않았다"],
      ["merged", null, "브랜치 feat/merged 의 PR #8 이 연결되지 않았다"],
    ])
    assert.deepEqual(fixes(report), [["none", "status", null]])
    assert.deepEqual(candidates(report, "ended"), [])
  })

  test("브랜치의 PR 을 읽지 못하면 고치지 않고 읽지 못했다고 낸다. PR 이 많은 브랜치는 목록으로 다시 읽는다", async () => {
    const many = [9, 10, 11, 12, 13].map((n) => head(n, "feat/a", "CLOSED"))
    Object.assign(states, { headsFails: true, list: [...many, head(8, "feat/a", "MERGED")] })
    save(item("a", "doing", ["1. [wait: 사용자]"], { branch: "feat/a" }))
    const failed = await audit("--apply")
    assert.deepEqual([failed.fixes, failed.unread], [[], ["브랜치 feat/a 의 PR (a)"]])
    assert.deepEqual(candidates(failed, "sync"), [["a", null, "브랜치 feat/a 의 PR 을 읽지 못했다"]])
    delete states.headsFails
    writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
    assert.deepEqual(candidates(await audit(), "sync"), [["a", null, "브랜치 feat/a 의 PR #8 이 연결되지 않았다"]])
  })

  test("이미 반영한 번호가 pr 칸에 남아 동기화가 다시 반영할 항목은 상태를 두고, 반영하지 않을 항목은 맞춘다", async () => {
    Object.assign(states, { 5: "MERGED", 7: "OPEN" })
    save(
      item("again", "doing", ["1. [wait: 사용자]"], { pr: 5, "merged-pr": 5 }),
      item("absorbed", "doing", ["1. [wait: 사용자]"], { pr: 5, "merged-pr": 5, absorbed: ["old"] }),
      item("stages", "doing", [step("1. PR 머지", true), "2. [wait: 사용자]"], { pr: 5, "merged-pr": 5, stages: "merge=1" }),
      // 꼬리표가 있는 항목의 연결된 PR 은 꼬리표로만 끝난다
      item("tag", "doing", ["1. 앞 작업 (#7 merge)"], { pr: 5 }),
    )
    const report = await audit("--apply")
    assert.deepEqual(candidates(report, "sync"), [
      ["again", null, "연결된 PR #5 의 머지를 동기화가 반영할 차례다"],
      ["absorbed", null, "연결된 PR #5 의 머지를 동기화가 반영할 차례다"],
    ])
    assert.deepEqual(fixes(report), [
      ["stages", "status", null],
      ["tag", "status", null],
    ])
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

describe("조사를 먼저 돌려도 동기화를 먼저 돌려도 마지막 보드가 같다", () => {
  const impl = (extra: Json = {}): Json => worker("impl", "gone-wt", "d1", { status: "done", ...extra })
  const prRow = (id: string, pr: number | null, extra: Json = {}): Json => ({
    id,
    number: 1,
    name: "구현",
    requirements: [],
    after: [],
    status: "",
    prs: pr === null ? [] : [{ repo: "", number: pr }],
    ...extra,
  })
  const human = "1. [wait: 사용자]"
  const stage = "1. 기능 implementation 1/1"
  const kinds: Record<string, (status: string) => Json> = {
    "브랜치만 있고 PR 이 열림": (s) => item("x", s, [human], { branch: "feat/open" }),
    "브랜치만 있고 자기 PR 의 머지를 기다림": (s) => item("x", s, ["1. [wait: PR #8 머지]"], { branch: "feat/merged" }),
    "브랜치만 있고 자기 PR 이 머지됐고 할 일이 남음": (s) => item("x", s, ["1. [wait: PR #8 머지]", "2. [wait: PR #5 머지] 이어 한다"], { branch: "feat/merged" }),
    "브랜치만 있고 PR 이 없음": (s) => item("x", s, [human], { branch: "feat/none" }),
    "worker 줄의 브랜치에 PR 이 열림": (s) => item("x", s, [human], { workers: [impl({ branch: "feat/open" })] }),
    "이미 반영한 번호가 pr 칸에 남음": (s) => item("x", s, [human], { pr: 5, "merged-pr": 5 }),
    "이미 반영한 번호와 할 일이 남음": (s) => item("x", s, ["1. [wait: PR #8 머지] 이어 한다"], { pr: 5, "merged-pr": 5 }),
    "브랜치의 PR 을 이미 반영함": (s) => item("x", s, ["1. [wait: PR #5 머지] 이어 한다"], { branch: "feat/merged", "merged-pr": 8 }),
    "합친 항목": (s) => item("x", s, [human], { pr: 5, "merged-pr": 5, absorbed: ["old"] }),
    "합친 항목의 PR 여럿": (s) => item("x", s, [human, "2. PR #8 머지"], { pr: "5, 8", "merged-pr": 5, absorbed: ["old"] }),
    "합친 항목의 PR 이 열림": (s) => item("x", s, [human], { pr: "5, 7", "merged-pr": 5, absorbed: ["old"] }),
    "앞 PR 이 열려 뒤 머지를 미룸": (s) => item("x", s, [human], { pr: "7, 5" }),
    "마일스톤의 반영한 PR": (s) => item("x", s, [step("1. PR 머지", true), "2. [wait: 사용자]"], { pr: 5, "merged-pr": 5, stages: "merge=1" }),
    "마일스톤의 draft PR": (s) => item("x", s, ["1. PR 올림", "2. [wait: 사용자]", "3. 정리한다"], { pr: 9, stages: "pr=1,merge=3" }),
    "마일스톤의 PR 이 이슈 번호": (s) => item("x", s, ["1. PR 머지", "2. [wait: PR #8 머지] 이어 한다"], { pr: "12, 7", stages: "merge=1" }),
    "기능 항목": (s) => item("x", s, [stage, "2. [wait: 사용자]"], { feature: "shop" }),
    "기능 항목의 반영한 PR": (s) => item("x", s, [step(stage, true), "2. [wait: 사용자]"], { feature: "shop", pr: 5, "merged-pr": 5 }),
    "기능 항목의 반영한 PR 과 풀린 대기": (s) => item("x", s, [step(stage, true), "2. [wait: PR #8 머지] 이어 한다"], { feature: "shop", pr: 5, "merged-pr": 5 }),
    "기능 단계 줄의 브랜치에 PR 이 열림": (s) => item("x", s, [stage, "2. [wait: 사용자]"], { feature: "shop", workers: [impl({ branch: "feat/open", "feature-steps": "1" })] }),
    "PR 줄이 있는 항목": (s) => item("x", s, [stage, "2. [wait: 사용자]"], { feature: "shop", pr: 7, "pr-rows": [prRow("r1", 7)] }),
    "PR 줄에 걸리지 않은 머지": (s) => item("x", s, [stage, "2. [wait: PR #8 머지] 이어 한다"], { feature: "shop", pr: 5, "pr-rows": [prRow("r1", null)] }),
    "PR 줄을 맡은 worker 의 브랜치에 PR 이 열림": (s) =>
      item("x", s, [stage, "2. [wait: 사용자]"], { feature: "shop", "pr-rows": [prRow("r1", null)], workers: [impl({ branch: "feat/open", "pr-row": "r1" })] }),
    "꼬리표가 있고 브랜치에 PR 이 열림": (s) => item("x", s, ["1. 앞 작업 (#6 pr)"], { branch: "feat/open" }),
    "꼬리표를 다 끝낸 뒤의 후속 PR": (s) => item("x", s, [step("1. 앞 작업 (#5 merge)", true), "2. [wait: PR #8 머지] 이어 한다"], { pr: 8, "merged-pr": 5 }),
    "마지막 PR 인지 모르는 마일스톤의 머지": (s) => item("x", s, ["1. PR 머지", "2. [wait: 사용자]"], { pr: 5, stages: "merge=1" }),
    "마지막 PR 인지 모르는 마일스톤의 머지와 풀린 대기": (s) => item("x", s, ["1. PR 머지", "2. [wait: PR #8 머지] 이어 한다"], { pr: 5, stages: "pr=1,merge=1" }),
    "마지막 PR 인지 몰라도 모든 단계가 끝나는 머지": (s) => item("x", s, ["1. PR 머지"], { pr: 5, stages: "merge=1" }),
    "마일스톤의 머지 여럿": (s) => item("x", s, ["1. PR 머지", "2. [wait: 사용자]"], { pr: "5, 8", stages: "merge=1" }),
    "꼬리표가 있는 기능 항목의 걸리지 않은 머지": (s) => item("x", s, [stage, "2. 앞 작업 (#7 merge)", "3. [wait: PR #8 머지] 이어 한다"], { feature: "shop", pr: 5 }),
    "PR 줄에 걸린 머지와 걸리지 않은 머지": (s) => item("x", s, [stage, "2. [wait: 사용자]"], { feature: "shop", pr: "5, 8", "pr-rows": [prRow("r1", 8)] }),
    "풀린 대기": (s) => item("x", s, ["1. [wait: PR #8 머지] 이어 한다"]),
  }
  const world = {
    5: "MERGED",
    6: "CLOSED",
    7: "OPEN",
    8: "MERGED",
    9: { state: "OPEN", isDraft: true },
    "issue:12": "OPEN",
    list: [head(7, "feat/open", "OPEN"), head(8, "feat/merged", "MERGED")],
  }
  // 되돌리기 기록과 바뀐 시각은 차례에 따라 다르다
  const left = (): Json => {
    const { "auto-undo": _undo, stepAt: _at, completedAt: _completedAt, ...rest } = byId("x")
    return rest
  }
  const settle = async (): Promise<Json> => {
    for (let i = 0; i < 4; i++) {
      const got = await call(where(), syncMain)
      assert.equal(got.code, 0, got.stdout + got.stderr)
    }
    return left()
  }
  for (const [name, make] of Object.entries(kinds)) {
    for (const status of ["doing", "wait"]) {
      test(`${name} (${status})`, async () => {
        Object.assign(states, world)
        save(make(status))
        const synced = await settle()
        // 동기화가 끝난 보드에는 조사가 고칠 상태도, 동기화를 기다리는 후보도 없다
        const after = synced.status === "done" ? null : await audit("--apply")
        assert.deepEqual([after?.fixes ?? [], left()], [[], synced])
        assert.deepEqual(candidates(after ?? ({ candidates: [] } as unknown as AuditReport), "sync"), [])
        save(make(status))
        const first = await audit("--apply")
        // 조사가 맞춘 상태를 바로 다음 동기화가 뒤집지 않는다
        if (first.fixes.some(({ kind }) => kind === "status")) {
          const set = byId("x").status
          await call(where(), syncMain)
          assert.equal(byId("x").status, set)
        }
        assert.deepEqual(await settle(), synced)
      })
    }
  }
})

describe("동기화가 반영하지 않는 머지", () => {
  const human = "2. [wait: 사용자] 문구 확인"
  const milestone = (rest: Json = {}) => item("a", "doing", ["1. PR 머지", human], { pr: 5, stages: "merge=1", ...rest })
  const rowLess = [{ id: "r1", number: 1, name: "구현", requirements: [], after: [], status: "", prs: [] }]
  const syncTwice = async () => {
    for (let i = 0; i < 2; i++) assert.equal((await call(where(), syncMain)).code, 0)
  }
  // 안내하는 board.ts set 을 그대로 부른다
  const boardSet = (...args: string[]) => boardMain(["set", ...args, "--file", file], { stdout: () => {}, stderr: () => {}, env: {}, cwd: tmp })
  beforeEach(() => {
    Object.assign(states, { 5: "MERGED", 7: "OPEN", "info:5": { title: "로그인 화면", headRefName: "feat/login" } })
  })

  test("task_pattern 이 없는 마일스톤의 머지는 푸는 명령과 함께 내고, 머지 단계와 사용자가 할 것을 가리지 않는다", async () => {
    save(milestone())
    await syncTwice()
    const report = await audit("--apply")
    assert.deepEqual([report.fixes, candidates(report, "sync")], [[], []])
    assert.deepEqual(candidates(report, "stuck"), [["a", null, "연결된 PR #5 가 머지됐지만 마지막 PR 인지 판정할 수 없어 동기화가 반영하지 않는다"]])
    assert.deepEqual(candidates(report, "ended"), [["a", 1, "PR #5 머지됨. 그 머지가 끝낼 단계다"]])
    assert.deepEqual(
      report.user.map(({ step }) => step),
      [2],
    )
    const shown = await text()
    assert.match(shown, /다음: orch board step a 1 done 으로 머지 단계를 끝내고, node <플러그인 폴더>\/extensions\/work-board\/bin\/board\.ts set a --merged-pr "5" /)
    assert.doesNotMatch(shown, /orch board sync/)
  })

  test("안내한 명령을 실행하면 후보가 사라지고 상태가 맞춰진다. 동기화도 그대로 둔다", async () => {
    save(milestone())
    await syncTwice()
    assert.equal((await call(["step", "a", "1", "done", ...where()], editMain)).code, 0)
    assert.equal(boardSet("a", "--merged-pr", "5"), 0)
    const report = await audit("--apply")
    assert.deepEqual([fixes(report), report.candidates], [[["a", "status", null]], []])
    await syncTwice()
    assert.equal(byId("a").status, "wait")
    assert.deepEqual((await audit("--apply")).fixes, [])
  })

  test("PR 제목을 봐야 아는 머지는 동기화 전 후보로 내되, 동기화한 뒤에도 남을 때 푸는 명령을 함께 낸다", async () => {
    config({ finish: { task_pattern: "^\\[(P-[0-9]+)\\]" } })
    save(milestone())
    const { calls } = await call(["--json", ...where()])
    assert.deepEqual(calls, ["repos.info", "pulls.refsByNumbers"])
    await syncTwice()
    const report = await audit("--apply")
    assert.deepEqual(candidates(report, "sync"), [["a", null, "연결된 PR #5 의 머지를 동기화가 반영할 차례다"]])
    assert.deepEqual(candidates(report, "ended"), [["a", 1, "PR #5 머지됨. 그 머지가 끝낼 단계다"]])
    assert.match(await text(), /다음: 동기화한 뒤에도 남으면 orch board step a 1 done 으로 .* set a --merged-pr "5" /)
  })

  test("업무 번호를 브랜치나 항목에서 찾으면 동기화가 반영한다. 그 머지는 전처럼 동기화만 안내한다", async () => {
    config({ finish: { task_pattern: "^\\[(P-[0-9]+)\\]" } })
    save(milestone({ "task-ref": "P-7" }))
    const report = await audit()
    assert.deepEqual(candidates(report, "sync"), [["a", null, "연결된 PR #5 의 머지를 동기화가 반영할 차례다"]])
    assert.deepEqual([candidates(report, "ended"), candidates(report, "stuck")], [[], []])
    assert.doesNotMatch(await text(), /남으면/)
    await syncTwice()
    assert.deepEqual((await audit("--apply")).candidates, [])
  })

  test("꼬리표 단계가 있는 기능 항목에서 어느 worker 줄에도 걸리지 않은 머지는 옮기는 명령을 낸다", async () => {
    save(item("a", "doing", ["1. 기능 implementation 1/1", "2. PR #5 결과를 적는다", "3. 앞 작업 (#7 merge)"], { feature: "shop", pr: "5, 7" }))
    await syncTwice()
    const report = await audit("--apply")
    assert.deepEqual(candidates(report, "sync"), [])
    assert.deepEqual(candidates(report, "stuck"), [["a", null, "연결된 PR #5 가 머지됐지만 어느 worker 줄에도 걸리지 않아 동기화가 반영하지 않는다"]])
    assert.deepEqual(candidates(report, "ended"), [["a", 2, "가리키는 PR #5 머지됨"]])
    assert.match(await text(), /다음: 이 PR 로 끝난 단계는 orch board step a <번호> done 으로 끝내고, .*board\.ts set a --pr "7" --merged-pr "5" /)
    assert.equal(boardSet("a", "--pr", "7", "--merged-pr", "5"), 0)
    await syncTwice()
    assert.deepEqual(candidates(await audit(), "stuck"), [])
  })

  // 출력이 안내한 명령을 나온 순서대로 모두 부른다. 자리 표시(<번호>)가 든 것은 사람이 정할 것이라 뺀다
  const followNext = async (shown: string) => {
    const found = [...shown.matchAll(/board\.ts set (a (?:--[\w-]+ "[^"]*" ?)+)|orch board step a (\d+) done|(orch board sync) 로 /g)]
    for (const [, set, number, sync] of found) {
      if (set) assert.equal(boardSet("a", ...[...set.matchAll(/(--[\w-]+) "([^"]*)"/g)].flatMap(([, name, value]) => [name, value])), 0)
      if (number) assert.equal((await call(["step", "a", number, "done", ...where()], editMain)).code, 0)
      if (sync) assert.equal((await call(where(), syncMain)).code, 0)
    }
    return found.length
  }
  const featureItem = (pr: string, rest: Json = {}) => item("a", "doing", ["1. 기능 implementation 1/1", "2. 앞 작업 (#7 merge)"], { feature: "shop", pr, ...rest })

  test("걸리지 않은 머지가 여럿이면 후보와 명령을 하나로 묶는다. 안내를 순서대로 모두 실행하면 후보가 사라진다", async () => {
    Object.assign(states, { 8: "MERGED", 9: "MERGED" })
    save(featureItem("5, 7, 8, 9", { "merged-pr": 3 }))
    await syncTwice()
    assert.deepEqual(candidates(await audit(), "stuck"), [["a", null, "연결된 PR #5, #8, #9 가 머지됐지만 어느 worker 줄에도 걸리지 않아 동기화가 반영하지 않는다"]])
    assert.equal(await followNext(await text()), 1)
    assert.deepEqual([String(byId("a").pr), byId("a")["merged-pr"]], ["7", "3, 5, 8, 9"])
    await syncTwice()
    assert.deepEqual([candidates(await audit(), "stuck"), candidates(await audit(), "sync")], [[], []])
  })

  test("앞 번호의 머지가 막은 뒤 머지는 동기화 전으로 내지 않고 먼저 풀 PR 을 적는다. 풀고 동기화하면 반영된다", async () => {
    Object.assign(states, { 8: "MERGED" })
    save(featureItem("5, 8", { workers: [worker("impl", "gone-wt", "d1", { status: "done", "feature-steps": "1", pr: 8 })] }))
    await syncTwice()
    const report = await audit()
    assert.deepEqual(candidates(report, "sync"), [])
    assert.deepEqual(candidates(report, "stuck"), [["a", null, "연결된 PR #5 가 머지됐지만 어느 worker 줄에도 걸리지 않아 동기화가 반영하지 않는다. 그동안 뒤 번호의 PR #8 머지도 반영되지 않는다"]])
    const shown = await text()
    assert.match(shown, /--pr "8" --merged-pr "5" 로 머지를 적는다\. 그다음 orch board sync 로 PR #8 을 반영한다/)
    assert.equal(await followNext(shown), 2)
    assert.equal(byId("a")["merged-pr"], "5, 8")
    assert.deepEqual(linesOf("a")[0], "✓ 1. 기능 implementation 1/1")
    assert.deepEqual(candidates(await audit(), "stuck"), [])
  })

  test("앞 번호의 머지를 동기화가 볼 차례면 걸리지 않은 뒤 머지의 명령을 먼저 내 서로 되돌리지 않는다", async () => {
    Object.assign(states, { 8: "MERGED" })
    save(featureItem("5, 8", { workers: [worker("impl", "gone-wt", "d1", { status: "done", "feature-steps": "1", pr: 5 })] }))
    const shown = await text()
    assert.equal(await followNext(shown), 2)
    assert.equal(byId("a")["merged-pr"], "8, 5")
    assert.deepEqual(candidates(await audit(), "stuck"), [])
  })

  test("일어난 사건은 동기화가 먼저 끝내므로 그것만 남은 머지는 동기화 전 후보로 내고, 지난 시각 대기는 단계가 남아 반영하지 않는 머지로 낸다", async () => {
    for (const [line, rest] of [["2. 앞 작업 (#8 merge)", { feature: "shop" }]] as const) {
      Object.assign(states, { 8: "MERGED" })
      save(item("a", "doing", ["1. PR 머지", line], { pr: 5, stages: "merge=1", ...rest }))
      const report = await audit()
      assert.deepEqual(candidates(report, "stuck"), [], line)
      assert.match(String(candidates(report, "sync")[0][2]), /^연결된 PR #5 의 머지를 동기화가 반영할 차례다, 2번 단계/)
      await syncTwice()
      assert.match(String(byId("a")["merged-pr"]), /5/, line)
    }
    // 시각 대기는 지났든 아니든 동기화가 단계를 끝내지 않는다
    for (const at of ["2026-12-25 09:00", "2099-12-25 09:00"]) {
      save(item("a", "doing", ["1. PR 머지", `2. [wait: ${at}] 지표 확인`], { pr: 5, stages: "merge=1" }))
      assert.equal(candidates(await audit(), "stuck").length, 1, at)
    }
  })

  test("동기화가 이번에 worker 줄에 연결할 PR 은 반영되지 않는 머지로 내지 않는다", async () => {
    Object.assign(states, { list: [head(5, "feat/a", "MERGED")] })
    const row = (extra: Json) => ({ workers: [worker("impl", "gone-wt", "d1", { status: "done", branch: "feat/a", ...extra })] })
    for (const one of [featureItem("5", { "pr-rows": rowLess, ...row({ "pr-row": "r1" }) }), featureItem("5", row({ "feature-steps": "1" }))]) {
      save(one)
      const report = await audit()
      assert.deepEqual(candidates(report, "stuck"), [])
      assert.deepEqual(candidates(report, "sync"), [["a", null, "브랜치 feat/a 의 PR #5 이 연결되지 않았다"]])
      for (let i = 0; i < 2; i++) await syncTwice()
      assert.equal(String(byId("a")["merged-pr"]), "5")
      assert.deepEqual(candidates(await audit(), "stuck"), [])
    }
  })

  test("동기화가 단계를 정하지 못해 연결도 저장하지 않으면, 동기화한 뒤에도 다음 할 일이 나온다", async () => {
    Object.assign(states, { 8: "MERGED", list: [head(5, "feat/a", "MERGED")] })
    const rows = [{ ...rowLess[0], prs: [{ repo: "", number: 8 }] }]
    save(featureItem("5", { "pr-rows": rows, workers: [worker("impl", "gone-wt", "d1", { status: "done", branch: "feat/a", "feature-steps": "1" })] }))
    await syncTwice()
    assert.match((await call(where(), syncMain)).stdout, /BOARD-SYNC-SKIP a /)
    assert.match(await text(), /다음: 동기화한 뒤에도 남으면 orch board sync 가 낸 BOARD-SYNC-SKIP a 줄대로 단계나 PR 줄을 고친다/)
  })

  test("단계를 맡지 않은 worker 의 머지 PR 이 다른 worker 줄에 있으면 동기화가 건너뛴 이유를 고치라고 안내한다", async () => {
    Object.assign(states, { 8: "MERGED", list: [head(8, "feat/a", "MERGED")] })
    save(
      item("a", "doing", ["1. 기능 implementation 1/1", "2. 확인"], {
        feature: "shop",
        workers: [worker("impl", "gone-wt", "d1", { status: "done", branch: "feat/a" }), worker("impl", "other-wt", "d2", { status: "done", "feature-steps": "2", pr: 8 })],
      }),
    )
    const synced = await call(where(), syncMain)
    assert.equal(synced.code, 0, synced.stderr)
    assert.match(synced.stdout, /^BOARD-SYNC-SKIP a stage-count: PR #8 /m)
    assert.equal(byId("a").pr, undefined)
    assert.match(await text(), /다음: 동기화한 뒤에도 남으면 orch board sync 가 낸 BOARD-SYNC-SKIP a 줄대로 단계나 PR 줄을 고친다/)
  })

  test("어느 PR 줄에도 걸리지 않은 머지는 줄에 거는 명령을 낸다", async () => {
    save(item("a", "doing", ["1. 기능 implementation 1/1", "2. [wait: 사용자]"], { feature: "shop", pr: 5, "pr-rows": rowLess }))
    await syncTwice()
    const report = await audit("--apply")
    assert.deepEqual([report.fixes, candidates(report, "sync")], [[], []])
    assert.deepEqual(candidates(report, "stuck"), [["a", null, "연결된 PR #5 가 머지됐지만 어느 PR 줄에도 걸리지 않아 동기화가 반영하지 않는다"]])
    assert.match(await text(), /다음: 맞는 줄에 orch board pr-row a <번호> --move 5 --merged 로 건다\. 이 항목과 관계없는 PR 이면 orch board ignore a 5/)
    assert.equal((await call(["pr-row", "a", "1", "--move", "5", "--merged", ...where()], editMain)).code, 0)
    assert.deepEqual(candidates(await audit(), "stuck"), [])
  })
})

describe("앞선 자동 반영 기록", () => {
  const record = { kind: "merge", pr: "5", at: "2026-12-26T11:00:00+09:00", before: {}, after: {} }
  test("조사가 덮으면 그 항목에 더 되돌릴 수 없다고 알린다. 고치지 않는 항목은 그대로다", async () => {
    save(item("a", "doing", ["1. [wait: 사용자]"], { "auto-undo": record }), item("b", "doing", ["1. 구현"], { "auto-undo": record }), item("c", "doing", ["1. [wait: 사용자]"]))
    assert.match(await text(), /\n {2}되돌리기 기록 a: 고치면 앞선 머지 반영\(PR #5\)은 더 되돌릴 수 없다\n/)
    const applied = await text("--apply")
    assert.match(applied, /\n {2}되돌리기 기록 a: 앞선 머지 반영\(PR #5\)은 더 되돌릴 수 없다\n/)
    assert.equal(applied.match(/되돌리기 기록/g)?.length, 1)
    assert.deepEqual((byId("b")["auto-undo"] as Json).kind, "merge")
    assert.doesNotMatch(await text("--apply"), /되돌리기 기록/)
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

describe("이유 없는 날짜 대기", () => {
  test("옛 단계를 끝에 한 묶음으로 보이고 끝내지 않으며, 이유를 적은 단계와 다른 대기는 넣지 않는다", async () => {
    save(
      item("old", "wait", ["1. [wait: 2099-01-05 09:00] 알림이 왔는지 본다"]),
      item("why", "wait", ["1. [wait: 2099-01-05 09:00] 재시작한다 (그때만: 퇴근 뒤)", "2. [wait: 2099-01-06 09:00] 청구를 본다 (알림 없음: 결제)"]),
      item("other", "wait", ["1. [wait: 운영 팀 회신]", "2. [wait: PR #7 머지]"]),
      item("later", "doing", ["1. 만든다", "2. [wait: 2099-02-01] 빈도를 다시 본다"]),
    )
    states[7] = "OPEN"
    const before = readFileSync(file, "utf8")
    const report = await audit()
    assert.deepEqual(candidates(report, "late"), [
      ["old", 1, "이유 없이 날짜를 기다린다"],
      ["later", 2, "이유 없이 날짜를 기다린다"],
    ])
    assert.deepEqual(
      report.candidates.slice(-2).map((one) => one.kind),
      ["late", "late"],
    )
    const shown = await text()
    assert.match(shown, /후보 old 이유 없는 날짜 대기: 이유 없이 날짜를 기다린다: 1\. \[wait: 2099-01-05 09:00\] 알림이 왔는지 본다\n {2}후보 later 이유 없는 날짜 대기: /)
    assert.match(shown, /후보\(이유 없는 날짜 대기\)\. 다음: .*둘 다 아니면 .*orch board step <항목> <번호> done/)
    await text("--apply")
    assert.ok(linesOf("old")[0].startsWith("1. [wait: 2099-01-05 09:00]"), "저절로 끝내거나 표시를 떼지 않는다")
    assert.equal(JSON.parse(before).items[0].details[0].done, byId("old").details[0].done)
  })

  test("이유 없이 적힌 옛 단계는 시각이 지나면 지금처럼 표시를 떼고 단계를 남긴다", async () => {
    save(item("old", "wait", ["1. [wait: 2026-01-01 09:00] 알림이 왔는지 본다"]))
    const synced = await call(where(), syncMain)
    assert.equal(synced.code, 0, synced.stdout + synced.stderr)
    assert.deepEqual(linesOf("old"), ["1. 알림이 왔는지 본다"])
    assert.equal(byId("old").status, "doing")
  })

  test("표시와 이유만 있던 줄은 시각이 지나면 할 일 글을 채우고 이유를 뒤에 남긴다", async () => {
    save(item("old", "wait", ["1. [wait: 2026-01-01 09:00] (그때만: 19시 회차)"]))
    const synced = await call(where(), syncMain)
    assert.equal(synced.code, 0, synced.stdout + synced.stderr)
    assert.deepEqual(linesOf("old"), ["1. 기다리던 시각이 지난 뒤 할 일 (그때만: 19시 회차)"])
  })
})
