// `다음:` 안내가 붙어도 그 줄을 읽는 코드가 같은 판정을 내는지 본다
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { isVerdict, shortLine } from "../output.ts"
import { DOCTOR_NEXT, doctorNext } from "./doctor.ts"
import { nextAction, splitNext } from "./next.ts"
import type { NextRule } from "./next.ts"
import * as tools from "./tools.ts"

const LINES: [string, NextRule[]][] = [
  ["STALE abc def", DOCTOR_NEXT],
  ["MISSING SKILL.md:2 bin/orch.ts", DOCTOR_NEXT],
  ["INVALID-CONFIG queue.required 문자열 목록이어야 한다", DOCTOR_NEXT],
  ["UNANSWERED q1 10분 이상 답이 없다 (Run r)", DOCTOR_NEXT],
  ["STUDY-OPEN 2 /tmp/study", DOCTOR_NEXT],
  ["TEST-TIMES-INCOMPLETE", tools.TEST_TIMES_NEXT],
  ["MISSING D2,D3", tools.RELAY_NEXT],
  ["RELAY-REFUSED - 항목이 없다", tools.RELAY_NEXT],
  ["INIT-INVALID changes 가 목록이 아니다", tools.INIT_NEXT],
  ["LOOP-DEAD /repo 없음", tools.STATUS_NEXT],
  ["BUSY 남은 일 때문에 루프를 끄지 않았다", tools.WRAPUP_NEXT],
  ["ERROR PR 조회 HTTP 502", tools.CI_NEXT],
  ["EXTERNAL jenkins https://ci.example.com/7", tools.CI_NEXT],
  ["NO-FAILED #3 진행 중 2", tools.CI_NEXT],
  ["VERIFY-WORKTREE-UNRECORDED /tmp/w", tools.WORKTREE_NEXT],
]

describe("`다음:` 안내", () => {
  test("안내가 붙어도 판정 낱말과 앞부분은 그대로이고 짧은 출력에 남는다", () => {
    for (const [line, rules] of LINES) {
      const made = tools.next(line, rules)
      assert.notEqual(made, line, `${line}: 안내가 붙지 않았다`)
      assert.equal(splitNext(made).head, line)
      assert.equal(made.split(" ")[0], line.split(" ")[0], `${line}: 판정 낱말이 달라졌다`)
      assert.ok(isVerdict(made), made)
      assert.equal(shortLine(made, [], true, false), made)
    }
  })

  test("doctor 는 다음 줄이 고칠 것을 말하거나 줄이 이미 할 일을 말하면 안내를 붙이지 않는다", () => {
    const fixed = ["DRAFT-CI-RETIRED .orch/overlay.md:1", "  고칠 것: 이 줄을 지운다"]
    assert.deepEqual(doctorNext(fixed), fixed)
    const said = ["INVALID-CONFIG inbox 알림함 절이다. orch config unset inbox 로 지운다", "OK-SCRIPTS 3", "  고칠 명령: orch init"]
    assert.deepEqual(doctorNext(said), said)
    assert.equal(nextAction("WAIT-STALE 501 4.2.0", DOCTOR_NEXT), "그 대기의 코디네이터 세션에서 `kill 501` 로 끝낸다")
  })

  test("확인 파일 경로에 공백이 있으면 적용 명령에서 따옴표로 감싸 한 인자로 남긴다", () => {
    const action = splitNext(tools.next("INIT-DRAFT /tmp/orch draft.json", tools.INIT_NEXT)).action
    assert.ok(action?.includes("orch init --apply '/tmp/orch draft.json'"), String(action))
  })

  test("끝난 일이 없는 CI 와 들여 쓴 줄에는 안내를 붙이지 않는다", () => {
    for (const line of ["NO-FAILED #3 진행 중 0", "  ERROR 로그 안의 줄"]) assert.equal(tools.next(line, tools.CI_NEXT), line)
  })
})
