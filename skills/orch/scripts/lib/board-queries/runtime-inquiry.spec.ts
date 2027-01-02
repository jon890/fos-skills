import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { isStuckPull } from "../../../../../modules/work-board/view/pull-visibility.ts"
import { openPrStatus, parsePullRequests } from "../../../../../modules/work-board/pulls.ts"
import { inquiryKey, inquiryWindow } from "../../../../../modules/work-board/view/inquiry.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { answerRequest, readRequestStrict, requestsDir } from "../coordinator/requests.ts"
import { withOutside } from "../github/outside.ts"
import { inquiryList, submitInquiry } from "./runtime-inquiry.ts"

async function fixture(
  t: TestContext,
  check: (ctx: {
    root: string
    other: string
    read: () => ReturnType<typeof inquiryList>
    click: (token: string) => boolean
    sent: string[][]
    runs: string[]
    live: Int32Array
    revoke: (dir: string) => void
    cancel: () => void
  }) => void,
) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "inquiry-")))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const [root, other] = ["source", "target"].map((name) => join(temp, name))
  const runs = ["remote"]
  const repos = [root, other].map((dir) => {
    mkdirSync(join(dir, ".git"), { recursive: true })
    mkdirSync(join(dir, ".orch"))
    const board = join(dir, ".orch/board.json")
    const item = {
      id: "task",
      createdAt: "2026-01-01T00:00:00Z",
      title: "발신 전용 제목",
      status: "wait",
      details: ["1. 대기"],
      workers: [{ dispatch: "dispatch-a", worktree: "one", status: "working", role: "impl" }],
      "pr-rows": [
        {
          id: "one",
          name: "비공개 이름",
          status: "검토 중",
          prs: [
            { repo: root, number: 7 },
            { repo: other, number: 7 },
          ],
        },
      ],
    }
    writeFileSync(board, JSON.stringify({ items: dir === root ? [item] : [] }))
    return { root: dir, runs: dir === root ? ["local"] : runs, label: "저장소", access: { board, owner: dir, home: dir, identity: ["1"], ownerIdentity: ["1"] } }
  })
  const denied = new Set<string>()
  const inspect = () => ({ ok: true as const, repos: repos.filter((r) => !denied.has(r.root)) })
  const live = new Int32Array(new SharedArrayBuffer(4))
  const scope = { root, selection: "창", workspaceId: "here", live }
  const sent: string[][] = []
  let enabled = true
  const result = await inProcess(
    () => {
      check({
        root,
        other,
        runs,
        sent,
        live,
        read: () => inquiryList(scope, inspect),
        click: (token) => submitInquiry(scope, { token }, inspect),
        revoke: (dir) => {
          denied.add(dir)
        },
        cancel: () => {
          enabled = false
        },
      })
      return 0
    },
    {
      cwd: root,
      env: { ORCA: "fake-orca", ORCH_DIR: undefined },
      runner: (args, opts, refuse) => {
        const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false })
        if (args.includes("get-url")) return ok("https://github.com/example/" + (args.includes(other) || opts?.cwd === other ? "second" : "first") + ".git")
        if (args.includes("remote")) return ok("origin")
        if (args.includes("config")) return ok("")
        if (args.includes("automations"))
          return ok(
            JSON.stringify({
              ok: true,
              result: {
                automations: [
                  { id: "timer", enabled, workspaceId: "here", executionTargetType: "local", workspaceMode: "existing", nextRunAt: 2000000000000, prompt: "예약\n전송하지 않는 전문", rrule: "daily" },
                ],
              },
            }),
          )
        if (args.includes("worker-list")) return ok('{"ok":true,"result":{"workers":[]}}')
        if (args.includes("send")) {
          sent.push(args)
          return ok('{"ok":true,"result":{"message":{"id":"m"}}}')
        }
        return repoGit(refuse)(args, opts)
      },
    },
  )
  assert.equal(result.code, 0, result.stderr)
}

test("다른 저장소의 같은 PR 번호는 각각 담당 메인에 연결하고 원래 작업의 제목을 보내지 않는다", async (t) =>
  fixture(t, ({ root, other, read, click, runs, sent }) => {
    const key = (dir: string) => inquiryKey("linked", "task", "one", 7, dir)
    const rows = read()
    assert.ok(rows[key(root)]?.token)
    const token = rows[key(other)]?.token
    assert.ok(token)
    assert.notEqual(token, rows[key(root)].token)
    runs[0] = "new"
    assert.equal(click(token), false)
    assert.equal(sent.length, 0)
    runs[0] = "remote"
    assert.equal(click(token), true)
    assert.equal(sent.length, 1)
    assert.ok(sent[0].includes("run:remote"))
    const record = readRequestStrict(other, 1)!
    assert.doesNotMatch(record.body, /발신 전용|비공개 이름/)
    assert.match(record.body, /PR #7/)
    assert.equal(readRequestStrict(root, 1), null)
    assert.match(read()[key(other)].text!, /R1/)
    assert.equal(read()[key(root)].text, undefined)
  }))

test("예약을 취소하거나 작업 공간이 바뀌면 발송하지 않는다", async (t) =>
  fixture(t, ({ read, click, cancel, live, sent }) => {
    const token = Object.values(read()).find((row) => row.token?.startsWith("schedule_"))?.token
    assert.ok(token)
    cancel()
    assert.equal(click(token), false)
    const worker = read()[inquiryKey("worker", "dispatch-a")].token!
    Atomics.store(live, 0, 1)
    assert.equal(click(worker), false)
    assert.equal(sent.length, 0)
  }))

test("예약과 담당 문의는 서로 다른 건으로 접수하며 예약 전문은 보내지 않는다", async (t) =>
  fixture(t, ({ root, read, click, sent }) => {
    const rows = read()
    const token = Object.values(rows).find((row) => row.token?.startsWith("schedule_"))?.token
    assert.ok(token)
    assert.equal(click(token), true)
    assert.equal(click(rows[inquiryKey("worker", "dispatch-a")].token!), true)
    assert.equal(sent.length, 2)
    assert.doesNotMatch(readRequestStrict(root, 1)!.body, /전송하지 않는 전문/)
    assert.match(readRequestStrict(root, 2)!.body, /dispatch-a/)
  }))

test("늦은 응답이 같은 번호의 새 답을 덮지 않고 다른 항목으로 답을 옮기지 않는다", () => {
  const window = inquiryWindow()
  const receipt = { topic: "주문", number: 1, version: 3, previous: 0, state: "closed" as const, toRun: "main" }
  window.control("key", { receipt, text: "완료" })
  assert.equal(window.control("key", { receipt: { ...receipt, version: 1, state: "delivered" }, text: "접수" }).text, "완료")
  assert.equal(window.control("key", { receipt: { ...receipt, topic: "다른 작업", version: 1 }, text: "다른 답" }).text, "다른 답")
})

test("열린 PR과 같은 PR의 막힘은 각 항목에 따로 접수하고 원본이 사라지면 보내지 않는다", async (t) =>
  fixture(t, ({ read, click, sent }) => {
    const url = "https://github.com/example/first"
    const pr = {
      url: url + "/pull/7",
      number: 7,
      updatedAt: "2025-01-01T00:00:00Z",
      title: "변경",
      state: "OPEN",
      mergeStateStatus: "DIRTY",
      reviewDecision: "CHANGES_REQUESTED",
      commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    }
    const nodes = [pr]
    const refreshPage = () => ({ code: 0, stderr: "", timedOut: false, stdout: JSON.stringify({ data: { repository: { url, pullRequests: { pageInfo: { hasNextPage: false }, nodes } } } }) })
    withOutside({ refreshPage }, () => {
      pr.reviewDecision = ""
      const conflictOnly = read()
      assert.ok(conflictOnly[inquiryKey("pr", pr.url)]?.token)
      assert.equal(conflictOnly[inquiryKey("warning", pr.url)], undefined)
      pr.reviewDecision = "CHANGES_REQUESTED"
      const rows = read()
      const token = rows[inquiryKey("pr", pr.url)]?.token
      const warning = rows[inquiryKey("warning", pr.url)]?.token
      assert.ok(token && warning)
      assert.equal(click(token), true)
      nodes.pop()
      assert.equal(click(warning), false)
      assert.equal(sent.length, 1)
      nodes.push(pr)
      pr.updatedAt = new Date().toISOString()
      assert.equal(read()[inquiryKey("warning", pr.url)], undefined)
      assert.equal(click(warning), false)
      pr.updatedAt = "2025-01-01T00:00:00Z"
      assert.equal(click(warning), true)
      pr.updatedAt = new Date().toISOString()
      assert.ok(Object.values(read()).some((r) => !r.token && r.text?.includes("R2 · 접수")))
      assert.equal(sent.length, 2)
    })
  }))

for (const remote of [false, true])
  test(remote ? "연결 카드 삭제 뒤 원래 PR 문의만 보이고 대상 저장소 권한을 잃으면 숨긴다" : "카드가 사라져도 문의 번호로 답을 읽고 동명 카드와 섞지 않으며 원본 권한을 잃으면 숨긴다", async (t) =>
    fixture(t, ({ root, other, read, click, sent, revoke }) => {
      const owner = remote ? other : root
      const title = "발신 전용 제목"
      const key = remote ? inquiryKey("linked", "task", "one", 7, other) : inquiryKey("item", "task", "2026-01-01T00:00:00Z", title)
      assert.ok(click(read()[key].token!))
      const board = join(root, ".orch/board.json")
      writeFileSync(board, '{"items":[]}')
      const detached = () =>
        Object.entries(read())
          .filter(([key]) => JSON.parse(key)[0] === "receipt")
          .map(([, row]) => row)
      assert.match(detached()[0]?.text ?? "", /R1 · 접수/)
      assert.equal(detached()[0].token, undefined)
      assert.ok(
        answerRequest(owner, 1, "done", null, remote ? "remote" : "local", new Date().toISOString(), {
          scopeVersion: 1,
          result: { merged_prs: [], deployment: "not_required", summary: "이전 문의 답변" },
          knowledge: { mode: "auto" },
        }).ok,
      )
      const createdAt = "2027-01-01T00:00:00Z"
      writeFileSync(board, JSON.stringify({ items: [{ id: "task", createdAt, title, status: "doing", details: ["1. 확인"] }] }))
      assert.match(detached()[0]?.text ?? "", /R1 · 답변 · 이전 문의 답변/)
      assert.equal(read()[inquiryKey("item", "task", createdAt, title)].text, undefined)
      revoke(owner)
      assert.doesNotMatch(JSON.stringify(read()), /이전 문의 답변/)
      assert.equal(sent.length, 1)
    }),
  )

test("종료 시각이 있어도 끊긴 담당에는 문의하고 종료 시각이 없는 완료 담당은 제외한다", async (t) =>
  fixture(t, ({ root, read, click, sent }) => {
    const workers = [
      { dispatch: "lost", worktree: "one", status: "lost", endedAt: "2026-01-02T00:00:00Z" },
      { dispatch: "done", worktree: "two", status: "done" },
    ]
    writeFileSync(join(root, ".orch/board.json"), JSON.stringify({ items: [{ id: "task", title: "상품", status: "doing", workers, details: [] }] }))
    const rows = read()
    assert.equal(rows[inquiryKey("worker", "done")], undefined)
    assert.equal(click(rows[inquiryKey("worker", "lost")].token!), true)
    assert.equal(sent.length, 1)
  }))

test("앞선 저장소의 기록이 손상되어도 다른 저장소의 연결 PR에는 문의한다", async (t) =>
  fixture(t, ({ root, other, read, click, sent }) => {
    requestsDir(root).read((dir) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "R1.json"), "{")
    })
    const key = inquiryKey("linked", "task", "one", 7, other)
    assert.equal(click(read()[key].token!), true)
    assert.equal(sent.length, 1)
    assert.ok(sent[0].includes("run:remote"))
  }))

test("GitHub의 충돌이 그대로여도 클라우드가 고치기 시작하면 막힘 문의를 거둔다", () => {
  const at = "2025-01-01T00:00:00Z"
  const [pr] = parsePullRequests(JSON.stringify([{ number: 7, updatedAt: at, mergeStateStatus: "DIRTY", reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: [] }]))
  const fixing = { sessions: [{ pr: 7, problems: { conflict: { state: "sent", at } } }] }
  const now = Date.parse("2026-01-01T00:00:00Z")
  assert.ok(isStuckPull(pr, openPrStatus(pr, null, null), null, now))
  assert.equal(isStuckPull(pr, openPrStatus(pr, null, fixing), fixing, now), false)
})
