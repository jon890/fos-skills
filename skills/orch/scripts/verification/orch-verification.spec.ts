// `orch verification` 의 request, status, result, cancel 을 명령으로 부른다. 임시 저장소, 가짜 Orca, GitHub 메모리 모델만 쓴다.
// 권한과 상태의 모든 칸은 core/verification-commands.spec.ts, 호출자 확인은 lib/verification/caller.spec.ts 가 본다.
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { parseArgs } from "node:util"
import type { ParseArgsOptionsConfig } from "node:util"
import { addToRecord, assign, cancel, choice, fail, merge, pass, request, specChoice } from "../../tests/fixtures/verification-events.ts"
import type { InProcessResult } from "../../tests/helpers/in-process.ts"
import { BRANCH, breakRecord, COMMIT, staffed } from "../../tests/helpers/verification-world.ts"
import type { VerificationWorld } from "../../tests/helpers/verification-world.ts"
import type { VerificationEvent } from "../core/verifications.schema.ts"
import { splitNext } from "../lib/help/next.ts"
import { VERIFICATION_HELP } from "../lib/help/verification.ts"
import { writeTurn } from "../lib/queue/queue-turn.ts"

const REASON = ["--reason", "결제 경로를 바꿨다"]

const answers = (verdict: string, required: string, blocking: string, commit = COMMIT) => [
  "--commit",
  commit,
  "--verdict",
  verdict,
  "--required",
  required,
  "--blocking",
  blocking,
  "--evidence",
  "실행 기록",
]

const PASS = answers("pass", "all", "none")
const FAIL = answers("fail", "missing", "none")
const FOUND = answers("fail", "all", "found")
const CANCEL = ["--cause", "unneeded", "--reason", "범위에서 뺐다"]

const types = (w: VerificationWorld) => w.events().map((event) => event.type)
const show = (r: InProcessResult) => `종료 코드 ${r.code}\n${r.stdout}${r.stderr}`

function done(r: InProcessResult): string {
  assert.equal(r.code, 0, show(r))
  assert.deepEqual(r.spawned, [])
  return r.stdout
}

// 다음 할 일에 적힌 `orch verification` 명령이 도움말에 있는 동작과 옵션만 쓰는지 본다
function commandsFit(action: string): void {
  for (const [, command] of action.matchAll(/`(orch verification [^`]+)`/g)) {
    const [, , verb, ...rest] = command.replace(/<[^>]*>|'[^']*'/g, "x").split(" ")
    const doc = VERIFICATION_HELP[`verification ${verb}`]
    assert.ok(doc, command)
    const named = (doc.options ?? []).flatMap(([name]) => [...name.matchAll(/--([a-z-]+)/g)].map((m) => m[1]))
    const options: ParseArgsOptionsConfig = Object.fromEntries(named.map((name) => [name, { type: name === "json" || name === "assign-self" ? "boolean" : "string" }]))
    const parsed = parseArgs({ args: rest, options, allowPositionals: true, strict: true })
    assert.equal(parsed.positionals.length + (parsed.values.branch ? 1 : 0), 1, command)
  }
}

// 거절(3)은 기록을 바꾸지 않고, 할 일이 붙는다
async function refused(w: VerificationWorld, why: RegExp, terminal: string | null, ...args: string[]): Promise<string> {
  const before = existsSync(w.file) ? readFileSync(w.file, "utf8") : null
  const r = await w.run(terminal, ...args)
  assert.equal(r.code, 3, show(r))
  const { head, action } = splitNext(r.stdout.trim())
  assert.match(head, /^VERIFICATION-REFUSED /)
  assert.match(head, why)
  assert.ok(action, r.stdout)
  commandsFit(action)
  assert.equal(existsSync(w.file) ? readFileSync(w.file, "utf8") : null, before, "거절은 기록을 바꾸지 않는다")
  return action
}

describe("요청부터 통과까지", () => {
  test("코디네이터가 요청하고 담당자를 정하면 그 worker 가 통과를 기록하고, 사건마다 누가 적었는지 남는다", async (t) => {
    const w = staffed(t)
    assert.match(done(await w.run("term_main", "request", "1", ...REASON)), /^VERIFICATION-REQUESTED 1 새 검증을 열었다\. .*상태 대기\. 다음: 검증 worker 를 띄웠으면/)
    assert.match(done(await w.run("term_main", "request", "1", ...REASON, "--assign", "ctx_a")), /진행 중인 검증에 묶었다.*상태 진행, 담당 worker ctx_a/)
    assert.match(done(await w.run("term_a", "result", "1", ...PASS)), new RegExp(`^VERIFICATION-RESULT 1 상태 통과, 담당 worker ctx_a, 검증한 커밋 ${COMMIT}$`, "m"))
    assert.deepEqual(types(w), ["request", "request", "assign", "result"])
    assert.deepEqual(
      w.events().map((event) => event.by),
      [...Array.from({ length: 3 }, () => ({ kind: "coordinator", run: "run_main" })), { kind: "worker", dispatch: "ctx_a" }],
    )
  })

  test("하위 에이전트로 검증하면 코디네이터가 결과를 기록한다", async (t) => {
    const w = staffed(t)
    assert.match(done(await w.run("term_main", "request", "1", ...REASON, "--assign-self")), /하위 에이전트.*orch verification result 1/)
    done(await w.run("term_main", "result", "1", ...PASS))
    assert.equal(w.events().at(-1)?.type, "result")
  })

  test("PR 을 열기 전에 브랜치로 요청한 검증은 그 브랜치의 PR 번호로도 결과를 적는다", async (t) => {
    const w = staffed(t, {})
    done(await w.run("term_main", "request", "--branch", BRANCH, ...REASON, "--assign", "ctx_a"))
    assert.equal(w.events()[0].pr, null)
    w.github.state.prs["7"] = { headRefName: BRANCH, state: "OPEN", closedAt: null, isCrossRepository: false }
    done(await w.run("term_a", "result", "7", ...PASS))
    assert.deepEqual(
      w.events().map((event) => event.pr),
      [7, 7, 7],
    )
  })

  test("구현 worker 는 담당자 없이 요청할 수 있고, 실패한 뒤의 요청은 새 검증이다", async (t) => {
    const w = staffed(t)
    w.put(request(1), assign(1), fail(1, COMMIT))
    assert.match(done(await w.run("term_impl", "request", "1", ...REASON)), /새 검증을 열었다/)
    await refused(w, /담당자를 정하지 못한다/, "term_impl", "request", "1", ...REASON, "--assign", "ctx_a")
  })

  test("코디네이터가 취소하면 더 막지 않는다", async (t) => {
    const w = staffed(t)
    w.put(request(1))
    assert.match(done(await w.run("term_main", "cancel", "1", ...CANCEL)), /^VERIFICATION-CANCELLED 1 /)
    const last = w.events().at(-1)
    assert.deepEqual(last?.type === "cancel" && [last.cause, last.reason, last.run], ["unneeded", "범위에서 뺐다", "run_main"])
  })
})

describe("거절", () => {
  test("구현 worker 가 자기 PR 에 기록한 통과를 받지 않는다", async (t) => {
    const w = staffed(t)
    w.put(request(1), assign(1))
    await refused(w, /구현 worker 는 자기 PR 의 검증 결과를/, "term_impl", "result", "1", ...PASS)
  })

  test("담당자가 바뀐 뒤 온 앞 담당자의 늦은 통과를 받지 않고, 막는 지적은 받는다", async (t) => {
    const w = staffed(t)
    w.put(request(1), assign(1))
    done(await w.run("term_main", "request", "1", ...REASON, "--assign", "ctx_b"))
    await refused(w, /담당자가 바뀌어/, "term_a", "result", "1", ...PASS)
    done(await w.run("term_a", "result", "1", ...FOUND))
    assert.equal(w.events().at(-1)?.type, "result")
  })

  test("막는 지적이 나온 뒤에는 새 검증을 열어도 취소하지 못한다", async (t) => {
    const w = staffed(t)
    w.put(request(1), assign(1), fail(1, COMMIT, "r1", "found"))
    await refused(w, /막는 지적이 나온 뒤/, "term_main", "cancel", "1", ...CANCEL)
    done(await w.run("term_main", "request", "1", ...REASON))
    await refused(w, /막는 지적이 나온 뒤/, "term_main", "cancel", "1", ...CANCEL)
  })

  test("권한이나 상태가 맞지 않으면 이유와 실행할 명령을 낸다", async (t) => {
    const w = staffed(t)
    await refused(w, /등록한 검증이 없다/, "term_main", "result", "1", ...FAIL)
    await refused(w, /취소할 검증이 없다/, "term_main", "cancel", "1", ...CANCEL)
    await refused(w, /구현이나 지금 검증을 맡은 worker 가 아니라/, "term_other", "request", "1", ...REASON)
    w.put(request(1), assign(1))
    await refused(w, /검증을 맡은 worker 가 아니다/, "term_other", "result", "1", ...PASS)
    await refused(w, /담당자가 아니라 통과를/, "term_main", "result", "1", ...PASS)
    await refused(w, /메인 코디네이터만/, "term_a", "cancel", "1", ...CANCEL)
    await refused(w, /--assign-self 는/, "term_a", "request", "1", ...REASON, "--assign-self")
    await refused(w, /구현에 쓰여/, "term_main", "request", "1", ...REASON, "--assign", "ctx_impl")
    await refused(w, /이 저장소에 없다/, "term_a", "result", "1", ...answers("pass", "all", "none", "b".repeat(40)))
    w.put(request(1), assign(1), pass(1, COMMIT))
    await refused(w, /진행 중인 검증에만/, "term_a", "result", "1", ...PASS)
  })

  test("확인하지 못한 호출자에게는 메인 코디네이터 터미널에서 실행할 같은 명령을, 끊긴 메인에게는 다시 묶는 명령을 준다", async (t) => {
    const w = staffed(t)
    const action = await refused(w, /ORCA_TERMINAL_HANDLE/, null, "request", "1", ...REASON)
    assert.equal(action, "이 저장소의 메인 코디네이터 터미널에서 `orch verification request 1 --reason '결제 경로를 바꿨다'`")
    w.orca.terminals = []
    assert.match(await refused(w, /끊겨 있다/, "term_new", "request", "1", ...REASON), /`orca orchestration run-use --id run_main`/)
  })

  test("닫힌 PR 과 저장소에 없는 브랜치에는 등록하지 않는다", async (t) => {
    const w = staffed(t, { "1": { state: "CLOSED", closedAt: "2026-12-01T00:00:00Z" } })
    await refused(w, /PR 1 은 CLOSED 상태/, "term_main", "request", "1", ...REASON)
    await refused(w, /feat\/typo 브랜치가 이 저장소에 없다/, "term_main", "request", "--branch", "feat/typo", ...REASON)
  })
})

describe("기록하지 못한 등록", () => {
  async function failed(w: VerificationWorld, why: RegExp, ...args: string[]) {
    const r = await w.run("term_main", ...args)
    assert.equal(r.code, 1, show(r))
    assert.match(r.stdout, /^VERIFICATION-FAILED /)
    assert.match(r.stdout, why)
    const { action } = splitNext(r.stdout.trim())
    assert.ok(action, r.stdout)
    commandsFit(action)
  }

  test("PR 조회 실패, 깨진 기록, 이미 머지된 PR 은 성공으로 답하지 않는다", async (t) => {
    const w = staffed(t)
    await failed(w, /PR 9 의 브랜치와 상태를 읽지 못했다/, "request", "9", ...REASON)
    breakRecord(w)
    await failed(w, /기록이 깨졌다.*다음: 적힌 파일을 고친 뒤/, "request", "1", ...REASON)
    w.put(request(1), merge(1, "done"))
    await failed(w, /이미 머지됨: PR 1/, "request", "1", ...REASON)
    assert.deepEqual(types(w), ["request", "merge"])
  })
})

describe("사용법 오류", () => {
  test("빠졌거나 틀린 답은 2 로 끝나고 무엇을 채울지 알리며, 기록과 조회를 하지 않는다", async (t) => {
    const w = staffed(t)
    const cases: [string[], RegExp][] = [
      [["request", "1"], /빠진 답: --reason/],
      [["request", ...REASON], /PR 번호나 --branch/],
      [["request", "1", "--branch", BRANCH, ...REASON], /하나만/],
      [["request", "1", ...REASON, "--assign", "ctx_a", "--assign-self"], /함께 주지 않는다/],
      [["result", "1", "--verdict", "pass"], /빠진 답: --commit, --required, --blocking, --evidence/],
      [["result", "1", ...answers("pass", "all", "found")], /--verdict pass 는/],
      [["result", "1", ...answers("pass", "missing", "none")], /--verdict pass 는/],
      [["result", "1", ...answers("ok", "all", "none")], /--verdict 는 pass, fail 가운데 하나다/],
      [["result", "1", ...answers("pass", "all", "none", "abc1234")], /40자리 SHA/],
      [["cancel", "1", "--cause", "failed", "--reason", "x"], /--cause 는/],
      [["request", "x", ...REASON], /PR 번호가 아니다/],
      [["request", "1", ...REASON, "--repo", ""], /--repo/],
      [["approve", "1"], /request\|status\|result\|cancel/],
    ]
    for (const [args, why] of cases) {
      const r = await w.run("term_main", ...args)
      assert.equal(r.code, 2, show(r))
      assert.match(r.stderr, why)
      assert.match(r.stderr, /다음: /)
    }
    assert.deepEqual([w.github.calls.length, existsSync(w.file)], [0, false])
  })
})

// 기준 브랜치가 PR 과 같은 파일(src/a.ts)을 바꿨고 PR 이 더하고 뺀 줄은 그대로인 이력을 답한다. merged 면 겹친 변경이 HEAD 에 이미 있다
const overlapGit =
  (merged: boolean) =>
  (line: string): { code: number; stdout: string; stderr: string; timedOut: false } | undefined => {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false as const })
    const tree = "e".repeat(40)
    if (/ (?:fetch|rev-list|ls-tree) | --is-ancestor /.test(line)) return ok()
    if (line.includes("merge-base --all")) return ok("mb\n")
    if (line.includes("merge-tree --write-tree")) return ok(`${tree}\n`)
    if (line.includes("--literal-pathspecs diff")) return ok("diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-1\n+a\n")
    if (line.includes("diff --no-renames -z --name-only")) return ok(line.endsWith(`${COMMIT} ${COMMIT}`) || (merged && line.endsWith(`${COMMIT} ${tree}`)) ? "" : "src/a.ts\0")
    return undefined
  }

const CARRY_ON = JSON.stringify({ queue: { required: ["Tests"], verification_carry_over: { enabled: true, reverify_paths: ["src/auth/**"], reverify_labels: ["security"] } } })

describe("조회", () => {
  const checks = [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }]
  const facts = { headRefOid: COMMIT, baseRefName: "main", isDraft: false, url: "https://github.com/o/r/pull/1", statusCheckRollup: checks, labels: [] }

  test("이어 쓰는 설정을 켠 저장소는 통과한 PR 이 지금 이어 쓰는지, 합쳐야 하는지, 다시 검증해야 하는지를 이유와 함께 본다", async (t) => {
    for (const [merged, over, expected] of [
      [true, {}, /^ {2}지금 판정: 독립 검증 이어 씀: 기준 브랜치 main 가 PR 이 고친 파일을 바꿨지만 .*\(src\/a\.ts\)$/m],
      [false, {}, /^ {2}지금 판정: .*기준 브랜치를 합친 커밋의 CI 가 통과하면 앞 독립 검증을 이어 쓴다\. 다음: `orch queue merge 1`/m],
      [true, { labels: [{ name: "security" }] }, /^ {2}지금 판정: 다시 독립 검증해야 한다\. .*라벨이 있어.*다음: `orch verification request 1/m],
      [true, { statusCheckRollup: [{ ...checks[0], conclusion: "FAILURE" }] }, /^ {2}지금 판정: 아직 이어 쓰지 않는다\. 이 HEAD 의 CI 가 통과하면/m],
      [true, { statusCheckRollup: [{ ...checks[0], status: "IN_PROGRESS", conclusion: null }] }, /^ {2}지금 판정: 아직 이어 쓰지 않는다/m],
      [true, { statusCheckRollup: [] }, /^ {2}지금 판정: 아직 이어 쓰지 않는다/m],
      [true, { labels: null as never }, /^ {2}지금 판정: 독립 검증을 이어 쓸지 정할 라벨을 읽지 못했다/m],
    ] as const) {
      const w = staffed(t, { "1": { ...facts, ...over } })
      writeFileSync(join(w.orch, "config.json"), CARRY_ON)
      w.answerGit(overlapGit(merged))
      w.put(request(1), assign(1), pass(1, COMMIT))
      const out = done(await w.run(null, "status", "1"))
      assert.match(out, /^PR 1 feat\/x 상태 통과/)
      assert.match(out, expected)
    }
  })

  test("체크가 없어도 되는 저장소에서 체크 없는 HEAD 는 머지 큐처럼 다시 검증하라고 답한다", async (t) => {
    const w = staffed(t, { "1": { ...facts, statusCheckRollup: [] } })
    w.github.state.requiredChecks.main = []
    const config = JSON.parse(CARRY_ON)
    writeFileSync(join(w.orch, "config.json"), JSON.stringify({ queue: { ...config.queue, required: undefined, allow_no_checks: true } }))
    w.answerGit(overlapGit(true))
    w.put(request(1), assign(1), pass(1, COMMIT))
    assert.match(done(await w.run(null, "status", "1")), /^ {2}지금 판정: 다시 독립 검증해야 한다\. .*success 로 끝난 CI 체크가 없다/m)
  })

  test("설정하지 않은 저장소는 통과한 PR 을 보아도 GitHub 와 git 을 더 읽지 않고, 지금 판정을 내지 않는다", async (t) => {
    const w = staffed(t, { "1": facts })
    w.put(request(1), assign(1), pass(1, COMMIT))
    w.gitCalls.length = 0
    const out = done(await w.run(null, "status", "1"))
    assert.doesNotMatch(out, /지금 판정/)
    assert.deepEqual([w.github.calls.length, w.gitCalls.filter((line) => /fetch|diff|merge-base/.test(line))], [0, []])
  })

  // 이어 쓰는 설정을 켜고 통과를 기록한 저장소에서 PR 1 을 조회한다
  async function current(
    t: TestContext,
    { pr = {}, git = overlapGit(true), config = CARRY_ON, setup = () => {} }: { pr?: object; git?: ReturnType<typeof overlapGit>; config?: string; setup?: (w: VerificationWorld) => void },
  ) {
    const w = staffed(t, { "1": { ...facts, ...pr } })
    writeFileSync(join(w.orch, "config.json"), config)
    w.answerGit(git)
    w.put(request(1), assign(1), pass(1, COMMIT))
    setup(w)
    const out = done(await w.run(null, "status", "1"))
    return { w, out, now: out.split("\n").find((line) => line.startsWith("  지금 판정: ")) ?? null }
  }
  const unread = (why: string) => `  지금 판정: 앞 통과가 지금도 유효한지 확인하지 못했다: ${why}`

  test("PR 의 HEAD, 브랜치, 기준 브랜치, 주소 가운데 하나라도 읽지 못하면 유효하다고 하지 않고 기록만 보인다", async (t) => {
    for (const name of ["headRefOid", "headRefName", "baseRefName", "url"]) {
      const { out, now } = await current(t, { pr: { [name]: null } })
      assert.equal(now, unread("PR 을 읽지 못했다"), name)
      assert.match(out, /^PR 1 feat\/x 상태 통과/)
    }
  })

  test("닫히거나 머지된 PR 에는 통과가 지금도 유효한지 답하지 않는다", async (t) => {
    for (const state of ["CLOSED", "MERGED"]) assert.equal((await current(t, { pr: { state, closedAt: "2026-12-01T00:00:00Z" } })).now, null)
  })

  test("필수 체크 규칙을 읽지 못하면 필수 체크가 없는 것으로 보지 않는다", async (t) => {
    const config = JSON.parse(CARRY_ON)
    delete config.queue.required
    const setup = (w: VerificationWorld) => void w.github.failNext("repos.requiredChecks", { kind: "exit", code: 1, stderr: "HTTP 502" })
    const { now } = await current(t, { config: JSON.stringify(config), setup })
    assert.equal(now, unread("필수 체크 규칙을 읽지 못했다"))
  })

  test("필수 체크가 아직 나타나지 않았으면 다른 체크가 통과했어도 이어 쓴다고 하지 않는다", async (t) => {
    const { now } = await current(t, { pr: { statusCheckRollup: [{ ...checks[0], name: "lint" }] } })
    assert.match(now ?? "", /지금 판정: 아직 이어 쓰지 않는다\. .*Tests/)
  })

  test("체크 없는 HEAD 를 허용하지 않는 저장소에서는 체크가 붙기를 기다리라고 한다", async (t) => {
    const config = JSON.parse(CARRY_ON)
    delete config.queue.required
    const setup = (w: VerificationWorld) => void (w.github.state.requiredChecks.main = [])
    const { now } = await current(t, { pr: { statusCheckRollup: [] }, config: JSON.stringify(config), setup })
    assert.match(now ?? "", /지금 판정: 아직 이어 쓰지 않는다/)
  })

  test("기준 브랜치와 겹치지 않는 통과는 CI 가 실패해도 유효하다고 답한다", async (t) => {
    // 기준 브랜치가 PR 이 고치지 않은 파일만 바꿨다
    const git = (line: string) => {
      const got = overlapGit(true)(line)
      return got?.stdout === "src/a.ts\0" && line.endsWith("refs/remotes/origin/main") ? { ...got, stdout: "src/b.ts\0" } : got
    }
    const { now } = await current(t, { git, pr: { statusCheckRollup: [{ ...checks[0], conclusion: "FAILURE" }] } })
    assert.equal(now, "  지금 판정: 앞 통과가 지금 HEAD 와 기준 브랜치에서도 유효하다")
  })

  test("리뷰 한도 알림이 함께 있어도 이어 쓴 이유를 보인다", async (t) => {
    const review = { name: "claude-review", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/1/job/2" }
    const config = JSON.parse(CARRY_ON)
    config.queue.auto_review = { review_checks: [review.name] }
    const setup = (w: VerificationWorld) => void (w.github.state.checkRuns["2"] = { output: { summary: "You've hit your session limit" } })
    const { now } = await current(t, { pr: { statusCheckRollup: [review, ...checks] }, config: JSON.stringify(config), setup })
    assert.match(now ?? "", /지금 판정: 독립 검증 이어 씀: /)
  })

  test("다른 저장소에서 온 PR 의 HEAD 는 PR ref 로 받고, 이 저장소의 같은 이름 브랜치를 받지 않는다", async (t) => {
    // HEAD 가 아직 로컬에 없다
    let has = false
    const git = (line: string) => {
      if (/ fetch .*refs\/(?:pull\/1\/head|heads\/feat\/x)/.test(line)) has = true
      if (line.includes(`cat-file -e ${COMMIT}`) && !has) return { code: 1, stdout: "", stderr: "", timedOut: false as const }
      return overlapGit(true)(line)
    }
    const fetched = async (cross: boolean) => {
      has = false
      const { w } = await current(t, { git, pr: { isCrossRepository: cross } })
      return w.gitCalls.filter((line) => line.includes(" fetch ")).flatMap((line) => /refs\/(?:pull\/1\/head|heads\/feat\/x)/.exec(line)?.[0] ?? [])
    }
    assert.deepEqual([await fetched(true), await fetched(false)], [["refs/pull/1/head"], ["refs/heads/feat/x"]])
  })

  test("통과하지 않은 PR 과 전체 조회에는 이어 쓰는 설정을 켰어도 지금 판정을 내지 않고 GitHub 를 읽지 않는다", async (t) => {
    const { w, now } = await current(t, { setup: (world) => world.put(request(1), assign(1)) })
    assert.deepEqual([now, w.github.calls.length], [null, 0])
    w.put(request(1), assign(1), pass(1, COMMIT))
    assert.doesNotMatch(done(await w.run(null, "status")), /지금 판정/)
    assert.equal(w.github.calls.length, 0)
  })

  test("앞 통과를 이어 쓰고 머지한 PR 은 그 이유를 보이고, 보통 머지 기록은 지금처럼 보이지 않는다", async (t) => {
    const w = staffed(t)
    const [plain, carried] = [merge(1, "attempt"), { ...merge(1, "done"), carried: "PR 이 더하고 뺀 줄은 검증한 때와 같다(src/a.ts)" } as VerificationEvent]
    w.put(request(1), assign(1), pass(1, COMMIT), plain, carried)
    const out = done(await w.run(null, "status", "1"))
    assert.match(out, /머지 done: 앞 통과를 이어 씀, HEAD abc, PR 이 더하고 뺀 줄은 검증한 때와 같다\(src\/a\.ts\)/)
    assert.doesNotMatch(out, /머지 attempt/)
  })

  test("Run 이 없는 셸에서도 상태, 이유, 담당자, 근거와 다음 할 일을 본다", async (t) => {
    const w = staffed(t)
    w.put(request(1), assign(1), fail(1, COMMIT))
    const out = done(await w.run(null, "status", "1"))
    assert.match(out, /^PR 1 feat\/x 상태 실패, 담당 worker ctx_a\. 다음: 지적을 고친 뒤 `orch verification request 1/)
    for (const part of [/요청: 위험한 변경/, /담당: worker ctx_a/, /결과: fail, 필수 조건 missing, 막는 지적 none.*근거 실행 기록/]) assert.match(out, part)
    const [row] = JSON.parse(done(await w.run(null, "status", "1", "--json")))
    assert.deepEqual([row.branch, row.pr, row.status, row.events.length], [BRANCH, 1, "failed", 3])
  })

  test("통과한 뒤 앞 검증의 막는 지적이 합쳐진 PR 은 통과가 아니라 실패로 보이고, 막는 지적과 다시 검증할 명령을 낸다", async (t) => {
    const w = staffed(t)
    w.put(request(1), request(1, "r2"), assign(1, "r2"), pass(1, COMMIT, "r2"), fail(1, COMMIT, "r1", "found"))
    for (const target of [["1"], []]) {
      const out = done(await w.run(null, "status", ...target))
      assert.match(out, /^PR 1 feat\/x 상태 실패, 담당 worker ctx_a\. 다음: .*`orch verification request 1/)
      assert.match(out, /결과: fail, 필수 조건 missing, 막는 지적 found/)
    }
    const [row] = JSON.parse(done(await w.run(null, "status", "1", "--json")))
    assert.deepEqual([row.status, row.commit], ["failed", null])
  })

  test("worker 가 필요 없다고 고른 PR 은 필요 없음으로 보이고 할 일을 내지 않는다", async (t) => {
    const w = staffed(t)
    w.put(choice(1, "needed"), choice(1, "not-needed"))
    const out = done(await w.run(null, "status", "1"))
    assert.match(out, /^PR 1 feat\/x 상태 필요 없음$/m)
    assert.match(out, /^ {2}\S+ 선택 \(worker ctx_impl\): 독립 검증 필요$/m)
    assert.match(out, /^ {2}\S+ 선택 \(worker ctx_impl\): 독립 검증 필요 없음$/m)
    assert.doesNotMatch(out, /다음:/)
  })

  test("지시서가 고른 PR 은 클라우드 작업과 지시서에 적힌 이유를 보인다", async (t) => {
    const w = staffed(t)
    w.put(specChoice(1))
    const out = done(await w.run(null, "status", "1"))
    assert.match(out, /^PR 1 feat\/x 상태 필요 없음$/m)
    assert.match(out, /선택 \(클라우드 작업 job0\): 독립 검증 필요 없음, 지시서의 이유: 문서만 고친다$/m)
    w.put(specChoice(1, "needed", "결제 경로를 바꾼다"), request(1), assign(1))
    const needed = done(await w.run(null, "status", "1"))
    assert.match(needed, /^PR 1 feat\/x 상태 진행, 담당 worker ctx_a/)
    assert.match(needed, /선택 \(클라우드 작업 job0\): 독립 검증 필요, 지시서의 이유: 결제 경로를 바꾼다$/m)
  })

  test("필요하다고 골랐지만 요청이 없는 PR 과 아무도 고르지 않은 PR 은 상태와 할 일이 다르다", async (t) => {
    const w = staffed(t)
    const missing = done(await w.run(null, "status", "1"))
    assert.match(
      missing,
      /^PR 1 feat\/x 상태 선택 없음, 독립 검증이 필요한지 아직 고르지 않았다\. 다음: .*`orch worker report --ready 1 --verification .*`orch verification request 1 .*`orch queue merge 1`/,
    )
    w.put(choice(1, "needed"))
    const needed = done(await w.run(null, "status", "1"))
    assert.match(needed, /^PR 1 feat\/x 상태 필요, 아직 요청이 없다\. 다음: `orch verification request 1 --reason/)
    for (const out of [missing, needed]) commandsFit(splitNext(out.split("\n")[0]).action!)
  })

  test("닫히거나 머지된 PR 에는 기록이 어떻게 남았어도 고르거나 요청하라고 하지 않는다", async (t) => {
    const w = staffed(t, { "1": { state: "MERGED", closedAt: "2026-12-01T00:00:00Z" } })
    // 큐가 done 을 적지 못했거나 사람이 GitHub 에서 머지하면 기록만으로는 머지된 것을 모른다
    for (const events of [[], [merge(1, "attempt")], [merge(1, "failed")], [choice(1, "needed")]]) {
      w.put(...events)
      const out = done(await w.run(null, "status", "1"))
      assert.match(out, /^PR 1 feat\/x 상태 (선택 없음|필요), /)
      assert.doesNotMatch(out, /다음:/)
    }
  })

  test("선택 없이 큐로 머지한 PR 은 브랜치로 조회해도 그 PR 로 보이고 할 일이 없다", async (t) => {
    const w = staffed(t)
    w.put(merge(1, "attempt"), merge(1, "done"))
    assert.match(done(await w.run(null, "status", "--branch", BRANCH)), /^PR 1 feat\/x 상태 선택 없음, 독립 검증이 필요한지 아직 고르지 않았다$/m)
  })

  test("PR 상태를 읽지 못해도 기록과 할 일을 보인다", async (t) => {
    const w = staffed(t, {})
    w.put(choice(1, "needed"))
    assert.match(done(await w.run(null, "status", "1")), /^PR 1 feat\/x 상태 필요, 아직 요청이 없다\. 다음: `orch verification request 1/)
  })

  test("브랜치로 조회해도 마지막에 고른 PR 의 선택을 보인다", async (t) => {
    const w = staffed(t)
    w.put(choice(1))
    assert.match(done(await w.run(null, "status", "--branch", BRANCH)), /^PR 1 feat\/x 상태 필요 없음$/m)
    // 앞 PR 의 검증이 끝난 뒤 같은 브랜치로 연 PR 2 에서 골랐다
    w.put(request(1), assign(1), cancel(1), choice(2))
    assert.match(done(await w.run(null, "status", "--branch", BRANCH)), /^PR 2 feat\/x 상태 필요 없음$/m)
    // PR 을 열기 전이면 PR 번호 없이 안내한다
    w.put()
    const { head, action } = splitNext(done(await w.run(null, "status", "--branch", BRANCH)).trim())
    assert.match(head, /^PR 없음 feat\/x 상태 선택 없음/)
    assert.match(action!, /`orch worker report --ready <PR 번호> .*`orch verification request --branch feat\/x --reason/)
    assert.doesNotMatch(action!, /orch queue merge/)
  })

  test("대상을 주지 않은 조회도 선택만 있는 PR 을 상태와 선택 줄로 보인다", async (t) => {
    const w = staffed(t)
    addToRecord(w.orch, "feat/y", choice(3), merge(3, "done"))
    addToRecord(w.orch, "feat/z", specChoice(4))
    const out = done(await w.run(null, "status"))
    assert.match(out, /^PR 3 feat\/y 상태 필요 없음\n {2}\S+ 선택 \(worker ctx_impl\): 독립 검증 필요 없음$/m)
    assert.match(out, /^PR 4 feat\/z 상태 필요 없음\n {2}\S+ 선택 \(클라우드 작업 job0\): .*문서만 고친다$/m)
  })

  test("JSON 은 status 와 events 를 그대로 두고 마지막 선택을 choice 칸에 더한다", async (t) => {
    const w = staffed(t)
    const [asked, first, last] = [request(1), choice(1, "needed"), specChoice(1)]
    w.put(asked, first, last)
    const [row] = JSON.parse(done(await w.run(null, "status", "1", "--json")))
    assert.deepEqual([row.status, row.events, row.choice], ["waiting", [asked], last])
    w.put(last)
    const [only] = JSON.parse(done(await w.run(null, "status", "--json")))
    assert.deepEqual(only, { branch: BRANCH, pr: 1, status: "none", round: null, assignee: null, commit: null, choice: last, events: [] })
    w.put()
    assert.equal(JSON.parse(done(await w.run(null, "status", "1", "--json")))[0].choice, null)
  })

  test("대상을 주지 않으면 검증한 PR 을 모두 보여 주고, 읽지 못한 기록이 있으면 1 로 끝난다", async (t) => {
    const w = staffed(t)
    assert.match(done(await w.run(null, "status")), /독립 검증 기록이 없다/)
    addToRecord(w.orch, "feat/y", merge(3, "done"))
    addToRecord(w.orch, "feat/z", request(4))
    const out = done(await w.run(null, "status"))
    assert.match(out, /^PR 4 feat\/z 상태 대기/m)
    assert.doesNotMatch(out, /feat\/y/, "머지 큐의 기록만 있는 PR 은 뺀다")
    breakRecord(w)
    const broken = await w.run(null, "status")
    assert.equal(broken.code, 1)
    assert.match(broken.stdout, /feat\/z/)
    assert.match(broken.stderr, /VERIFICATION-FAILED 독립 검증 기록이 깨졌다/)
  })
})

describe("옛 버전의 머지 큐", () => {
  const turn = (over = {}) => ({ pid: 4321, prs: [1], pr: 1, phase: "체크 대기", since: "2026-12-02T00:00:00Z", held: [], ...over })
  async function requested(t: TestContext, over: object, ps: string, ...target: string[]) {
    const w = staffed(t)
    await w.as("term_main", () => void writeTurn(w.repo, turn(over)))
    w.setPs(ps)
    return done(await w.run("term_main", "request", ...(target.length > 0 ? target : ["1"]), ...REASON))
  }
  const RUNNING = "4321 node merge_queue.ts --repo /x 1\n"

  test("그 PR 을 가진 큐가 보류를 모르면 등록한 뒤 경고와 멈추는 명령을 낸다", async (t) => {
    assert.match(await requested(t, {}, RUNNING), /^VERIFICATION-OLD-QUEUE 1 .*다음: `orch queue stop --pid 4321`/m)
  })

  test("이미 열린 PR 을 브랜치로 요청해도 그 PR 을 가진 옛 큐를 경고한다", async (t) => {
    assert.match(await requested(t, {}, RUNNING, "--branch", BRANCH), /^VERIFICATION-OLD-QUEUE 1 .*orch queue stop --pid 4321/m)
    assert.doesNotMatch(await requested(t, { prs: [2] }, RUNNING, "--branch", BRANCH), /VERIFICATION-OLD-QUEUE/)
  })

  test("보류를 아는 큐, 다른 PR 의 큐, 끝난 큐에는 경고하지 않는다", async (t) => {
    for (const [over, ps] of [
      [{ verification: 1 }, RUNNING],
      [{ prs: [2] }, RUNNING],
      [{}, "1 init\n"],
    ] as [object, string][])
      assert.doesNotMatch(await requested(t, over, ps), /VERIFICATION-OLD-QUEUE/)
  })
})
