// lib/coordinator/requests.ts 의 요청 기록과 보드 쓰기가 도중에 끊겨도 이어지는지 임시 저장소 둘과 가짜 orca 로 본다. 프로세스를 띄우지 않는다.
// 명령(orch request)의 계약은 request/request.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { boardWriteSeam } from "../board/board-file.ts"
import { answerRequest, boardLines, newRecord, openRequest, readRequest, requestOfItem, retryDelivery } from "./requests.ts"

let tmp: string, sender: string, receiver: string
let sends: string[][]

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "requests-")))
  sender = join(tmp, "sender")
  receiver = join(tmp, "receiver")
  sends = []
  for (const repo of [sender, receiver]) {
    mkdirSync(join(repo, ".git"), { recursive: true })
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch/board.json"), '{"items":[]}')
  }
})
afterEach(() => {
  delete boardWriteSeam.before
  rmSync(tmp, { recursive: true, force: true })
})

async function world(work: () => void): Promise<void> {
  const done = await inProcess(() => (work(), 0), {
    cwd: sender,
    env: { ORCA: "fake-orca", ORCH_DIR: undefined },
    runner: (argv, opts, refuse) => {
      if (argv[0] !== "fake-orca") return repoGit(refuse)(argv, opts)
      if (!argv.includes("send")) return refuse(argv, opts)
      sends.push(argv)
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: "m" } } }), stderr: "", timedOut: false }
    },
  })
  assert.equal(done.code, 0, done.stderr)
}

const board = (repo: string) => JSON.parse(readFileSync(join(repo, ".orch/board.json"), "utf8")).items as { id: string; status: string; details: { text: string }[] }[]
const history = (repo: string) =>
  board(repo)[0]
    .details.filter((line) => / 요청 /.test(line.text))
    .map((line) => line.text.replace(/^.* 요청 /, ""))
const at = "2026-12-20T00:00:00.000Z"
// 보낸 Run 이 없는 요청이라 답 알림을 보내지 않는다
const plain = () => newRecord({ repo: receiver, number: 1, title: "로그인 고침", body: "본문", from: { repo: sender, run: null, terminal: null }, toRun: "rOld", now: at })
const answer = (action: "accept" | "done") => {
  const done = answerRequest(receiver, 1, action, null, "rB", at, { knowledge: { mode: "person", ids: [], none: "점검했다" } })
  assert.ok(done.ok, JSON.stringify(done))
  return boardLines(done.boards)
}

test("받는 쪽 보드 항목을 만든 직후 끊긴 요청은 다음 답이 그 항목에 이어 쓰고 자동 완료도 찾는다", () =>
  world(() => {
    let writes = 0
    boardWriteSeam.before = () => {
      if (++writes === 2) throw new Error("끊김")
    }
    assert.throws(() => openRequest(plain(), () => ({ ok: true })), /끊김/)
    delete boardWriteSeam.before
    assert.deepEqual([board(receiver).length, board(sender).length], [1, 0])
    assert.deepEqual(readRequest(receiver, 1)?.board.pending, ["to", "from"])

    assert.equal(requestOfItem(receiver, "req-receiver-1")?.id, "R1", "마무리가 이 항목의 요청을 찾지 못한다")
    assert.deepEqual(answer("accept"), [])
    assert.deepEqual(answer("done"), [])
    assert.deepEqual(readRequest(receiver, 1)?.board.pending, [])
    assert.deepEqual(history(receiver), ["보냄", "받음", "완료"])
    assert.deepEqual([board(receiver)[0].status, board(sender)[0].status], ["done", "done"])
  }))

test("같은 번호의 다른 항목은 보낸 곳이 같아도 제목이 다르면 이 요청의 것으로 보지 않는다", () =>
  world(() => {
    const other = [{ id: "req-receiver-1", status: "wait", title: "다른 일", details: [{ text: "보낸 곳: sender Run 없는 세션" }] }]
    writeFileSync(join(receiver, ".orch/board.json"), JSON.stringify({ items: other }))
    const opened = openRequest(plain(), () => ({ ok: true }))
    assert.ok(opened.ok && boardLines(opened.boards)[0].startsWith("BOARD-FAIL "), JSON.stringify(opened))
    assert.equal(requestOfItem(receiver, "req-receiver-1"), null)
    assert.deepEqual(board(receiver), other)
  }))

test("전달 미확인이던 일반 요청을 새 메인에게 보냈으면 기록의 받은 메인도 그 Run 이다", () =>
  world(() => {
    openRequest(plain(), () => ({ ok: false, error: "시간 초과", unconfirmed: true }))
    assert.equal(retryDelivery(receiver, 1, "rNew").error, undefined)
    assert.equal(sends[0][sends[0].indexOf("--to") + 1], "run:rNew")
    assert.equal(readRequest(receiver, 1)?.to_run, "rNew", "옛 Run 이 남으면 답할 권한과 답 없음 알림이 끝난 메인을 가리킨다")
  }))
