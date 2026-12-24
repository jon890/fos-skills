// 지식 후보 파일의 꼴과 같은 후보 판정, 상태 전이, 오래된 쪽 판정(core/knowledge.ts)을 본다(스펙 REQ2, REQ5, REQ11).
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import {
  canSet,
  compareIds,
  decideAdd,
  factBlocks,
  factLine,
  fixBlocked,
  freeId,
  idBase,
  isStale,
  keepFacts,
  keyOf,
  parse,
  parseReplySummary,
  parseSearchTsv,
  render,
  replyOutcome,
  statusAfterMerge,
  dropReasonOf,
  dropRepeatSlug,
  repeatedDropReason,
  sameDropReason,
  statusOf,
  textProblem,
  withFact,
  withField,
  withMemo,
} from "./knowledge.ts"

function candidate(id: string, head: Record<string, string>) {
  const c = parse(render(head, [{ date: "2026-12-12", fact: "사실", source: "s", from: "코디네이터" }]), id)
  assert.ok(c)
  return c
}

const team = { 종류: "새 사실", 층: "team", 주제: "배포 서버 DNS" }

describe("파일 꼴", () => {
  test("머리 칸과 사실 줄로 쓰고 다시 읽는다", () => {
    const text = render({ ...team, 상태: "보류", "적은 날": "2026-12-12" }, [{ date: "2026-12-12", fact: "운영 담당에게 요청한다", source: "", from: "worker w1" }])
    assert.match(
      text,
      /^---\n종류: 새 사실\n층: team\n주제: 배포 서버 DNS\n상태: 보류\n적은 날: 2026-12-12\n겹침:\n원본 문서:\n고칠 쪽:\n이전:\n---\n- 2026-12-12 운영 담당에게 요청한다 \| 출처: 없음 \| 적은 곳: worker w1\n$/,
    )
    const c = parse(text, "x")
    assert.equal(c?.status, "보류")
    assert.equal(c?.values["주제"], "배포 서버 DNS")
  })

  test("상태 칸의 첫 낱말이 상태이고 모르는 낱말은 null 이다", () => {
    assert.equal(statusOf("보냄: R12 2026-12-12"), "보냄")
    assert.equal(statusOf("넘김: https://example.invalid/pr/1"), "넘김")
    assert.equal(statusOf("뺌: 중복"), "뺌")
    assert.equal(statusOf("보류중"), null)
    assert.equal(statusOf(""), null)
  })

  test("뺀 이유는 빈칸, 대소문자, 한글 정규화만 맞추고 둘 이상일 때 반복이다", () => {
    const folded = "  Dooray   cli 한계 ".normalize("NFD")
    assert.equal(sameDropReason("Dooray CLI 한계", folded), true)
    assert.equal(sameDropReason("Dooray CLI 한계", "다른 이유"), false)
    assert.equal(sameDropReason("   ", "   "), false)
    assert.equal(dropReasonOf("뺌: Dooray CLI 한계"), "Dooray CLI 한계")
    assert.equal(dropReasonOf("넘김: https://example.invalid/pr/1"), "")
    assert.equal(repeatedDropReason(["Dooray CLI 한계"], "dooray cli 한계"), false)
    assert.equal(repeatedDropReason(["Dooray CLI 한계", "dooray cli 한계"], folded), true)
    assert.equal(dropRepeatSlug("Dooray CLI 한계"), dropRepeatSlug(folded))
    assert.match(dropRepeatSlug("Dooray CLI 한계"), /^knowledge-drop-[0-9a-f]{8}$/)
  })

  test("사실을 더하면 본문 끝에 줄이 붙고 상태를 바꿀 수 있다", () => {
    const c = candidate("a", { ...team, 상태: "보류" })
    const text = withFact(c, { date: "2026-12-13", fact: "둘째", source: "메일", from: "코디네이터" }, "후보")
    assert.match(text, /상태: 후보\n/)
    assert.equal(text.trimEnd().split("\n").at(-1), factLine({ date: "2026-12-13", fact: "둘째", source: "메일", from: "코디네이터" }))
  })

  test("줄바꿈과 사실 줄 구분자가 든 입력은 문제를 낸다", () => {
    assert.ok(textProblem("a\nb"))
    assert.ok(textProblem("a | b"))
    assert.equal(textProblem("a|b"), null)
  })

  test("파일 이름은 날짜와 층과 주제의 해시이고 겹치면 꼬리를 붙인다", () => {
    const base = idBase("2026-12-12", "team", "배포 서버 DNS")
    assert.match(base, /^2026-12-12-[0-9a-f]{8}$/)
    assert.equal(idBase("2026-12-12", "team", " 배포  서버 dns"), base)
    assert.notEqual(idBase("2026-12-12", "org", "배포 서버 DNS"), base)
    assert.equal(
      freeId(base, (x) => x === base || x === `${base}-2`),
      `${base}-3`,
    )
  })
})

describe("같은 후보 판정", () => {
  const key = { layer: "team", topic: "배포 서버 dns", kind: "새 사실" as const }

  test("보류나 후보가 있으면 합친다", () => {
    const open = candidate("a", { ...team, 상태: "후보" })
    const d = decideAdd([open], key)
    assert.equal(d.action, "merge")
  })

  test("뺀 후보가 있으면 적지 않는다", () => {
    assert.equal(decideAdd([candidate("a", { ...team, 상태: "뺌: 중복" })], key).action, "dropped")
  })

  test("보냄이나 넘김뿐이면 새 후보를 만들고 가장 늦은 것을 이전으로 가리킨다", () => {
    const d = decideAdd([candidate("2026-12-01-aaaaaaaa", { ...team, 상태: "넘김: pr" }), candidate("2026-12-05-aaaaaaaa", { ...team, 상태: "보냄: R3 2026-12-05" })], key)
    assert.equal(d.action, "new")
    assert.equal(d.action === "new" ? d.previous?.id : null, "2026-12-05-aaaaaaaa")
  })

  test("같은 날 꼬리가 두 자리가 되어도 이전은 수가 가장 큰 후보를 가리킨다", () => {
    const base = "2026-12-12-aaaaaaaa"
    const closed = [base, ...Array.from({ length: 9 }, (_, i) => `${base}-${i + 2}`)].map((id) => candidate(id, { ...team, 상태: "넘김: pr" }))
    const d = decideAdd(closed, key)
    assert.equal(d.action === "new" ? d.previous?.id : null, `${base}-10`)
    assert.ok(compareIds(`${base}-9`, `${base}-10`) < 0)
    assert.ok(compareIds(base, `${base}-2`) < 0)
    assert.ok(compareIds("2026-12-11-bbbbbbbb-3", base) < 0)
  })

  test("층이나 종류나 원본 문서가 다르면 다른 후보다", () => {
    const open = candidate("a", { ...team, 상태: "후보" })
    assert.deepEqual(decideAdd([open], { ...key, layer: "org" }), { action: "new", previous: null })
    assert.deepEqual(decideAdd([open], { ...key, kind: "저장소 문서", repoDoc: "docs/a.md" }), { action: "new", previous: null })
    const doc = candidate("b", { ...team, 종류: "저장소 문서", "원본 문서": "docs/a.md", 상태: "후보" })
    assert.equal(decideAdd([doc], { ...key, kind: "저장소 문서", repoDoc: "docs/a.md" }).action, "merge")
    assert.deepEqual(decideAdd([doc], { ...key, kind: "저장소 문서", repoDoc: "docs/b.md" }), { action: "new", previous: null })
    assert.equal(keyOf(candidate("c", { ...team, 종류: "모름", 상태: "후보" })), null)
  })

  test("보류는 출처가 있는 사실이 더해질 때만 후보가 된다", () => {
    assert.equal(statusAfterMerge("보류", "메일 제목"), "후보")
    assert.equal(statusAfterMerge("보류", " "), "보류")
    assert.equal(statusAfterMerge("후보", ""), "후보")
  })
})

describe("set 전이", () => {
  test("보류와 후보와 보냄은 뺌으로, 보냄과 저장소 문서 후보만 넘김으로 바꾼다", () => {
    assert.ok(canSet(candidate("a", { ...team, 상태: "보류" }), "뺌"))
    assert.ok(canSet(candidate("a", { ...team, 상태: "보냄: R1 2026-12-12" }), "넘김"))
    assert.equal(canSet(candidate("a", { ...team, 상태: "후보" }), "넘김"), false)
    assert.ok(canSet(candidate("a", { ...team, 종류: "저장소 문서", 상태: "후보" }), "넘김"))
    assert.equal(canSet(candidate("a", { ...team, 상태: "넘김: pr" }), "뺌"), false)
    assert.equal(canSet(candidate("a", { ...team, 상태: "뺌: x" }), "뺌"), false)
  })
})

describe("묶음과 회신 꼴", () => {
  test("겹침 검색 TSV 는 층 경로와 확인 날짜를 읽고 같은 경로를 한 번만 낸다. 빈 출력은 겹침 없음, 꼴이 다른 출력은 null 이다", () => {
    assert.deepEqual(parseSearchTsv("team/a.md\t2026-01-02\nteam/a.md\t-\ncompany/b/c.md\t-\n"), [
      { path: "team/a.md", layer: "team", verified: "2026-01-02" },
      { path: "company/b/c.md", layer: "company", verified: null },
    ])
    assert.deepEqual(parseSearchTsv("\n"), [])
    assert.equal(parseSearchTsv('{"results":[]}'), null)
  })

  test("회신 요약은 탭으로 나눈 넘김과 뺌 줄만 읽는다", () => {
    const got = parseReplySummary("a\t넘김\thttps://x/pr/1\nb\t뺌\t이미 있음\nc\t모름\tx\n그냥 글")
    assert.deepEqual(
      [...got],
      [
        ["a", { status: "넘김", note: "https://x/pr/1" }],
        ["b", { status: "뺌", note: "이미 있음" }],
      ],
    )
    assert.equal(parseReplySummary(null).size, 0)
  })

  test("요청 상태와 회신 줄로 후보의 다음 상태를 정한다", () => {
    const line = { status: "넘김" as const, note: "https://x/pr/1" }
    assert.deepEqual(replyOutcome("done", null, line), { action: "set", value: "넘김: https://x/pr/1" })
    assert.deepEqual(replyOutcome("done", null, undefined), { action: "mismatch" })
    assert.deepEqual(replyOutcome("failed", "검사 실패", undefined), { action: "set", value: "후보", memo: "보낸 요청이 실패했다: 검사 실패" })
    assert.deepEqual(replyOutcome("rejected", "범위 밖", undefined), { action: "set", value: "뺌: 범위 밖" })
    for (const state of ["sent", "accepted", "held"]) assert.deepEqual(replyOutcome(state, null, undefined), { action: "wait" })
  })

  test("다른 저장소가 보낸 회신 이유에 유니코드 줄 구분 문자가 들어도 뺀 후보로 다시 읽히고 같은 주제를 막는다", () => {
    for (const mark of ["\u2028", "\u2029"]) {
      const sent = parse(render({ ...team, 상태: "보냄: R3 2026-12-12" }, []), "a")
      assert.ok(sent)
      const reply = parseReplySummary(`a\t뺌\t이미${mark}있다`).get("a")
      const outcome = replyOutcome("done", null, reply)
      assert.ok(outcome.action === "set")
      const saved = parse(withField(sent.lines, sent, "상태", outcome.value).join("\n"), "a")
      assert.ok(saved)
      assert.equal(saved.status, "뺌")
      assert.equal(saved.values["상태"], "뺌: 이미 있다")
      const key = keyOf(saved)
      assert.ok(key)
      assert.equal(decideAdd([saved], key).action, "dropped")
    }
  })

  test("새 후보의 머리 칸에 유니코드 줄 구분 문자가 들어도 주제를 다시 읽는다", () => {
    assert.equal(parse(render({ ...team, 주제: "배포\u2028절차" }, []), "a")?.values["주제"], "배포 절차")
  })

  test("사실 줄 묶음은 메모 줄을 앞 사실에 붙이고, 앞 몇 묶음만 남길 수 있다", () => {
    const c = parse(
      withMemo(
        render(team, [
          { date: "2026-12-12", fact: "하나", source: "s", from: "x" },
          { date: "2026-12-12", fact: "둘", source: "", from: "x" },
        ]),
        "메모",
      ),
      "a",
    )
    assert.ok(c)
    const blocks = factBlocks(c)
    assert.equal(blocks.length, 2)
    assert.equal(blocks[0].sourced, true)
    assert.equal(blocks[1].sourced, false)
    assert.equal(blocks[1].lines.length, 2)
    const kept = keepFacts(c, 1)
    assert.match(kept, /하나/)
    assert.doesNotMatch(kept, /둘|메모/)
  })
})

describe("오래된 쪽 판정", () => {
  test("마지막 확인에서 지난 날수가 기준보다 크면 오래된 쪽이고, 같거나 작으면 아니다", () => {
    assert.equal(isStale("2026-12-12", "2025-12-11", 365), true)
    assert.equal(isStale("2026-12-12", "2025-12-12", 365), false)
    assert.equal(isStale("2026-12-12", "2026-12-01", 365), false)
  })

  test("날짜 모름이나 날짜 꼴이 아닌 값은 오래된 쪽이 아니다", () => {
    assert.equal(isStale("2026-12-12", null, 365), false)
    assert.equal(isStale("2026-12-12", "2025-13-40", 365), false)
  })

  test("같은 쪽의 고침 후보가 열려 있거나 뺀 것이면 막고, 넘긴 것이나 다른 종류는 막지 않는다", () => {
    const fix = (status: string, page = "team/a.md") => candidate(`f-${status}`, { 종류: "기존 쪽 고침", 층: "team", 주제: page, 상태: status, "고칠 쪽": page })
    for (const status of ["보류", "후보", "보냄: R3 2026-12-01", "뺌: 사용자가 뺐다"]) assert.equal(fixBlocked([fix(status)], "team/a.md"), true, status)
    assert.equal(fixBlocked([fix("넘김: https://example.invalid/pr/1")], "team/a.md"), false)
    assert.equal(fixBlocked([fix("후보", "team/b.md")], "team/a.md"), false)
    assert.equal(fixBlocked([candidate("n", { ...team, 상태: "후보", 주제: "team/a.md" })], "team/a.md"), false)
  })
})

test("사실 줄에 넣으면 구분자가 되는 앞뒤 세로줄도 알린다", () => {
  for (const value of ["표의 끝은 |", "| 로 시작한다"]) assert.ok(textProblem(value), value)
  for (const value of ["a|b", "a||", "|a"]) assert.equal(textProblem(value), null, value)
})
