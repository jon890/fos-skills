// 질문 전달의 메시지 꼴, 받은 메시지 판정, 다시 보내기 시각, 보내기 전 검사(core/relay.ts)를 값만으로 본다.
// 스펙: docs/features/orch/instance-distribution/spec.md 의 REQ19(메시지 꼴), REQ20(중복과 다시 보내기), REQ12(질문 검사).
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { answerVerdict, askProblems, bodyHash, formatRelay, isRelaySubject, nextSeq, parseRelay, questionVerdict, relayId, resendAction, RETRY_MS, splitRelayId, type RelayMessage } from "./relay.ts"

const HO = "ho-20261212010101-ab12"
const ID = relayId(HO, 1)
const body = "결정: 캐시 만료\n배경: 정해야 한다\n선택지:\n- 1시간: 짧다\n- 1일: 길다\n권장: 1시간. 이유\n---\n본문 안의 구분선"

describe("질문 전달 메시지 꼴", () => {
  const messages: RelayMessage[] = [
    { type: "question", id: ID, rev: 1, handoff: HO, issue: "https://github.com/o/r/issues/7", from: "env-b", to: "env-a", kind: "decision", hash: bodyHash(body), body },
    { type: "answer", id: ID, rev: 2, from: "env-a", to: "env-b", answerType: "followup", hash: bodyHash("D1=1시간"), body: "D1=1시간" },
    { type: "ack", id: ID, rev: 1, from: "env-a", to: "env-b", of: "question", result: "open" },
    { type: "closed", id: ID, from: "env-b", to: "env-a", by: "pull" },
    { type: "pull", id: HO, from: "env-a", to: "env-b" },
  ]
  for (const m of messages) {
    test(`${m.type} 를 꼴로 만들고 다시 읽으면 같다`, () => {
      const text = formatRelay(m)
      assert.equal(isRelaySubject(text.subject), true)
      assert.deepEqual(parseRelay(text.subject, text.body), m)
    })
  }

  test("틀린 꼴은 읽지 않는다", () => {
    const good = formatRelay(messages[0])
    assert.equal(parseRelay(`[orch 질문] ${relayId(HO, 2)}`, good.body), null, "제목 번호와 본문 id 가 다르다")
    assert.equal(parseRelay(good.subject, good.body.replace("orch-relay v1", "orch-relay v2")), null, "첫 줄이 다르다")
    assert.equal(parseRelay(good.subject, good.body.replace(/hash: \w+/, "hash: 000000000000")), null, "본문 해시가 다르다")
    assert.equal(parseRelay(good.subject, good.body.replace("kind: decision", "kind: other")), null, "모르는 종류")
    assert.equal(parseRelay(good.subject, good.body.replace("rev: 1", "rev: 0")), null, "버전은 1부터다")
    const ack = formatRelay(messages[2])
    assert.equal(parseRelay(ack.subject, ack.body.replace("result: open", "result: done")), null)
    assert.equal(isRelaySubject("[orch 인계] ho-1"), false)
  })

  test("보내는 쪽이 쓰는 종류, 결과, 닫은 쪽은 모두 그대로 읽는다", () => {
    const [question, , ack, closed] = messages
    const all = [
      { ...question, kind: "confirm" },
      { ...question, kind: "notice" },
      ...["answer", "closed"].flatMap((of) => ["applied", "already-closed", "stale"].map((result) => ({ ...ack, of, result }))),
      ...["session", "worker"].map((by) => ({ ...closed, by })),
    ] as RelayMessage[]
    for (const m of all) {
      const text = formatRelay(m)
      assert.deepEqual(parseRelay(text.subject, text.body), m, text.body)
    }
  })

  test("칸이 빠졌거나 모르는 값이 든 메시지는 답이나 질문으로 적용하지 않는다", () => {
    const [question, answer, ack, closed, pull] = messages
    const other = "ho-20261212010101-zz99"
    for (const [name, m, from, to] of [
      ["모르는 종류의 답", answer, "type: followup", "type: other"],
      ["종류가 빠진 답", answer, "type: followup\n", ""],
      ["본문이 없는 답", answer, "\n---\nD1=1시간", ""],
      ["본문이 없는 질문", question, `\n---\n${body}`, ""],
      ["이슈가 빠진 질문", question, /issue: .*\n/, ""],
      ["번호와 다른 인계의 질문", question, `handoff: ${HO}`, `handoff: ${other}`],
      ["버전이 음수인 답", answer, "rev: 2", "rev: -2"],
      ["받는 맥이 빠진 받음", ack, "to: env-b\n", ""],
      ["보낸 맥이 빠진 받음", ack, "from: env-a\n", ""],
      ["무엇의 받음인지 모르는 받음", ack, "of: question", "of: other"],
      ["누가 닫았는지 모르는 닫힘 알림", closed, "by: pull", "by: other"],
      ["받는 원격이 빠진 가져오기", pull, "\nto: env-b", ""],
    ] as Array<[string, RelayMessage, string | RegExp, string]>) {
      const text = formatRelay(m)
      const broken = text.body.replace(from, to)
      assert.notEqual(broken, text.body, name)
      assert.equal(parseRelay(text.subject, broken), null, name)
    }
  })

  test("번호는 기록 파일의 이름이 되므로, 앞뒤에 다른 글이 붙은 번호의 메시지는 읽지 않는다", () => {
    const [, answer, , , pull] = messages
    for (const id of [`../${ID}`, `${ID}/../x`, `${ID}x`, HO]) {
      const text = formatRelay({ ...answer, id })
      assert.equal(parseRelay(text.subject, text.body), null, id)
      assert.equal(splitRelayId(id), null, id)
    }
    for (const id of [`../${HO}`, `${HO}/../x`, ID]) {
      const text = formatRelay({ ...pull, id })
      assert.equal(parseRelay(text.subject, text.body), null, id)
    }
  })

  test("질문 번호는 인계 번호 뒤의 순번이고 가장 큰 순번 다음을 쓴다", () => {
    assert.deepEqual(splitRelayId(ID), { handoff: HO, seq: 1 })
    assert.equal(nextSeq([], HO), 1)
    assert.equal(nextSeq([relayId(HO, 1), relayId(HO, 3), relayId("ho-20261212010101-zz", 9)], HO), 4, "지운 기록 사이의 빈 순번은 다시 쓰지 않는다")
  })
})

describe("받은 메시지 판정", () => {
  const rec = (extra: Record<string, unknown> = {}) => ({ rev: 2, hash: "aaaaaaaaaaaa", state: "open" as const, ...extra })
  test("맥이 받은 질문: 새 기록, 다음 버전, 같은 메시지, 낮은 버전, 닫힌 질문", () => {
    assert.equal(questionVerdict(null, { rev: 1, hash: "x" }), "new")
    assert.equal(questionVerdict(rec(), { rev: 3, hash: "b" }), "newer")
    assert.equal(questionVerdict(rec(), { rev: 2, hash: "aaaaaaaaaaaa" }), "duplicate")
    assert.equal(questionVerdict(rec(), { rev: 1, hash: "c" }), "stale")
    assert.equal(questionVerdict(rec(), { rev: 2, hash: "c" }), "stale", "같은 버전인데 본문이 다르면 이미 받은 질문이라고 답하지 않는다")
    assert.equal(questionVerdict(rec({ state: "closed" }), { rev: 3, hash: "b" }), "closed")
    assert.equal(questionVerdict(rec({ state: "answered" }), { rev: 3, hash: "b" }), "newer", "맥이 옛 버전에 답한 뒤 온 새 버전은 다시 연다")
  })

  test("원격이 받은 답: 적용, 같은 답, 되물음, 이미 닫힘, 낮은 버전", () => {
    const answer = (extra: Record<string, unknown> = {}) => ({ rev: 2, hash: "h1", answerType: "answer" as const, ...extra })
    assert.equal(answerVerdict(rec(), answer()), "apply")
    assert.equal(answerVerdict(rec({ state: "answered", answeredBy: "mac", answerHash: "h1" }), answer()), "again")
    assert.equal(answerVerdict(rec({ state: "answered", answeredBy: "mac", answerHash: "h1" }), answer({ hash: "h2" })), "already-closed")
    assert.equal(answerVerdict(rec({ state: "closed", answeredBy: "session" }), answer()), "already-closed")
    assert.equal(answerVerdict(rec(), answer({ answerType: "followup" })), "followup")
    assert.equal(answerVerdict(rec({ followupHash: "h1" }), answer({ answerType: "followup" })), "followup-again")
    assert.equal(answerVerdict(rec(), answer({ rev: 1 })), "stale")
  })
})

describe("다시 보내기 시각", () => {
  const T = 1_800_000_000_000
  const t = (extra: Record<string, number | null> = {}) => ({ sentAt: T, retriedAt: null, ackedAt: null, noticedAt: null, ...extra })
  test("받음 없이 30분이면 다시 보내고, 다시 보낸 뒤 30분이면 한 번 알린다", () => {
    assert.equal(resendAction(t(), T + RETRY_MS - 1), null)
    assert.equal(resendAction(t(), T + RETRY_MS), "resend")
    assert.equal(resendAction(t({ retriedAt: T + RETRY_MS }), T + 2 * RETRY_MS - 1), null)
    assert.equal(resendAction(t({ retriedAt: T + RETRY_MS }), T + 2 * RETRY_MS), "notice")
    assert.equal(resendAction(t({ retriedAt: T, noticedAt: T }), T + 9 * RETRY_MS), null, "알린 뒤에는 더 하지 않는다")
    assert.equal(resendAction(t({ ackedAt: T + 1 }), T + 9 * RETRY_MS), null, "받음을 받았다")
    assert.equal(resendAction(t({ sentAt: null }), T + 9 * RETRY_MS), null, "보낸 적이 없다")
  })
})

describe("보내기 전 질문 검사", () => {
  test("결정 블록 형식, 시안 줄, 이 머신 경로, 확인 요청의 GitHub 주소를 본다", () => {
    assert.deepEqual(askProblems("decision", body), [])
    assert.match(askProblems("decision", "결정: 하나\n- a\n권장: a").join("\n"), /선택지 줄이 둘 이상/)
    assert.match(askProblems("decision", `${body}\n종류: 화면\n시안: /home/me/a.html`).join("\n"), /`시안:` 줄이 있다/)
    assert.match(askProblems("confirm", "스펙을 확인해 달라. /Users/me/spec.md").join("\n"), /이 머신의 경로/)
    assert.match(askProblems("confirm", "스펙을 확인해 달라.").join("\n"), /https:\/\/github\.com\/ 주소가 없다/)
    assert.deepEqual(askProblems("confirm", "스펙: https://github.com/o/r/blob/feat/x/docs/spec.md 목표와 범위 요약"), [])
  })

  test("맥이 시안 파일을 읽지 못하므로 화면 결정 질문에 시안이 없어도 보내게 한다", () => {
    const screen = "결정: 버튼 자리\n종류: 화면\n배경: 정해야 한다\n선택지:\n- 위: 먼저 보인다\n- 아래: 손이 닿는다\n권장: 위. 이유"
    assert.deepEqual(askProblems("decision", screen), [])
  })
})

describe("보내기 전 질문 검사: 경계", () => {
  const local = (text: string) => askProblems("confirm", `https://github.com/o/r/blob/x/a.md\n${text}`).some((problem) => problem.includes("이 머신의 경로"))

  test("앞에 기호나 글이 붙은 이 머신 경로도 막고, 주소와 다른 머신 경로는 막지 않는다", () => {
    for (const text of ["file:///Users/me/spec.md", "참고:/Users/me/spec.md", "</home/me/a.md>", "[스펙](/Users/me/spec.md)", "「/tmp/a.md」", "~/notes.md", "| /var/a |"])
      assert.equal(local(text), true, text)
    for (const text of [
      "https://ex.com/home/a",
      "https://ex.com/#/opt/a",
      "server:/opt/app",
      "docs/home/a.md",
      "./tmp/a",
      "a~/b",
      "https://github.com/o/r/blob/b/src/[locale]/var/page.tsx",
      "app/(main)/opt/page.tsx",
      "GET /users/{id}/var/feed",
      "@/opt/x",
      "<repo>/tmp/a",
    ])
      assert.equal(local(text), false, text)
  })
})
