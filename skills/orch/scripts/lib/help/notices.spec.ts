import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { modelItemId } from "../../core/model-names.ts"
import { RETURN_REASONS } from "../distribution/handoff-records.ts"
import { LOOP_NEXT } from "./loop.ts"
import { nextAction, splitNext } from "./next.ts"
import { hasNotice, noticeBody, noticeNext } from "./notices.ts"
import { STATUS_NEXT } from "./tools.ts"

test("한 줄 알림은 원래 글 뒤에 할 일을 붙이고 떼면 원래 글이 나온다", () => {
  const body = noticeBody("WORKER-STALLED", "ctx_1 45분 움직임 없음")
  assert.equal(splitNext(body).head, "ctx_1 45분 움직임 없음")
  assert.match(body, / 다음: .*orch worker send --dispatch ctx_1 --no-reply/)
})

test("여러 줄 알림은 할 일을 마지막 줄에 따로 둔다", () => {
  const lines = noticeBody("WORKER-LOST", "사라진 worker\n- ctx_1 feat/a").split("\n")
  assert.deepEqual(lines.slice(0, 2), ["사라진 worker", "- ctx_1 feat/a"])
  assert.match(lines[2], /^다음: .*orch worker resume/)
})

test("주소로 끝나는 알림은 주소에 마침표를 붙이지 않는다", () => {
  assert.match(noticeBody("EXTERNAL-PR-REPLY", "#7 https://github.example/o/r/pull/7"), /pull\/7 다음: /)
})

test("할 일이 없는 알림은 본문을 그대로 보낸다", () => {
  assert.equal(noticeBody("BOT-PR-QUEUED", "#7 넣었다"), "#7 넣었다")
})

test("빌드 캐시를 줄인 알림에는 할 일이 없고, 이어지는 실패에는 이유를 찾을 곳과 끄는 명령을 준다", () => {
  assert.equal(noticeBody("DOCKER-CACHE", "Colima 프로필 default: 빌드 캐시 10.0GB 를 지웠다"), "Colima 프로필 default: 빌드 캐시 10.0GB 를 지웠다")
  assert.match(noticeNext("DOCKER-CACHE-STUCK", "Docker 빌드 캐시 줄이기가 3일째 실패한다. a") ?? "", /DOCKER-CACHE-FAIL.*orch config set machine\.docker_cache_gb false --machine/)
})

test("본문에 이미 할 일이 있으면 다시 붙이지 않는다", () => {
  const text = "a 2. 구현. 다음: worker 를 띄운다"
  assert.equal(noticeBody("IDLE-ITEM", text), text)
})

test("저장소 전체의 CI 실패나 리뷰 한도는 worker 에게 고치라고 하지 않는다", () => {
  assert.match(noticeNext("CI-FAILED", "#7 test: 취소만 있음") ?? "", /worker 에게 고치라고 하지 않/)
  assert.match(noticeNext("CI-FAILED", "#7 review: 리뷰 계정 한도로 실패했다(초기화 시각 모름). 고칠 실패가 아니다") ?? "", /worker 에게 고치라고 하지 않/)
  assert.match(noticeNext("CI-FAILED", "#7 test: 실패") ?? "", /orch worker send/)
})

test("고칠 CI 실패가 리뷰 한도와 섞여 worker 에게 가지 못했으면 후속 지시를 보내라고 한다", () => {
  for (const told of ["살아 있는 dispatch 없음", "보내지 못했다(종료 코드 1)", "Run id 없음"]) {
    const next = noticeNext("CI-FAILED", `#7 test, review: ${told}; 리뷰 계정 한도: review(초기화 시각 모름)`) ?? ""
    assert.match(next, /orch worker send/, told)
    assert.doesNotMatch(next, /고치라고 하지 않/, told)
  }
})

test("worker 가 고칠 일은 살아 있는 worker 와 끝난 worker 에게 보내는 명령을 나눠 준다", () => {
  for (const [kind, text] of [
    ["CI-FAILED", "#7 test: 보내지 못했다(종료 코드 5)"],
    ["QUEUE-CONFLICT", "7 update-branch 가 충돌로 실패했다"],
    ["CONFLICT-ORPHAN", "7 worker 를 찾지 못했다"],
  ]) {
    const next = noticeNext(kind, text) ?? ""
    assert.match(next, /살아 있으면 `orch worker send --dispatch <id> --no-reply --body /, kind)
    assert.match(next, /끝났으면 `orch worker send --dispatch <id> --spec /, kind)
  }
})

test("이슈를 항목에 붙이지 못했으면 새 이슈를 만들 수 있는 명령 대신 붙이는 명령을 준다", () => {
  assert.equal(noticeNext("ISSUE-ORPHAN", "item-a #3: 다시 띄우거나 orch board issue item-a --attach 로 붙인다") ?? "", "")
  assert.match(noticeNext("ISSUE-ATTACH-REFUSED", "item-a: 이슈가 닫혔다") ?? "", /orch board issue <항목> --attach <번호>/)
})

test("로컬 변경 알림에서 PR 번호나 상태 값을 읽지 못하면 빈 값이 든 명령을 내지 않고 무엇을 모르는지 알린다", () => {
  for (const text of ["", "PR 의 로컬 워크트리에 변경이 있다", "PR #7 의 로컬 워크트리에 커밋하지 않은 파일 1개가 있다"]) {
    const next = noticeNext("AUTO-MERGE-LOCAL-WORK", text) ?? ""
    assert.match(next, /PR 번호나 로컬 상태 값을 읽지 못해/, text)
    assert.doesNotMatch(next, /undefined|--allow-local/, text)
  }
})

test("못 맞춘 머지 알림은 관계없는 PR 을 빼는 명령을 항목과 PR 번호로 채워 준다", () => {
  assert.match(noticeNext("BOARD-UNMATCHED", "item-a PR #70") ?? "", /orch board ignore item-a 70(?!\d)/)
})

test("못 맞춘 머지 알림에서 항목이나 PR 번호를 읽지 못하면 빼는 명령을 내지 않고 읽지 못했다고 알린다", () => {
  for (const text of ["", "item-a", "item-a PR #", "PR #70"]) {
    const next = noticeNext("BOARD-UNMATCHED", text) ?? ""
    assert.match(next, /항목이나 PR 번호를 읽지 못해/, text)
    assert.doesNotMatch(next, /undefined|orch board ignore/, text)
  }
})

test("자동 진행 단계는 확인 명령을, 물어볼 단계는 승인 카드를 할 일로 준다", () => {
  assert.match(noticeNext("STEP-READY", "item-a auto 2. [auto] 배포") ?? "", /orch board auto-check item-a/)
  assert.match(noticeNext("STEP-READY", "item-a auto 2. [auto] 배포") ?? "", /"다음 단계 자동 진행: <무엇을>, <agent·모델>, <묻지 않은 이유\(근거\)>" 한 줄/)
  assert.match(noticeNext("STEP-READY", "item-a ask 3. [ask] 배포") ?? "", /orch board approval add step-item-a-3 .*--step 3/)
})

test("기능 루프의 다음 단계는 승인 카드를 올리지 않고 바로 띄우게 한다", () => {
  for (const step of ["2. [ask] 기능 implementation 1/1", "3. 기능 technical-design: 설명", "4. [ask] 기능 verify(설명)"]) {
    const next = noticeNext("STEP-READY", `item-a ask ${step}`) ?? ""
    assert.match(next, /다시 묻지 않고 지시서의 board\.id 에 item-a.*바로 띄운다/, step)
    assert.doesNotMatch(next, /approval add/, step)
  }
  // 기능 단계 이름이 아닌 줄은 지금처럼 승인을 받는다
  for (const step of ["기능 공개", "기능 verify 뒤 real 배포", "기능 spec 공개 승인"]) assert.match(noticeNext("STEP-READY", `item-a ask 5. [ask] ${step}`) ?? "", /approval add/, step)
})

test("앞 사건만 근거인 [auto] 기능 단계는 auto-check 없이 바로 띄우고, 계획이나 스펙을 근거로 적은 줄은 auto-check 를 거친다", () => {
  for (const step of ["2. [auto] 기능 implementation 1/1 (앞 사건: #77 merge)", "3. [auto] 기능 verify (앞 사건: 보고)"]) {
    const next = noticeNext("STEP-READY", `item-a auto ${step}`) ?? ""
    assert.match(next, /다시 묻지 않고 지시서의 board\.id 에 item-a.*바로 띄운다/, step)
    assert.doesNotMatch(next, /auto-check|approval add/, step)
  }
  for (const step of ["2. [auto] 기능 verify (계획: docs/a)", "2. [auto] 기능 implementation 1/1 (스펙: docs/a/spec.md)", "2. [auto] 기능 verify"])
    assert.match(noticeNext("STEP-READY", `item-a auto ${step}`) ?? "", /orch board auto-check item-a/, step)
})

test("같은 세션을 끝낸 쪽의 지시가 갔는지 모르면 화면을 확인한 뒤에만 전하라고 하고, 전하지 못했으면 바로 전하라고 한다", () => {
  assert.match(noticeNext("RESUME-TWIN", "d1 그쪽이 받은 지시가 worker 에게 갔는지 모른다(종료 코드 4). 지시서: /s.md") ?? "", /화면을 확인하고 받지 않았을 때만.*orch worker send/)
  assert.match(noticeNext("RESUME-TWIN", "d1 그쪽이 받은 지시를 전하지 못했다(종료 코드 5). 지시서: /s.md") ?? "", /^남은 worker 에게 `orch worker send/)
})

test("넘겨받은 기능, 원격에서 온 답, 되돌림 실패는 이유마다 할 일을 준다", () => {
  assert.match(noticeNext("HANDOFF-RECEIVED", "item-a h1") ?? "", /spec-handoff-h1\.md 로 worker 를 띄운다.*spec-handoff-h1-1\.md 부터/)
  assert.match(noticeNext("RELAY-ANSWER", "h1-q1 item-a") ?? "", /orch relay show h1-q1 --delivered/)
  assert.equal(noticeNext("RELAY-ANSWER", "h1-q1 item-a worker 에게 전하지 못했다(종료 3). 코디네이터가 전한다") ?? "", "")
  assert.equal(noticeNext("RELAY-ANSWER", "h1-q1 item-a worker 에게 갔는지 모른다(종료 코드 4). 화면을 확인한다") ?? "", "")
  const failed = (text: string) => noticeNext("HANDOFF-RETURN-FAILED", text) ?? ""
  assert.match(failed(`item-a h1 ${RETURN_REASONS["no-word-list"]}`), /사람이 둔다/)
  assert.match(failed(`item-a h1 ${RETURN_REASONS["private-words"]}: a.md`), /orch board handoff item-a --return/)
  assert.match(failed(`item-a h1 ${RETURN_REASONS.push}`), /루프가 다음 틱에 이어 간다/)
  assert.equal(failed(`item-a h1 peer 가 되돌리지 못했다: ${RETURN_REASONS.push}. 그 인스턴스의 코디네이터 세션에서 확인한다`), "")
  assert.match(noticeNext("DISTRIBUTE-NO-REPLY", "item-a h1 peer 가 다시 보낸 인계에도 회신하지 않았다") ?? "", /orch board handoff item-a --on peer/)
})

test("차례가 된 PR 줄은 승인 카드 없이 PR 줄 번호로 바로 띄우게 한다", () => {
  const next = noticeNext("STEP-READY", "item-a auto PR2 화면") ?? ""
  assert.match(next, /다시 묻지 않고/)
  assert.match(next, /board\.pr_row 에 2/)
  assert.doesNotMatch(next, /--kind step|orch board step|<번호>/)
})

test("이슈 닫기나 연결이 실패하면 루프가 다시 하므로 거절될 명령을 안내하지 않는다", () => {
  const next = noticeNext("ISSUE-ERROR", "item-a: 이슈를 닫지 못했다: HTTP 502") ?? ""
  assert.match(next, /루프가 다음 틱에 다시 한다/)
  assert.doesNotMatch(next, /orch board issue/)
  assert.match(noticeNext("ISSUE-SKIP", "item-a: 이유") ?? "", /orch board issue/)
})

test("tick 핸들러 실패는 시간 초과, 앞 실행의 잠금, 예외를 나눠 안내한다", () => {
  assert.match(noticeNext("HOOK-FAIL", "tick timeout") ?? "", /hooks\.timeouts\.tick/)
  assert.match(noticeNext("HOOK-FAIL", "tick lock") ?? "", /다음 틱에 다시 돈다/)
  assert.match(noticeNext("HOOK-FAIL", "tick 1") ?? "", /예외를 찾아/)
})

test("한도 화면이나 선택 창 때문에 보내지 못한 알림은 루프가 다시 보낼 것과 대신 전할 것을 나눈다", () => {
  const ci = noticeNext("CI-FAILED", "#7 test: 보내지 못했다(종료 코드 6)") ?? ""
  assert.match(ci, /할 일이 없다/)
  assert.doesNotMatch(ci, /orch worker send/)
  assert.match(noticeNext("QUEUE-DROPPED", "#7 충돌. ctx_w 에 보내지 못했다(send-to-worker 종료 코드 6). 이 이유를 worker 에게 대신 전한다") ?? "", /이유를 대신 전하고/)
  assert.doesNotMatch(noticeNext("QUEUE-DROPPED", "#7 충돌") ?? "", /대신 전하고/)
  const unknown = noticeNext("QUEUE-DROPPED", "#7 충돌. ctx_w 에 갔는지 모른다(시간 초과). worker 화면을 확인한 뒤 필요할 때만 전한다") ?? ""
  assert.match(unknown, /화면을 확인하고 받지 않았을 때만 전한다.*orch queue merge 7/)
  assert.doesNotMatch(unknown, /대신 전하고/)
})

test("worker 에게 갔는지 모르는 알림은 다시 보내라고 하지 않고 화면을 먼저 확인하게 한다", () => {
  for (const [kind, text] of [
    ["CI-FAILED", "test: d1 에 갔는지 모른다(종료 코드 4). worker 화면을 확인한 뒤 필요할 때만 전한다"],
    ["CI-FAILED", "#7 test, review: d1 에 갔는지 모른다(종료 코드 4). worker 화면을 확인한 뒤 필요할 때만 전한다; 리뷰 계정 한도: review(초기화 시각 모름)"],
    ["MERGED-UNSURE", "#7 d1 에 머지 알림이 갔는지 모른다(종료 코드 4). worker 화면을 확인한 뒤 필요할 때만 전한다"],
  ]) {
    const next = noticeNext(kind, text) ?? ""
    assert.match(next, /화면을 확인하고 받지 않았을 때만/, text)
    assert.doesNotMatch(next, /orch worker send|다음 틱에 풀린다/, text)
  }
})

test("새 모델 알림은 이름에 점이 있어도 보드에 만든 항목 id 를 가리킨다", () => {
  const next = noticeNext("MODEL-NEW", "gpt-5.7-codex 새 모델") ?? ""
  assert.ok(next.includes(`${modelItemId("gpt-5.7-codex")} `), next)
  assert.doesNotMatch(next, /5\.7/)
})

test("다른 큐가 맡았거나 루프가 다시 판정하는 자동 머지는 직접 다시 걸라고 하지 않는다", () => {
  for (const end of ["QUEUE-DUP 7 4242", "QUEUE-CLAIM-FAIL 7", "JOIN-DECLINED 7", "JOIN-HELD 7"]) {
    const next = noticeNext("AUTO-MERGE-END", `#7 ${end} log=/tmp/queue.log`) ?? ""
    assert.match(next, /직접 다시 걸지 않는다/, end)
    assert.doesNotMatch(next, /orch queue merge/, end)
  }
  // 넘긴 PR 이 새 커밋 때문에 보류됐으면 루프는 그 HEAD 의 리뷰 없이 다시 걸지 않는다
  for (const end of [
    "JOIN-HELD 7 7 검사 중 HEAD 가 바뀌었다 checked=aaaaaaaa now=bbbbbbbb. 더해진 커밋 1개: bbbbbbb fix. 새 커밋을 읽고 `orch queue merge 7` 로 다시 건다",
    "JOIN-DECLINED 7 HEAD(bbbbbbbb) 가 넘길 때 판정한 HEAD(aaaaaaaa) 와 다르다. 읽지 않은 커밋이 있다",
  ]) {
    const next = noticeNext("AUTO-MERGE-END", `#7 ${end} log=/tmp/queue.log`) ?? ""
    assert.match(next, /새 커밋을 읽고 `orch queue merge 7` 로 다시 건다/, end)
    assert.doesNotMatch(next, /직접 다시 걸지 않는다/, end)
  }
  assert.match(noticeNext("BOT-PR-HELD", "#7 큐가 읽지 않은 커밋으로 보류했다. 이유") ?? "", /새 커밋을 읽고 `orch queue merge 7`/)
  assert.match(noticeNext("AUTO-MERGE-END", "#7 QUEUE-HELD 7 log=/tmp/queue.log") ?? "", /orch queue merge/)
})

test("대기하던 띄우기가 실패하면 본문이 준 명령을 먼저 따르게 한다", () => {
  assert.match(noticeNext("LAUNCH-WAIT-FAILED", "id-1 orch worker resume\n이유\nNEXT orch worker relaunch") ?? "", /NEXT 줄이 있으면 그 명령/)
})

test("다시 시도를 다 쓴 띄우기는 이유를 고치라는 대신 풀렸는지 확인하고 다시 띄우게 한다", () => {
  const next = noticeNext("LAUNCH-WAIT-FAILED", "id-1 /spec.md\n잠깐의 문제로 5번 다시 시도했지만 시작하지 못했다. 마지막 이유: HTTP 502") ?? ""
  assert.match(next, /풀렸는지 확인한다.*orch worker launch/)
})

test("루프 합류가 막히면 터미널이 다른 때와 도는 루프가 다른 때를 나눠 안내한다", () => {
  assert.match(nextAction("LOOP-START-FENCED r1 X", LOOP_NEXT) ?? "", /Run r1 의 코디네이터 터미널에서 부른다/)
  assert.match(nextAction("LOOP-START-FENCED r1 unknown", LOOP_NEXT) ?? "", /^Run r1 의 코디네이터 터미널에서 부른다/)
  for (const bound of ["X", "unknown"]) assert.match(nextAction(`LOOP-START-FENCED r1 ${bound} loop`, LOOP_NEXT) ?? "", /도는 루프가 맡은 Run 이 모두 빠진 뒤/)
})

test("모르는 알림 이름은 규칙이 없다고 답한다", () => {
  assert.equal(hasNotice("CI-FAILED"), true)
  assert.equal(hasNotice("NO-SUCH-NOTICE"), false)
})

// 알림을 보내는 함수는 파일마다 send, notify 처럼 감싸 부르고 인자를 여러 줄로 적기도 한다. 이름 앞에는 변수나 짧은 글자가 셋까지 온다.
// tests/structure/docs-contract.spec.ts 는 sendNotice 같은 공용 함수만 찾아 감싼 호출의 이름을 놓친다
test("감싼 함수로 보내는 알림도 이름마다 할 일 규칙이 있다", () => {
  const scripts = fileURLToPath(new URL("../..", import.meta.url))
  const kinds = new Set<string>()
  for (const file of readdirSync(scripts, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || file.endsWith(".spec.ts")) continue
    const text = readFileSync(join(scripts, file), "utf8")
    for (const found of text.matchAll(/\b(?:send|deliver|notify)\w*\((?:\s*(?:[\w.!]+|"[\w-]+"),){0,3}\s*"([A-Z]+(?:-[A-Z]+)+)"/g)) kinds.add(found[1])
  }
  for (const kind of ["CLOUD-PR-BASE", "CLOUD-IDLE", "EXTERNAL-PR-REPLY", "WORKER-LOST"]) assert.ok(kinds.has(kind), `${kind} 를 보내는 호출을 찾지 못했다. 찾는 규칙을 고친다`)
  assert.deepEqual(
    [...kinds].filter((kind) => !hasNotice(kind)),
    [],
  )
})

test("본문이 할 일을 말하는 클라우드 알림에는 할 일을 다시 붙이지 않는다", () => {
  for (const kind of ["CLOUD-PR-BASE", "CLOUD-CI-WAIT", "CLOUD-QUIET", "CLOUD-IDLE"]) {
    assert.equal(hasNotice(kind), true, kind)
    const text = "a 작업\n본문\n다음: 세션 화면을 본다"
    assert.equal(noticeBody(kind, text), text)
  }
})

test("앞 Run 에 남은 worker 는 넘겨받기 옵션 없이 다시 옮기라고 안내한다", () => {
  const texts = [noticeNext("OLD-RUN-WORKER", "옛 Run 에 남은 worker"), nextAction("WORKER-NOT-MOVED term_1 ctx_1 작업 중", LOOP_NEXT), nextAction("OLD-RUN-WORKER run=r1 dispatch=d1", STATUS_NEXT)]
  for (const next of texts) {
    assert.match(next ?? "", /`orch loop start`/)
    assert.doesNotMatch(next ?? "", /--take-over/)
  }
})

test("Codex PR 에 취소된 체크만 있으면 그 체크를 다시 실행하라고 안내한다", () => {
  const next = noticeNext("CLOUD-PR-CI", "a Codex\nCodex PR #3에 고칠 CI 실패가 없다. 취소된 체크만 있다.\nhttps://github.com/octo/app/pull/3")
  assert.equal(next, "취소된 체크를 다시 실행한다")
})

test("Codex PR 이 리뷰 계정의 사용 한도로만 실패하면 한도가 풀린 뒤 다시 실행하라고 안내한다", () => {
  const next = noticeNext("CLOUD-PR-CI", "a Codex\nCodex PR #3에 고칠 CI 실패가 없다. 리뷰 계정의 사용 한도로만 실패했다.\nhttps://github.com/octo/app/pull/3")
  assert.equal(next, "리뷰 계정의 사용 한도가 풀리면 실패한 체크를 다시 실행한다")
})

test("Codex PR 에 고칠 CI 실패가 있으면 맥에서 이어받는 방법을 안내한다", () => {
  const next = noticeNext("CLOUD-PR-CI", "a Codex\nCodex PR #3 CI 실패. 맥에서 확인한다")
  assert.equal(next, "실패를 확인한다. 직접 고치려면 `orch worker cloud-done --id a` 로 추적을 끝내고 맥에서 이어받는다")
})

test("클라우드 PR 의 제목에 Draft 가 들어도 상태 줄이 Draft 일 때만 정할 것 절을 안내한다", () => {
  const next = (state: string) => noticeNext("CLOUD-PR-CI", `a Draft 다\nPR #3 ${state}\nhttps://github.com/octo/app/pull/3`) ?? ""
  assert.match(next("CI 통과. Draft 다"), /`정할 것` 절/)
  assert.match(next("CI 통과"), /머지 전 확인/)
  assert.match(next("CI 통과. PR 은 이미 닫혔거나 머지됐다"), /머지됐는지 닫혔는지/)
})

test("머지하지 않고 닫힌 클라우드 PR 은 CI 결과와 상관없이 다시 맡길지 정하게 한다", () => {
  for (const ci of ["CI 통과", "CI 실패(test)"]) assert.equal(noticeNext("CLOUD-PR-CLOSED", `a 작업\nPR #3 ${ci}. 머지하지 않고 닫혔다`), "PR 에서 닫은 이유를 보고 다시 맡길지 정한다")
})

test("멈춘 PR 알림은 본문에 나온 이유의 할 일만 붙인다", () => {
  const draft = noticeNext("STUCK-PRS", "열린 PR 1개가 60분 넘게 멈춰 있다\n- Draft 인데 CI 통과 1개: #3 90분(검증 기록 없음)") ?? ""
  assert.match(draft, /Ready 로 바꾼다/)
  assert.doesNotMatch(draft, /orch queue gate|orch worker send/)
  const both = noticeNext("STUCK-PRS", "열린 PR 2개가 60분 넘게 멈춰 있다\n- 충돌 1개: #5 61분\n- Ready 인데 머지 큐에 없음 1개: #6 61분") ?? ""
  assert.match(both, /orch worker send[\s\S]*orch queue gate <PR>/)
  assert.doesNotMatch(both, /Ready 로 바꾼다/)
})

test("보류한 인계 메시지는 상대 등록을 고치면 다시 처리한다고 안내한다", () => {
  const next = noticeNext("HANDOFF-SKIP", "msg_1 보낸 쪽(term_x on DEVICE-X)이 이 저장소에 등록한 상대 코디네이터가 아니다") ?? ""
  assert.match(next, /orch distribute --help/)
  assert.match(next, /다음 틱에 다시 처리한다/)
})

test("기다리는 사이 넘긴 기능의 띄우기 실패는 다시 띄우라고 하지 않는다", () => {
  const why = "거부: 브랜치 feat/a 의 기능을 인계 ho-20261224000000-abcd 로 다른 인스턴스(mac-b)에 넘겼다. 여기서 시작하지 않는다"
  const next = noticeNext("LAUNCH-WAIT-FAILED", `w1 /specs/a.md\n${why}`) ?? ""
  assert.match(next, /여기서 다시 띄우지 않는다/)
  assert.match(next, /orch board handoff --pull ho-20261224000000-abcd/)
  assert.doesNotMatch(next, /orch worker launch/)
})
