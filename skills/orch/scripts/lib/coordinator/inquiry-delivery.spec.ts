import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { issueInquiryTicket } from "../../../../../modules/work-board/view/inquiry.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { inquiryList, submitInquiry } from "../board-queries/runtime-inquiry.ts"
import { inquiryRoot, type InquiryInput } from "./inquiry-delivery.ts"
import { answerRequest, archiveRequest, deliverInquiry, panelRequests, readRequestStrict, registerDelivery, registerInquiry, requestText, requestsDir, retryDelivery } from "./requests.ts"

type Target = NonNullable<ReturnType<InquiryInput["resolve"]>>
type Host = {
  q: InquiryInput
  target: Target
  issue: (previous?: number) => InquiryInput
  sent: string[][]
  modes: { crash?: boolean; timeout: boolean; received: boolean; reject: boolean }
  exists: (name: string) => boolean
}

async function world(work: (host: Host) => void) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "inquiry-server-")))
  const fromRoot = join(temp, "source")
  const root = join(temp, "owner")
  try {
    for (const repo of [fromRoot, root]) {
      mkdirSync(join(repo, ".git"), { recursive: true })
      mkdirSync(join(repo, ".orch"))
      writeFileSync(join(repo, ".orch/board.json"), '{"items":[]}')
    }
    const sent: string[][] = []
    const modes: Host["modes"] = { timeout: false, received: false, reject: false }
    const target: Target = {
      source: inquiryRoot(fromRoot),
      owner: inquiryRoot(root),
      mainOwner: inquiryRoot(root),
      selection: "창의 선택 세대",
      sourceAllowed: true,
      ownerAllowed: true,
      mains: ["original"],
      version: "v1",
      subject: { kind: "item", id: "one", created: "2027-01-01" },
      title: "주문",
      status: "대기",
      step: "변경 확인",
      reason: "검사 중",
      pr: 12,
    }
    function issue(previous = 0) {
      const input = { token: crypto.randomUUID() }
      const ticket = issueInquiryTicket(input.token, target, previous)!
      return { input, ticket, fromRoot, root, resolve: () => target }
    }
    const exists = (name: string) => requestsDir(root).read((d) => existsSync(join(d, name)))
    const result = await inProcess(
      () => {
        work({ q: issue(), issue, target, sent, modes, exists })
        for (const repo of [root, fromRoot]) assert.equal(readFileSync(join(repo, ".orch/board.json"), "utf8"), '{"items":[]}')
        return 0
      },
      {
        cwd: fromRoot,
        env: { ORCA: "fake-orca", ORCH_DIR: undefined },
        runner: (args, opts, refuse) => {
          if (args[0] !== "fake-orca") return repoGit(refuse)(args, opts)
          const reply = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
          if (args.includes("check")) {
            const first = sent[0]
            return reply({ messages: modes.received ? [{ to: "run:original", payload: first[first.indexOf("--payload") + 1] }] : [] })
          }
          if (!args.includes("send")) return refuse(args, opts)
          sent.push(args)
          if (modes.crash) throw new Error("전송 중 연결 종료")
          if (modes.timeout) return { code: 1, stdout: "", stderr: "", timedOut: true }
          if (modes.reject) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "x", message: "offline" } }), stderr: "", timedOut: false }
          return reply({ message: { id: "m" } })
        },
      },
    )
    assert.equal(result.code, 0, result.stderr)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

test("두 창이 같은 대상을 누르면 번호와 발송은 한 번뿐이고 일반 요청과 업무 카드를 만들지 않는다", () =>
  world(({ q, issue, sent, exists }) => {
    const second = issue()
    const first = registerInquiry(q)
    assert.equal(first.kind, "created")
    assert.match(first.record.delivery_id!, /^panel-check-[a-f0-9]{64}-0$/)
    assert.ok(first.record.body.includes("검사 중") && !requestText(first.record).includes("worker 지시서"))
    assert.equal(registerInquiry(second).record.number, 1)
    assert.deepEqual(panelRequests(q.root), [])
    retryDelivery(q.root, 1, "other")
    assert.equal(sent.length, 0)
    const call = q.resolve
    const watch = () => {
      const record = readRequestStrict(q.root, 1)
      if (record?.panel_notice === "checking") assert.ok(exists("R1.json.lock"))
      return call()
    }
    assert.equal(deliverInquiry({ ...q, resolve: watch }, 1).record?.delivery_state, "delivered")
    deliverInquiry(second, 1)
    assert.equal(sent.length, 1)
    assert.deepEqual(readRequestStrict(q.root, 1)?.board.pending, [])
    assert.throws(() => registerDelivery({ ...first.record, deliveryId: first.record.delivery_id! }, () => "fake"))
  }))

test("번호 잠금 안에서 메인이나 권한이 바뀌면 접수하지 않고 잘못된 입력도 거절한다", () =>
  world(({ q, target, exists, sent }) => {
    assert.throws(() => registerInquiry({ ...q, input: { ...(q.input as object), body: "임의" } }))
    assert.throws(() => registerInquiry({ ...q, resolve: () => ({ ...target, sourceAllowed: !exists("seq.json.lock") }) }))
    assert.throws(() => registerInquiry({ ...q, resolve: () => ({ ...target, mains: ["replacement"] }) }))
    assert.equal(readRequestStrict(q.root, 1), null)
    assert.equal(sent.length, 0)
  }))

test("발송 직전 메인이 교체되면 실패로 종결하고 보관 뒤 늦은 클릭도 같은 번호를 반환한다", () =>
  world(({ q, issue, target, sent, exists }) => {
    registerInquiry(q)
    const result = deliverInquiry({ ...q, resolve: () => (readRequestStrict(q.root, 1)?.panel_notice === "checking" ? { ...target, mains: ["replacement"] } : target) }, 1)
    assert.equal(result.record?.state, "failed")
    assert.equal(sent.length, 0)
    archiveRequest(
      q.root,
      1,
      Infinity,
      () => false,
      () => requestsDir(q.root).read((d) => renameSync(join(d, "R1.json"), join(d, "moved"))),
    )
    assert.ok(!exists("R1.json"))
    assert.equal(registerInquiry(q).record.number, 1)
    target.mains = ["replacement"]
    assert.equal(registerInquiry(issue(1)).record.number, 2)
    assert.equal(registerInquiry(issue()).record.number, 1)
  }))

test("발송 직전 창을 전환하면 보내지 않고 복귀한 창에서 같은 번호로 한 번만 다시 보낸다", () =>
  world(({ q, sent, issue }) => {
    registerInquiry(q)
    const switched = { ...q, access: () => true, resolve: () => (readRequestStrict(q.root, 1)?.panel_notice === "checking" ? null : q.resolve()) }
    const recovered = deliverInquiry(switched, 1)
    assert.equal(sent.length, 0)
    assert.equal(recovered.record?.panel_notice, "ready")
    const retry = issue()
    assert.equal(deliverInquiry(retry, 1, recovered.record?.response_version).record?.delivery_state, "delivered")
    deliverInquiry(retry, 1, recovered.record?.response_version)
    assert.equal(sent.length, 1)
  }))

test("발송 응답이 사라지면 재시도와 루프는 재전송하지 않고 원래 수신 기록만 복구한다", () =>
  world(({ q, sent, modes, target }) => {
    registerInquiry(q)
    modes.timeout = true
    assert.equal(deliverInquiry(q, 1).unconfirmed, true)
    target.mains = ["replacement"]
    retryDelivery(q.root, 1, "replacement")
    assert.equal(deliverInquiry(q, 1).unconfirmed, true)
    modes.received = true
    assert.equal(deliverInquiry(q, 1).record?.delivery_state, "delivered")
    assert.equal(sent.length, 1)
  }))

test("명확한 거절 뒤 명시적으로 다시 보낼 때 원본 버전과 양쪽 권한을 새로 본다", () =>
  world(({ q, sent, modes, target, issue }) => {
    registerInquiry(q)
    modes.reject = true
    assert.equal(deliverInquiry(q, 1).record?.panel_notice, "ready")
    deliverInquiry(q, 1, 1)
    assert.equal(sent.length, 1)
    target.ownerAllowed = false
    assert.throws(() => deliverInquiry(q, 1))
    target.ownerAllowed = true
    target.version = "v2"
    assert.equal(deliverInquiry(issue(), 1).record?.state, "failed")
    assert.equal(sent.length, 1)
  }))

test("경로를 다른 폴더로 교체하면 새 폴더에 접수 기록도 발송도 남기지 않는다", () =>
  world(({ q, sent }) => {
    renameSync(q.root, q.root + "-old")
    mkdirSync(q.root)
    assert.throws(() => registerInquiry(q))
    assert.throws(() => deliverInquiry(q, 1))
    assert.ok(!existsSync(join(q.root, ".orch")))
    rmSync(q.root, { recursive: true })
    renameSync(q.root + "-old", q.root)
    assert.equal(sent.length, 0)
  }))

test("메인의 답은 접수 이력만 바꾸고 새 작업을 배정하거나 보드에 쓰지 않는다", () =>
  world(({ q, sent }) => {
    registerInquiry(q)
    deliverInquiry(q, 1)
    assert.equal(answerRequest(q.root, 1, "accept", "다른 창", "replacement", new Date().toISOString(), { knowledge: { mode: "auto" } }).ok, false)
    const result = answerRequest(q.root, 1, "accept", "확인 중", "original", new Date().toISOString(), { knowledge: { mode: "auto" } })
    assert.ok(result.ok)
    assert.deepEqual(result.boards, [])
    assert.deepEqual(result.record.board.pending, [])
    const done = answerRequest(q.root, 1, "done", null, "original", new Date().toISOString(), {
      scopeVersion: 1,
      result: { merged_prs: [], deployment: "not_required", summary: "검사 통과" },
      knowledge: { mode: "auto" },
    })
    assert.ok(done.ok, JSON.stringify(done))
    assert.equal(done.record.result?.summary, "검사 통과")
    assert.equal(sent.length, 1)
  }))

test("진행과 대기 카드의 실제 저장 원본을 다시 읽고 사라진 업무나 다른 창의 클릭을 거부한다", () =>
  world(({ q, sent }) => {
    const root = q.root
    const board = join(root, ".orch/board.json")
    const access = { owner: root, home: root, board, identity: ["1"], ownerIdentity: ["1"] }
    const inspect = () => ({ ok: true as const, repos: [{ root, label: "예시", runs: ["original"], access }] })
    let window = "창 1"
    const scope = () => ({ root, selection: window })
    const bind = () => Object.values(inquiryList(scope(), inspect)).find((row) => row.token?.startsWith("item_"))
    const click = (token: string) => submitInquiry(scope(), { token }, inspect)
    const save = (status: string, createdAt?: string) => writeFileSync(board, JSON.stringify({ items: [{ id: "same", title: "진행 작업", status, createdAt, details: ["1. 검토"] }] }))
    save("doing")
    assert.equal(bind(), undefined)
    save("doing", "2027-01-01T00:00:00Z")
    const first = bind()!.token!
    window = "창 2"
    assert.equal(click(first), false)
    const second = bind()!.token!
    save("wait", "2027-01-01T00:00:00Z")
    assert.equal(click(second), false)
    const last = bind()!.token!
    assert.equal(click(last), true)
    assert.equal(click(last), false)
    assert.equal(readRequestStrict(root, 1)?.delivery_state, "delivered")
    assert.equal(sent.length, 1)
    const done = answerRequest(root, 1, "done", null, "original", new Date().toISOString(), {
      scopeVersion: 1,
      result: { merged_prs: [], deployment: "not_required", summary: "이전 답" },
      knowledge: { mode: "auto" },
    })
    assert.ok(done.ok)
    assert.match(bind()!.text!, /이전 답/)
    assert.equal(click(last), false)
    save("wait", "2027-01-02T00:00:00Z")
    assert.equal(bind()?.text, undefined)
    writeFileSync(board, '{"items":[]}')
    assert.equal(click(last), false)
  }))

test("한 창이 번호 잠금을 기다리는 동안 다른 창이 먼저 접수하면 잠금 뒤 처음 번호를 돌려준다", () =>
  world(({ q, issue, sent }) => {
    const second = issue()
    const storage = requestsDir(q.root)
    storage.write((dir) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "seq.json.lock"), "먼저 실행한 창", { flag: "wx" })
    })
    let paused = 0
    const later = registerInquiry(second, {
      pause: () => {
        assert.equal(++paused, 1)
        storage.write((dir) => rmSync(join(dir, "seq.json.lock")))
        const first = registerInquiry(q)
        assert.equal(first.kind, "created")
        assert.equal(deliverInquiry(q, first.record.number).record?.delivery_state, "delivered")
      },
    })
    assert.equal(paused, 1)
    assert.equal(later.kind, "existing")
    assert.equal(later.record.number, 1)
    assert.equal(readRequestStrict(q.root, 2), null)
    assert.equal(sent.length, 1)
  }))

for (const allowed of [true, false])
  test(allowed ? "발송 전 마지막 예약 조회가 시간 초과되면 양쪽 권한을 확인하고 같은 번호로 한 번만 보낸다" : "발송 전 마지막 예약 조회 실패 후 권한을 잃으면 재시도 상태를 쓰지 않는다", () =>
    world(({ q, sent, issue }) => {
      registerInquiry(q)
      let failed = false
      const interrupted = {
        ...q,
        access: () => !failed || allowed,
        resolve: () => {
          if (readRequestStrict(q.root, 1)?.panel_notice === "checking") {
            failed = true
            throw new Error("예약 목록 시간 초과")
          }
          return q.resolve()
        },
      }
      if (!allowed) {
        assert.throws(() => deliverInquiry(interrupted, 1), /권한/)
        assert.equal(readRequestStrict(q.root, 1)?.panel_notice, "checking")
        assert.equal(sent.length, 0)
        return
      }
      const first = deliverInquiry(interrupted, 1)
      assert.equal(sent.length, 0)
      assert.equal(first.record?.panel_notice, "ready")
      const retry = issue()
      assert.equal(deliverInquiry(retry, 1, first.record?.response_version).record?.delivery_state, "delivered")
      deliverInquiry(retry, 1, first.record?.response_version)
      assert.equal(sent.length, 1)
    }),
  )

test("발송 호출 안에서 예외가 나면 재발송하지 않고 수신 이력만 조회한다", () =>
  world(({ q, sent, modes }) => {
    registerInquiry(q)
    modes.crash = true
    assert.throws(() => deliverInquiry(q, 1), /전송 중 연결 종료/)
    assert.equal(readRequestStrict(q.root, 1)?.panel_notice, "checking")
    modes.crash = false
    assert.equal(deliverInquiry(q, 1).unconfirmed, true)
    modes.received = true
    assert.equal(deliverInquiry(q, 1).record?.delivery_state, "delivered")
    assert.equal(sent.length, 1)
  }))
