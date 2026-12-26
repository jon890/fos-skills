// 루프 단계 steps/requests.ts(답 없는 요청 알림, 자동 완료 다시 보내기)를 임시 저장소와 가짜 orca, 가짜 git 으로 본다.
// 자식 프로세스를 띄우지 않고 Orca 에도 닿지 않는다. 저장소는 `.git` 폴더 하나로 둔다(tests/helpers/repo-git.ts).
import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { withGitTop } from "../../../../../modules/work-board/path.ts"
import { withRun, withRunAsync } from "../../lib/proc.ts"
import type { RunOptions, RunResult } from "../../lib/proc.ts"
import { fakePs } from "../../../tests/helpers/fake-ps.ts"
import { repoGit, repoTop } from "../../../tests/helpers/repo-git.ts"
import { notifyUnacked } from "./requests.ts"
import { setLogFile } from "./shared.ts"
import type { StepContext, StepState } from "./context.ts"
import { answerRequest, changeRequestScope, finishDeliveryRequest, readRequestStrict, recordRequestPr, startRequestFinish } from "../../lib/coordinator/requests.ts"

const say = (value: unknown, code = 0): RunResult => ({ code, stdout: `${JSON.stringify(value)}\n`, stderr: "", timedOut: false })
let refused: string[][] = []
const refuse = (argv: string[]): RunResult => (refused.push(argv), { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false })

// orca.json 의 상태로 답하는 가짜 orca. 보낸 알림은 sends.jsonl 에 적는다
function fakeOrca(argv: string[]): RunResult {
  const st = JSON.parse(readFileSync(join(tmp, "orca.json"), "utf8"))
  if (argv[1] === "run-list") return say({ ok: true, result: { runs: st.runs || [] } })
  if (argv[0] === "terminal" && argv[1] === "list") return say({ ok: true, result: { terminals: st.terminals || [] } })
  if (argv[1] === "send" && !st.send_fails) {
    appendFileSync(join(tmp, "sends.jsonl"), JSON.stringify(argv) + "\n")
    return say({ ok: true, result: { message: { id: "m" } } })
  }
  return say({ ok: false, error: { code: "x", message: "offline" } }, 1)
}

const runner = (argv: string[], opts: RunOptions = {}): RunResult => (argv[0] === process.env.ORCA ? fakeOrca(argv.slice(1)) : repoGit(fakePs(refuse))(argv, opts))

// 테스트 본문을 가짜 실행과 보드 위치(.git 폴더로 찾는다) 안에서 돌린다
function world(body: () => Promise<void> | void): () => Promise<void> {
  return async () => {
    await withRun(runner, () =>
      withRunAsync(
        async (argv, opts) => runner(argv, opts),
        () => withGitTop((cwd) => repoTop(cwd) ?? "", body),
      ),
    )
  }
}

type Json = Record<string, any>
let tmp: string
let repo: string
const saved = { ORCA: process.env.ORCA, ORCH_DIR: process.env.ORCH_DIR, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES }

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "loop-requests-")))
  repo = join(tmp, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  refused = []
  writeFileSync(join(tmp, "orca.json"), JSON.stringify({ runs: [{ id: "rA", coordinator_handle: "tA" }], terminals: [{ handle: "tA", agentIdentity: "claude" }] }))
  process.env.ORCA = join(tmp, "orca")
  process.env.GIT_CEILING_DIRECTORIES = tmp
  delete process.env.ORCH_DIR
})
afterEach(() => {
  assert.deepEqual(refused, [], "가짜가 모르는 명령을 부르지 않는다")
  rmSync(tmp, { recursive: true, force: true })
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function record(fields: Json): string {
  const file = join(repo, ".orch/state/requests/R1.json")
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(
    file,
    JSON.stringify({
      id: "R1",
      number: 1,
      repo,
      title: "정리",
      body: "b",
      state: "sent",
      reason: null,
      from: { repo, run: "rA", terminal: null },
      to_run: "rB",
      updated_at: fields.created_at,
      ack_notice_at: null,
      board: { to: "req-1", from: null },
      history: [{ at: fields.created_at, state: "sent", reason: null, run: "rA" }],
      ...fields,
    }),
  )
  return file
}

function sends(): string[][] {
  const file = join(tmp, "sends.jsonl")
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
}

const ctx = () => ({ repo, requestAckSec: 1800, primary: "rB", previous: {} }) as unknown as StepContext
const state = {} as StepState

test(
  "마무리가 본 범위를 바꾼 뒤에는 옛 마무리가 보드를 닫지 않는다",
  world(async () => {
    const file = record({ created_at: new Date().toISOString(), state: "accepted", delivery_id: "approval", delivery_state: "delivered", response_version: 1 })
    const before = readRequestStrict(repo, 1)!
    assert.ok(changeRequestScope(repo, 1, { kind: "propose", id: "p", scopeVersion: 1, body: "새 범위", senderRepo: repo, senderRun: "rA" }).ok)
    assert.ok(changeRequestScope(repo, 1, { kind: "answer", id: "p", decision: "accepted", reason: "검토했다" }).ok)
    assert.ok(changeRequestScope(repo, 1, { kind: "apply", scopeVersion: 2 }).ok)
    const stale = finishDeliveryRequest(before, "PR 마무리", "rB", () => assert.fail("옛 범위로 보드를 닫았다"))
    assert.equal(stale?.ok, false)
    assert.match(stale && !stale.ok ? stale.line : "", /REQUEST-SCOPE-VERSION-MISMATCH/)
    await notifyUnacked(ctx(), state)
    await notifyUnacked(ctx(), state)
    assert.deepEqual(
      sends().map((message) => message[message.indexOf("--to") + 1]),
      ["run:rB", "run:rA"],
    )
    assert.equal(JSON.parse(readFileSync(file, "utf8")).state, "accepted")
  }),
)

test(
  "외부 완료 훅을 기다리는 동안에는 현재 범위와 종료 상태를 바꾸지 못한다",
  world(() => {
    const at = new Date().toISOString()
    record({ created_at: at, state: "accepted", delivery_id: "approval", delivery_state: "delivered", response_version: 1 })
    const before = readRequestStrict(repo, 1)!
    recordRequestPr(before, { url: "https://github.example.com/a/b/pull/1", merge_commit: "merge", deployment: "not_required", deploy_commit: null })
    assert.ok(changeRequestScope(repo, 1, { kind: "propose", id: "p", scopeVersion: 1, body: "새 범위", senderRepo: repo, senderRun: "rA" }).ok)
    const accept = { kind: "answer", id: "p", decision: "accepted", reason: "검토했다" } as const
    const finishing = startRequestFinish(before, true)
    assert.ok(finishing.release, finishing.line)
    try {
      const answer = changeRequestScope(repo, 1, accept)
      assert.equal(!answer.ok && answer.code, "REQUEST-FINISHING")
      const failed = answerRequest(repo, 1, "fail", "중단", "rB", at, { knowledge: { mode: "person", ids: [], none: "점검했다" } })
      assert.equal(!failed.ok && failed.line, "REQUEST-FINISHING R1")
    } finally {
      finishing.release()
    }
    assert.ok(changeRequestScope(repo, 1, accept).ok)
    assert.equal(readRequestStrict(repo, 1)?.scope_version, 2)
  }),
)

test(
  "받음 답 없이 기한이 지난 요청은 보낸 Run 에 한 번만 알린다",
  world(async () => {
    const file = record({ created_at: new Date(Date.now() - 31 * 60_000).toISOString() })
    assert.deepEqual((await notifyUnacked(ctx(), state)).errors, {})
    assert.equal(sends().length, 1)
    const sent = sends()[0]
    assert.equal(sent[sent.indexOf("--to") + 1], "run:rA")
    assert.match(sent[sent.indexOf("--payload") + 1], /REQUEST-NO-ACK/)
    assert.match(sent[sent.indexOf("--body") + 1], /REQ1 「정리」/)
    assert.match(sent[sent.indexOf("--subject") + 1], /REQ1 「정리」/)
    assert.ok(JSON.parse(readFileSync(file, "utf8")).ack_notice_at)
    await notifyUnacked(ctx(), state)
    assert.equal(sends().length, 1)
  }),
)

test(
  "메인이 맡은 저장소의 답 없는 요청도 그 메인의 루프가 알린다",
  world(async () => {
    // repo 에는 메인이 없고, hub 의 메인이 설정 pipeline.main_repos 로 repo 를 맡는다
    const file = record({ created_at: new Date(Date.now() - 31 * 60_000).toISOString() })
    const hub = join(tmp, "hub")
    mkdirSync(join(hub, ".orch"), { recursive: true })
    mkdirSync(join(hub, ".git"))
    writeFileSync(join(hub, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: ["../repo"] } }))
    await notifyUnacked({ ...ctx(), repo: hub } as StepContext, state)
    assert.equal(sends().length, 1)
    assert.match(sends()[0][sends()[0].indexOf("--payload") + 1], /REQUEST-NO-ACK/)
    assert.ok(JSON.parse(readFileSync(file, "utf8")).ack_notice_at)
  }),
)

test(
  "같은 저장소를 맡은 다른 메인의 루프는 남이 받은 요청을 건드리지 않는다",
  world(async () => {
    const file = record({ created_at: new Date(Date.now() - 31 * 60_000).toISOString() })
    const hub = join(tmp, "hub2")
    mkdirSync(join(hub, ".orch"), { recursive: true })
    mkdirSync(join(hub, ".git"))
    writeFileSync(join(hub, ".orch/config.json"), JSON.stringify({ pipeline: { main_repos: ["../repo"] } }))
    // 요청은 rB 가 받았다. rC 의 루프는 rB 가 끝났어도 이어 맡을 메인으로 정해지지 않으면 보내지 않는다
    await notifyUnacked({ ...ctx(), repo: hub, primary: "rC" } as StepContext, state)
    assert.equal(sends().length, 0)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).ack_notice_at, null)
  }),
)

test(
  "기한 전이거나 이미 답한 요청은 알리지 않는다",
  world(async () => {
    record({ created_at: new Date(Date.now() - 10 * 60_000).toISOString() })
    await notifyUnacked(ctx(), state)
    record({ created_at: new Date(Date.now() - 60 * 60_000).toISOString(), state: "accepted" })
    await notifyUnacked(ctx(), state)
    assert.equal(sends().length, 0)
  }),
)

test(
  "보내지 못하면 표시하지 않아 다음 틱이 다시 보낸다",
  world(async () => {
    const file = record({ created_at: new Date(Date.now() - 31 * 60_000).toISOString() })
    writeFileSync(join(tmp, "orca.json"), JSON.stringify({ runs: [], terminals: [], send_fails: true }))
    await notifyUnacked(ctx(), state)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).ack_notice_at, null)
  }),
)

test(
  "마무리가 보내지 못한 자동 완료는 다음 틱에 다시 보낸다",
  world(async () => {
    const at = new Date().toISOString()
    const file = record({ created_at: at, state: "accepted", pending_done: { reason: "PR #7 마무리 FINISH-DONE", at } })
    await notifyUnacked(ctx(), state)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(saved.state, "done")
    assert.equal(saved.pending_done, null)
    assert.equal(saved.result.summary, "지식 후보:\n- 지식 후보 기록 없음")
    assert.match(sends()[0][sends()[0].indexOf("--payload") + 1], /REQUEST-DONE/)
  }),
)

test(
  "보드 파일이 깨졌고 후보 폴더에 깨진 파일만 있어도 루프의 자동 완료는 닫히고 지식 후보 기록 없음이 남는다",
  world(async () => {
    const at = new Date().toISOString()
    const file = record({ created_at: at, state: "accepted", pending_done: { reason: "PR #7 마무리 FINISH-DONE", at } })
    const boardFile = join(repo, ".orch/board.json")
    mkdirSync(dirname(boardFile), { recursive: true })
    writeFileSync(boardFile, "{ 깨진 json")
    mkdirSync(join(repo, ".orch/knowledge"), { recursive: true })
    writeFileSync(join(repo, ".orch/knowledge/2026-12-14-aaaaaaaa.md"), "머리 없는 파일\n")
    await notifyUnacked(ctx(), state)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(saved.state, "done")
    assert.equal(saved.result.summary, "지식 후보:\n- 지식 후보 기록 없음")
  }),
)

test(
  "현재 메인이 미발송 요청과 늦게 생긴 보드를 같은 번호로 복구한다",
  world(async () => {
    const at = new Date().toISOString()
    const file = record({ created_at: at, delivery_id: "approval", delivery_state: "pending", response_version: 1, board: { to: "req-repo-1", from: null, pending: ["to"] } })
    const boardFile = join(repo, ".orch/board.json")
    const running = { runs: [{ id: "rA", coordinator_handle: "tA" }], terminals: [{ handle: "tA", agentIdentity: "claude" }] }
    writeFileSync(join(tmp, "orca.json"), JSON.stringify({ ...running, send_fails: true }))
    await notifyUnacked(ctx(), state)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).response_version, 1)
    mkdirSync(dirname(boardFile), { recursive: true })
    writeFileSync(boardFile, '{"items":[]}')
    writeFileSync(join(tmp, "orca.json"), JSON.stringify(running))
    await notifyUnacked({ ...ctx(), primary: "rNew" }, state)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(saved.id, "R1")
    assert.equal(saved.delivery_state, "delivered")
    assert.equal(saved.to_run, "rNew")
    assert.ok(saved.response_version > 1)
    assert.deepEqual(saved.board.pending, [])
    assert.equal(sends()[0][sends()[0].indexOf("--to") + 1], "run:rNew")
    // 보드에 쓴 직후 종료되어 요청 파일의 보드 표시만 예전 상태인 경우
    writeFileSync(file, JSON.stringify({ ...saved, board: { ...saved.board, pending: ["to"] } }))
    await notifyUnacked(ctx(), state)
    await notifyUnacked(ctx(), state)
    const items: Json[] = JSON.parse(readFileSync(boardFile, "utf8")).items
    assert.deepEqual(
      items.map((item) => item.id),
      ["req-repo-1"],
    )
    assert.equal(items[0].details.filter((line: Json) => line.text.includes("요청 보냄")).length, 1)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).board.pending, [])
    assert.equal(sends().length, 1)

    // 메시지를 보낸 직후 전송 확인을 기록하기 전에 끊기면 알림만 중복될 수 있다.
    const last = JSON.parse(readFileSync(file, "utf8"))
    writeFileSync(file, JSON.stringify({ ...last, delivery_state: "pending" }))
    await notifyUnacked({ ...ctx(), primary: "rNew" }, state)
    assert.deepEqual(
      sends().map((args) => JSON.parse(args[args.indexOf("--payload") + 1]).request),
      ["R1", "R1"],
    )
    assert.equal(JSON.parse(readFileSync(boardFile, "utf8")).items.length, 1)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).delivery_state, "delivered")
  }),
)

test(
  "받는 메인의 답은 Orca 장애 중에도 저장되고 닫힌 요청의 알림을 다음 틱에 보낸다",
  world(async () => {
    const at = new Date().toISOString()
    const file = record({ created_at: at, delivery_id: "approval", delivery_state: "pending", response_version: 1, board: { to: "req-repo-1", from: null, pending: ["to"] } })
    const boardFile = join(repo, ".orch/board.json")
    mkdirSync(dirname(boardFile), { recursive: true })
    writeFileSync(boardFile, '{"items":[]}')
    const running = { runs: [{ id: "rA", coordinator_handle: "tA" }], terminals: [{ handle: "tA", agentIdentity: "claude" }] }
    writeFileSync(join(tmp, "orca.json"), JSON.stringify({ ...running, send_fails: true }))
    const done = answerRequest(repo, 1, "done", "처리 끝", "rB", at, {
      scopeVersion: 1,
      result: { merged_prs: [], deployment: "not_required", summary: "설정을 확인했다" },
      knowledge: { mode: "person", ids: [], none: "점검했다" },
    })
    assert.equal(done.ok, true)
    assert.match(done.ok ? (done.pending ?? "") : "", /offline/)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(saved.state, "done")
    assert.equal(saved.delivery_state, "delivered")
    assert.equal(saved.reason, "처리 끝")
    assert.equal(saved.pending_replies.length, 1)
    assert.equal(JSON.parse(readFileSync(boardFile, "utf8")).items[0].status, "done")
    writeFileSync(join(tmp, "orca.json"), JSON.stringify(running))
    await notifyUnacked(ctx(), state)
    await notifyUnacked(ctx(), state)
    const after = JSON.parse(readFileSync(file, "utf8"))
    assert.deepEqual(after.pending_replies, [])
    assert.equal(after.response_version, saved.response_version)
    assert.equal(sends().length, 1)
    assert.match(sends()[0][sends()[0].indexOf("--payload") + 1], /REQUEST-DONE/)
  }),
)

test(
  "같은 분에 같은 이유로 다시 보류해도 보드의 마지막 요청 상태가 보류로 남는다",
  world(() => {
    const at = new Date().toISOString()
    record({ created_at: at, delivery_id: "approval", delivery_state: "delivered", response_version: 1, board: { to: "req-repo-1", from: null, pending: ["to"] } })
    const boardFile = join(repo, ".orch/board.json")
    mkdirSync(dirname(boardFile), { recursive: true })
    writeFileSync(boardFile, '{"items":[]}')
    assert.equal(answerRequest(repo, 1, "hold", "검토 중", "rB", at, { knowledge: { mode: "person", ids: [], none: "점검했다" } }).ok, true)
    assert.equal(answerRequest(repo, 1, "accept", null, "rB", at, { knowledge: { mode: "person", ids: [], none: "점검했다" } }).ok, true)
    assert.equal(answerRequest(repo, 1, "hold", "검토 중", "rB", at, { knowledge: { mode: "person", ids: [], none: "점검했다" } }).ok, true)
    assert.match(JSON.parse(readFileSync(boardFile, "utf8")).items[0].details.at(-1).text, /요청 보류: 검토 중$/)
  }),
)

test(
  "전달 미확인인 일반 요청은 다음 틱에 다시 보내고 확인되면 전달 칸을 지운다",
  world(async () => {
    const at = new Date().toISOString()
    const file = record({ created_at: at, delivery_state: "pending", board: { to: "req-repo-1", from: null, pending: ["to"] } })
    const boardFile = join(repo, ".orch/board.json")
    mkdirSync(dirname(boardFile), { recursive: true })
    writeFileSync(boardFile, '{"items":[]}')
    await notifyUnacked(ctx(), state)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(saved.delivery_state, undefined)
    assert.equal(sends().length, 1)
    assert.match(sends()[0][sends()[0].indexOf("--payload") + 1], /"kind":"REQUEST"/)
    assert.equal(JSON.parse(readFileSync(boardFile, "utf8")).items[0].id, "req-repo-1")
    await notifyUnacked(ctx(), state)
    assert.equal(sends().length, 1)
  }),
)

test(
  "보드 파일이 없어도 전달이 확인되면 응답 버전을 올린다",
  world(async () => {
    const at = new Date().toISOString()
    const file = record({ created_at: at, delivery_state: "pending", response_version: 1, board: { to: "req-repo-1", from: null, pending: ["to"] } })
    await notifyUnacked(ctx(), state)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(saved.delivery_state, undefined)
    assert.equal(saved.response_version, 2)
    assert.equal(sends().length, 1)
    await notifyUnacked(ctx(), state)
    assert.equal(sends().length, 1)
  }),
)

test(
  "전달 미확인 요청의 다시 보내기가 거절돼도 기록을 지우지 않는다",
  world(async () => {
    const at = new Date().toISOString()
    const file = record({ created_at: at, delivery_state: "pending", board: { to: "req-repo-1", from: null, pending: ["to"] } })
    writeFileSync(join(tmp, "orca.json"), JSON.stringify({ runs: [], terminals: [], send_fails: true }))
    await notifyUnacked(ctx(), state)
    await notifyUnacked(ctx(), state)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(saved.delivery_state, "pending")
    assert.equal(existsSync(file), true)
  }),
)

test(
  "Run 없는 세션이 보낸 요청은 답 없음 알림을 보내지 않고 알린 것으로만 표시한다",
  world(async () => {
    const file = record({ created_at: new Date(Date.now() - 31 * 60_000).toISOString(), from: { repo, run: null, terminal: null } })
    assert.deepEqual((await notifyUnacked(ctx(), state)).errors, {})
    assert.equal(sends().length, 0)
    assert.ok(JSON.parse(readFileSync(file, "utf8")).ack_notice_at)
  }),
)

test(
  "공개 지식 요청은 보드 카드와 받는 메인 알림 없이 전달로 적고, 공개 층 처리가 받기 여부를 보낸 쪽에 답한다",
  world(async () => {
    const at = new Date(Date.now() - 3 * 3600_000).toISOString()
    const file = record({ created_at: at, delivery_id: "knowledge-public-2026-12-16-1", delivery_state: "pending", response_version: 1, board: { to: "req-repo-1", from: null, pending: ["to"] } })
    await notifyUnacked(ctx(), state)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    assert.deepEqual([saved.delivery_state, saved.to_run, saved.board.pending], ["delivered", "rB", []])
    assert.equal(existsSync(join(repo, ".orch/board.json")), false, "보드에 카드를 만들지 않는다")
    // 받는 저장소에 공개 지식 송신 저장소 목록이 없어 보류로 답한다. 받는 메인에게 요청 알림은 보내지 않는다
    assert.equal(saved.state, "held")
    assert.deepEqual(
      sends().map((message) => message[message.indexOf("--to") + 1]),
      ["run:rA"],
    )
    await notifyUnacked(ctx(), state)
    assert.equal(sends().length, 1, "다음 틱에 같은 답이나 미확인 알림을 다시 보내지 않는다")
  }),
)

test(
  "요청 하나를 처리하다 예외가 나도 뒤 요청은 이어서 알리고 이유를 남긴다",
  world(async () => {
    const old = new Date(Date.now() - 31 * 60_000).toISOString()
    const file = record({ created_at: old })
    writeFileSync(file.replace("R1.json", "R2.json"), JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), id: "R2", number: 2 }))
    record({ created_at: old, state: "accepted", pending_done: { reason: "PR #7 마무리 FINISH-DONE", at: old } })
    // 잠금 자리가 폴더라 R1 의 자동 완료가 잠금을 잡지 못하고 예외로 끝난다
    mkdirSync(`${file}.lock`)
    const { errors } = await notifyUnacked(ctx(), state)
    assert.equal(sends().length, 1)
    assert.match(sends()[0][sends()[0].indexOf("--payload") + 1], /REQUEST-NO-ACK/)
    assert.match(String(errors.requests), /R1/)
  }),
)

test(
  "공개 지식 처리의 줄은 할 일을 붙여 로그에 한 번 쓴다",
  world(async () => {
    record({ created_at: new Date().toISOString(), state: "held", delivery_id: "knowledge-public-2026-12-16-1", delivery_state: "delivered", response_version: 1 })
    setLogFile(join(repo, ".orch/state/loop.log"))
    try {
      await notifyUnacked(ctx(), state)
    } finally {
      setLogFile(null)
    }
    const lines = readFileSync(join(repo, ".orch/state/loop.log"), "utf8")
      .split("\n")
      .filter((line) => line.includes("KNOWLEDGE-PUBLIC"))
    assert.equal(lines.length, 1)
    assert.match(lines[0], /KNOWLEDGE-PUBLIC-HOLD R1 .* 다음: /)
  }),
)

test(
  "보낸 저장소의 설정이 깨져 쓰지 못한 일반 요청의 보드는 이유를 로그에 쓰고, 고친 다음 틱에 답 알림 없이 쓴다",
  world(async () => {
    const at = new Date().toISOString()
    const sender = join(tmp, "sender")
    const config = join(sender, ".orch/config.json")
    const boardFile = join(sender, ".orch/board.json")
    mkdirSync(join(sender, ".git"), { recursive: true })
    mkdirSync(dirname(config))
    writeFileSync(config, "{")
    writeFileSync(boardFile, JSON.stringify({ items: [{ id: "req-repo-1", title: "정리", status: "wait" }] }))
    const file = record({ created_at: at, state: "accepted", from: { repo: sender, run: "rA", terminal: null }, board: { to: "req-repo-1", from: "req-repo-1", pending: [] } })
    assert.equal(answerRequest(repo, 1, "fail", "되돌렸다", "rB", at, { knowledge: { mode: "auto" } }).ok, true)
    const log = join(repo, ".orch/state/loop.log")
    setLogFile(log)
    try {
      await notifyUnacked(ctx(), state)
      assert.match(readFileSync(log, "utf8"), /BOARD-FAIL \S+\/sender req-repo-1 설정 파일을 읽지 못했다/)
      writeFileSync(config, "{}")
      await notifyUnacked(ctx(), state)
    } finally {
      setLogFile(null)
    }
    assert.equal(JSON.parse(readFileSync(boardFile, "utf8")).items[0].status, "done")
    assert.equal(JSON.parse(readFileSync(file, "utf8")).board.retry, undefined)
    assert.equal(sends().length, 1)
  }),
)
