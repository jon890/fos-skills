import assert from "node:assert/strict"
import { join } from "node:path"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { fakeCommand, test } from "../../../tests/helpers/command-test.ts"
import { plainFile } from "../fs.ts"
import { poll, REPLY_LIMIT, snapshot, type Message } from "./questions.ts"

const QUESTION_AT = "2026-12-26T10:00:00Z"
const NEWER = "2026-12-26T10:00:01Z"
const OLDER = "2026-12-26T09:59:59Z"
const NOW = Date.parse(NEWER) / 1000

function question(id: string, handle = "dispatch:busy"): Message {
  return { id, type: "question", run_id: "run", from_handle: handle, to_handle: "run:run", thread_id: id, created_at: QUESTION_AT, body: "질문" }
}

function mail(count: number, at: string): Message[] {
  return Array.from({ length: count }, (_, i) => ({ id: `status-${i}`, created_at: at, type: "status" }))
}

function mailbox(questions: Message[], inbox: Record<string, Message[] | ((limit: number) => Message[])>) {
  const tmp = tempDir("question-replies-")
  const calls: Array<[string, number]> = []
  process.env.ORCH_MACHINE_DIR = join(tmp, "machine")
  process.env.ORCA = fakeCommand(join(tmp, "orca"), (args) => {
    let messages: Message[] = []
    if (args[1] === "check" && args.includes("--all")) messages = questions
    else if (args[1] === "inbox") {
      const handle = args[args.indexOf("--terminal") + 1]
      const limit = Number(args[args.indexOf("--limit") + 1])
      calls.push([handle, limit])
      const rows = inbox[handle]
      messages = typeof rows === "function" ? rows(limit) : (rows ?? []).slice(0, limit)
    }
    return { stdout: JSON.stringify({ ok: true, result: { messages } }) }
  })
  return { calls, state: plainFile(join(tmp, "seen.json")) }
}

test("메일함이 200건으로 차도 가장 오래된 메시지가 질문보다 이르면 바로 알린다", () => {
  const asked = question("new")
  const { calls, state } = mailbox([asked], { "dispatch:busy": [...mail(REPLY_LIMIT - 1, NEWER), ...mail(1, OLDER)] })
  assert.deepEqual(
    poll("run", state, NOW, 600).notices.map((notice) => notice.message.id),
    ["new"],
  )
  assert.deepEqual(calls, [["dispatch:busy", REPLY_LIMIT]])
})

test("같은 메일함에 질문이 여럿이어도 한 번만 더 읽고 200건 밖에 있는 답을 찾는다", () => {
  const asked = [question("answered"), question("latest")]
  asked[1].created_at = NEWER
  const reply = { id: "answer", run_id: "run", from_handle: "run:run", to_handle: "dispatch:busy", thread_id: "answered", created_at: QUESTION_AT }
  const { calls } = mailbox(asked, { "dispatch:busy": [...mail(REPLY_LIMIT, NEWER), reply] })
  assert.deepEqual(snapshot("run").pending, [asked[1]])
  assert.deepEqual(calls, [
    ["dispatch:busy", REPLY_LIMIT],
    ["dispatch:busy", 500],
  ])
})

test("500건 뒤의 답은 1000건까지 읽어 확인하고 다른 worker 는 다시 읽지 않는다", () => {
  const asked = [question("answered"), question("open", "dispatch:open")]
  const reply = { id: "answer", run_id: "run", from_handle: "run:run", to_handle: "dispatch:busy", thread_id: "answered", created_at: QUESTION_AT }
  const { calls } = mailbox(asked, { "dispatch:busy": [...mail(517, NEWER), reply] })
  assert.deepEqual(snapshot("run").pending, [asked[1]])
  assert.deepEqual(calls, [
    ["dispatch:busy", REPLY_LIMIT],
    ["dispatch:open", REPLY_LIMIT],
    ["dispatch:busy", 500],
    ["dispatch:busy", 1000],
  ])
})

test("메일함 하나의 답변 여부가 불명확해도 다른 메일함의 질문은 알린다", () => {
  const asked = [question("maybe"), question("open", "dispatch:open")]
  const { state } = mailbox(asked, { "dispatch:busy": (limit) => mail(limit, QUESTION_AT) })
  const found = poll("run", state, NOW, 600)
  assert.deepEqual(found.pending, [asked[1]])
  assert.deepEqual(
    found.notices.map((notice) => notice.message.id),
    ["open"],
  )
  assert.deepEqual(found.unverified, [asked[0]])
})

test("가장 오래된 메시지의 시각을 읽지 못하면 확인 방법을 한 번만 알리고 재알림은 하지 않는다", () => {
  const { state } = mailbox([question("maybe")], { "dispatch:busy": (limit) => [...mail(limit - 1, NEWER), ...mail(1, "invalid")] })
  const first = poll("run", state, NOW, 600)
  assert.deepEqual(first.notices, [])
  assert.equal(first.unverifiedNotices.length, 1)
  assert.match(first.unverifiedNotices[0], /maybe.*이미 답했을 수 있다.*orca orchestration inbox/s)
  const later = poll("run", state, NOW + 601, 600)
  assert.deepEqual(later.notices, [])
  assert.deepEqual(later.unverifiedNotices, [])
})

test("확인 안내 전송에 실패하면 다시 보내고 뒤에 답이 없다고 확인하면 일반 질문을 알린다", () => {
  let complete = false
  const { state } = mailbox([question("maybe")], { "dispatch:busy": (limit) => (complete ? [] : mail(limit, NEWER)) })
  assert.equal(poll("run", state, NOW, 600, {}, () => false).unverifiedNotices.length, 1)
  assert.equal(poll("run", state, NOW + 1, 600, {}, () => true).unverifiedNotices.length, 1)
  assert.equal(poll("run", state, NOW + 2, 600).unverifiedNotices.length, 0)
  complete = true
  const found = poll("run", state, NOW + 3, 600)
  assert.match(found.notices[0].line, /^QUESTION maybe /)
})
