// 상주 루프의 정리 단계가 잠자기로 끊긴 실패를 WATCH-ERROR 로 알리지 않는지 본다(loop/steps/cleanup.ts 머리 주석의 「잠자기」).
// 기한이 지난 승인 카드의 알림 글도 본다. 저장소 위치를 묻는 git 은 가짜가 답한다

import "../../../tests/helpers/session-env.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { repoRunner } from "../../../tests/helpers/repo-git.ts"
import { runKey } from "../../lib/coordinator/loop.ts"
import { jsonOf } from "../../lib/fs.ts"
import { withRun } from "../../lib/proc.ts"
import { cardId } from "../../lib/records/knowledge-public-review.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { relayApprovalExpired, SLEEP_GAP_MS, sweepVerdict } from "./cleanup.ts"

const MIN = 60_000

test("성공하면 잠자기 여부와 상관없이 ok 다", () => {
  assert.deepEqual(sweepVerdict({ code: 0, timedOut: false }, 30 * MIN, 1 * MIN, null, true), { kind: "ok" })
})

test("벽시계가 단조 시계보다 크게 앞서면 잠자기로 넘기고 분을 적는다", () => {
  assert.deepEqual(sweepVerdict({ code: 124, timedOut: true }, 26 * MIN, 10 * MIN, "remote-branches", false), { kind: "slept", reason: "종료 코드 124 (잠자기 16분)" })
  assert.equal(sweepVerdict({ code: 2, timedOut: false }, 20 * MIN, 2 * MIN, null, false).kind, "slept")
})

test("앞 회차가 잠자기로 넘긴 실패면 이번 실패는 알린다", () => {
  assert.deepEqual(sweepVerdict({ code: 124, timedOut: true }, 26 * MIN, 10 * MIN, null, true), { kind: "error", reason: "종료 코드 124 (잠자기 뒤 다시 실패)" })
})

test("잠자기가 아닌 시간 초과는 그때 돌던 단계를 적는다", () => {
  assert.deepEqual(sweepVerdict({ code: 124, timedOut: true }, 10 * MIN, 10 * MIN, "remote-branches", false), { kind: "error", reason: "종료 코드 124 (시간 초과, 단계 remote-branches)" })
  assert.deepEqual(sweepVerdict({ code: 124, timedOut: true }, 10 * MIN, 10 * MIN, null, false), { kind: "error", reason: "종료 코드 124 (시간 초과)" })
  assert.deepEqual(sweepVerdict({ code: 2, timedOut: false }, 1 * MIN, 1 * MIN, null, false), { kind: "error", reason: "종료 코드 2" })
})

test("시계 차이가 기준값 이하면 잠자기로 보지 않는다", () => {
  assert.equal(sweepVerdict({ code: 2, timedOut: false }, 5 * MIN + SLEEP_GAP_MS, 5 * MIN, null, false).kind, "error")
})

// 정리 출력을 옮겨 Run 에 쌓인 알림 글
function expiredTexts(ids: string[]): string[] {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "loop-expired-")))
  try {
    const repo = join(sandbox, "repo")
    mkdirSync(join(repo, ".git"), { recursive: true })
    return withRun(
      (argv, opts) => repoRunner(argv, opts, () => ({ code: 127, stdout: "", stderr: "refused", timedOut: false })),
      () => {
        relayApprovalExpired(repo, ids.map((id) => `APPROVAL-EXPIRED ${id} run_a 제목`).join("\n"))
        const saved = jsonOf(stateFile(repo, "notice-digest", `${runKey("run_a")}.json`)) as { items: { text: string }[] }
        return saved.items.map((item) => item.text)
      },
    )
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

test("공개 지식 카드의 만료 알림은 다시 올리라고 하지 않고 루프가 하는 일과 할 일이 적힌 로그를 알린다", () => {
  const [text] = expiredTexts([cardId("notes\0a")])
  assert.doesNotMatch(text, /아직 필요하면/)
  assert.match(text, /직접 다시 올리지 않는다/)
  assert.match(text, /승인했던 카드는 상주 루프가 새 카드로 다시 묻/)
  assert.match(text, /이미 한 번 새로 올린 원고면 새 카드를 올리지 않는다/)
  assert.match(text, /orch paths state\/loop\.log 가 내는 파일에서/)
  assert.match(text, /KNOWLEDGE-PUBLIC-CLOSED 줄에 적힌 할 일을 따르고, 고치기를 눌렀던 카드는 KNOWLEDGE-PUBLIC-REVISE 줄의 의견을 따른다$/)
  assert.doesNotMatch(text, /REVISE 알림/)
})

test("다른 카드의 만료 알림은 지금처럼 필요하면 다시 올리라고 한다", () => {
  for (const [i, text] of expiredTexts(["card-1", "knowledge-2026-12-16", "knowledge-public-2026-12-16"]).entries())
    assert.match(text, /기한이 지나 정리가 닫았다\. 아직 필요하면 카드를 다시 올린다$/, String(i))
})
