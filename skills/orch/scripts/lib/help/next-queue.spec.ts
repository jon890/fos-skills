// queue 출력에 `다음:` 이 붙어도 그 줄을 읽는 코드의 판정이 같은지 본다.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { heldReason } from "../../core/bot-prs.ts"
import { queueEndLine } from "../../loop/steps/auto-merge.ts"
import { queueRows } from "../board-queries/board-merge-queue.ts"
import { queueLogCandidates } from "../queue/queue-logs.ts"
import { splitNext } from "./next.ts"
import { addNext, gateNext, MERGE_NEXT, mergeNext, RESERVE_NEXT } from "./queue.ts"

const PLAIN = [
  "QUEUE-DUP 9 이미 진행 중이다: pid 1 2026-12-22T00:00:00Z queue merge",
  "STOP 1 실패한 체크 1 개. 실패 로그는 orch ci log 1 로 본다",
  "CONFLICT 2 기준 브랜치 main 와 충돌한다",
  "SKIP 3 묶음의 앞 PR 2 가 머지되지 않았다",
  "10:00 4 MERGED",
  "QUEUE-CONFLICT 2",
  "QUEUE-HELD 1 2 3",
]
const ADVISED = PLAIN.map((line) => addNext(line, MERGE_NEXT))
const log = (lines: string[]) => `${lines.join("\n")}\n`

function write(dir: string, name: string, text: string, ageMs: number): void {
  const file = join(dir, name)
  writeFileSync(file, text)
  const at = new Date(Date.now() - ageMs)
  utimesSync(file, at, at)
}

describe("queue 출력의 다음 할 일", () => {
  test("멈추거나 건너뛴 줄에만 붙고 끝 줄은 글자 그대로다", () => {
    assert.deepEqual(
      ADVISED.map((line) => splitNext(line).action !== null),
      [true, true, true, true, false, false, false],
    )
    assert.deepEqual(
      ADVISED.map((line) => splitNext(line).head),
      PLAIN.map((line) => line.replace(/\.$/, "")),
    )
    assert.equal(addNext("RESERVED api V3 db/V3__a.sql", RESERVE_NEXT), "RESERVED api V3 db/V3__a.sql")
  })

  test("보류 이유, 큐 끝 줄, 보드의 대기 순서, 로그 정리 대상이 전과 같다", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "next-queue-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const read = (lines: string[], name: string) => {
      for (const pr of [1, 2, 3]) assert.ok(heldReason(log(lines), pr)?.startsWith(PLAIN[pr].replace(/\.$/, "").split(" ").slice(0, 2).join(" ")), `${name} ${pr}`)
      assert.equal(heldReason(log(lines), 4), null)
      write(dir, `${name}.log`, log(lines), 0)
      return {
        end: queueEndLine(join(dir, `${name}.log`)),
        rows: queueRows({ pid: 1, prs: [1, 2, 3, 4, 5], at: "2026-12-22T00:00:00Z", log: "x" } as never, log(lines)),
      }
    }
    assert.deepEqual(read(ADVISED, "advised"), read(PLAIN, "plain"))

    // STOP 줄로 끝난 로그는 실패한 큐로 보아 한 시간 동안 남긴다
    const candidates = (lines: string[]) => {
      const sub = mkdtempSync(join(dir, "logs-"))
      write(sub, "merge.log", log(lines), 30 * 60_000)
      return queueLogCandidates({ dir: sub, days: 0, host: { now: () => Date.now(), openedBy: () => false, prStates: (ns) => new Map(ns.map((n) => [n, "MERGED"])) } }).length
    }
    for (const at of [1, 3]) assert.equal(candidates([ADVISED[at]]), candidates([PLAIN[at]]))
  })

  test("GATE-FAIL 의 이유 줄에만 붙이고 통과와 대기 출력은 그대로다", () => {
    const failed = gateNext(["GATE-FAIL 7", "  미해결 리뷰 스레드 1 개", "HOLD draft PR 이다"])
    assert.equal(failed[0], "GATE-FAIL 7")
    assert.equal(splitNext(failed[1]).head, "  미해결 리뷰 스레드 1 개")
    assert.match(failed[1], /다음: /)
    assert.equal(failed[2], "HOLD draft PR 이다")
    assert.deepEqual(gateNext(["GATE-PENDING 7", "  체크가 아직 끝나지 않았다"]), ["GATE-PENDING 7", "  체크가 아직 끝나지 않았다"])
    assert.deepEqual(gateNext(["GATE-OK 7"]), ["GATE-OK 7"])
  })

  test("독립 검증 하나로 멈춘 STOP 은 검증 명령을, 다른 이유와 함께 멈추면 그 이유의 안내를 낸다", () => {
    const action = (line: string) => splitNext(addNext(line, MERGE_NEXT)).action ?? ""
    assert.match(action("STOP 7 독립 검증을 기다린다. 맡은 담당자가 아직 없다"), /^`orch verification status 7`.*`orch queue merge 7`/)
    assert.match(action("STOP 7 미해결 리뷰 스레드 1 개; 독립 검증이 진행 중이다"), /스레드를 해결한/)
    assert.match(action("STOP 7 독립 검증이 진행 중이다; 실패한 체크 1 개"), /orch ci log 7/)
    assert.match(splitNext(addNext("STOP 7 독립 검증이 진행 중이다", mergeNext(true))).action ?? "", /orch queue merge 7 <남은 PR>.*뒤 PR/)
  })

  test("묶지 않았거나 묶음에서 뺀 PR 은 Draft 면 Ready 로 바꾼 뒤 혼자 머지하라고 한다", () => {
    for (const line of [
      "BATCH-REJECT 7 혼자 검사할 위험 경로를 고쳤다: src/auth/login.ts",
      "BATCH-ALONE 7 묶을 수 있는 PR 이 하나뿐이라 묶지 않는다",
      "STOP 7 묶음 b1 에서 뺐다: 묶을 수 있는 PR 이 이것 하나라 묶지 않는다",
      "STOP 7 묶음 b1 에서 뺐다: 앞 묶음이 끝나지 못해 검사하지 않았다",
    ]) {
      assert.equal(splitNext(addNext(line, MERGE_NEXT)).action, "Draft 면 Ready 로 바꾼 뒤 `orch queue merge 7` 로 혼자 머지한다", line)
    }
  })

  test("CI 때문에 묶음에서 빠진 PR 은 이유에 적힌 묶음 PR 의 실패 로그를 보고 다시 맡기라고 한다", () => {
    const failed = "실패한 묶음 PR 은 #90 이다. 실패 로그는 orch ci log 90 로 본다"
    for (const reason of [
      `#7 을 혼자 검사해도 실패했지만 기본 브랜치가 정상이라는 증거는 없다. 실패한 체크: Tests. ${failed}`,
      `#6 과 함께 있으면 실패한다. #7 을 혼자 검사해도 실패했다. #6 은 먼저 머지했다. 이 PR 의 변경 때문이다. 실패한 체크: Tests. ${failed}`,
      `혼자 실패한 PR 이 둘이고 기본 브랜치가 정상이라는 증거가 없다. 어느 PR 때문인지는 적지 않는다. ${failed}`,
      `기본 브랜치가 깨졌다. 기준 커밋에서도 같은 체크가 실패했다: Tests. 어느 PR 때문인지는 적지 않는다. ${failed}`,
      "#6, #7 를 함께 검사한 묶음이 통과하지 못했다. 어느 PR 때문인지는 모른다: 실패한 체크 1 개: Tests(FAILURE). 실패 로그는 orch ci log 90 로 본다",
    ]) {
      const line = `STOP 7 묶음 b1 에서 뺐다: ${reason}`
      assert.equal(
        splitNext(addNext(line, MERGE_NEXT)).action,
        "`orch ci log 90` 로 원인을 보고 고친 뒤, Draft 면 Ready 로 바꿔 `orch queue merge 7` 로 걸거나 다시 묶음으로 맡긴다(`orch queue merge --batch <PR>...`)",
        line,
      )
    }
  })

  test("묶음 PR 번호가 없는 이유와 묶음이 아닌 PR 의 안내는 그대로다", () => {
    const action = (line: string) => splitNext(addNext(line, MERGE_NEXT)).action
    const alone = "`orch ci log 7` 로 원인을 보고 고쳐 push 한 뒤 `orch queue merge 7`"
    assert.equal(action("STOP 7 실패한 체크 1 개: Tests(FAILURE). 실패 로그는 orch ci log 7 로 본다"), alone)
    assert.equal(action("STOP 7 묶음 b1 에서 뺐다: #7 을 혼자 검사해도 실패했지만 기본 브랜치가 정상이라는 증거는 없다. 실패한 체크: Tests"), alone)
    assert.equal(action("STOP 7 묶음 b1 에서 뺐다: 혼자 실패한 PR 이 둘이고 기본 브랜치가 정상이라는 증거가 없다. 어느 PR 때문인지는 적지 않는다"), "이유를 고친 뒤 그 PR 만 다시 건다")
  })

  test("PR 셋 묶음의 SKIP 은 가운데 PR 을 빼는 명령을 만들지 않는다", () => {
    const action = splitNext(addNext("SKIP 103 묶음의 앞 PR 101 가 머지되지 않았다", MERGE_NEXT)).action ?? ""
    assert.match(action, /모두 같은 순서로/)
    assert.doesNotMatch(action, /--chain 101,103/)
  })

  test("봇 지적이 남은 GATE-FAIL 은 리뷰를 기다리라고 하지 않고 고치라고 한다", () => {
    for (const reason of [
      "  codex 봇이 지적을 남겼다. 지적을 해결한 뒤 현재 HEAD 의 영수증을 다시 받아야 한다",
      "  codex 봇이 재리뷰가 필요한 지적(P0·P1·P2)을 남겼다. 고친 커밋에서 현재 HEAD 의 영수증을 다시 받아야 한다",
    ]) {
      const action = splitNext(gateNext(["GATE-FAIL 7", reason])[1]).action ?? ""
      assert.match(action, /지적을 고쳐 push.*이미 push 했으면.*review-request/)
    }
    // 재리뷰 상한의 이유는 기다리거나 다시 요청해도 풀리지 않아 리뷰 안내를 붙이지 않는다
    for (const reason of [
      "  리뷰 5/5회차(상한)의 봇 지적 스레드가 남았다. 지적을 고치고 스레드를 해결한다",
      "  리뷰 5/5회차(상한)의 마지막 지적을 고친 커밋이 없다. 고친 커밋을 push 하면 코디네이터가 diff 를 확인한다",
    ]) {
      assert.equal(splitNext(gateNext(["GATE-FAIL 7", reason])[1]).action, null)
    }
  })
})

describe("보류에서 멈추는 큐의 안내", () => {
  const stops = ["STOP 101 실패한 체크: Tests", "STOP 101 미해결 리뷰 스레드 1 개", "STOP 101 state=CLOSED", "STOP 101 HOOK-REJECT", "STOP 101 머지 실패"]

  test("--stop-on-hold 로 멈추면 STOP 줄이 뒤 PR 도 원래 순서와 --chain 으로 다시 걸라고 알린다", () => {
    for (const line of stops) {
      const { head, action } = splitNext(addNext(line, mergeNext(true)))
      assert.equal(head, line)
      assert.match(action ?? "", /뒤 PR.*원래 순서.*--chain/, line)
      assert.doesNotMatch(action ?? "", /그 PR 만/, line)
    }
  })

  test("기본값(다음 PR 로 넘어감)의 안내는 그대로다", () => {
    assert.equal(mergeNext(false), MERGE_NEXT)
    for (const line of stops) assert.doesNotMatch(addNext(line, mergeNext(false)), /뒤 PR/, line)
  })
})
