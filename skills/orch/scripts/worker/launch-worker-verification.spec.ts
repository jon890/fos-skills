// 지시서를 띄울 때 독립 검증이 등록되고 담당자가 적히는지 가짜 orca 와 메모리 GitHub 로 본다. Orca 에는 닿지 않는다.
// 출처와 상태마다 붙는 사건은 core/verification.spec.ts 가 본다.

import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { emptyMemoryState, MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { addToRecord, assign, cancel, fail, pass, putRecord, recordEvents, recordFile, request } from "../../tests/fixtures/verification-events.ts"
import { verifySpec, workSpec } from "../../tests/fixtures/verification-specs.ts"
import { both, env, gitCommand, gitRepo, launch, lines, shown, spec, state, useLaunchWorld, withWorldGit, worktree } from "../../tests/helpers/launch-worker-world.ts"
import type { Launch } from "../../tests/helpers/launch-worker-world.ts"
import { verificationState } from "../core/verification.ts"
import { withGitHub } from "../lib/github/port.ts"
import { launchWaits, REPLAY_ID } from "../lib/launch/launch-queue.ts"
import { readLaunch, recordLaunch } from "../lib/launch/launched.ts"

useLaunchWorld()

const BRANCH = "feat/x"
const COMMIT = "a".repeat(40)
let github: MemoryGitHub

const git = (...args: string[]) => {
  const done = gitCommand(args)
  assert.equal(done.code, 0, `${args.join(" ")}: ${done.stderr}`)
}

// 원격에 검증할 브랜치와 PR 의 HEAD 를 둔다
beforeEach(() => {
  gitRepo(worktree)
  const origin = join(worktree, "..", "origin.git")
  git("init", "-q", "--bare", "-b", "main", origin)
  git("-C", worktree, "remote", "add", "origin", origin)
  git("-C", worktree, "commit", "-q", "--allow-empty", "-m", "init")
  for (const ref of ["main", `HEAD:refs/heads/${BRANCH}`, "HEAD:refs/pull/7/head"]) git("-C", worktree, "push", "-q", "origin", ref)
  github = new MemoryGitHub(emptyMemoryState())
  github.state.prs["7"] = { headRefName: BRANCH, state: "OPEN", closedAt: null, isCrossRepository: false }
})

const orch = () => join(worktree, ".orch")
const events = () => recordEvents(orch(), BRANCH)
const status = (pr: number | null) => verificationState(events(), pr)
const rounds = () => new Set(events().flatMap((event) => ("round" in event ? [event.round] : []))).size

const dispatchOf = (pr: number | null) => {
  const { assignee } = status(pr)
  return assignee?.kind === "worker" ? assignee.dispatch : null
}

const run = (args: string[]): Promise<Launch> => withGitHub(github, () => launch(args, false))

// prior 는 다시 띄울 앞 dispatch 다
function start(dispatch: string, text: string, prior: string | null = null): Promise<Launch> {
  writeFileSync(spec, text)
  state({ next_ids: [dispatch], dispatches: { [dispatch]: shown("input_accepted") } })
  const place = prior === null ? ["--worktree", worktree] : ["--repo", worktree, "--task", "task_1", "--retry-of", prior]
  return run([...place, "--run", "run_a", "--dirty-ack", "테스트"])
}

async function started(dispatch: string, text: string, prior: string | null = null): Promise<void> {
  const done = await start(dispatch, text, prior)
  assert.equal(done.code, 0, both(done))
}

// 대기열이 다시 부른 것처럼 돈다. 저장한 인자 앞의 `--spec <지시서>` 는 launch 도우미가 붙인다
async function replay(dispatch: string): Promise<Launch> {
  const [row] = launchWaits(worktree)
  env.ORCH_CAPACITY_FORCE = "open"
  env[REPLAY_ID] = row.id
  state({ next_ids: [dispatch], dispatches: { [dispatch]: shown("input_accepted") } })
  const done = await run(row.args.slice(2))
  delete env[REPLAY_ID]
  return done
}

async function queued(text: string): Promise<void> {
  env.ORCH_CAPACITY_FORCE = "memory"
  const done = await start("ctx_unused", text)
  assert.match(done.stdout, /^LAUNCH-QUEUED /m, both(done))
}

const editWaits = (edit: (row: Record<string, unknown>) => void) => {
  const file = join(orch(), "queue", "launch-wait.json")
  const rows = JSON.parse(readFileSync(file, "utf8"))
  rows.forEach(edit)
  writeFileSync(file, JSON.stringify(rows))
}

describe("구현 지시서의 독립 검증 칸", () => {
  test("칸이 있으면 띄울 때 그 브랜치에 대기로 등록하고 담당자는 적지 않는다", async () => {
    await started("ctx_1", workSpec(BRANCH, "권한을 바꾼다"))
    assert.equal(status(null).status, "waiting")
    assert.deepEqual(
      events().map((event) => event.type === "request" && [event.source, event.key, event.reason]),
      [["spec", spec, "권한을 바꾼다"]],
    )
    assert.equal(withWorldGit(() => readLaunch(worktree, "ctx_1"))?.verification, undefined)
  })

  test("열린 PR 을 마무리하는 지시서는 그 PR 에 등록한다", async () => {
    await started("ctx_1", workSpec(BRANCH, "권한을 바꾼다", "pr: 7"))
    assert.equal(status(7).status, "waiting")
  })

  test("같은 지시서를 다시 띄워도 등록이 늘지 않고, 통과와 취소가 그대로다", async () => {
    const text = workSpec(BRANCH, "권한을 바꾼다", "pr: 7")
    await started("ctx_1", text)
    const { round } = status(7)
    addToRecord(orch(), BRANCH, cancel(7, round!))
    const before = events()
    await started("ctx_2", text, "ctx_1")
    assert.deepEqual(events(), before)
  })

  test("칸이 없는 지시서는 기록을 만들지 않고 GitHub 도 부르지 않는다", async () => {
    await started("ctx_1", workSpec(BRANCH, null))
    assert.equal(existsSync(join(orch(), "state", "verifications")), false)
    assert.deepEqual(github.calls, [])
  })
})

describe("검증 지시서 띄우기", () => {
  test("PR 번호가 있으면 그 PR 에 등록하고 띄운 worker 를 담당자로 적는다", async () => {
    await started("ctx_1", verifySpec("pr: 7"))
    assert.deepEqual([status(7).status, dispatchOf(7)], ["running", "ctx_1"])
    const [asked] = events()
    assert.equal(withWorldGit(() => readLaunch(worktree, "ctx_1"))?.verification, asked.type === "request" && asked.key)
  })

  test("PR 을 열기 전이면 target 의 브랜치에 등록한다", async () => {
    await started("ctx_1", verifySpec(`target: ${BRANCH}`))
    assert.deepEqual([status(null).status, dispatchOf(null)], ["running", "ctx_1"])
  })

  test("진행 중에 다시 띄우면 담당자만 바뀌고, 통과한 뒤에 띄우면 새 검증이다", async () => {
    await started("ctx_1", verifySpec("pr: 7"))
    const { round } = status(7)
    await started("ctx_2", verifySpec("pr: 7"), "ctx_1")
    assert.deepEqual([status(7).round, dispatchOf(7)], [round, "ctx_2"])
    addToRecord(orch(), BRANCH, pass(7, COMMIT, round!))
    await started("ctx_3", verifySpec("pr: 7"), "ctx_2")
    assert.deepEqual([status(7).status, dispatchOf(7), rounds()], ["running", "ctx_3", 2])
  })

  test("머지되거나 닫힌 PR 의 검증 지시서는 등록 없이 띄운다", async () => {
    github.state.prs["7"].state = "MERGED"
    await started("ctx_1", verifySpec("pr: 7"))
    github.state.prs["7"].state = "CLOSED"
    await started("ctx_2", verifySpec("pr: 7"), "ctx_1")
    assert.deepEqual(events(), [])
  })

  test("리뷰 지시서는 PR 번호가 있어도 등록하지 않는다", async () => {
    const review = verifySpec("pr: 7").replace("kind: verify", "kind: review")
    writeFileSync(spec, review)
    await start("ctx_1", review)
    assert.equal(existsSync(join(orch(), "state", "verifications")), false)
  })

  test("--preflight 는 등록하지 않는다", async () => {
    await started("ctx_1", workSpec("feat/other", null))
    writeFileSync(spec, verifySpec("pr: 7"))
    const done = await run(["--repo", worktree, "--task", "task_1", "--retry-of", "ctx_1", "--preflight", "--dirty-ack", "테스트"])
    assert.match(done.stdout, /^PREFLIGHT-OK$/m, both(done))
    assert.deepEqual(events(), [])
  })
})

describe("대기열", () => {
  test("기다리는 동안 대기로 막고, 대기열이 다시 띄워도 검증이 늘지 않는다", async () => {
    await queued(verifySpec("pr: 7"))
    assert.deepEqual([status(7).status, dispatchOf(7)], ["waiting", null])
    // 기다리는 동안 GitHub 가 끊기고 앞 검증이 끝나도 이미 등록한 요청으로 띄운다
    delete github.state.prs["7"]
    const done = await replay("ctx_1")
    assert.match(done.stdout, /^LAUNCHED ctx_1/m, both(done))
    assert.deepEqual([status(7).status, dispatchOf(7), rounds()], ["running", "ctx_1", 1])
  })

  for (const [name, meanwhile, holder, count] of [
    ["실패로 끝났다", [fail(7, "a".repeat(40))], "ctx_1", 2],
    ["통과로 끝났다", [pass(7, "a".repeat(40))], "ctx_1", 2],
    ["고친 뒤 새 검증을 요청했다", [fail(7, "a".repeat(40)), request(7, "r2")], "ctx_1", 2],
    ["새 검증을 다른 worker 가 하고 있다", [fail(7, "a".repeat(40)), request(7, "r2"), assign(7, "r2", "ctx_other")], "ctx_other", 2],
  ] as const) {
    test(`기다리는 동안 앞 검증이 끝난 뒤 뜬 worker 의 담당: ${name}`, async () => {
      putRecord(orch(), BRANCH, [request(7), assign(7)])
      await queued(verifySpec("pr: 7"))
      addToRecord(orch(), BRANCH, ...meanwhile)
      const done = await replay("ctx_1")
      assert.match(done.stdout, /^LAUNCHED ctx_1/m, both(done))
      assert.deepEqual([status(7).status, dispatchOf(7), rounds()], ["running", holder, count])
    })
  }

  test("같은 지시서가 기다리는 동안 한 번 더 띄우면 같은 등록으로 본다", async () => {
    await queued(verifySpec("pr: 7"))
    const before = events()
    await queued(verifySpec("pr: 7"))
    assert.deepEqual(events(), before)
    assert.equal(launchWaits(worktree).length, 1)
  })

  test("등록 번호가 없는 옛 대기 항목도 띄우고, 다시 실행해도 한 번만 등록한다", async () => {
    await queued(verifySpec("pr: 7"))
    putRecord(orch(), BRANCH, [])
    editWaits((row) => delete row.verification)
    env.ORCH_CAPACITY_FORCE = "memory"
    const [{ id }] = launchWaits(worktree)
    env[REPLAY_ID] = id
    await run(launchWaits(worktree)[0].args.slice(2))
    const before = events()
    assert.equal(before.length, 1)
    const done = await replay("ctx_1")
    assert.match(done.stdout, /^LAUNCHED ctx_1/m, both(done))
    assert.deepEqual([rounds(), dispatchOf(7)], [1, "ctx_1"])
  })

  test("결과가 난 옛 항목은 같은 요청으로 보지 않는다", async () => {
    await queued(verifySpec("pr: 7"))
    addToRecord(orch(), BRANCH, cancel(7, status(7).round!))
    editWaits((row) => (row.outcome = { kind: "failed", text: "실패" }))
    env.ORCH_CAPACITY_FORCE = "open"
    await started("ctx_1", verifySpec("pr: 7"))
    assert.deepEqual([rounds(), status(7).status], [2, "running"])
  })
})

describe("등록 실패", () => {
  test("검증 worker 가 시작에 실패하면 담당자로 적지 않고 대기로 남긴다", async () => {
    writeFileSync(spec, verifySpec("pr: 7"))
    state({ start_fail_receipt: { error: { code: "start_failed" }, dispatchId: "ctx_1", taskId: "task_1", failedStage: "agent_readiness" } })
    const done = await run(["--worktree", worktree, "--run", "run_a", "--dirty-ack", "테스트"])
    assert.equal(done.code, 1, both(done))
    assert.deepEqual([status(7).status, dispatchOf(7)], ["waiting", null])
  })

  test("PR 을 읽지 못하거나 기록이 깨졌으면 띄우지 않고 이유와 할 일을 낸다", async () => {
    delete github.state.prs["7"]
    const unread = await start("ctx_1", verifySpec("pr: 7"))
    assert.equal(unread.code, 1, both(unread))
    assert.match(unread.stderr, /거부: 독립 검증을 등록하지 못해 띄우지 않는다.*PR 7/)
    putRecord(orch(), BRANCH, [])
    writeFileSync(recordFile(orch(), BRANCH), "{")
    const broken = await start("ctx_1", workSpec(BRANCH, "권한을 바꾼다"))
    assert.equal(broken.code, 1, both(broken))
    assert.match(broken.stderr, /깨졌다[\s\S]*다음:/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("구현에 쓴 워크트리에는 검증 worker 를 띄우지 않는다", async () => {
    const used = join(worktree, "..", "impl")
    git("-C", worktree, "worktree", "add", "-q", "-b", BRANCH, used)
    withWorldGit(() => recordLaunch(worktree, { dispatch: "ctx_impl", terminal: "term_impl", worktree: used, run: "run_a", branch: BRANCH }))
    writeFileSync(spec, verifySpec("pr: 7"))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const done = await run(["--worktree", used, "--run", "run_a", "--dirty-ack", "테스트"])
    assert.equal(done.code, 1, both(done))
    assert.match(done.stderr, /구현에 쓰여 검증을 맡기지 못한다/)
    assert.deepEqual(events(), [])
  })
})
