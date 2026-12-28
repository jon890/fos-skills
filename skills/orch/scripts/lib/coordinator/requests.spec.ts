// lib/coordinator/requests.ts 의 등록, 다시 보내기, 범위, 답, 완료 조건을 임시 저장소 둘과 가짜 orca, ps 로 본다. 프로세스를 띄우지 않는다.
// 명령(orch request)의 계약은 request/request.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { fakePs } from "../../../tests/helpers/fake-ps.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import type { RequestAction } from "../../core/main-coordinator.ts"
import { followupsFile } from "../advance/followups.ts"
import { boardWriteSeam } from "../board/board-file.ts"
import { receiveIgnored } from "../board/board-follow-state.ts"
import type { RunResult } from "../proc.ts"
import { registerRun } from "./loop.ts"
import {
  answerRequest,
  archivableRequests,
  archiveRequest,
  changeRequestScope,
  closeAnswered,
  deliveryRequestItems,
  finishDeliveryRequest,
  forgetRequest,
  markPendingDone,
  newRecord,
  openRequest,
  readRequest,
  readRequestReport,
  readRequestStrict,
  recordRequestPr,
  registerDelivery,
  requestOfItem,
  requestOfPr,
  requestsDir,
  retryDelivery,
  startRequestFinish,
  writeRequest,
  type AnswerResult,
  type PrEvidence,
  type RequestRecord,
  type RequestResult,
} from "./requests.ts"

let tmp: string, sender: string, receiver: string
let sends: string[][]
// 보낸 Run(rS)과 받는 메인(rR)의 터미널은 살아 있다. outcome 은 받는 Run 과 알림 종류를 보고 보내기의 결과를 정한다
let outcome: (to: string, kind: string) => "ok" | "fail" | "timeout"
// Run 목록을 이만큼 읽은 뒤에는 읽기가 실패한다
let runLists: number

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "requests-")))
  sender = join(tmp, "sender")
  receiver = join(tmp, "receiver")
  sends = []
  outcome = () => "ok"
  runLists = Infinity
  for (const repo of [sender, receiver]) {
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch/board.json"), '{"items":[]}')
  }
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

const reply = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
const offline: RunResult = { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "x", message: "offline" } }), stderr: "", timedOut: false }
const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]
// 받는 Run 과 알림 종류
const noticeOf = (argv: string[]): [string, string] => [after(argv, "--to").replace("run:", ""), JSON.parse(after(argv, "--payload")).kind]
const notices = () => sends.map((argv) => noticeOf(argv).join(" "))

async function world(work: () => void): Promise<void> {
  const done = await inProcess(() => (work(), 0), {
    cwd: sender,
    env: { ORCA: "fake-orca", ORCH_DIR: undefined },
    runner: (argv, opts, refuse) => {
      if (argv[0] !== "fake-orca") return repoGit(fakePs(refuse))(argv, opts)
      if (argv.includes("run-list") && runLists-- <= 0) return offline
      if (argv.includes("run-list")) return reply({ runs: ["S", "R"].map((name) => ({ id: `r${name}`, coordinator_handle: `t${name}` })) })
      if (argv[1] === "terminal") return reply({ terminals: ["tS", "tR"].map((handle) => ({ handle, agentIdentity: "claude" })) })
      if (!argv.includes("send")) return refuse(argv, opts)
      const result = outcome(...noticeOf(argv))
      if (result === "timeout") return { code: 1, stdout: "", stderr: "", timedOut: true }
      if (result === "fail") return offline
      sends.push(argv)
      return reply({ message: { id: "m" } })
    },
  })
  assert.equal(done.code, 0, done.stderr)
}

const at = "2026-12-20T00:00:00.000Z"
const plain = () => newRecord({ repo: receiver, number: 1, title: "로그인 고침", body: "본문", from: { repo: sender, run: null, terminal: null }, toRun: "rOld", now: at })

test("전달 미확인이던 일반 요청을 새 메인에게 보냈으면 기록의 받은 메인도 그 Run 이다", () =>
  world(() => {
    openRequest(plain(), () => ({ ok: false, error: "시간 초과", unconfirmed: true }))
    assert.equal(retryDelivery(receiver, 1, "rNew").error, undefined)
    assert.equal(sends[0][sends[0].indexOf("--to") + 1], "run:rNew")
    assert.equal(readRequest(receiver, 1)?.to_run, "rNew", "옛 Run 이 남으면 답할 권한과 답 없음 알림이 끝난 메인을 가리킨다")
  }))

// 전송 식별자가 있는 연동 요청. 받는 메인에게 전달됐고 보드에도 반영된 상태에서 시작한다
function linked(fields: Partial<RequestRecord> = {}): RequestRecord {
  const base = newRecord({ repo: receiver, number: 1, title: "로그인 고침", body: "본문", from: { repo: sender, run: "rS", terminal: null }, toRun: "rR", now: at })
  const record: RequestRecord = { ...base, board: { ...base.board, pending: [] }, delivery_id: "d1", delivery_state: "delivered", response_version: 1, pending_replies: [], ...fields }
  writeRequest(record)
  return record
}

const now = () => readRequestStrict(receiver, 1)!
const event = (state: RequestRecord["state"], reason: string | null = null) => ({ at, state, reason, run: "rR" })

const pr = (number: number, fields: Partial<PrEvidence> = {}): PrEvidence => ({
  url: `https://github.example.com/a/b/pull/${number}`,
  merge_commit: `c${number}`,
  deployment: "not_required",
  deploy_commit: null,
  ...fields,
})

const deployed = (number: number, fields: Partial<PrEvidence> = {}) => pr(number, { deployment: "success", deploy_commit: `c${number}`, ...fields })

const result = (prs: number[], deployment: RequestResult["deployment"] = "not_required", summary: string | null = "끝냈다"): RequestResult => ({
  merged_prs: prs.map((number) => pr(number).url),
  deployment,
  summary,
})

type Given = Partial<Parameters<typeof answerRequest>[6]>

function answer(action: RequestAction, reason: string | null = null, given: Given = {}): AnswerResult {
  return answerRequest(receiver, 1, action, reason, "rR", at, { knowledge: { mode: "auto" }, ...given })
}

// 답이 막힌 이유 코드. 받았으면 상태다
const verdict = (answered: AnswerResult | null) => (answered === null ? null : answered.ok ? answered.record.state : answered.line.split(" ")[0])

const propose = (id: string, scopeVersion = 1, body = "새 범위", from: { repo: string; run: string | null } = { repo: sender, run: "rS" }) =>
  changeRequestScope(receiver, 1, { kind: "propose", id, scopeVersion, body, senderRepo: from.repo, senderRun: from.run })

const decide = (id: string, decision: "accepted" | "rejected", reason = "검토했다") => changeRequestScope(receiver, 1, { kind: "answer", id, decision, reason })
const code = (changed: ReturnType<typeof changeRequestScope>) => (changed.ok ? "ok" : changed.code)

const board = (repo: string): { items: Record<string, any>[] } => JSON.parse(readFileSync(join(repo, ".orch/board.json"), "utf8"))
const setBoard = (repo: string, items: object[]) => writeFileSync(join(repo, ".orch/board.json"), JSON.stringify({ items }))

const saveRaw = (name: string, value: unknown) =>
  requestsDir(receiver).write((dir) => (mkdirSync(dirname(join(dir, name)), { recursive: true }), writeFileSync(join(dir, name), JSON.stringify(value))))

const transmission = (fields: { title?: string; repo?: string } = {}) =>
  registerDelivery({ repo: receiver, title: fields.title ?? "로그인 고침", body: "본문", from: { repo: fields.repo ?? sender, run: "rS", terminal: null }, deliveryId: "d1" }, () => "rR")

test("다음 번호의 기록이 없거나 이미 쓴 번호를 가리키면 새 전송을 받지 않고 있던 요청을 덮지 않는다", () =>
  world(() => {
    linked({ id: "R5", number: 5, delivery_id: "old", title: "먼저 받은 일" })
    assert.throws(() => transmission(), /요청 번호 기록/)
    saveRaw("seq.json", { next: 5 })
    assert.throws(() => transmission(), /요청 번호 기록/)
    assert.equal(readRequestStrict(receiver, 5)?.title, "먼저 받은 일")
    assert.equal(readRequest(receiver, 1), null, "번호를 처음부터 다시 쓰지 않는다")
  }))

test("받은 요청이 없어도 손상된 번호 기록에서 1 번부터 다시 세지 않는다", () =>
  world(() => {
    saveRaw("seq.json", { next: 0 })
    assert.throws(() => transmission(), /손상됐다/)
  }))

test("끝난 요청 보관본이 깨졌으면 빈 보관본으로 보고 새 요청을 만들지 않는다", () =>
  world(() => {
    saveRaw("seq.json", { next: 4 })
    saveRaw("closed.json", [])
    assert.throws(() => transmission(), /보관본이 손상됐다/)
  }))

test("전송 식별자가 같아도 보낸 저장소나 받는 저장소가 다르면 다른 요청이고, 제목만 달라도 같은 전송이 아니다", () =>
  world(() => {
    assert.equal(transmission().kind, "created")
    assert.deepEqual([transmission().kind, transmission({ title: "결제 고침" }).kind], ["existing", "conflict"])
    const other = transmission({ repo: join(tmp, "other") })
    assert.deepEqual([other.kind, other.record.id], ["created", "R2"])
    saveRaw("R1.json", { ...now(), repo: join(tmp, "moved") })
    assert.deepEqual([transmission().kind, readRequest(receiver, 3)?.title], ["created", "로그인 고침"], "다른 저장소가 받은 기록을 제 것으로 답하지 않는다")
  }))

test("파일 이름과 번호가 다르거나 칸이 깨진 연동 요청에는 답하지 않고 알림도 보내지 않는다", () =>
  world(() => {
    const good = linked({ state: "accepted" })
    for (const broken of [{ id: "R2" }, { number: 2 }, { history: [] }]) {
      saveRaw("R1.json", { ...good, ...broken })
      assert.throws(() => answer("hold", "이유"), /손상됐다/, JSON.stringify(broken))
    }
    assert.deepEqual(sends, [])
  }))

test("전달을 확인하지 못한 일반 요청에 메인이 답하면 새 요청 알림을 다시 보내지 않는다", () =>
  world(() => {
    openRequest(plain(), () => ({ ok: false, error: "시간 초과", unconfirmed: true }))
    assert.equal(verdict(answer("accept")), "accepted")
    assert.equal(now().delivery_state, undefined, "답이 전달의 확인이다")
    writeRequest({ ...now(), delivery_state: "pending" })
    retryDelivery(receiver, 1, "rR")
    assert.deepEqual(notices(), [], "옛 표시가 남은 기록도 이미 답했으면 새 요청이 아니다")
  }))

test("받는 메인이 없으면 새 요청을 보내지 않고 전달을 기다린다", () =>
  world(() => {
    for (const record of [
      linked({ delivery_state: "pending" }),
      linked({ delivery_id: "knowledge-public-2026-12-20-1", delivery_state: "pending" }),
      { ...plain(), delivery_state: "pending" as const },
    ]) {
      writeRequest(record)
      const retried = retryDelivery(receiver, 1, null)
      assert.deepEqual([retried.error, now().delivery_state, now().to_run], [undefined, "pending", record.to_run], String(record.delivery_id))
    }
    assert.deepEqual(sends, [])
  }))

test("다시 보낸 새 요청의 영수증도 확인하지 못하면 미확인으로 알리고 다음에 또 보낸다", () =>
  world(() => {
    writeRequest({ ...plain(), delivery_state: "pending" })
    outcome = () => "timeout"
    assert.equal(retryDelivery(receiver, 1, "rR").unconfirmed, true)
    outcome = () => "ok"
    retryDelivery(receiver, 1, "rR")
    assert.deepEqual(notices(), ["rR REQUEST"])
  }))

test("다른 저장소가 받은 기록이 섞여 있어도 그 요청을 고르거나 알림을 보내거나 범위를 바꾸지 않는다", () =>
  world(() => {
    saveRaw("R1.json", { ...linked({ pr_evidence: [pr(1)] }), repo: join(tmp, "moved"), delivery_state: "pending" })
    assert.equal(retryDelivery(receiver, 1, "rR").record, null)
    assert.equal(code(propose("p")), "REQUEST-UNKNOWN")
    assert.deepEqual([requestOfPr(receiver, pr(1).url), [...deliveryRequestItems(receiver)]], [null, []])
    assert.deepEqual(sends, [])
  }))

test("보내지 못한 답이 쌓이면 적은 순서대로 하나씩 모두 보낸다", () =>
  world(() => {
    linked()
    outcome = () => "fail"
    answer("accept")
    answer("hold", "자료를 기다린다")
    assert.match(String(retryDelivery(receiver, 1, "rR").error), /offline/, "보내지 못한 이유를 루프에 알린다")
    outcome = () => "ok"
    for (let i = 0; i < 3; i++) retryDelivery(receiver, 1, "rR")
    assert.deepEqual(notices(), ["rS REQUEST-ACCEPTED", "rS REQUEST-HELD"])
  }))

test("답과 범위 알림이 함께 밀렸으면 한 번에 보내고, 보낸 답을 다음 재시도에서 되풀이하지 않는다", () =>
  world(() => {
    linked({ state: "accepted", pending_replies: [event("accepted")], pending_scope_notices: ["from"] })
    retryDelivery(receiver, 1, "rR")
    retryDelivery(receiver, 1, "rR")
    assert.deepEqual(notices(), ["rS REQUEST-ACCEPTED", "rS REQUEST-SCOPE-ANSWERED"])
  }))

test("범위 알림 하나를 보내지 못하면 그쪽만 남겨 이유를 알리고 다음에 다시 보낸다", () =>
  world(() => {
    linked({ pending_scope_notices: ["to", "from"] })
    outcome = (to) => (to === "rR" ? "fail" : "ok")
    assert.match(String(retryDelivery(receiver, 1, "rR").error), /offline/)
    assert.deepEqual(now().pending_scope_notices, ["to"])
    outcome = () => "ok"
    retryDelivery(receiver, 1, "rR")
    assert.deepEqual(notices(), ["rS REQUEST-SCOPE-ANSWERED", "rR REQUEST-SCOPE-PROPOSED"])
  }))

test("새 요청 알림이 실패하면 뒤이은 범위 알림이 성공해도 실패 이유를 돌려준다", () =>
  world(() => {
    linked({ delivery_state: "pending", pending_scope_notices: ["to"] })
    outcome = (_, kind) => (kind === "REQUEST" ? "fail" : "ok")
    assert.match(String(retryDelivery(receiver, 1, "rR").error), /offline/)
    assert.equal(now().delivery_state, "pending")
  }))

test("공개 지식 요청은 원고를 알리거나 보드에 올리지 않고 전달로 적으며, 밀린 답만 한 번 보낸다", () =>
  world(() => {
    linked({ delivery_id: "knowledge-public-2026-12-20-1", delivery_state: "pending", board: { to: "req-receiver-1", from: "req-receiver-1", pending: ["to", "from"] } })
    retryDelivery(receiver, 1, "rR")
    assert.deepEqual([now().delivery_state, now().board.pending, board(receiver).items, sends], ["delivered", [], [], []])
    writeRequest({ ...now(), state: "done", pending_replies: [event("done")] })
    outcome = () => "fail"
    assert.match(String(retryDelivery(receiver, 1, "rR").error), /offline/)
    outcome = () => "ok"
    const version = now().response_version
    assert.deepEqual(retryDelivery(receiver, 1, "rNew").record?.pending_replies, [])
    retryDelivery(receiver, 1, "rNew")
    assert.deepEqual([notices(), now().to_run, now().response_version], [["rS REQUEST-DONE"], "rR", version], "이미 전달한 요청의 받은 메인을 바꾸지 않는다")
  }))

test("보낸 저장소가 다르거나 전송 식별자가 없는 요청에는 범위 변경을 제안하지 못한다", () =>
  world(() => {
    linked()
    assert.equal(code(propose("p", 1, "새 범위", { repo: join(tmp, "other"), run: "rS" })), "REQUEST-UNKNOWN")
    writeRequest(plain())
    assert.equal(code(propose("p", 1, "새 범위", { repo: sender, run: null })), "REQUEST-UNKNOWN")
    assert.equal(now().scope_proposals, undefined)
  }))

test("범위 제안과 답을 되풀이할 때 버전이나 이유가 다르면 같은 전송으로 보지 않는다", () =>
  world(() => {
    linked()
    assert.deepEqual([code(propose("p")), code(propose("p")), code(propose("p", 2))], ["ok", "ok", "REQUEST-SCOPE-CONFLICT"])
    assert.equal(code(decide("없는 제안", "accepted")), "REQUEST-SCOPE-UNKNOWN")
    assert.deepEqual([code(decide("p", "rejected")), code(decide("p", "rejected")), code(decide("p", "rejected", "다른 이유"))], ["ok", "ok", "REQUEST-SCOPE-CONFLICT"])
  }))

test("범위 제안이 잇달아 와도 받는 메인에게는 한 번만 알린다", () =>
  world(() => {
    linked({ state: "accepted" })
    propose("p1")
    propose("p2")
    retryDelivery(receiver, 1, "rR")
    assert.deepEqual(notices(), ["rR REQUEST-SCOPE-PROPOSED"])
  }))

test("마무리가 끝내는 중이어도 범위 제안, 반려, 보류는 받는다", () =>
  world(() => {
    const record = linked({ state: "accepted", pr_evidence: [pr(1)] })
    propose("p1")
    const finishing = startRequestFinish(record, true)
    assert.ok(finishing.release, finishing.line)
    assert.deepEqual([code(decide("p1", "accepted")), code(decide("p1", "rejected")), code(propose("p2"))], ["REQUEST-FINISHING", "ok", "ok"])
    assert.equal(verdict(answer("hold", "자료를 기다린다")), "held")
    finishing.release()
  }))

test("마무리 하나가 끝내는 중이면 다른 마무리는 시작하지 못하고, 놓으면 다시 시작한다", () =>
  world(() => {
    const record = linked({ state: "accepted", pr_evidence: [pr(1)] })
    const first = startRequestFinish(record, true)
    assert.equal(startRequestFinish(record, true).line, "REQUEST-FINISHING R1")
    first.release?.()
    const again = startRequestFinish(record, true)
    assert.ok(again.release)
    again.release()
  }))

test("마무리는 처음 본 범위와 지금 범위가 다르면 시작하지 않고, 마지막 PR 이 아니거나 이미 끝난 요청이면 실행권을 잡지 않는다", () =>
  world(() => {
    const record = linked({ state: "accepted", pr_evidence: [pr(1)] })
    assert.deepEqual(startRequestFinish(record, false), {})
    writeRequest({ ...record, state: "done" })
    assert.deepEqual(startRequestFinish(record, true), {})
    writeRequest({ ...record, scope_version: 2, applied_scope_version: 2 })
    for (const final of [true, false]) assert.equal(startRequestFinish(record, final).line, "REQUEST-SCOPE-VERSION-MISMATCH R1", `마지막 PR ${final}`)
    writeRequest({ ...record, pr_evidence: [] })
    assert.equal(startRequestFinish(record, true).line, "REQUEST-RESULT-REQUIRED R1", "머지 근거 없이 끝내지 않는다")
  }))

test("이미 끝난 요청이면 근거나 범위가 맞지 않아도 마무리를 막지 않고 실행권을 잡지 않는다", () =>
  world(() => {
    const record = linked({ state: "accepted" })
    const mismatched = { scope_version: 2, pr_evidence: [pr(1, { deployment: "unknown" })] }
    for (const state of ["rejected", "failed", "done"] as const) {
      for (const fields of [{}, mismatched]) {
        const closed = { ...record, ...fields, state }
        writeRequest(closed)
        for (const final of [true, false]) assert.deepEqual(startRequestFinish(record, final), {}, `${state}, 마지막 PR ${final}`)
        assert.deepEqual(now(), closed)
      }
    }
    // 끝나지 않은 요청은 같은 근거와 범위에서 그대로 멈춘다
    for (const state of ["sent", "accepted", "held"] as const) {
      writeRequest({ ...record, state })
      assert.equal(startRequestFinish(record, true).line, "REQUEST-RESULT-REQUIRED R1", state)
      writeRequest({ ...record, state, pr_evidence: mismatched.pr_evidence })
      assert.match(startRequestFinish(record, true).line!, /^REQUEST-RESULT-UNCONFIRMED R1 배포 기록 unknown\(\S+\/pull\/1 unknown\)\. 다음: /, state)
      writeRequest({ ...record, state, ...mismatched })
      for (const final of [true, false]) assert.equal(startRequestFinish(record, final).line, "REQUEST-SCOPE-VERSION-MISMATCH R1", `${state}, 마지막 PR ${final}`)
    }
  }))

test("죽은 마무리가 남긴 실행권은 회수하고, 뒤이은 마무리를 막지 않는다", () =>
  world(() => {
    const record = linked({ state: "accepted", pr_evidence: [pr(1)] })
    saveRaw("closing/R1/owner", { pid: 999_999_999, identity: "죽은 마무리", token: "t", at, note: "" })
    propose("p")
    assert.equal(code(decide("p", "accepted")), "ok")
    assert.equal(code(changeRequestScope(receiver, 1, { kind: "apply", scopeVersion: 2 })), "ok")
    const next = startRequestFinish({ ...record, scope_version: 2 }, true)
    assert.ok(next.release, next.line)
    next.release()
  }))

test("이미 끝난 요청의 마무리는 남은 보드만 닫고 끝난 상태를 바꾸지 않는다", () =>
  world(() => {
    const record = linked({ state: "failed", reason: "되돌렸다", pr_evidence: [pr(1)] })
    let closed = 0
    assert.equal(
      finishDeliveryRequest(record, "PR 마무리", "rR", () => (closed++, true)),
      null,
    )
    assert.deepEqual([closed, now(), sends], [1, record, []])
  }))

test("보류한 이유가 바뀌면 보낸 쪽에 다시 알리고, 같은 답을 되풀이하면 알리지 않는다", () =>
  world(() => {
    linked()
    answer("hold", "자료를 기다린다")
    answer("hold", "자료를 기다린다")
    assert.deepEqual([notices().length, now().response_version], [1, 3], "보드 반영에 한 번 더 오른다")
    answer("hold", "검토를 기다린다")
    assert.deepEqual([notices().length, now().reason], [2, "검토를 기다린다"])
  }))

test("일반 요청의 응답 버전은 상태나 이유가 바뀔 때만 오른다", () =>
  world(() => {
    writeRequest({ ...plain(), board: { to: "req-receiver-1", from: null, pending: [] } })
    const versions = [answer("hold", "가"), answer("hold", "가"), answer("hold", "나"), answer("accept", "나")].map((answered) => answered.ok && answered.record.response_version)
    assert.deepEqual(versions, [2, 2, 3, 4])
  }))

test("완료를 보내지 못한 사이 끝난 일반 요청에는 다시 보내기 예약을 남기지 않는다", () =>
  world(() => {
    writeRequest({ ...plain(), state: "failed", reason: "되돌렸다" })
    markPendingDone(receiver, 1, "PR 마무리", at)
    assert.equal(now().pending_done, undefined)
  }))

test("받음은 기다리는 범위 제안을 반려하지 않고, 끝내면 제안을 반려하고 밀린 범위 알림을 지운다", () =>
  world(() => {
    linked()
    propose("p")
    answer("accept")
    assert.deepEqual([now().scope_proposals?.[0].decision, now().pending_scope_notices], ["pending", ["to"]])
    assert.equal(verdict(answer("fail", "하지 않는다")), "failed")
    assert.deepEqual([now().scope_proposals?.[0].decision, now().pending_scope_notices], ["rejected", []])
  }))

test("완료는 확인한 머지 근거와 결과가 모두 맞아야 받는다", () =>
  world(() => {
    for (const [name, evidence, given, expected] of [
      ["결과가 없다", [], { result: undefined }, "REQUEST-RESULT-REQUIRED"],
      ["PR 도 요약도 없다", [], { result: result([], "not_required", null) }, "REQUEST-RESULT-REQUIRED"],
      ["근거와 수는 같지만 다른 PR 이다", [pr(1)], { result: result([2]) }, "REQUEST-RESULT-UNCONFIRMED"],
      ["배포한 PR 을 배포 없음으로 적었다", [deployed(1)], { result: result([1], "not_required") }, "REQUEST-RESULT-UNCONFIRMED"],
      ["배포가 필요한 저장소지만 PR 없이 끝났다", [], { result: result([]), deploymentRequired: true }, "done"],
    ] as const) {
      setBoard(receiver, [])
      linked({ state: "accepted", pr_evidence: [...evidence], board: { to: "req-receiver-1", from: null, pending: ["to"] } })
      assert.equal(verdict(answer("done", null, { scopeVersion: 1, ...given })), expected, name)
    }
  }))

test("일반 요청도 결과나 범위 버전을 주면 기록과 맞는지 확인한다", () =>
  world(() => {
    writeRequest(plain())
    assert.equal(verdict(answer("fail", "되돌렸다", { result: result([9]) })), "REQUEST-RESULT-UNCONFIRMED")
    assert.equal(verdict(answer("fail", "되돌렸다", { scopeVersion: 2 })), "REQUEST-SCOPE-VERSION-MISMATCH")
    assert.deepEqual([now().state, sends], ["sent", []])
  }))

test("실패로 닫을 때도 확인하지 않은 PR, 배포, 범위는 거절하지만 남은 일 때문에 막지는 않는다", () =>
  world(() => {
    setBoard(receiver, [{ id: "req-receiver-1", title: "로그인 고침", status: "doing", pr: "#7" }])
    linked({ state: "accepted", pr_evidence: [pr(1)] })
    const fail = (given: Given) => verdict(answer("fail", "되돌렸다", given))
    assert.equal(fail({ result: result([2]) }), "REQUEST-RESULT-UNCONFIRMED")
    assert.equal(fail({ result: result([1], "success") }), "REQUEST-RESULT-UNCONFIRMED")
    assert.equal(fail({ scopeVersion: 2 }), "REQUEST-SCOPE-VERSION-MISMATCH")
    assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([1]) })), "REQUEST-WORK-REMAINING")
    assert.equal(fail({ result: result([1], "unknown") }), "failed")
  }))

test("마무리가 이미 적은 PR 근거는 직접 준 근거로 덮거나 두 번 세지 않는다", () =>
  world(() => {
    linked({ state: "accepted", pr_evidence: [deployed(1)] })
    assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([1], "success"), direct: [pr(1, { deployment: "unknown" })] })), "done")
    assert.deepEqual(now().pr_evidence, [deployed(1)])
  }))

test("항목에서 제외한 PR 만 결과에서 빼고, 근거가 없는 PR 이 섞인 결과는 거절한다", () =>
  world(() => {
    setBoard(receiver, [{ id: "req-receiver-1", title: "로그인 고침", status: "doing", pr: "#1 #2" }])
    receiveIgnored(receiver, "req-receiver-1", ["1"], [])
    linked({ state: "accepted", pr_evidence: [pr(1), pr(2)] })
    assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([1, 2, 9]) })), "REQUEST-RESULT-UNCONFIRMED")
    assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([1, 2]) })), "done")
    assert.deepEqual(now().result?.merged_prs, [pr(2).url])
  }))

test("다른 보드 파일로 돌린 마무리는 그 보드의 항목에서 제외한 PR 을 근거로 세지 않는다", () =>
  world(() => {
    const file = join(tmp, "other-board.json")
    writeFileSync(file, JSON.stringify({ items: [{ id: "req-receiver-1", title: "로그인 고침", status: "doing", pr: "#1" }] }))
    receiveIgnored(receiver, "req-receiver-1", ["1"], [])
    const record = linked({ state: "accepted", pr_evidence: [pr(1)] })
    assert.match(String(startRequestFinish(record, true, { board: file }).line), /REQUEST-WORK-REMAINING/)
  }))

test("이 요청의 PR 에 남은 후속 작업만 완료를 막는다", () =>
  world(() => {
    const followup = (number: number, done_at: string | null) => ({ pr: number, title: "t", text: "확인", merge_commit: "c", deploy: "none", added_at: at, done_at })
    for (const [items, expected] of [
      [[followup(1, null)], "REQUEST-WORK-REMAINING"],
      [[followup(1, at), followup(2, null)], "done"],
    ] as const) {
      linked({ state: "accepted", pr_evidence: [pr(1)] })
      followupsFile(receiver).write((path) => (mkdirSync(join(path, ".."), { recursive: true }), writeFileSync(path, JSON.stringify({ items }))))
      assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([1]) })), expected)
    }
  }))

for (const [name, suffix] of [
  ["배포 뒤 할 일 기록이 깨졌으면", ""],
  ["다른 명령이 깨진 배포 뒤 할 일 기록을 옮겨 두었으면", ".broken-2026-12-20T00-00-00-000Z"],
])
  test(`${name} 요청을 완료하지 않고, 기록이 없으면 완료한다`, () =>
    world(() => {
      const before = linked({ state: "accepted", pr_evidence: [pr(1)] })
      const file = `${String(followupsFile(receiver))}${suffix}`
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, "{")
      const held = answer("done", null, { scopeVersion: 1, result: result([1]) })
      assert.equal(verdict(held), "REQUEST-WORK-REMAINING")
      assert.match(held.ok ? "" : held.line, /^REQUEST-WORK-REMAINING R1 배포 뒤 할 일 기록을 읽지 못했다: .*followups\.json/)
      assert.deepEqual([now(), notices()], [before, []])
      assert.equal(readFileSync(file, "utf8"), "{", "기록을 옮기거나 고치지 않는다")
      rmSync(file)
      assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([1]) })), "done")
    }))

test("PR 없이 끝나는 요청은 배포 뒤 할 일 기록이 깨졌어도 완료한다", () =>
  world(() => {
    setBoard(receiver, [])
    linked({ state: "accepted", board: { to: "req-receiver-1", from: null, pending: ["to"] } })
    followupsFile(receiver).write((path) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, "{")))
    assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([]) })), "done")
  }))

test("작업 중인 worker 가 있거나, 걸린 PR 을 모두 제외해 근거가 하나도 없으면 완료하지 않는다", () =>
  world(() => {
    const worker = { worktree: "/w", role: "impl", dispatch: "d", status: "working", at }
    linked({ state: "accepted", pr_evidence: [pr(1)] })
    setBoard(receiver, [{ id: "req-receiver-1", title: "t", status: "doing", workers: [worker] }])
    const working = answer("done", null, { scopeVersion: 1, result: result([1]) })
    assert.match(working.ok ? "" : working.line, /작업 중인 worker/)
    linked({ state: "accepted" })
    setBoard(receiver, [{ id: "req-receiver-1", title: "t", status: "doing", pr: "#7" }])
    receiveIgnored(receiver, "req-receiver-1", ["7"], [])
    assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([]) })), "REQUEST-WORK-REMAINING")
  }))

test("같은 머지에서 확인한 배포 결과를 뒤늦은 미확인으로 되돌리지 않고, 다시 머지했으면 새로 적는다", () =>
  world(() => {
    const record = linked({ state: "accepted" })
    const saved = (evidence: PrEvidence) => (recordRequestPr(record, evidence), now().pr_evidence)
    const failed = pr(1, { deployment: "unknown", deploy_verdict: "failure" })
    assert.deepEqual(saved(failed), [failed])
    assert.deepEqual(saved(pr(1, { deployment: "unknown" })), [failed], "실패 판정을 지우지 않는다")
    const timeout = pr(1, { deployment: "unknown", deploy_verdict: "timeout" })
    assert.deepEqual(saved(timeout), [timeout], "새 판정은 적는다")
    assert.deepEqual(saved(deployed(1)), [deployed(1)], "실패한 뒤 성공했으면 고친다")
    assert.deepEqual(saved(pr(1, { deployment: "unknown" })), [deployed(1)], "성공을 되돌리지 않는다")
    const redeployed = deployed(1, { deploy_commit: "나중 커밋" })
    assert.deepEqual(saved(redeployed), [redeployed])
    const merged = pr(1, { merge_commit: "새 머지", deployment: "unknown", deploy_verdict: "failure" })
    assert.deepEqual(saved(merged), [merged], "다른 머지의 성공을 물려받지 않는다")
    const again = pr(1, { merge_commit: "또 새 머지", deployment: "unknown" })
    assert.deepEqual(saved(again), [again], "다른 머지의 실패 판정을 물려받지 않는다")
  }))

test("PR 근거를 더하면 앞 근거와 함께 결과에 세고, 결과가 바뀔 때만 응답 버전을 올린다", () =>
  world(() => {
    const record = linked({ state: "accepted" })
    recordRequestPr(record, deployed(1))
    recordRequestPr(record, pr(2, { deployment: "unknown" }))
    assert.deepEqual([now().result, now().response_version], [{ merged_prs: [pr(1).url, pr(2).url], deployment: "unknown", summary: null }, 3])
    recordRequestPr(record, pr(2, { deployment: "unknown", deploy_verdict: "timeout" }))
    assert.deepEqual([now().pr_evidence?.[1].deploy_verdict, now().response_version], ["timeout", 3])
  }))

test("끝난 요청에 늦게 온 PR 근거는 고정한 결과를 바꾸지 않는다", () =>
  world(() => {
    const record = linked({ state: "failed", result: result([], "unknown") })
    recordRequestPr(record, pr(1))
    assert.deepEqual(now(), record)
  }))

test("PR 과 보드 항목으로 요청을 찾을 때 다른 PR, 끝난 요청, 같은 id 의 다른 항목을 고르지 않는다", () =>
  world(() => {
    const first = linked({ state: "accepted", pr_evidence: [pr(1)] })
    const second = linked({ id: "R2", number: 2, state: "accepted", delivery_id: "d2", pr_evidence: [pr(2)], board: { to: "req-receiver-2", from: null, pending: ["to"] } })
    assert.deepEqual([requestOfPr(receiver, pr(2).url)?.id, requestOfPr(receiver, pr(3).url)], ["R2", null])
    assert.equal(requestOfItem(receiver, "없는 항목"), null)
    writeRequest({ ...first, state: "done" })
    assert.equal(requestOfPr(receiver, pr(1).url), null)
    setBoard(receiver, [{ id: "req-receiver-2", title: "사람이 만든 다른 일", status: "doing" }])
    assert.equal(requestOfItem(receiver, "req-receiver-2"), null)
    setBoard(receiver, [{ id: "req-receiver-2", title: "로그인 고침", status: "doing", details: [`보낸 곳: ${sender} Run rS → ${receiver}`] }])
    assert.equal(requestOfItem(receiver, "req-receiver-2")?.id, second.id)
  }))

test("보낸 Run 이 끝났고 그 저장소의 메인을 읽지 못했으면 답을 건너뛰지 않고 보낸 Run 에 보낸다", () =>
  world(() => {
    registerRun(sender, "rS", null)
    linked({ from: { repo: sender, run: "rGone", terminal: null } })
    runLists = 1
    const accepted = answer("accept")
    assert.deepEqual([accepted.ok && accepted.skipped, notices(), now().pending_replies], [undefined, ["rGone REQUEST-ACCEPTED"], []])
  }))

test("처음 단계를 손대지 않았어도 PR 이 걸린 항목이면 남은 단계를 끝내기 전에 완료하지 않는다", () =>
  world(() => {
    linked({ state: "accepted", pr_evidence: [pr(1)], board: { to: "req-receiver-1", from: null, pending: ["to"] } })
    retryDelivery(receiver, 1, "rR")
    const [item] = board(receiver).items
    assert.equal(item.status, "wait")
    setBoard(receiver, [{ ...item, pr: "#1" }])
    assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([1]) })), "REQUEST-WORK-REMAINING")
  }))

test("다른 일을 합친 항목을 이미 끝냈으면 늦은 답이 그 항목을 다시 열지 않는다", () => {
  const item = { id: "req-receiver-1", title: "합친 일", status: "done", absorbed: ["other"], details: ["[ ] 남긴 단계"] }
  assert.deepEqual(closeAnswered(receiver, item.id)({ items: [item] } as unknown as Parameters<ReturnType<typeof closeAnswered>>[0]), [])
})

test("같은 번호의 다른 보드 항목이 이미 있으면 요청 이력을 붙이지 않고 반영을 남긴다", () =>
  world(() => {
    const items = [{ id: "req-receiver-1", title: "사람이 만든 다른 일", status: "doing" }]
    setBoard(receiver, items)
    linked({ board: { to: "req-receiver-1", from: null, pending: ["to"] } })
    assert.equal(retryDelivery(receiver, 1, "rR").boards[0].result, "failed")
    assert.deepEqual([board(receiver).items, now().board.pending], [items, ["to"]])
  }))

test("한쪽 보드의 반영만 남았으면, 이미 반영한 다른 쪽에서 사람이 지운 항목을 되살리지 않는다", () =>
  world(() => {
    for (const [side, done] of [
      ["to", sender],
      ["from", receiver],
    ] as const) {
      for (const repo of [sender, receiver]) setBoard(repo, [])
      linked({ board: { to: "req-receiver-1", from: "req-receiver-1", pending: [side] } })
      retryDelivery(receiver, 1, "rR")
      assert.deepEqual([board(done).items, now().board.pending], [[], []], side)
    }
  }))

test("보드 반영이나 보내지 못한 답이 남은 끝난 요청은 정리하지 않는다", () =>
  world(() => {
    const cutoff = Date.parse(at) + 1
    const numbers = () => archivableRequests(receiver, cutoff, () => true).map((row) => row.number)
    linked({ state: "done" })
    assert.deepEqual(numbers(), [1])
    linked({ state: "done", board: { to: "req-receiver-1", from: null, pending: ["to"] } })
    assert.deepEqual(numbers(), [])
    linked({ state: "done", pending_replies: [event("done")] })
    assert.deepEqual(numbers(), [])
    linked({ state: "done" })
    saveRaw("R1.json", { ...now(), repo: join(tmp, "moved") })
    assert.deepEqual(numbers(), [], "다른 저장소가 받은 기록은 보관하지 않는다")
  }))

test("정리하려고 고른 뒤 잠금을 기다리는 사이 바뀌었거나 이미 옮긴 요청은 옮기지 않는다", () =>
  world(() => {
    const cutoff = Date.parse(at) + 1
    let moved = 0
    const archive = () =>
      archiveRequest(
        receiver,
        1,
        cutoff,
        () => true,
        () => (forgetRequest(receiver, 1), void moved++),
      )
    archive()
    linked({ state: "done", pending_replies: [event("done")] })
    archive()
    assert.equal(moved, 0)
    linked({ state: "done" })
    archive()
    archive()
    assert.deepEqual([moved, now().state], [1, "done"], "보관본만 남은 요청을 또 옮기지 않는다")
  }))

// 보드 항목의 하위 줄
const lines = (repo: string): string[] => board(repo).items[0].details.map((line: string | { text: string }) => (typeof line === "string" ? line : line.text))
const both = { to: "req-receiver-1", from: "req-receiver-1", pending: ["to", "from"] as ("to" | "from")[] }

test("받음이나 보류로 답하면 양쪽 보드 항목에 이력을 더하고 항목을 끝내지 않는다", () =>
  world(() => {
    linked({ board: both })
    retryDelivery(receiver, 1, "rR")
    answer("accept")
    answer("hold", "자료를 기다린다")
    for (const repo of [receiver, sender]) {
      assert.equal(board(repo).items[0].status, "wait", repo)
      assert.deepEqual(
        lines(repo).filter((line) => /요청 (받음|보류)/.test(line)),
        ["2026-12-20 00:00 요청 받음", "2026-12-20 00:00 요청 보류: 자료를 기다린다"],
        repo,
      )
    }
  }))

for (const [name, closing] of [
  ["이력을 더하지", false],
  ["항목을 끝내지", true],
] as const)
  test(`연동 요청의 답이 양쪽 보드에서 ${name} 못했으면 반영을 남기고 다음에 끝낸다`, () =>
    world(() => {
      linked({ board: both })
      retryDelivery(receiver, 1, "rR")
      // 이력은 동작 목록으로, 끝내기는 잠금 안에서 정하는 함수로 쓴다
      boardWriteSeam.before = (_, plan) => (closing === (typeof plan === "function") ? { ok: false, refusal: { kind: "busy", message: "보드 잠금을 얻지 못했다" }, warnings: [] } : undefined)
      try {
        const failed = answer("fail", "되돌렸다")
        assert.deepEqual(failed.ok && failed.boards.map((row) => row.result), ["failed", "failed"])
      } finally {
        delete boardWriteSeam.before
      }
      assert.deepEqual(now().board.pending, ["to", "from"])
      retryDelivery(receiver, 1, "rR")
      assert.deepEqual([board(receiver).items[0].status, board(sender).items[0].status, now().board.pending], ["done", "done", []])
    }))

test("요청 뒤에 두 저장소가 보드를 함께 쓰게 됐으면 항목 하나에만 쓰고, 보낸 쪽 반영을 끝없이 기다리지 않는다", () =>
  world(() => {
    linked({ board: both })
    writeFileSync(join(receiver, ".orch/config.json"), JSON.stringify({ finish: { board: join(sender, ".orch/board.json") } }))
    const { boards } = retryDelivery(receiver, 1, "rR")
    assert.deepEqual([boards.map((row) => row.result), board(sender).items.length, now().board.pending], [["written"], 1, []])
  }))

// 저장소 설정을 깨거나 고친다. 돌려주는 값은 다시 보내기나 답이 낸 보드 결과다
const setConfig = (repo: string, text: string) => writeFileSync(join(repo, ".orch/config.json"), text)
const brokenConfigs = [
  ["JSON 이 깨졌으면", "{", /설정 파일을 읽지 못했다/],
  ["보드 위치가 문자열이 아니면", '{"finish":{"board":1}}', /finish\.board/],
] as const
const results = (done: AnswerResult | ReturnType<typeof retryDelivery>) => ("boards" in done ? done.boards.map((row) => [row.repo === sender ? "from" : "to", row.result]) : done)
const historyOf = (repo: string) => lines(repo).filter((line) => /요청 (받음|보류|실패)/.test(line))
const plainFromRun = (): RequestRecord => ({ ...plain(), from: { repo: sender, run: "rS", terminal: null } })

for (const [name, config, reason] of brokenConfigs)
  test(`보낸 저장소의 설정에서 ${name} 연동 요청의 답을 한 번 알리고 받는 쪽 보드에 쓰며, 고친 뒤 보낸 쪽에도 쓴다`, () =>
    world(() => {
      linked({ board: both })
      retryDelivery(receiver, 1, "rR")
      setConfig(sender, config)
      const accepted = answer("accept")
      assert.deepEqual(results(accepted), [
        ["to", "written"],
        ["from", "failed"],
      ])
      assert.match(String(accepted.ok && accepted.boards[1].error), reason)
      assert.deepEqual([notices(), historyOf(receiver), now().board.pending], [["rS REQUEST-ACCEPTED"], ["2026-12-20 00:00 요청 받음"], ["from"]])
      const version = now().response_version
      for (let i = 0; i < 3; i++) assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), [["from", "failed"]])
      assert.deepEqual([notices().length, now().response_version, historyOf(receiver).length], [1, version, 1], "고칠 때까지 알림, 버전, 이력을 되풀이하지 않는다")
      setConfig(sender, "{}")
      assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), [["from", "written"]])
      assert.deepEqual([historyOf(sender), now().board.pending, notices().length], [["2026-12-20 00:00 요청 받음"], [], 1])
    }))

for (const [name, config, reason] of brokenConfigs)
  test(`보낸 저장소의 설정에서 ${name} 일반 요청의 답도 받는 쪽 보드를 닫고, 고친 뒤 알림 없이 보낸 쪽을 닫는다`, () =>
    world(() => {
      openRequest(plainFromRun(), () => ({ ok: true }))
      setConfig(sender, config)
      const failed = answer("fail", "되돌렸다")
      assert.deepEqual(results(failed), [
        ["to", "written"],
        ["from", "failed"],
      ])
      assert.match(String(failed.ok && failed.boards[1].error), reason)
      assert.deepEqual([notices(), board(receiver).items[0].status, board(sender).items[0].status], [["rS REQUEST-FAILED"], "done", "wait"])
      const saved = now()
      for (let i = 0; i < 3; i++) assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), [["from", "failed"]])
      assert.deepEqual([notices().length, now()], [1, saved])
      assert.deepEqual(
        archivableRequests(receiver, Date.parse(at) + 1, () => true),
        [],
        "반영하기 전에 보관하지 않는다",
      )
      setConfig(sender, "{}")
      assert.deepEqual(results(retryDelivery(receiver, 1, null)), [["from", "written"]])
      assert.deepEqual([board(sender).items[0].status, historyOf(sender), now().board.retry], ["done", ["2026-12-20 00:00 요청 실패: 되돌렸다"], undefined])
      assert.deepEqual([results(retryDelivery(receiver, 1, "rR")), notices().length, historyOf(receiver).length], [[], 1, 1])
    }))

test("받는 저장소의 설정이 깨졌으면 답을 알리고 보낸 쪽 보드에 쓰며, 고친 뒤 받는 쪽에도 쓴다", () =>
  world(() => {
    for (const start of [() => (linked({ board: both }), void retryDelivery(receiver, 1, "rR")), () => void openRequest(plainFromRun(), () => ({ ok: true }))]) {
      for (const repo of [sender, receiver]) setBoard(repo, [])
      sends = []
      start()
      setConfig(receiver, "{")
      assert.deepEqual(results(answer("fail", "되돌렸다")), [
        ["to", "failed"],
        ["from", "written"],
      ])
      assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), [["to", "failed"]])
      setConfig(receiver, "{}")
      assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), [["to", "written"]])
      assert.deepEqual(
        [board(sender), board(receiver)].flatMap(({ items }) => items.map((item) => item.status)),
        ["done", "done"],
      )
      assert.deepEqual([notices(), now().board.pending, now().board.retry], [["rS REQUEST-FAILED"], [], undefined])
    }
  }))

test("받는 저장소의 설정이 깨져 남은 일을 볼 수 없으면 연동 요청을 완료하지 않고 기록과 알림을 그대로 둔다", () =>
  world(() => {
    const before = linked({ state: "accepted", pr_evidence: [pr(1)], board: both })
    setConfig(receiver, "{")
    assert.throws(() => answer("done", null, { scopeVersion: 1, result: result([1]) }), /설정 파일을 읽지 못했다/)
    assert.deepEqual([now(), notices()], [before, []])
  }))

test("두 저장소의 설정이 모두 깨졌으면 같은 보드로 보지 않고 양쪽 반영을 남긴다", () =>
  world(() => {
    for (const start of [() => (linked({ board: both }), void retryDelivery(receiver, 1, "rR")), () => void openRequest(plainFromRun(), () => ({ ok: true }))]) {
      for (const repo of [sender, receiver]) setBoard(repo, [])
      start()
      for (const repo of [sender, receiver]) setConfig(repo, "{")
      const both = (result: string) => [
        ["to", result],
        ["from", result],
      ]
      assert.deepEqual(results(answer("fail", "되돌렸다")), both("failed"))
      assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), both("failed"))
      for (const repo of [sender, receiver]) setConfig(repo, "{}")
      assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), both("written"))
    }
  }))

test("깨진 설정을 고치면서 두 저장소가 보드를 함께 쓰게 됐으면 보낸 쪽 반영을 더 기다리지 않는다", () =>
  world(() => {
    for (const start of [() => (linked({ board: both }), void retryDelivery(receiver, 1, "rR")), () => void openRequest(plainFromRun(), () => ({ ok: true }))]) {
      for (const repo of [sender, receiver]) setBoard(repo, [])
      setConfig(sender, "{}")
      start()
      setConfig(sender, "{")
      answer("accept")
      setConfig(sender, JSON.stringify({ finish: { board: join(receiver, ".orch/board.json") } }))
      assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), [])
      assert.deepEqual([historyOf(receiver), now().board.pending, now().board.retry], [["2026-12-20 00:00 요청 받음"], [], undefined])
    }
  }))

test("일반 요청의 보드를 다시 쓰다가 잠금에 막히면 다음에 또 쓰고, 이미 붙인 이력은 되풀이하지 않는다", () =>
  world(() => {
    openRequest(plainFromRun(), () => ({ ok: true }))
    setConfig(sender, "{")
    answer("fail", "되돌렸다")
    setConfig(sender, "{}")
    // 이력을 붙인 뒤 끝내기만 막힌다
    boardWriteSeam.before = (_, plan) => (typeof plan === "function" ? { ok: false, refusal: { kind: "busy", message: "보드 잠금을 얻지 못했다" }, warnings: [] } : undefined)
    try {
      assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), [["from", "failed"]])
    } finally {
      delete boardWriteSeam.before
    }
    assert.deepEqual(results(retryDelivery(receiver, 1, "rR")), [["from", "written"]])
    assert.deepEqual([board(sender).items[0].status, historyOf(sender).length, now().board.retry], ["done", 1, undefined])
  }))

test("같은 저장소 안의 연동 요청에 답하면 없는 보낸 쪽 항목의 반영을 기다리지 않는다", () =>
  world(() => {
    linked({ from: { repo: receiver, run: "rS", terminal: null }, board: { to: "req-receiver-1", from: null, pending: ["to"] } })
    answer("accept")
    assert.deepEqual(now().board.pending, [])
  }))

test("메모가 있는 다른 보드 항목이 같은 번호를 쓰고 있어도, 요청을 닫으면서 그 항목을 끝내지 않는다", () =>
  world(() => {
    const items = [{ id: "req-receiver-1", title: "사람이 만든 다른 일", status: "doing", details: ["사람이 적은 메모"] }]
    setBoard(receiver, items)
    linked({ board: { to: "req-receiver-1", from: null, pending: ["to"] } })
    answer("fail", "되돌렸다")
    assert.deepEqual([board(receiver).items, now().board.pending], [items, ["to"]])
  }))

test("오래전에 받은 요청도 끝낸 때부터 보존 기한을 센다", () =>
  world(() => {
    const old = "2026-11-01T00:00:00.000Z"
    const numbers = (cutoff: string) => archivableRequests(receiver, Date.parse(cutoff), () => true).map((row) => row.number)
    for (const save of [() => void linked({ created_at: old, updated_at: old }), () => writeRequest({ ...plain(), created_at: old, updated_at: old })]) {
      save()
      assert.equal(verdict(answer("fail", "되돌렸다")), "failed")
      assert.deepEqual([numbers("2026-12-01T00:00:00.000Z"), numbers("2026-12-21T00:00:00.000Z")], [[], [1]])
    }
  }))

test("공개 지식 요청을 새 메인에게 전달했으면 기록의 받은 메인도 그 Run 이다", () =>
  world(() => {
    linked({ delivery_id: "knowledge-public-2026-12-20-1", delivery_state: "pending", to_run: "rOld" })
    retryDelivery(receiver, 1, "rR")
    assert.deepEqual([now().delivery_state, now().to_run], ["delivered", "rR"])
  }))

test("연동 요청의 답 알림에는 받는 쪽이 이미 본 답인지 가릴 요청 번호와 지금 응답 버전이 들어간다", () =>
  world(() => {
    linked()
    answer("accept")
    const { request, from_repo, response_version } = JSON.parse(after(sends[0], "--payload"))
    assert.deepEqual([request, from_repo, response_version], ["R1", sender, now().response_version])
  }))

test("반영 상태를 적지 않던 옛 요청의 항목이 보드에 없으면, 닫을 때 남은 단계 없이 끝난 항목으로 만든다", () =>
  world(() => {
    writeRequest({ ...plain(), board: { to: "req-1", from: null } })
    answer("fail", "되돌렸다")
    const [item] = board(receiver).items
    assert.deepEqual([item.id, item.status, lines(receiver)], ["req-1", "done", ["보낸 곳: sender Run 없는 세션", "2026-12-20 00:00 요청 실패: 되돌렸다"]])
  }))

test("받는 메인이 없으면 범위 제안 알림을 보냈다고 지우지 않고 메인이 생길 때 보낸다", () =>
  world(() => {
    linked({ pending_scope_notices: ["to"] })
    assert.equal(retryDelivery(receiver, 1, null).error, undefined)
    assert.deepEqual([notices(), now().pending_scope_notices], [[], ["to"]])
    retryDelivery(receiver, 1, "rR")
    assert.deepEqual([notices(), now().pending_scope_notices], [["rR REQUEST-SCOPE-PROPOSED"], []])
  }))

test("연동 요청을 메인이 직접 끝내면 worker 줄이 남은 보드 항목도 닫는다", () =>
  world(() => {
    linked({ state: "accepted", board: { to: "req-receiver-1", from: null, pending: ["to"] } })
    retryDelivery(receiver, 1, "rR")
    setBoard(receiver, [{ ...board(receiver).items[0], status: "doing", workers: [{ worktree: "/w", role: "impl", dispatch: "d", status: "done", at }] }])
    answer("fail", "되돌렸다")
    assert.equal(board(receiver).items[0].status, "done", "보드 맞추기는 연동 요청의 항목을 닫지 않아 계속 남는다")
  }))

test("마지막 PR 이 아니면 배포를 확인하지 못했거나 머지 근거가 없어도 중간 마무리를 막지 않는다", () =>
  world(() => {
    for (const pr_evidence of [[pr(1, { deployment: "unknown" })], []]) assert.deepEqual(startRequestFinish(linked({ state: "accepted", pr_evidence }), false), {})
  }))

test("결과를 주지 않고 닫아도 확인해 둔 PR 과 배포 결과를 모름으로 바꾸지 않는다", () =>
  world(() => {
    linked({ state: "accepted", pr_evidence: [deployed(1)] })
    assert.equal(verdict(answer("fail", "되돌렸다")), "failed")
    assert.deepEqual([now().result?.merged_prs, now().result?.deployment], [[pr(1).url], "success"])
  }))

test("배포가 필요한 저장소의 요청도 배포 성공을 확인했으면 완료한다", () =>
  world(() => {
    linked({ state: "accepted", pr_evidence: [deployed(1)] })
    assert.equal(verdict(answer("done", null, { scopeVersion: 1, result: result([1], "success"), deploymentRequired: true })), "done")
  }))

test("보드 항목이 아직 없는 연동 요청은 항목 번호로 찾아도 오류 없이 없다고 한다", () =>
  world(() => {
    linked({ board: { to: "req-receiver-1", from: null, pending: ["to"] } })
    assert.equal(requestOfItem(receiver, "req-receiver-1"), null)
  }))

test("요청 기록 파일이 없으면 오류가 아니고, 읽지 못하거나 칸이 깨졌으면 없는 요청으로 넘기지 않고 이유를 알린다", () =>
  world(() => {
    assert.deepEqual(readRequestReport(receiver, 1), { record: null, error: null })
    saveRaw("R1.json", { ...linked(), state: "모르는 상태" })
    saveRaw("R2.json/파일 자리의 폴더", {})
    for (const [number, reason] of [
      [1, /손상됐다.*R1\.json/],
      [2, /R2\.json: /],
    ] as const) {
      const read = readRequestReport(receiver, number)
      assert.equal(read.record, null)
      assert.match(String(read.error), reason)
    }
  }))
