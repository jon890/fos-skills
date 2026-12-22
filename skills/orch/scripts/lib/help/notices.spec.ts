import { test } from "node:test"
import assert from "node:assert/strict"
import { splitNext } from "./next.ts"
import { hasNotice, noticeBody, noticeNext } from "./notices.ts"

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

test("자동 진행 단계는 확인 명령을, 물어볼 단계는 승인 카드를 할 일로 준다", () => {
  assert.match(noticeNext("STEP-READY", "item-a auto 2. [auto] 배포") ?? "", /orch board auto-check item-a/)
  assert.match(noticeNext("STEP-READY", "item-a ask 3. [ask] 배포") ?? "", /orch board approval add step-item-a-3 .*--step 3/)
})

test("차례가 된 PR 줄은 단계 번호가 없어 승인 카드 대신 채팅으로 묻고 PR 줄 번호로 띄우게 한다", () => {
  const next = noticeNext("STEP-READY", "item-a ask PR2 화면") ?? ""
  assert.match(next, /사용자에게 묻는다/)
  assert.match(next, /board\.pr_row 에 2/)
  assert.doesNotMatch(next, /--kind step|orch board step|<번호>/)
})

test("모르는 알림 이름은 규칙이 없다고 답한다", () => {
  assert.equal(hasNotice("CI-FAILED"), true)
  assert.equal(hasNotice("NO-SUCH-NOTICE"), false)
})
