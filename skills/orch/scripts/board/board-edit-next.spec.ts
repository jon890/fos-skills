// orch board 의 도움말 진입과 `다음:` 안내, PR 머지로 저절로 끝나는 단계의 알림을 본다. 준비 도구는 board-edit-world.ts 에 있다.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { main as entry } from "../../bin/orch.ts"
import { BOARD_HELP, APPROVAL_REJECT_NEXT, unmatchedNext } from "../lib/help/board.ts"
import { splitNext, withNext } from "../lib/help/next.ts"
import { unmatchedLine } from "../lib/board/board-unmatched.ts"
import { inEntry, item, save } from "../../tests/helpers/board-edit-world.ts"

async function orch(args: string[]) {
  const result = await inEntry((start) => entry(["board", ...args], start))
  assert.deepEqual(result.spawned, [])
  return result
}

const plain = { id: "x", status: "doing", title: "작업", details: [{ text: "1. 구현", done: false }] }
const AUTO = /저절로 끝난다\. 다음: /

describe("orch board 도움말", () => {
  test("은퇴하지 않은 동작마다 --help 가 자기 사용법만 표준 출력에 내고 0 으로 끝난다", async () => {
    for (const [name, doc] of Object.entries(BOARD_HELP)) {
      const got = await orch([...name.split(" ").slice(1), "--help"])
      assert.equal(got.code, 0, `${name}: ${got.err}`)
      assert.ok(got.out.includes(`사용법: ${doc.command} `), name)
      assert.equal(got.out.match(/^사용법: /gm)?.length, 1, `${name} 에 다른 동작의 사용법이 섞였다`)
    }
  })
})

describe("할 일 자체가 PR 머지인 단계", () => {
  test("add-step 과 step text 는 머지로 끝날 단계이면 피하는 방법을 stderr 로 알린다", async () => {
    save([plain])
    const added = await orch(["add-step", "x", "PR #1391 머지"])
    assert.equal(added.code, 0, added.err)
    assert.match(added.err, AUTO)
    assert.match(added.err, /\[wait: PR #1391 머지\] 확인/)
    const edited = await orch(["step", "x", "2", "text", "#1400 머지"])
    assert.equal(edited.code, 0, edited.err)
    assert.match(edited.err, AUTO)
    assert.match(edited.err, /\[wait: PR #1400 머지\] 확인/)
  })

  test("머지 뒤의 일은 번호가 여럿이거나 대기 표시가 있어도 끝난다고 알리지 않는다", async () => {
    save([plain])
    const got = await orch(["add-step", "x", "#5 와 #6 뒤 확인"])
    assert.equal(got.code, 0, got.err)
    assert.doesNotMatch(got.err, AUTO)
    for (const text of ["연결되면 전달: #1391 머지, 루프 확인", "#1400 반영 확인", "[wait: PR #5 머지] 확인"]) {
      const moved = await orch(["step", "x", "2", "text", text])
      assert.equal(moved.code, 0, moved.err)
      assert.doesNotMatch(moved.err, AUTO, text)
    }
  })

  test("근거 괄호, wait 조건, 꼬리표나 stages 가 있는 항목, 이미 머지한 PR 에는 알리지 않는다", async () => {
    for (const [extra, text] of [
      [{}, "전달 (앞 사건: #1391 merge)"],
      [{}, "[wait: PR #1391 머지]"],
      [{ stages: "merge=1" }, "PR #1391 머지"],
      [{ "merged-pr": 1391 }, "PR #1391 머지"],
      [{}, "확인 (#1391 merge)"],
    ] as const) {
      save([{ ...plain, ...extra }])
      const got = await orch(["add-step", "x", text])
      assert.equal(got.code, 0, got.err)
      assert.doesNotMatch(got.err, AUTO, text)
    }
  })
})

describe("다음: 이 붙은 줄", () => {
  test("떼어 내면 붙이기 전의 판정 줄과 같다", () => {
    for (const [reason, next] of Object.entries(APPROVAL_REJECT_NEXT)) {
      const bare = `APPROVAL-REJECT id ${reason}`
      assert.equal(splitNext(withNext(bare, next("id"))).head, bare)
    }
    assert.equal(splitNext(unmatchedLine("a", "70")).head, "BOARD-UNMATCHED a PR #70")
    assert.equal(unmatchedLine("a", "70"), withNext("BOARD-UNMATCHED a PR #70", unmatchedNext("a", "70")))
    assert.match(unmatchedLine("a", "70"), /관계없는 PR 이면 orch board ignore a 70(?!\d)/)
  })

  test("거절 줄은 판정 낱말 뒤에 다음 할 일을 붙인다", async () => {
    save([item()])
    const dismiss = await orch(["worker-dismiss", "x", "none"])
    assert.equal(dismiss.code, 1)
    assert.match(dismiss.out, /^BOARD-DISMISS-REFUSED x: .*다음: /)
    const undo = await orch(["undo", "x"])
    assert.equal(undo.code, 1)
    assert.match(undo.out, /^BOARD-UNDO-REFUSED x: .*다음: /)
  })
})
