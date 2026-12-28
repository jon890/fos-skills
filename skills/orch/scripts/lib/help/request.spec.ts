import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { DOCTOR_NEXT } from "./doctor.ts"
import { knowledgeNext } from "./knowledge.ts"
import { LOOP_NEXT } from "./loop.ts"
import { nextAction } from "./next.ts"
import { noticeNext } from "./notices.ts"
import { OPEN_MAIN_NEXT, REQUEST_NEXT, requestHelp, requestUsage } from "./request.ts"
import { STATUS_NEXT } from "./tools.ts"

const request = (line: string) => nextAction(line, REQUEST_NEXT) ?? ""
const loop = (line: string) => nextAction(line, LOOP_NEXT) ?? ""

describe("요청과 메인 확인 출력의 할 일", () => {
  test("받는 메인이 없으면 사용자 승인을 먼저 받게 하고 답할 사람이 없으면 열지 않게 한다", () => {
    const ask = nextAction("MAIN-OPEN-ASK repo=/r kind=요청 agent=? 「제목」", OPEN_MAIN_NEXT) ?? ""
    assert.match(ask, /사용자에게 묻는다.*승인받으면 MAIN-OPEN-WITH/)
    assert.match(ask, /답할 수 없으면 열지 않고/)
  })

  test("전달을 확인하지 못한 요청은 다시 보내지 말라 하고 기록 없는 알림은 보낸 쪽이 정하게 한다", () => {
    assert.match(request("REQUEST-SEND-UNCONFIRMED R3 시간 초과"), /^다시 보내지 않는다/)
    assert.match(request("REQUEST-SEND-UNCONFIRMED 시간 초과"), /다시 보낼지 정한다/)
  })

  test("완료가 거절된 이유마다 다시 닫는 방법을 알려 준다", () => {
    assert.match(request("REQUEST-SCOPE-NOT-APPLIED R3"), /mark-scope-applied/)
    assert.match(request("REQUEST-SCOPE-VERSION-MISMATCH R3"), /scope_version/)
    assert.match(request("REQUEST-WORK-REMAINING R3 열린 PR"), /끝낸 뒤 다시 닫는다/)
    assert.match(request("REQUEST-RESULT-REQUIRED R3"), /--result-file/)
    assert.match(request("REQUEST-RESULT-UNCONFIRMED R3"), /orch request fail/)
    assert.match(request("REQUEST-REFUSED R3 accepted reject"), /orch request fail/)
  })

  test("보낸 쪽이 볼 조회 명령이 있는 알림 건너뜀만 그 명령을 전하라고 한다", () => {
    assert.match(request("REQUEST-NOTIFY-SKIP R3 끝났다. a 세션에서 orch request get --to /b --id 3 로 확인한다"), /사용자에게 위 조회 명령/)
    assert.equal(request("REQUEST-NOTIFY-SKIP R3 보낸 세션에 Run 이 없다"), "")
  })

  test("새 요청 알림은 바로 답하되 사용자 결정과 다르면 먼저 묻게 한다", () => {
    const next = noticeNext("REQUEST", "a 의 Run r 이 b 에 새 요청을 보냈다: REQ3 「제목」\n\n본문") ?? ""
    assert.match(next, /받음, 보류, 거절 가운데 하나를 바로 보낸다.*사용자에게 먼저 묻는다/)
    assert.match(noticeNext("REQUEST-SCOPE-PROPOSED", "REQ3 「제목」의 범위 변경") ?? "", /--id 3 .*answer-scope.*mark-scope-applied/)
    assert.match(noticeNext("REQUEST-SCOPE-ANSWERED", "REQ3 「제목」의 범위 변경") ?? "", /get --to .*--id 3 /)
  })

  test("앞 메인이 남긴 요청이 공개 지식 요청이면 답하지 않게 한다", () => {
    for (const state of ["sent", "accepted"]) assert.match(loop(`REQUEST-OPEN R7 ${state} 제목`), /knowledge-public- 으로 시작하면 .*답하지 않는다/)
  })

  test("루프 시작이 막히면 넘겨받기는 사용자에게 묻고 묶이지 않은 터미널은 복구 명령을 부르게 한다", () => {
    assert.match(loop("TAKEOVER-CONFIRM r1 terminal=t"), /루프에서 빠진다고 사용자에게 알리고 묻는다. 대신 답하지 않는다/)
    assert.match(loop("LOOP-START-UNBOUND r1"), /LOOP-REBIND/)
    assert.match(loop("TAKEOVER-FAIL stop"), /pid/)
    assert.match(loop("TAKEOVER-FAIL start"), /이미 메인/)
    assert.equal(loop("WORKER-MOVE-FAIL t1 /tmp/a b/handover.md"), "`orch worker adopt --apply t1 --spec '/tmp/a b/handover.md'`")
    assert.match(loop("REQUEST-OPEN R7 sent 제목"), /--id 7 .*accept/)
    assert.match(loop("REQUEST-OPEN R7 accepted 제목"), /이어 맡는다/)
  })

  test("메인이 사라졌으면 복구 명령을, 등록이 없으면 루프 시작을 안내한다", () => {
    assert.match(nextAction("MAIN-NONE stale=-", STATUS_NEXT) ?? "", /orch loop start/)
    assert.match(nextAction("MAIN-NONE stale=r1", STATUS_NEXT) ?? "", /MAIN-REBIND/)
    assert.match(nextAction("FOREIGN-WORKER d1 run=r9 worktree=/w spec=- caller_repo=-", DOCTOR_NEXT) ?? "", /원래 Run r9/)
  })

  test("공개 지식 원고는 직접 확인한 뒤에만 남기고 검사에 걸린 후보는 빼거나 고치게 한다", () => {
    assert.match(knowledgeNext("KNOWLEDGE-PUBLIC-REVIEW k1 v1 원고 확인 뒤 남긴다"), /다음: 원고를 읽고/)
    assert.match(knowledgeNext("KNOWLEDGE-PUBLIC-HOLD k1 공개 검사: 주소"), /--exclude/)
    assert.match(knowledgeNext("KNOWLEDGE-PUBLIC-HOLD R3 설정이 없다"), /사용자에게 확인받은 뒤/)
  })

  test("확인 생략 거절은 문장을 빼거나 원문을 붙이라 하고 보내기와 받기 도움말에 그 규칙이 있다", () => {
    assert.match(request("REQUEST-CONSENT-UNQUOTED 걸린 문장"), /빼거나.*`> ` 로 시작하는 줄에 원문 그대로/)
    assert.match(requestHelp("send"), /`> ` 줄로 원문 인용해야 보낸다/)
    assert.match(requestHelp("accept"), /`> ` 인용이 그 일을 가리키는지 확인하고.*앞뒤 사진/)
  })

  test("동작을 알면 그 도움말만, 모르면 동작마다 사용법 한 줄을 낸다", () => {
    assert.match(requestHelp("send"), /사용법: orch request send .*\n[\s\S]*종료 코드: /)
    assert.equal(requestUsage("send").split("\n").length, 1)
    assert.ok(
      requestHelp(undefined)
        .split("\n")
        .every((line) => line.startsWith("사용법: orch request ")),
    )
  })
})
