// 머지 큐가 독립 검증 기록을 지키는지 본다. 설계의 "머지 경로와 판정 자리" 표에서 큐가 맡는 줄이다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 커밋 판정 자체는 lib/verification/commit.spec.ts 가 본다.
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { runBody } from "../../tests/fixtures/node-body.ts"
import { FAKE_GIT } from "../../tests/fixtures/queue-fake-git.ts"
import { addToRecord, assign, merge, pass, putRecord, recordEvents, request } from "../../tests/fixtures/verification-events.ts"
import { gateIn, queueIn, shell } from "../../tests/helpers/queue-world.ts"
import type { Done } from "../../tests/helpers/queue-world.ts"
import { BRANCH, verificationWorld } from "../../tests/helpers/verification-world.ts"
import type { VerificationEvent } from "../core/verifications.schema.ts"
import { addNext, MERGE_NEXT } from "../lib/help/queue.ts"
import { withRun } from "../lib/proc.ts"
import { holdWith } from "./steps/gate.ts"
import { StepState, WorkerFix } from "./steps/model.ts"
import { parseArgs } from "./steps/options.ts"

type Json = Record<string, unknown>
const HEAD = "a".repeat(40)
const NEXT = "b".repeat(40)
const BACKEND = [{ name: "backend", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-01-01T00:00:00Z" }]
const PASSED = [request(1), assign(1), pass(1, HEAD)]

const pr = (over: Json = {}): Json => ({
  state: "OPEN",
  statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
  mergeable: "MERGEABLE",
  url: "https://git.example.com/owner/repo/pull/1",
  headRefName: "feat",
  baseRefName: "main",
  headRefOid: HEAD,
  isCrossRepository: false,
  ...over,
})

function setup(t: TestContext, repo?: string) {
  const tmp = repo ?? realpathSync(mkdtempSync(join(tmpdir(), "merge-queue-verification-")))
  const root = join(tmp, ".orch")
  const records = join(root, "state", "verifications")
  t.after(() => {
    if (existsSync(records)) chmodSync(records, 0o700)
    rmSync(tmp, { recursive: true, force: true })
  })
  mkdirSync(root, { recursive: true })
  const stateFile = join(tmp, "state.json")
  const logFile = join(tmp, "log.txt")
  const commands: Record<string, () => void> = {}
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA: "orca",
    FAKE_STATE: stateFile,
    FAKE_LOG: logFile,
    FAKE_GH_CALLS: join(tmp, "gh-calls.txt"),
    FAKE_REMOTE_HEAD: HEAD,
    TMPDIR: tmp,
    MERGE_QUEUE_SLEEP_SCALE: "0",
  }
  delete env.GH
  // 이 값이 있으면 아래 bins 의 git 대신 공용 가짜 git 이 바로 답한다
  delete env.MERGE_QUEUE_FAKE_GIT
  delete env.ORCH_DIR
  const c = {
    tmp,
    root,
    records,
    commands,
    // 기준 브랜치마다 겹치는 파일. 커밋 판정의 diff 에만 답한다
    overlaps: {} as Record<string, string>,
    // 마지막 판정이 기록을 읽은 뒤, 머지 호출 전에 부른다
    beforeMergeCall: null as (() => void) | null,
    log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : ""),
    state: () => JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, Json>,
    change(n: string, over: Json) {
      const state = c.state()
      Object.assign(state[n], over)
      writeFileSync(stateFile, JSON.stringify(state))
    },
    holds: (): Record<string, Json> => (existsSync(join(root, "state", "verification-holds.json")) ? JSON.parse(readFileSync(join(root, "state", "verification-holds.json"), "utf8")) : {}),
    merges: (branch = "feat") => recordEvents(root, branch).flatMap((event) => (event.type === "merge" ? [`${event.pr} ${event.step}`] : [])),
    run: (state: Json, ...args: string[]): Promise<Done> => {
      writeFileSync(stateFile, JSON.stringify(state))
      return queueIn(["--repo", tmp, "--threads-cmd", "echo 0", "--no-sweep", ...args], env, bins)
    },
    gate: (state: Json): Promise<Done> => {
      writeFileSync(stateFile, JSON.stringify(state))
      return gateIn(["--repo", tmp, "--threads-cmd", "echo 0", "1"], env, bins)
    },
  }
  const bins = {
    bash: shell(commands),
    git: (argv: string[], opts: object) => {
      const done = runBody(FAKE_GIT, argv, opts)
      const args = argv.slice(1).join(" ")
      if (args.includes("merge-base --all")) {
        if (c.beforeMergeCall && c.log().includes("isDraft,baseRefName")) {
          const inject = c.beforeMergeCall
          c.beforeMergeCall = null
          inject()
        }
        return { ...done, stdout: "mb\n" }
      }
      // 충돌 없이 합쳐진다. 합친 트리에 검증하지 않은 내용은 없다(아래 diff 에 답이 없으면 빈 목록이다)
      if (args.includes("merge-tree --write-tree")) return { ...done, stdout: `${"e".repeat(40)}\n` }
      const files = /diff --no-renames -z --name-only mb (?:refs\/remotes\/origin\/)?(\S+)$/.exec(args)
      if (files) return { ...done, stdout: `${c.overlaps[files[1]] ?? (files[1] === HEAD ? "src/a.ts" : "")}\0` }
      return done
    },
  }
  return c
}

const both = (r: Done) => `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
const merged = (c: { state: () => Record<string, Json> }, n: string) => c.state()[n].state === "MERGED"

describe("검증이 끝나지 않은 PR", () => {
  test("앞지르려던 PR 의 머지 전 명령이 도는 사이 검증이 등록되면 보류하고, 같은 HEAD 에서 명령을 다시 돌리지 않는다", async (t) => {
    const c = setup(t)
    let ran = 0
    c.commands["머지 전 명령"] = () => {
      ran += 1
      putRecord(c.root, "b", [request(2)])
    }
    const second = pr({ headRefName: "b", statusCheckRollup: BACKEND })
    const first = pr({ statusCheckRollup: [], appear: { left: 14, checks: BACKEND } })
    const r = await c.run({ "1": first, "2": second, _behind: 0 }, "--required", "backend", "--require-up-to-date", "--up-to-date-when", "overlap", "1", "2:머지 전 명령")
    assert.equal(ran, 1, both(r))
    assert.match(r.stdout, /이 첫 체크를 기다리는 동안[\s\S]*STOP 2 [\s\S]*1 MERGED/, both(r))
    assert.deepEqual([merged(c, "1"), merged(c, "2")], [true, false])
  })

  for (const [wait, first, head] of [
    ["첫 CI", { statusCheckRollup: [], appear: { left: 14, checks: BACKEND } }, HEAD],
    ["update-branch 뒤의 CI", { statusCheckRollup: BACKEND, after_update: BACKEND, after_update_heads: [NEXT] }, NEXT],
  ] as const) {
    test(`앞 PR 이 ${wait} 를 기다리는 동안 검증 중이던 뒤 PR 은 빠지지 않고, 검증이 통과한 뒤 제 차례에 머지된다`, async (t) => {
      const c = setup(t)
      putRecord(c.root, "b", [request(2)])
      c.commands["검증 통과"] = () => addToRecord(c.root, "b", assign(2), pass(2, head))
      const update = wait !== "첫 CI"
      const diff = update ? { _diff_files: { [HEAD]: ["modules/api/A.java"], "origin/main": ["modules/api/B.java"] } } : {}
      const second = pr({ headRefName: "b", headRefOid: head, statusCheckRollup: BACKEND })
      const args = ["--required", "backend", "--require-up-to-date", "--up-to-date-when", "overlap", "1:검증 통과", "2"]
      const r = await c.run({ "1": pr(first), "2": second, _behind: update ? 2 : 0, ...diff }, ...args)
      assert.match(r.stdout, /2 앞지르지 않는다: 독립 검증/, both(r))
      assert.doesNotMatch(r.stdout, /GATE-HOLD|STOP/)
      assert.deepEqual([merged(c, "1"), merged(c, "2")], [true, true], both(r))
      assert.deepEqual(c.holds(), {})
      assert.equal(r.code, 0, both(r))
    })
  }

  test("대기 중인 PR 만 빠지고 검증 기록이 없는 뒤 PR 은 머지된다", async (t) => {
    const c = setup(t)
    putRecord(c.root, "feat", [request(1)])
    const r = await c.run({ "1": pr(), "2": pr({ headRefName: "b" }) }, "1", "2")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^GATE-HOLD 독립 검증을 기다린다/m)
    assert.match(r.stdout, /^STOP 1 독립 검증을 기다린다/m)
    assert.deepEqual([merged(c, "1"), merged(c, "2")], [false, true])
    assert.equal(c.holds()["1"].head, HEAD)
    assert.deepEqual(Object.keys(c.holds()), ["1"])
  })

  test("준비 조건을 모두 채운 PR 은 머지 전 검사가 GATE-OK 와 HOLD 를 함께 내고 0 으로 끝난다", async (t) => {
    const c = setup(t)
    putRecord(c.root, "feat", [request(1), assign(1)])
    const r = await c.gate({ "1": pr() })
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^GATE-OK 1$/m)
    assert.match(r.stdout, /^HOLD 독립 검증이 진행 중이다\. 다음: `orch verification status 1`$/m)
  })

  test("기록이 깨졌거나 PR 에 연결되지 않았으면 머지하지 않고 보류로 적는다", async (t) => {
    const broken = setup(t)
    writeFileSync(putRecord(broken.root, "feat", []), "{")
    const r = await broken.run({ "1": pr() }, "1")
    assert.match(r.stdout, /^GATE-HOLD 독립 검증 기록이 깨졌다/m, both(r))
    assert.deepEqual([merged(broken, "1"), Object.keys(broken.holds())], [false, ["1"]])
    const unlinked = setup(t)
    putRecord(unlinked.root, "feat", [request(null)])
    const u = await unlinked.run({ "1": pr() }, "1")
    assert.match(u.stdout, /독립 검증을 기다린다/, both(u))
    assert.equal(merged(unlinked, "1"), false)
  })

  test("묶음의 앞 PR 이 검증으로 빠지면 건너뛴 뒤 PR 도 보류로 적고, 다른 이유로 빠지면 적지 않는다", async (t) => {
    const c = setup(t)
    putRecord(c.root, "feat", [request(1)])
    const state = { "1": pr(), "2": pr({ headRefName: "b", headRefOid: "b".repeat(40) }) }
    const r = await c.run(state, "--chain", "1,2", "1", "2")
    assert.match(r.stdout, /^SKIP 2 /m, both(r))
    assert.equal(c.holds()["2"].head, "b".repeat(40))
    const draft = setup(t)
    await draft.run({ ...state, "1": pr({ isDraft: true }) }, "--chain", "1,2", "1", "2")
    assert.deepEqual(draft.holds(), {})
  })

  test("스레드와 함께 걸리면 보류로 적되 worker 에게 보내는 이유에는 검증을 넣지 않는다", (t) => {
    const c = setup(t)
    const state = new StepState(parseArgs(["--no-sweep", "1"]))
    state.repoDir = c.tmp
    state.pr = { n: "1", ph: HEAD } as StepState["p"]
    const reasons = [
      { kind: "threads" as const, stage: "ready" as const, text: "미해결 리뷰 스레드 1 개" },
      { kind: "verification" as const, stage: "merge" as const, text: "독립 검증이 진행 중이다" },
    ]
    withRun(
      () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
      () =>
        assert.throws(
          () => holdWith(state, reasons),
          (e) => e instanceof WorkerFix && e.why === "미해결 리뷰 스레드 1 개" && e.message.includes("독립 검증이 진행 중이다"),
        ),
    )
    assert.deepEqual([c.holds()["1"].head, c.holds()["1"].reason], [HEAD, "독립 검증이 진행 중이다"])
  })
})

describe("보류에 붙는 다음 할 일", () => {
  // holdWith 가 찍는 줄. 이유가 여럿일 때도 검증의 명령은 GATE-HOLD 줄에 남는다
  function held(t: TestContext, reasons: Parameters<typeof holdWith>[1]): { lines: string; message: string } {
    const c = setup(t)
    const state = new StepState(parseArgs(["--no-sweep", "1"]))
    state.repoDir = c.tmp
    state.pr = { n: "1", ph: HEAD } as StepState["p"]
    let [lines, message] = ["", ""]
    const write = t.mock.method(process.stdout, "write", (text: string) => ((lines += text), true))
    try {
      withRun(
        () => ({ code: 128, stdout: "", stderr: "", timedOut: false }),
        () => holdWith(state, reasons),
      )
    } catch (error) {
      message = (error as Error).message
    } finally {
      write.mock.restore()
    }
    assert.equal(c.holds()["1"].reason, reasons.map((reason) => reason.text).join("; "), "보류 기록의 이유에는 명령을 넣지 않는다")
    return { lines, message }
  }
  const waiting = { kind: "verification" as const, stage: "merge" as const, text: "독립 검증이 진행 중이다", next: "`orch verification status 1`" }

  test("검증만 걸리면 GATE-HOLD 와 STOP 줄에 모두 검증 명령이 붙는다", (t) => {
    const { lines, message } = held(t, [waiting])
    assert.match(lines, /^GATE-HOLD 독립 검증이 진행 중이다\. 다음: `orch verification status 1`$/m)
    assert.match(addNext(`STOP ${message}`, MERGE_NEXT), /다음: `orch verification status 1`/)
  })

  test("로컬 변경과 함께 걸리면 STOP 줄은 로컬 변경의 안내를, GATE-HOLD 줄은 검증의 명령을 낸다", (t) => {
    const local = { kind: "local" as const, stage: "ready" as const, text: `PR #1 의 로컬 워크트리에 커밋하지 않은 변경이 있다(상태 ${"0".repeat(12)}, src/a.ts)` }
    const { lines, message } = held(t, [waiting, local])
    assert.match(lines, /^GATE-HOLD .*다음: `orch verification status 1`$/m)
    assert.match(addNext(`STOP ${message}`, MERGE_NEXT), /--allow-local '1:0{12}:<이유>'/)
  })
})

describe("명령으로 등록한 검증", () => {
  test("요청하면 머지 큐가 막고, 담당 worker 가 통과를 기록하면 머지된다", async (t) => {
    // 등록된 Run 이 없는 저장소다. 큐가 메인을 확인하려고 Orca 를 부르지 않는다
    const w = verificationWorld(t)
    w.launch({ dispatch: "ctx_a", terminal: "term_a", worktree: w.worktree("a", "verify/a"), branch: "verify/a" })
    const c = setup(t, w.repo)
    const state = { "1": pr({ headRefName: BRANCH }) }
    const command = async (terminal: string, ...args: string[]) => assert.equal((await w.run(terminal, ...args)).code, 0, args.join(" "))
    await command("term_main", "request", "1", "--reason", "결제 경로를 바꿨다", "--assign", "ctx_a")
    const blocked = await c.run(state, "1")
    assert.match(blocked.stdout, /^GATE-HOLD 독립 검증이 진행 중이다/m, both(blocked))
    assert.equal(merged(c, "1"), false)
    await command("term_a", "result", "1", "--commit", HEAD, "--verdict", "pass", "--required", "all", "--blocking", "none", "--evidence", "실행 기록")
    const passed = await c.run(state, "1")
    assert.equal(passed.code, 0, both(passed))
    assert.equal(merged(c, "1"), true)
  })
})

describe("판정한 뒤 바뀐 것", () => {
  test("통과가 유효한 PR 은 머지되고 머지 결과를 기록에 남긴다", async (t) => {
    const c = setup(t)
    putRecord(c.root, "feat", PASSED)
    const r = await c.run({ "1": pr() }, "1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.merges(), ["1 attempt", "1 done"])
  })

  test("체크를 기다린 뒤 머지 전 명령 중에 등록한 검증이 머지를 막는다", async (t) => {
    const c = setup(t)
    c.commands.등록 = () => addToRecord(c.root, "feat", request(1))
    const r = await c.run({ "1": pr() }, "1:등록")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^GATE-HOLD 독립 검증을 기다린다/m)
    assert.deepEqual([merged(c, "1"), c.merges()], [false, []])
  })

  test("마지막 판정과 머지 호출 사이에 등록한 검증도 머지를 막고, 머지 전 명령은 다시 돌지 않는다", async (t) => {
    const c = setup(t)
    let commands = 0
    c.commands.백업 = () => void (commands += 1)
    putRecord(c.root, "feat", PASSED)
    c.beforeMergeCall = () => addToRecord(c.root, "feat", request(1, "r2"))
    const r = await c.run({ "1": pr() }, "1:백업")
    assert.equal(r.code, 1, both(r))
    assert.equal(c.beforeMergeCall, null, "끼어든 등록이 실제로 일어났다")
    assert.match(r.stdout, /판정한 뒤 독립 검증 기록이 바뀌었다. 다시 판정한다/)
    assert.match(r.stdout, /^STOP 1 독립 검증을 기다린다/m)
    assert.deepEqual([merged(c, "1"), c.merges(), commands], [false, [], 1])
    assert.doesNotMatch(c.log(), /pulls\.merge/)
  })

  test("막지 않는 사건이 끼어들면 다시 판정한 뒤 머지한다", async (t) => {
    const c = setup(t)
    putRecord(c.root, "feat", PASSED)
    c.beforeMergeCall = () => addToRecord(c.root, "feat", merge(9, "failed"))
    const r = await c.run({ "1": pr() }, "1")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /다시 판정한다/)
    assert.equal(merged(c, "1"), true)
  })

  test("검사하는 동안 PR 의 기준 브랜치가 바뀌면 새 기준 브랜치로 판정한다", async (t) => {
    const blocked = setup(t)
    putRecord(blocked.root, "feat", PASSED)
    blocked.overlaps.release = "src/a.ts"
    blocked.commands.옮김 = () => blocked.change("1", { baseRefName: "release" })
    const r = await blocked.run({ "1": pr() }, "1:옮김")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /기준 브랜치가 바뀌었다. 처음부터 다시 판정한다/)
    assert.match(r.stdout, /^GATE-HOLD 다시 독립 검증해야 한다. 기준 브랜치 release 가 PR 이 고친 파일을 바꿨다: src\/a\.ts/m)
    assert.equal(merged(blocked, "1"), false)

    const plain = setup(t)
    plain.commands.옮김 = () => plain.change("1", { baseRefName: "release" })
    const p = await plain.run({ "1": pr() }, "1:옮김")
    assert.equal(p.code, 0, both(p))
    assert.equal(merged(plain, "1"), true)
  })
})

describe("기록을 쓰지 못할 때", () => {
  test("머지 전에 기록하지 못하면 머지하지 않고 보류로 적는다", { skip: process.getuid?.() === 0 }, async (t) => {
    const c = setup(t)
    mkdirSync(c.records, { recursive: true })
    chmodSync(c.records, 0o500)
    const r = await c.run({ "1": pr() }, "1")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^GATE-HOLD 독립 검증 기록을 잠그거나 쓰지 못해 머지하지 않았다/m)
    assert.deepEqual([merged(c, "1"), Object.keys(c.holds())], [false, ["1"]])
  })

  test("머지한 뒤 결과를 적지 못하면 경고만 내고 머지로 끝낸다", { skip: process.getuid?.() === 0 }, async (t) => {
    const c = setup(t)
    // 머지 호출이 들어온 순간 폴더를 쓰지 못하게 한다
    const model = MemoryGitHub.prototype as unknown as { enter: (this: unknown, ...args: unknown[]) => unknown }
    const enter = model.enter
    t.mock.method(model, "enter", function (this: unknown, ...args: unknown[]) {
      if (args[0] === "pulls.merge") chmodSync(c.records, 0o500)
      return enter.apply(this, args)
    })
    const r = await c.run({ "1": pr() }, "1")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /경고: 1 머지 결과를 독립 검증 기록에 적지 못했다/)
    assert.deepEqual([merged(c, "1"), c.merges()], [true, ["1 attempt"]])
  })
})

describe("검증 기록이 없는 PR", () => {
  test("지금처럼 머지하고 커밋 판정의 git 과 추가 GitHub 조회를 부르지 않는다", async (t) => {
    const c = setup(t)
    const r = await c.run({ "1": pr() }, "1")
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(c.log(), /merge-base --all|--is-ancestor|ls-tree/)
    // 머지 직전 조회는 isDraft 하나를 읽던 자리에 baseRefName 을 함께 읽는다
    assert.equal(c.log().match(/isDraft,baseRefName/g)?.length, 1)
    assert.deepEqual(c.merges(), ["1 attempt", "1 done"])
  })

  test("앞 PR 의 머지 기록만 있는 브랜치의 다음 PR 도 막지 않는다", async (t) => {
    const c = setup(t)
    const earlier: VerificationEvent[] = [merge(7, "attempt"), merge(7, "done")]
    putRecord(c.root, "feat", earlier)
    const r = await c.run({ "1": pr() }, "1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.merges(), ["7 attempt", "7 done", "1 attempt", "1 done"])
  })

  test("머지되면 앞서 적은 보류를 지운다", async (t) => {
    const c = setup(t)
    putRecord(c.root, "feat", [request(1)])
    await c.run({ "1": pr() }, "1")
    assert.deepEqual(Object.keys(c.holds()), ["1"])
    putRecord(c.root, "feat", PASSED)
    const r = await c.run({ "1": pr() }, "1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(c.holds(), {})
  })
})
