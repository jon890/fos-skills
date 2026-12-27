// 기록 묶음의 `다음:` 이 판정 부분을 바꾸지 않는지, 줄을 읽는 코드가 전과 같이 읽는지 본다.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { APPROVAL_REJECT_NEXT } from "./board.ts"
import { documentMatchNext, knowledgeNext } from "./knowledge.ts"
import { splitNext } from "./next.ts"
import { feedbackNext, followupNext, nightNext, studyNext } from "./records.ts"

const CASES: [(line: string) => string, string][] = [
  [knowledgeNext, "KNOWLEDGE-MISSING 층"],
  [knowledgeNext, "KNOWLEDGE-UNCHECKED"],
  [knowledgeNext, "KNOWLEDGE-SECRET 사실 github-token"],
  [knowledgeNext, "KNOWLEDGE-BUNDLE 2026-12-23 /tmp/bundle.md 3"],
  [knowledgeNext, "KNOWLEDGE-REPLY-MISMATCH R12 1"],
  [knowledgeNext, "KNOWLEDGE-SEND-FAIL 요청 번호를 받지 못했다"],
  [knowledgeNext, "APPROVAL-REJECT 아직 누르지 않음"],
  [nightNext, "NIGHT-REPORT /tmp/report.html"],
  [nightNext, "NIGHT-REPORT /tmp/report.md"],
  [nightNext, "NIGHT-BRIEF /tmp/report.html"],
  [nightNext, "NIGHT-BRIEF-REFUSED tiles 는 2개까지다"],
  [nightNext, "NIGHT-BRIEF-FAIL 3: tag: <div> 가 닫히지 않았다"],
  [nightNext, "NIGHT-ASK night-decide-2026-12-22-ab 배포할까"],
  [followupNext, "FOLLOWUP #787 알림 보냄 smoke"],
  [followupNext, "FOLLOWUP-MISSING #1"],
  [followupNext, "FOLLOWUP-BROKEN 후속 검증 파일을 읽지 못했다: /tmp/followups.json: Unexpected end of JSON input"],
  [followupNext, "FOLLOWUP-BROKEN 깨진 후속 검증 파일이 남아 있다: /tmp/followups.json.broken-1"],
  [followupNext, "FINISH-START-FAIL 787 실행하지 못했다"],
  [studyNext, "같은 후보가 이미 있다(후보): /tmp/a.md"],
  [feedbackNext, "DRY-RUN 1 files 2 candidates"],
]

describe("기록 묶음의 다음 할 일", () => {
  test("할 일은 줄 끝에만 붙고 떼면 원래 판정 줄이다", () => {
    for (const [decorate, line] of CASES) {
      const got = decorate(line)
      assert.ok(got.startsWith(line), got)
      assert.equal(splitNext(got).head, line, got)
      assert.ok(splitNext(got).action, got)
    }
  })

  test("할 일이 없는 줄과 이미 할 일을 말하는 줄은 그대로다", () => {
    for (const [decorate, line] of [
      [knowledgeNext, "KNOWLEDGE-ADDED 2026-12-23-ab 후보"],
      [knowledgeNext, "KNOWLEDGE-SEND-FAIL 한쪽을 set --status 뺌 으로 빼고 bundle --rebuild 로 다시 묶는다"],
      [knowledgeNext, "APPROVAL-REJECT 취소됨. 다음: 실행하지 않는다"],
      [followupNext, "FOLLOWUP #787 배포 확인 전(pending) smoke"],
      [followupNext, "FOLLOWUP #789 끝남 smoke"],
      [nightNext, "NIGHT-DONE 2026-12-22 /tmp/x.md"],
      [nightNext, "  NIGHT-BROKEN 처럼 들여 쓴 보고 본문"],
    ] as const)
      assert.equal(decorate(line), line)
  })

  test("지식 묶음의 카드 id 는 줄에 적힌 것을 쓰고 없으면 묶음 키로 만든다", () => {
    assert.match(knowledgeNext("KNOWLEDGE-BUNDLE 2026-12-23 /tmp/b.md 3"), /approval add knowledge-2026-12-23 /)
    assert.match(knowledgeNext("KNOWLEDGE-BUNDLE 2026-12-23 /tmp/b.md 3 카드 knowledge-ab12cd34-2026-12-23"), /approval add knowledge-ab12cd34-2026-12-23 /)
  })

  test("승인이 이미 쓰인 카드는 새 카드를 만들어 다시 승인받으라고 알린다", () => {
    assert.match(knowledgeNext("APPROVAL-REJECT 이미 사용한 승인이다"), /orch knowledge bundle/)
    assert.doesNotMatch(knowledgeNext("APPROVAL-REJECT 버전이 다름"), /orch knowledge bundle/)
    assert.match(APPROVAL_REJECT_NEXT["이미 사용함"]("knowledge-2026-12-23"), /orch knowledge bundle/)
    assert.doesNotMatch(APPROVAL_REJECT_NEXT["이미 사용함"]("knowledge-public-ab12cd34"), /orch knowledge bundle/)
  })

  test("넘길 곳 설정이 없는 묶음 줄은 카드를 올리라고 하지 않는다", () => {
    const got = knowledgeNext("KNOWLEDGE-BUNDLE 2026-12-23 /tmp/b.md 3 맥락 문서 저장소 설정이 없다. orch config set knowledge.repo <경로> 으로 설정하면 넘길 수 있다")
    assert.match(got, /카드를 올리지 않고/)
    assert.doesNotMatch(got, /approval add/)
  })

  test("문서에 같은 사실이 있으면 그 후보 id 를 빼는 명령을 알린다", () => {
    assert.match(documentMatchNext('KNOWLEDGE-DOCUMENT-MATCH "/a.md"', "2026-12-23-ab"), /set --id 2026-12-23-ab --status 뺌/)
  })
})
