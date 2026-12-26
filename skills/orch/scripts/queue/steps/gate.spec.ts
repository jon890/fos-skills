// 머지 큐의 머지 전 조건(steps/gate.ts)에서 PR 의 값을 읽지 못했을 때와 보류를 적을 때를 본다. 조건마다의 판정은 lib/pr/merge-readiness 의 테스트가 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { both, pr, stepsWorld } from "../../../tests/helpers/queue-steps.ts"
import type { RunResult } from "../../lib/proc.ts"
import { gateConflict, holdWith, judgedAgain } from "./gate.ts"
import { StepState, Stop, WorkerFix, type GateReason, type Pr } from "./model.ts"
import { parseArgs } from "./options.ts"

const HEAD = "a".repeat(40)

describe("PR 의 값을 읽지 못한 머지 큐", () => {
  for (const [field, why] of [
    ["headRefOid", "headRefOid 조회 실패"],
    ["headRefName", "headRefName 조회 실패"],
    ["isCrossRepository", "isCrossRepository 조회 실패"],
    ["url", "url 조회 실패"],
    ["title,author,isDraft", "title, author, isDraft 조회 실패"],
    ["baseRefName", "baseRefName 조회 실패"],
    ["isDraft,baseRefName", "isDraft, baseRefName 조회 실패"],
  ]) {
    test(`PR 조회가 끝내 실패하면 빈 값으로 판정하지 않고 그 이유로 뺀다: ${field}`, async (t) => {
      const w = stepsWorld(t)
      w.fails = (method, args) => method === "pulls.view" && args[1] === field
      const r = await w.run({ 1: pr(1) }, "1")
      assert.match(r.stdout, new RegExp(`^STOP 1 ${why}`, "m"), both(r))
      assert.deepEqual([r.code, w.count("pulls.merge")], [1, 0])
    })
  }
})

describe("다른 PR 에 준 허용", () => {
  test("--declined-bot 의 결정은 적힌 PR 에만 쓰고 앞 PR 의 머지를 막거나 풀지 않는다", async (t) => {
    const w = stepsWorld(t)
    const r = await w.run({ 1: pr(1), 2: pr(2) }, "--declined-bot", "2:PRRC_1:run_a:msg_a", "1", "2")
    // 믿는 봇 설정이 없어 결정을 준 PR 2 는 확인하지 못하고 빠진다
    assert.match(r.stdout, /^STOP 2 /m, both(r))
    assert.deepEqual(w.merged(), ["1 abc"], both(r))
  })

  test("--allow-local 의 상태값이 맞아도 PR 번호가 다르면 로컬 변경이 있는 PR 을 머지하지 않는다", async (t) => {
    const w = stepsWorld(t)
    const local = { _worktrees: { "feat-1": w.dir }, _status: " M src/a.ts\0" }
    const blocked = await w.run({ 1: pr(1), ...local }, "1")
    const state = /--allow-local '1:([0-9a-f]{12}):/.exec(blocked.stdout)?.[1]
    assert.ok(state, both(blocked))
    const wrong = await w.run({ 1: pr(1), 2: pr(2), ...local }, "--allow-local", `2:${state}:메모만 고쳤다`, "1", "2")
    assert.match(wrong.stdout, /^STOP 1 /m, both(wrong))
    assert.deepEqual(w.merged(), ["2 abc"])
    const right = await w.run({ 1: pr(1), ...local }, "--allow-local", `1:${state}:메모만 고쳤다`, "1")
    assert.equal(right.code, 0, both(right))
  })
})

describe("충돌 이유", () => {
  const PR: Pick<Pr, "n" | "ph" | "branch" | "base" | "cross"> = { n: "1", ph: HEAD, branch: "feat", base: "main", cross: false }
  const fail = { code: 128, stdout: "", stderr: "fatal: unable to access", timedOut: false }
  for (const [name, answer, expected] of [
    ["기준 브랜치를 받지 못해도 충돌로 판정하고 받지 못한 까닭을 알린다", { "fetch main": fail }, /충돌 파일을 읽지 못했다: git fetch origin main 실패/],
    ["PR 의 HEAD 를 받지 못해도 충돌로 판정하고 받지 못한 까닭을 알린다", { "cat-file": fail, "fetch feat": fail }, /충돌 파일을 읽지 못했다: #1 의 HEAD a+ 를 받지 못했다/],
    ["합쳐 보지 못해도 오류로 끝나지 않고 충돌로 판정한다", { "merge-tree": fail }, /충돌 파일을 읽지 못했다: .*합쳐 보지 못했다/],
    ["지금 기준 브랜치에서는 충돌하지 않으면 빈 파일 목록 대신 찾지 못했다고 알린다", {}, /현재 기준 브랜치에서 충돌 파일을 찾지 못했다$/],
  ] as [string, Record<string, RunResult>, RegExp][]) {
    test(name, async (t) => {
      const state = new StepState(parseArgs(["1"]))
      state.repoDir = tempDir("queue-gate-conflict-", t)
      state.pr = PR as Pr
      let reason: GateReason | undefined
      const done = await inProcess(
        () => {
          reason = gateConflict(state)
          return 0
        },
        {
          runner: (argv) => {
            const line = argv.join(" ")
            const key = /cat-file|merge-tree/.exec(line)?.[0] ?? (/ fetch /.test(line) ? `fetch ${/refs\/heads\/(\w+)/.exec(line)?.[1]}` : "")
            return answer[key] ?? { code: 0, stdout: `${HEAD}\n`, stderr: "", timedOut: false }
          },
        },
      )
      assert.equal(done.code, 0, done.stderr)
      assert.deepEqual([reason?.kind, reason?.stage], ["conflict", "ready"])
      assert.match(reason?.text ?? "", expected)
    })
  }
})

describe("보류를 알릴 곳", () => {
  const TOLD = /worker 에게 알리/
  const AGAIN = /보류 사유를 다시 판정한다/

  test("worker 가 고칠 것이 아닌 Draft 는 GATE-HOLD 로 내고 worker 에게 보내지 않는다", async (t) => {
    const r = await stepsWorld(t).run({ 1: pr(1, { isDraft: true }) }, "1")
    assert.match(r.stdout, /^GATE-HOLD .*draft/im, both(r))
    assert.match(r.stdout, /^STOP 1 /m)
    assert.doesNotMatch(r.stdout, TOLD)
  })

  test("로컬 변경은 worker 에게 보내고, 정리 전에 다시 판정하는 것은 스레드로 뺀 PR 뿐이다", async (t) => {
    const w = stepsWorld(t)
    const r = await w.run({ 1: pr(1), _worktrees: { "feat-1": w.dir }, _status: " M src/a.ts\0" }, "1")
    assert.match(r.stdout, TOLD, both(r))
    assert.doesNotMatch(r.stdout, AGAIN)
    assert.doesNotMatch(r.stdout, /GATE-HOLD/)
  })
})

describe("보류 기록", () => {
  const local: GateReason = { kind: "local", stage: "ready", text: "커밋하지 않은 파일 1개가 있다" }
  // 독립 검증은 구현 worker 가 고칠 것이 아니라 worker 에게 보내는 보류(WorkerFix)가 아니다
  const verification: GateReason = { kind: "verification", stage: "merge", text: "독립 검증을 기다린다" }

  test("기록하지 못하면 무엇 때문에 뺀 PR 을 직접 다시 걸어야 하는지 알리고 보류는 그대로 한다", async (t) => {
    const repo = tempDir("queue-gate-hold-", t)
    writeFileSync(join(repo, ".orch"), "")
    for (const [reason, why, thrown] of [
      [local, "로컬 변경", WorkerFix],
      [verification, "독립 검증", Stop],
    ] as const) {
      const state = new StepState(parseArgs(["1"]))
      state.repoDir = repo
      state.pr = { n: "1", ph: HEAD } as Pr
      const r = await inProcess(() => {
        assert.throws(
          () => holdWith(state, [reason]),
          (error: Error) => error.constructor === thrown,
        )
        return 0
      })
      assert.match(r.stdout, new RegExp(`^경고: 1 ${why} 보류를 기록하지 못했다. 보류 이유가 풀리면 직접 다시 건다`, "m"), r.stdout + r.stderr)
    }
  })
})

test("직접 건 큐가 넘긴 PR 은 머지 전 명령을 낸 뒤 HEAD 가 바뀌었거나 PR 을 읽기 전에 멈췄으면 제 차례에 다시 판정한다", () => {
  const state = new StepState(parseArgs(["1"]))
  state.joinReturns = true
  state.pr = { n: "2", ph: HEAD, commandHead: "b".repeat(40) } as Pr
  assert.equal(judgedAgain(state), true, "명령을 낸 것은 앞 HEAD 다")
  state.pr = null
  assert.equal(judgedAgain(state), true, "PR 을 아직 읽지 않았다")
})
