// cleanup-sweep.ts 가 코디네이터가 띄운 worker 터미널을 알아보는 것과, PR 없이 끝난 워크트리를 치우는 것을 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { chmodSync, existsSync, mkdirSync, rmSync, utimesSync, readFileSync, writeFileSync, symlinkSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { describe, test } from "node:test"
import { fakeBin } from "../../../../modules/testkit/fake-bin.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { editCloudRecords, endCloud } from "../lib/cloud/records.ts"
import { realPath } from "../lib/fs.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { queuedSpecPaths } from "./steps/specs.ts"
import { ownMark } from "../lib/spec/common-document.ts"
import {
  type Fixture,
  type Row,
  branches,
  callIn,
  calls,
  exists,
  fx,
  git,
  gone,
  has,
  hook,
  inWorld,
  lacks,
  runSweep,
  runSweepFull,
  save,
  squashMerge,
  worktree,
} from "../../tests/fixtures/cleanup-sweep.ts"

type Own = { record?: boolean | Row; status?: string; state?: string; otherTerminal?: boolean; detail?: string }

// 끝난 worker 가 user_owned 로 남은 터미널을 쥔 워크트리. 기록은 launch-worker.ts 가 남기는 파일과 같은 꼴이다
function ownTerminal(path: string, opts: Own = {}): void {
  const dispatch = "ctx_o"
  if (opts.record !== false) {
    const dir = join(fx.repo, ".orch/state/launched-workers")
    mkdirSync(dir, { recursive: true })
    const record = { dispatch, terminal: "term_o", worktree: path, run: "run_x", ...(typeof opts.record === "object" ? opts.record : {}) }
    writeFileSync(join(dir, `${dispatch}.json`), JSON.stringify(record))
  }
  const worker: Row = {
    runId: "run_x",
    dispatchId: dispatch,
    dispatchStatus: opts.status ?? "completed",
    workerState: opts.state ?? "succeeded",
    agentTerminalHandle: "term_o",
    resource: { worktreeId: `x::${path}`, terminalHandle: "term_o", ownershipState: "user_owned", retainedReason: "user_takeover" },
    // failed 는 이유가 알려진 오류(worker 보고)로 둔다. 이유를 모르는 failed 는 끊김처럼 남긴다(lib/worker/worker-state.ts 의 「failed 의 이유」)
    ...(opts.status === "failed" ? { projection: { stage: { detail: opts.detail ?? "settled" } } } : {}),
  }
  fx.terminals = [{ handle: "term_o", worktreePath: path }]
  fx.allWorkers = [worker]
  fx.workers = [worker]
}

describe("launch-worker 가 기록한 user_owned 터미널", () => {
  for (const command of ["finish", "sweep"])
    test(`Run 옵션 없는 legacy ${command} 는 자기 worker 만 치우고 전역 단계는 생략한다`, async () => {
      const owned = worktree("feat-legacy-owned")
      const head = squashMerge("feat-legacy-owned", owned)
      const foreign = worktree("feat-legacy-foreign")
      squashMerge("feat-legacy-foreign", foreign)
      ownTerminal(owned, { record: { branch: "feat-legacy-owned" } })
      fx.terminals.push({ handle: "tm", agentIdentity: "codex" })
      fx.runs = { main: [], run_x: fx.workers }
      const entries = join(fx.repo, ".orch", "state", "loop-runs")
      mkdirSync(entries, { recursive: true })
      writeFileSync(join(entries, "main.json"), JSON.stringify({ run: "main", registered_at: "2026-11-17T00:00:00Z", coordinator_terminal: "tm" }))
      // 띄운 Run 을 묻는 두 조회만 여기서 답하고 나머지는 공용 가짜 orca 가 답한다
      const ok = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body), stderr: "", timedOut: false })
      fx.answers.set(fx.env.ORCA!, (a) => {
        if (a[1] === "run-current") return ok({ ok: true, result: { run: { id: "run_x" } } })
        if (a[1] === "run-list") return ok({ ok: true, result: { runs: [{ id: "main", coordinator_handle: "tm" }, { id: "run_x" }] } })
        return null
      })
      // 마무리는 PR 1 의 머지 정보를 읽는다. GitHub 는 정리 메모리 모델이 답한다
      fx.prViews["1"] = {
        number: 1,
        state: "MERGED",
        mergeCommit: { oid: head },
        headRefName: "feat-legacy-owned",
        headRefOid: head,
        baseRefName: "main",
        title: "legacy worker",
        body: "",
        author: { login: "me" },
        url: "https://example.test/pr/1",
      } as Fixture["prViews"][string]
      const marker = join(fx.tmp, "after-cleanup-called")
      mkdirSync(join(fx.repo, ".orch", "hooks"), { recursive: true })
      const handler = join(fx.repo, ".orch", "hooks", "after-cleanup.ts")
      writeFileSync(handler, "// 정리 테스트의 핸들러. 실행은 fx.hooks 가 맡는다\n")
      fx.hooks.set(handler, () => {
        writeFileSync(marker, "called")
        return { code: 0 }
      })
      save()
      const finish = fileURLToPath(new URL("../queue/finish-pr.ts", import.meta.url))
      const sweep = fileURLToPath(new URL("./cleanup-sweep.ts", import.meta.url))
      const done =
        command === "finish"
          ? await callIn(finish, ["1", "--repo", fx.repo, "--poll-interval", "0.01", "--merge-timeout", "0.005", "--deploy-timeout", "0.005"])
          : await callIn(sweep, ["--repo", fx.repo, "--apply", "--wait", "0", "--poll-interval", "0.01"])
      assert.equal(done.status, 0, done.stdout + done.stderr)
      const out = done.stdout
      if (command === "finish") assert.match(out, /FINISH-DONE/)
      gone(owned, out)
      exists(foreign, out)
      assert.ok(branches().has("feat-legacy-foreign"))
      assert.equal(existsSync(marker), false)
      assert.ok(!fx.gitCalls.some((line) => / (?:fetch|worktree prune)\b/.test(line)), fx.gitCalls.join("\n"))
    })

  test("끝난 dispatch 면 닫고 PR 상태로 정리한다", async () => {
    const path = worktree("feat-l1")
    squashMerge("feat-l1", path)
    ownTerminal(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    assert.ok(!branches().has("feat-l1"))
    has(calls(), "orca terminal close --terminal term_o")
    has(calls(), "orca orchestration worker-release --dispatch ctx_o")
    assert.ok(existsSync(join(fx.repo, ".orch/state/launched-workers/ctx_o.json")))
  })

  test("send reopened 가 기록한 새 터미널도 코디네이터가 띄운 것으로 본다", async () => {
    const path = worktree("feat-reopened")
    squashMerge("feat-reopened", path)
    ownTerminal(path, { record: false })
    const spec = join(fx.tmp, "follow.md")
    writeFileSync(spec, "# 후속 작업\n허락: 로컬 검증.\nworker 선택: `codex` `gpt-6.1-sol` effort `medium`. 행: impl-explore. 이유: 구현.\n")
    writeFileSync(join(fx.tmp, "spec-common.md"), `${ownMark()}\n`)
    const fake = join(fx.tmp, "follow-orca.js")
    writeFileSync(
      fake,
      `#!${process.execPath}
const args = process.argv.slice(2)
const result = args[1] === 'send'
  ? { delivery: 'reopened', dispatchId: 'ctx_o', taskId: 'task_new' }
  : args[args.indexOf('--dispatch') + 1] === 'ctx_old'
    ? { dispatch: { status: 'completed', runId: 'run_x' }, worker: { worktreeId: ${JSON.stringify(path)}, agentTerminalHandle: 'term_old' } }
    : { worker: { agentTerminalHandle: 'term_o' } }
console.log(JSON.stringify({ ok: true, result }))
`,
    )
    chmodSync(fake, 0o755)
    const script = fileURLToPath(new URL("../worker/send-to-worker.ts", import.meta.url))
    const sent = await callIn(script, ["--dispatch", "ctx_old", "--spec", spec], { env: { ...fx.env, ORCA: fake, ORCH_DIR: join(fx.repo, ".orch") } })
    assert.equal(sent.status, 0, sent.stdout + sent.stderr)
    assert.match(sent.stdout, /FOLLOW-UP ctx_old ctx_o task_new/)
    const out = await runSweep(["--run", "run_x"])
    has(out, "터미널을 닫을 것 term_o")
    lacks(out, "남김: 사용자 보유 터미널")
  })

  test("failed 와 canceled 도 끝난 것으로 본다", async () => {
    for (const status of ["failed", "canceled"]) {
      const path = worktree(`feat-l-${status}`)
      squashMerge(`feat-l-${status}`, path)
      ownTerminal(path, { status, state: "fenced" })
      const out = await runSweep(["--run", "run_x", "--apply"])
      gone(path, out)
    }
  })

  test("기록에 없는 터미널은 사람의 것으로 보고 남긴다", async () => {
    const path = worktree("feat-l2")
    squashMerge("feat-l2", path)
    ownTerminal(path, { record: false })
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "남김: 사용자 보유 터미널")
    lacks(calls(), "terminal close")
  })

  test("끝나지 않은 dispatch 는 남긴다", async () => {
    const path = worktree("feat-l3")
    squashMerge("feat-l3", path)
    ownTerminal(path, { status: "dispatched", state: "ready" })
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
  })

  test("기록한 워크트리나 터미널이 다르면 남긴다", async () => {
    for (const [label, record] of Object.entries({ worktree: { worktree: "/elsewhere" }, terminal: { terminal: "term_other" } })) {
      const path = worktree(`feat-l4-${label}`)
      squashMerge(`feat-l4-${label}`, path)
      ownTerminal(path, { record })
      const out = await runSweep(["--run", "run_x", "--apply"])
      exists(path, out)
      has(out, "남김: 사용자 보유 터미널")
    }
  })

  test("--run 이 없으면 어느 dispatch 의 것인지 몰라 남긴다", async () => {
    const path = worktree("feat-l5")
    squashMerge("feat-l5", path)
    ownTerminal(path)
    const out = await runSweep(["--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
  })

  test("PR 이 MERGED 가 아니면 터미널을 닫지 않는다", async () => {
    const path = worktree("feat-l6")
    fx.prs["feat-l6"] = ["OPEN", git("-C", path, "rev-parse", "HEAD")]
    ownTerminal(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
  })

  test("dry-run 은 닫을 것만 낸다", async () => {
    const path = worktree("feat-l7")
    squashMerge("feat-l7", path)
    ownTerminal(path)
    const out = await runSweep(["--run", "run_x"])
    exists(path, out)
    has(out, "터미널을 닫을 것 term_o")
    lacks(calls(), "terminal close")
  })
})

// orch worker resume 은 직접 연 터미널을 worker-start --terminal 로 잇는다. Orca 는 그 터미널을 external / external_terminal 로 적는다
// (2026-11-20 AiSdtSkill grm-weekly-default 의 worker-show 실측). resume 은 새 dispatch 와 그 터미널을 launched-workers 에 기록한다
function resumedTerminal(path: string, record: Row | false = {}): void {
  ownTerminal(path, { record })
  const worker = fx.workers[0]
  worker.terminalState = "retained"
  worker.resource = { worktreeId: `x::${path}`, terminalHandle: "term_o", ownershipState: "external", retainedReason: "external_terminal" }
}

describe("resume 으로 이은 끝난 worker 의 터미널", () => {
  test("resume 기록이 있으면 닫고 워크트리를 치운다", async () => {
    const path = worktree("feat-resumed")
    squashMerge("feat-resumed", path)
    resumedTerminal(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    lacks(out, "터미널 소유 상태 조회 실패")
    has(calls(), "orca terminal close --terminal term_o")
  })

  test("스냅샷 뒤에 사용자가 그 터미널을 넘겨받았으면 새로 읽은 소유 상태로 남긴다", async () => {
    const path = worktree("feat-resumed-taken")
    squashMerge("feat-resumed-taken", path)
    resumedTerminal(path)
    // 이 fixture 에서 Run 목록 조회는 workers, 삭제 직전 새 조회는 all_workers 를 읽는다
    const [worker] = fx.workers
    fx.allWorkers = [{ ...worker, resource: { ...(worker.resource as Row), ownershipState: "user_owned", retainedReason: "user_takeover" } }]
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "남김: 사용자 보유 터미널")
    lacks(calls(), "terminal close")
  })

  test("기록이 없거나 기록한 터미널이 다르면 남긴다", async () => {
    for (const [label, record] of Object.entries({ none: false as const, other: { terminal: "term_other" }, unknown: { terminal: null } })) {
      const path = worktree(`feat-resumed-${label}`)
      squashMerge(`feat-resumed-${label}`, path)
      resumedTerminal(path, record)
      const out = await runSweep(["--run", "run_x", "--apply"])
      exists(path, out)
      has(out, "터미널 소유 상태 조회 실패")
      lacks(calls(), "terminal close")
    }
  })
})

describe("PR 없이 끝난 워크트리", () => {
  test("앞선 커밋과 변경이 없으면 워크트리, 로컬과 원격 브랜치를 치운다", async () => {
    const path = worktree("meas-1", { commits: 0 })
    ownTerminal(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    assert.ok(!branches().has("meas-1"))
    has(calls(), "orca terminal close --terminal term_o")
  })

  test("터미널이 없어도 치운다", async () => {
    const path = worktree("meas-2", { commits: 0, push: false })
    ownTerminal(path)
    fx.terminals = []
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
  })

  test("base 보다 앞선 커밋이 있으면 남기고 이유를 낸다", async () => {
    for (const push of [false, true]) {
      const path = worktree(`meas-3-${push}`, { push })
      ownTerminal(path)
      const out = await runSweep(["--run", "run_x", "--apply"])
      exists(path, out)
      has(out, "치우지 않는 이유: 끝난 dispatch ctx_o, PR 없음, base 보다 앞선 커밋 1 개")
      lacks(calls(), "terminal close")
    }
  })

  test("PR 을 읽지 못한 워크트리는 PR 없이 끝난 것으로 보지 않고 남긴다", async () => {
    const path = worktree("feat-pr-unread", { commits: 0 })
    ownTerminal(path)
    fx.ghRaw["feat-pr-unread"] = "null"
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
  })

  test("base 보다 앞선 커밋을 세지 못하면 남긴다", async () => {
    const path = worktree("feat-uncounted", { commits: 0 })
    ownTerminal(path)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) =>
      args.includes("rev-list") && args.includes("--count") && args.includes("origin/main..refs/heads/feat-uncounted")
        ? { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false }
        : run(args, call)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "치우지 않는 이유:")
  })

  test("커밋 안 된 변경이 있으면 남긴다", async () => {
    const path = worktree("meas-4", { commits: 0, push: false })
    writeFileSync(join(path, "wip.txt"), "x")
    ownTerminal(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "치우지 않는 이유: 커밋 안 된 변경. 다음: `git -C <워크트리> status` 로 보고 커밋해 push 하거나 버린 뒤 다시 실행한다")
  })

  test("커밋 안 된 변경을 읽지 못하면 변경이 있다고 하지 않고 오류 첫 줄과 함께 남긴다", async () => {
    const path = worktree("meas-unread", { commits: 0, push: false })
    ownTerminal(path)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) =>
      args[0] === "-C" && args[1] === path && args.includes("status") ? { code: 128, stdout: "", stderr: "fatal: index file corrupt\nwarning: 둘째 줄\n", timedOut: false } : run(args, call)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "치우지 않는 이유: 커밋 안 된 변경을 읽지 못했다 (fatal: index file corrupt). 다음: git 이 낸 오류를 고친 뒤 다시 실행한다. 변경이 있는 것으로 보고 커밋하거나 버리지 않는다")
    // 긴 이유가 짧은 이유를 글자로 포함하므로, 짧은 이유는 그 줄이 거기서 끝나는지로 가른다
    lacks(out, "치우지 않는 이유: 커밋 안 된 변경\n")
    lacks(out, "커밋해 push 하거나 버린")
    lacks(out, "둘째 줄")
  })

  test("끝나지 않은 dispatch 는 PR 을 보기 전에 남긴다", async () => {
    const path = worktree("meas-5", { commits: 0, push: false })
    ownTerminal(path, { status: "dispatched", state: "ready" })
    fx.terminals = []
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    // 그 터미널이 user_takeover 로 남았고 화면이 작업 중이 아니라 사용자 보유로 본다
    has(out, `남김: 사용자 보유 터미널 (${path}). 근거: 사용자가 넘겨받은 터미널(ctx_o user_takeover`)
    lacks(calls(), '"head":"meas-5"')
    lacks(calls(), 'headRefName: "meas-5"')
  })

  test("failed dispatch 도 끝난 것으로 보고 치운다", async () => {
    const path = worktree("meas-6", { commits: 0, push: false })
    ownTerminal(path, { status: "failed", state: "fenced" })
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
    has(calls(), "orca terminal close --terminal term_o")
  })

  test("재개를 기다리는 깨끗한 워크트리는 시작 결과가 나올 때까지 남긴다", async () => {
    const path = worktree("resume-wait", { commits: 0, push: false })
    ownTerminal(path, { status: "failed", state: "failed", detail: "agent_readiness" })
    const queue = join(fx.repo, ".orch", "queue")
    mkdirSync(queue, { recursive: true })
    const file = join(queue, "launch-wait.json")
    const row = {
      id: "resume-wait",
      command: "resume",
      spec: null,
      args: [],
      cwd: fx.repo,
      worktree: path,
      registeredAt: Date.now(),
      notifiedAt: null,
    }
    writeFileSync(file, JSON.stringify([row]))
    const pending = await runSweep(["--run", "run_x", "--apply"])
    exists(path, pending)
    has(pending, "worker 띄우기 대기 중 (resume-wait)")
    writeFileSync(file, JSON.stringify([{ ...row, outcome: { kind: "LAUNCH-WAIT-FAILED", text: "시작 실패" } }]))
    gone(path, await runSweep(["--run", "run_x", "--apply"]))
  })

  test("worker 띄우기를 기다리는 워크트리는 터미널을 닫지 않고, 정리하는 사이에 기다리기 시작했거나 detached 여도 남긴다", async () => {
    const path = worktree("queued")
    squashMerge("queued", path)
    ownTerminal(path)
    const detached = join(fx.wts, "queued-detached")
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", detached, "origin/main")
    fx.workers.push({ dispatchId: "ctx_d", dispatchStatus: "completed", workerState: "succeeded", resource: { worktreeId: `x::${detached}` } })
    const queue = join(fx.repo, ".orch", "queue")
    mkdirSync(queue, { recursive: true })
    const wait = (...paths: string[]) =>
      writeFileSync(
        join(queue, "launch-wait.json"),
        JSON.stringify(paths.map((worktree, i) => ({ id: `wait-${i}`, command: "resume", spec: null, args: [], cwd: fx.repo, worktree, registeredAt: Date.now() }))),
      )
    wait(path, detached)
    const queued = await runSweep(["--run", "run_x", "--apply"])
    has(queued, `남김 ${path}: worker 띄우기 대기 중 (wait-0)`)
    has(queued, `남김 ${detached}: worker 띄우기 대기 중 (wait-1)`)
    exists(detached, queued)
    lacks(calls(), "terminal close")
    wait(detached)
    // 터미널을 닫고 프로세스가 빠지기를 기다리는 사이에 새 worker 가 그 워크트리를 기다린다
    fx.answers.set(join(fx.bin, "orca"), (args) => {
      if (args[0] === "terminal" && args[1] === "close") wait(path, detached)
      return null
    })
    const late = await runSweep(["--run", "run_x", "--apply"])
    has(late, `남김 ${path}: worker 띄우기 대기 중 (wait-0)`)
    exists(path, late)
  })

  test("띄우기 대기 목록이 깨져 기다리는 worker 가 있는지 모르면 머지된 워크트리도 터미널을 닫지 않고 남긴다", async () => {
    const path = worktree("queue-broken")
    squashMerge("queue-broken", path)
    ownTerminal(path)
    mkdirSync(join(fx.repo, ".orch", "queue"), { recursive: true })
    writeFileSync(join(fx.repo, ".orch", "queue", "launch-wait.json"), "[")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 띄우기 대기 목록 조회 실패`)
    lacks(calls(), "terminal close")
  })

  test("클라우드에서 끝나지 않은 작업의 지시서는 정리가 지킬 목록에 넣고, 끝나면 뺀다", () => {
    const row = cloudRow("cloudy", fx.repo, { state: "overdue" })
    writeFileSync(row.spec, "# 작업\n")
    inWorld(() => {
      editCloudRecords(fx.repo, (rows) => void rows.push(row))
      assert.deepEqual(queuedSpecPaths(fx.repo), [realPath(row.spec)])
      editCloudRecords(fx.repo, (rows) => endCloud(rows[0], "메인이 끝냈다", 1))
      assert.deepEqual(queuedSpecPaths(fx.repo), [])
    })
  })

  // 성공으로 끝나지 않은 dispatch(띄우기 실패, worker-stop 으로 멈춤, 실패 보고, 버림)는 같은 지시서로 다시 띄운다.
  // 성공으로 끝난(completed) dispatch 의 지시서만 휴지통으로 옮긴다
  const ends = [
    ["agent_readiness", "failed", "failed", "띄우기에 실패했다(agent_readiness)"],
    ["dispatch_input", "failed", "failed", "띄우기에 실패했다(dispatch_input)"],
    ["process_stopped", "failed", "stopped", "멈췄다(process_stopped)"],
    ["settled", "failed", "fenced", "성공으로 끝나지 않았다(settled)"],
    [undefined, "canceled", "abandoned", "성공으로 끝나지 않았다(canceled/abandoned)"],
    [undefined, "completed", "succeeded", null],
  ] as const
  for (const [detail, status, state, kept] of ends) {
    test(`커밋 없이 끝난 워크트리는 치우고 성공하지 않은 dispatch 면 지시서를 남긴다: ${status} ${detail ?? state}`, async () => {
      const name = `meas-end-${status}-${(detail ?? state).replace("_", "-")}`
      const path = worktree(name, { commits: 0, push: false })
      const specs = join(fx.repo, ".orch/specs")
      mkdirSync(specs, { recursive: true })
      const spec = join(specs, `spec-${name}.md`)
      writeFileSync(spec, `브랜치: \`${name}\`\n`)
      ownTerminal(path, { status, state, ...(detail ? { detail } : {}), record: { spec } })
      const trash = join(fx.tmp, `trash-${name}`)
      const out = await runSweep(["--run", "run_x", "--specs-dir", ".orch/specs", "--trash", trash, "--apply"])
      gone(path, out)
      assert.equal(existsSync(spec), kept !== null, out)
      if (kept) has(out, `지시서 남김: dispatch ctx_o 가 ${kept}`)
      else {
        lacks(out, "지시서 남김")
        // 지시서는 바로 지우지 않고 휴지통으로 옮긴다
        assert.ok(existsSync(join(trash, ".orch", "specs", `spec-${name}.md`)), out)
      }
    })
  }

  test("dispatch 를 모르면(--run 이 없으면) 남긴다", async () => {
    const path = worktree("meas-7", { commits: 0, push: false })
    ownTerminal(path)
    fx.terminals = []
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "치우지 않는 이유: 그 경로의 dispatch 를 모른다")
  })

  test("원격 브랜치에 앞선 커밋이 있으면 원격과 워크트리를 남긴다", async () => {
    const path = worktree("meas-8")
    git("-C", path, "reset", "-q", "--hard", "origin/main")
    ownTerminal(path)
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "치우지 않는 이유: 원격 브랜치 meas-8 에 base 보다 앞선 커밋 1 개")
    assert.ok(git("-C", fx.repo, "ls-remote", "--heads", "origin", "meas-8").includes("meas-8"))
  })

  test("원격 브랜치의 앞선 커밋을 세지 못하면 없다고 보지 않고 남긴다", async () => {
    const path = worktree("meas-15", { commits: 0 })
    ownTerminal(path)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("origin/main..refs/remotes/origin/meas-15") ? { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false } : run(args, call))
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, "치우지 않는 이유: 원격 브랜치 meas-15 의 앞선 커밋을 세지 못했다")
    lacks(calls(), "terminal close")
  })

  test("기록 없는 터미널이 있으면 닫지 않고 남긴다", async () => {
    const path = worktree("meas-9", { commits: 0, push: false })
    ownTerminal(path, { record: false })
    fx.allWorkers = []
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    lacks(calls(), "terminal close")
  })

  // orch worker relaunch 가 옛 dispatch 를 abandon 하고 새 dispatch 를 띄우기 전의 틈이다(lib/launch/relaunch-hold.ts)
  function relaunchHold(path: string, at: Date, body?: string): void {
    const dir = join(fx.repo, ".orch/state/relaunch-hold")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "ctx_o.json"), body ?? JSON.stringify({ dispatch: "ctx_o", worktree: path, spec: null, at: at.toISOString() }))
  }

  test("다시 띄우는 중인 워크트리는 끝난 dispatch 뿐이어도 터미널과 함께 남긴다", async () => {
    const path = worktree("meas-11", { commits: 0, push: false })
    ownTerminal(path, { status: "abandoned", state: "fenced" })
    relaunchHold(path, new Date())
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 다시 띄우는 중(옛 dispatch ctx_o`)
    lacks(calls(), "terminal close")
    lacks(calls(), "worker-release")
  })

  test("다른 경로의 보존 표시와 깨진 표시 파일은 이 워크트리를 지키지 않는다", async () => {
    const path = worktree("meas-13", { commits: 0, push: false })
    ownTerminal(path, { status: "abandoned", state: "fenced" })
    relaunchHold(`${path}-other`, new Date())
    gone(path, await runSweep(["--run", "run_x", "--apply"]))
    const broken = worktree("meas-14", { commits: 0, push: false })
    ownTerminal(broken, { status: "abandoned", state: "fenced" })
    relaunchHold(broken, new Date(), '{"dispatch": "ctx_o", "worktree":')
    gone(broken, await runSweep(["--run", "run_x", "--apply"]))
  })

  test("24시간이 지난 보존 표시는 듣지 않는다", async () => {
    const path = worktree("meas-12", { commits: 0, push: false })
    ownTerminal(path, { status: "abandoned", state: "fenced" })
    relaunchHold(path, new Date(Date.now() - 25 * 60 * 60 * 1000))
    const out = await runSweep(["--run", "run_x", "--apply"])
    gone(path, out)
  })

  test("dry-run 은 치울 것만 낸다", async () => {
    const path = worktree("meas-10", { commits: 0, push: false })
    ownTerminal(path)
    const out = await runSweep(["--run", "run_x"])
    exists(path, out)
    has(out, "worktree 와 로컬 브랜치를 지울 것 meas-10")
    lacks(calls(), "terminal close")
  })
})

describe("워크트리를 지운 자리에 남은 폴더를 쓰는 worker", () => {
  // 빌드 산출물만 남아 다른 조건이 막지 않으면 휴지통으로 옮기는 폴더
  function residue(name: string): string {
    const path = join(fx.repo, "worktrees", "repo", name)
    mkdirSync(join(path, "build"), { recursive: true })
    writeFileSync(join(path, "build", "x"), "x")
    return path
  }

  test("모든 Run 의 dispatch 를 읽지 못하면 쓰는 worker 가 없다고 보지 않고 남긴다", async () => {
    const path = residue("unread-workers")
    fx.answers.set(join(fx.bin, "orca"), (args) => (args[1] === "worker-list" ? { code: 1, stdout: "", stderr: "orca: 응답 없음\n", timedOut: false } : null))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 워크트리 자리에 남은 폴더다. 모든 Run 의 dispatch 조회 실패`)
  })

  test("같은 자리에 띄운 worker 가 여럿이면 하나의 지시서만 살아 있어도 남긴다", async () => {
    const path = residue("relaunched")
    const specs = ["old", "new"].map((name) => join(fx.repo, ".orch", "specs", `spec-${name}.md`))
    mkdirSync(join(fx.repo, ".orch", "specs"), { recursive: true })
    for (const [i, spec] of specs.entries()) {
      writeFileSync(spec, "# 작업\n")
      inWorld(() => recordLaunch(fx.repo, { dispatch: `ctx_${i}`, terminal: null, worktree: path, run: null, spec }))
    }
    fx.tasks = [{ id: "task_new", status: "running", spec: `지시서 ${specs[1]} 를 읽는다` }]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 워크트리 자리에 남은 폴더다. 그 경로의 지시서를 살아 있는 dispatch 가 쓴다`)
  })
})

describe("끝난 Run 이 띄운 워크트리", () => {
  // 지금 Run 에는 worker 행이 없고 띄우기 기록만 남은 워크트리
  function launchedByOld(name: string, commits = 1): string {
    const path = worktree(name, { commits, push: commits > 0 })
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_old", branch: name, worktree: path, run: "old", terminal: null }))
    fx.runs = { current: [] }
    return path
  }

  for (const [what, shared, code] of [
    ["설정에 함께 쓴다고 적은 프로젝트의", ["shared-db"], 0],
    ["설정이 틀려 함께 쓰는 프로젝트인지 모르는", "shared-db", 2],
  ] as const) {
    test(`${what} 컨테이너가 워크트리를 마운트하고 있으면 그 worker 가 만들었어도 남긴다`, async () => {
      const path = launchedByOld("shared-container")
      squashMerge("shared-container", path)
      const labels = { "orch.dispatch": "ctx_old", "orch.created": "ctx_old", "com.docker.compose.project": "shared-db" }
      const inspect = [{ Id: "db", Name: "/shared-db", State: { Running: true }, Config: { Labels: labels }, Mounts: [{ Type: "bind", Source: path }] }]
      const docker = fakeBin(fx.tmp, "shared-docker", [
        { args: ["ps"], stdout: "db\n" },
        { args: ["container", "inspect", "db"], stdout: JSON.stringify(inspect) },
      ])
      fx.env.DOCKER = docker.path
      writeFileSync(join(fx.repo, ".orch", "config.json"), JSON.stringify({ docker: { shared_projects: shared } }))
      const out = await runSweep(["--run", "current", "--apply"], { code })
      exists(path, out)
      has(out, `남김 ${path}: Docker 컨테이너 shared-db 가 경로를 쓴다`)
      assert.ok(!docker.calls().some((call) => call.argv[0] === "rm"))
    })
  }

  test("다른 표기의 경로로 열린 터미널도 살아 있는 터미널로 보고 남긴다", async () => {
    const path = launchedByOld("aliased-terminal")
    squashMerge("aliased-terminal", path)
    symlinkSync(fx.wts, join(fx.tmp, "alias"))
    fx.terminals = [{ handle: "term_user", worktreePath: join(fx.tmp, "alias", "aliased-terminal") }]
    const out = await runSweep(["--run", "current", "--apply"])
    exists(path, out)
    has(out, `건너뜀 ${path}: 살아 있는 터미널이 있다`)
  })

  test("지우기 직전에 터미널 목록을 읽지 못하면 터미널이 없다고 보지 않고 남긴다", async () => {
    const path = launchedByOld("unread-terminals")
    squashMerge("unread-terminals", path)
    // 저장소 핸들러는 지우기 직전에 불린다. 그 뒤로 dispatch 를 조회하며 읽는 첫 목록에는 답하고 다음부터 답하지 못한다
    hook("before-cleanup", 0)
    let asked = 0
    fx.answers.set(join(fx.bin, "orca"), (args) =>
      args[0] === "terminal" && args[1] === "list" && existsSync(fx.hookLog) && ++asked > 1 ? { code: 1, stdout: "", stderr: "orca: 응답 없음\n", timedOut: false } : null,
    )
    const out = await runSweep(["--run", "current", "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 터미널 목록 조회 실패`)
  })

  test("커밋이 기준 브랜치에 있어도 PR 이 머지된 것이 아니면 프로세스가 끝나 닫힌 worker 의 워크트리를 남긴다", async () => {
    const path = launchedByOld("lost-worker", 0)
    fx.runs = { current: [], old: [{ dispatchId: "ctx_old", dispatchStatus: "failed", workerState: "abandoned", projection: { stage: { detail: "process_exited" } } }] }
    const out = await runSweep(["--run", "current", "--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 끊긴 worker ctx_old`)
  })
})

describe("머지 큐 로그 폴더", () => {
  test("하루 지난 마무리 로그는 옮기고 하루 안 된 로그와 모르는 파일은 남긴다", async () => {
    const queue = join(fx.repo, ".orch/queue")
    mkdirSync(queue, { recursive: true })
    writeFileSync(join(queue, "finish-41.out"), "FINISH-DONE\n")
    const old = new Date(Date.now() - 25 * 3_600_000)
    utimesSync(join(queue, "finish-41.out"), old, old)
    fx.prViews["41"] = { state: "MERGED" }
    const freshLog = join(queue, "finish-42.out")
    writeFileSync(freshLog, "FINISH-DONE\n")
    const recent = new Date(Date.now() - 23 * 3_600_000)
    utimesSync(freshLog, recent, recent)
    fx.prViews["42"] = { state: "MERGED" }
    writeFileSync(join(queue, "memo.txt"), "x")
    const trash = join(fx.tmp, "trash-q")
    const out = await runSweep(["--trash", trash, "--apply"])
    has(out, "머지 큐 로그 옮김")
    assert.ok(!existsSync(join(queue, "finish-41.out")))
    assert.ok(existsSync(join(trash, "queue", "finish-41.out")))
    exists(freshLog, out)
    assert.ok(existsSync(join(queue, "memo.txt")))
  })
})

describe("상태 파일 보존 기한", () => {
  function file(rel: string, text: string, days = 4): string {
    const target = join(fx.repo, ".orch", rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
    const stamp = new Date(Date.now() - days * 86_400_000)
    utimesSync(target, stamp, stamp)
    return target
  }

  function dataFile(name: string, days = 4): string {
    const target = file(`data/${name}/body.md`, name, days)
    const stamp = new Date(Date.now() - days * 86_400_000)
    utimesSync(dirname(target), stamp, stamp)
    return target
  }

  function dataConfig(items: Row[] = [], cleanup: Row = {}): void {
    writeFileSync(join(fx.repo, "board.json"), JSON.stringify({ items }))
    file("config.json", JSON.stringify({ finish: { board: "board.json" }, cleanup }))
  }

  test("미리 본 파일만 휴지통으로 옮기고 보관 대상은 남긴다", async () => {
    const trash = join(fx.tmp, "retention trash")
    const launch = (dispatch: string, branch: string, days?: number, cwd = fx.wts) => file(`state/launched-workers/${dispatch}.json`, JSON.stringify({ dispatch, branch, worktree: cwd }), days)
    const activeAutoLog = file("state/auto-merge/20261001T100100Z.log", "MERGED 41\nQUEUE-DONE\n")
    file("state/auto-merge.json", JSON.stringify({ queue: { log: activeAutoLog } }))
    const expired = [
      ["queue/finish-41.out", file("queue/finish-41.out", "FINISH-DONE\n")],
      ["queue/finish-41.pid", file("queue/finish-41.pid", "999999999")],
      ["state/finish-started/41", file("state/finish-started/41", "2026-10-01T10:00:00Z\n")],
      ["state/auto-merge/20261001T100000Z.log", file("state/auto-merge/20261001T100000Z.log", "MERGED 41\nQUEUE-DONE\n")],
      // 봇 PR 단계의 큐 로그도 그 PR 이 닫혔으면 옮긴다
      ["state/bot-prs/20261001T100000Z.log", file("state/bot-prs/20261001T100000Z.log", "MERGED 41\nQUEUE-DONE\n")],
      ["state/launched-workers/ctx_done.json", launch("ctx_done", "finished")],
      // Orca 가 잊은 dispatch 와 브랜치 칸이 없는 옛 기록도 워크트리가 없고 기한이 지났으면 옮긴다
      ["state/launched-workers/ctx_unknown.json", launch("ctx_unknown", "missing")],
      ["state/launched-workers/ctx_legacy.json", file("state/launched-workers/ctx_legacy.json", JSON.stringify({ dispatch: "ctx_legacy", worktree: fx.wts }))],
      ["state/gh/logs/2026-10-01.jsonl", file("state/gh/logs/2026-10-01.jsonl", "{}\n", 2)],
    ]
    const retained = worktree("retained-worker", { commits: 0, push: false })
    const kept = [
      activeAutoLog,
      file("state/auto-merge/20261001T100300Z.log", "QUEUE-HELD 42\n"),
      file("state/bot-prs/20261001T100300Z.log", "STOP 42 리뷰 봇 영수증이 없다\nQUEUE-HELD 42\n"),
      file("queue/finish-42.out", "FINISH-FAIL\n"),
      file("queue/finish-43.out", "FINISH-DONE\n"),
      file("state/finish-started/42", "2026-10-01T10:00:00Z\n"),
      file("state/finish-started/41.tmp", "x"),
      launch("ctx_busy", "busy"),
      launch("ctx_busy_legacy", "", 4),
      launch("ctx_open", "open-branch"),
      launch("ctx_retained", "retained-worker", 4, retained),
      file("state/launched-workers/ctx_retained_legacy.json", JSON.stringify({ dispatch: "ctx_retained_legacy", worktree: retained })),
      launch("ctx_recent", "recent", 2),
      file(`state/gh/logs/${new Date().toISOString().slice(0, 10)}.jsonl`, "{}\n"),
      file("state/gh/logs/2026-10-02.jsonl", "{}\n", 0.5),
      file("state/gh/cache/pr.json", "{}"),
      file("state/launch-history.jsonl", "x"),
      file("state/routing-log.jsonl", "x"),
      file("state/requests/history.jsonl", "x"),
    ]
    const link = join(fx.repo, ".orch/state/gh/logs/2026-10-03.jsonl")
    symlinkSync(kept.at(-1)!, link)
    kept.push(link)
    fx.prViews["41"] = { state: "MERGED", headRefName: "finished" }
    fx.prViews["42"] = { state: "OPEN" }
    fx.openHeads = ["open-branch"]
    fx.allWorkers = [
      ...["ctx_done", "ctx_open", "ctx_recent", "ctx_retained"].map((dispatchId) => ({ dispatchId, dispatchStatus: "completed" })),
      { dispatchId: "ctx_busy", dispatchStatus: "dispatched", workerState: "ready" },
      { dispatchId: "ctx_busy_legacy", dispatchStatus: "dispatched", workerState: "ready" },
    ]
    fx.env.ORCH_OUTPUT = "short"
    const preview = await runSweepFull(["--trash", trash])
    delete fx.env.ORCH_OUTPUT
    const text = preview.stdout
    lacks(text, "WOULD-REMOVE " + join(fx.repo, ".orch/state/launched-workers/ctx_retained.json"))
    for (const [, target] of expired) {
      has(text, `WOULD-REMOVE ${target}`)
      exists(target, text)
    }
    assert.ok(!existsSync(trash))
    const out = await runSweep(["--apply", "--trash", trash])
    for (const [relative, target] of expired) {
      gone(target, out)
      exists(join(trash, relative), out)
    }
    for (const target of kept) exists(target, out)
  })

  test("PR 이 끝났어도 마무리가 돌고 있거나 그 PR 의 브랜치를 모르면 마무리 표시를 남긴다", async () => {
    worktree("other-work", { push: false })
    for (const pr of ["63", "64", "65"]) fx.prViews[pr] = { state: "MERGED", headRefName: `done-${pr}` }
    delete fx.prViews["65"].headRefName
    const marks = ["63", "64", "65"].map((pr) => file(`state/finish-started/${pr}`, "2026-10-01T10:00:00Z\n"))
    file("queue/finish-63.pid", String(process.pid))
    file("state/pr-claims/finish-64/owner", "{}")
    const out = await runSweep(["--apply", "--trash", join(fx.tmp, "trash")])
    for (const mark of marks) exists(mark, out)
  })

  test("미리 보기 뒤 다시 열린 PR 의 로그와 마무리 표시는 남긴다", async () => {
    fx.env.ORCH_GH_CACHE = "1"
    fx.env.ORCH_GH_CACHE_TTL_SECONDS = "600"
    const log = file("queue/finish-61.out", "FINISH-DONE\n")
    const mark = file("state/finish-started/61", "2026-10-01T10:00:00Z\n")
    const trash = join(fx.tmp, "trash")
    fx.prViews["61"] = { state: "CLOSED" }
    const preview = await runSweep(["--trash", trash])
    has(preview, `휴지통으로 옮길 것 ${log}`)
    has(preview, `휴지통으로 옮길 것 ${mark}`)
    fx.prViews["61"] = { state: "OPEN" }
    const out = await runSweep(["--apply", "--trash", trash])
    exists(log, out)
    exists(mark, out)
    assert.ok(!existsSync(trash))
  })

  test("rebase 로 멈춰 브랜치가 안 보이는 워크트리가 남아 있으면 그 PR 의 마무리 표시를 남긴다", async () => {
    const path = worktree("feat-rebase")
    fx.prs["feat-rebase"] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    fx.prViews["62"] = { state: "MERGED", headRefName: "feat-rebase" }
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    const state = join(fx.repo, ".git/worktrees", basename(path), "rebase-merge")
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, "head-name"), "refs/heads/feat-rebase\n")
    const mark = file("state/finish-started/62", "2026-10-01T10:00:00Z\n")
    const out = await runSweep(["--apply", "--trash", join(fx.tmp, "trash")])
    exists(path, out)
    exists(mark, out)
  })

  test("from-workers 의 끝난 산출물을 정기 정리가 옮기고 열린 PR 과 기한 안의 것은 남긴다", async () => {
    const trash = join(fx.tmp, "trash")
    const merged = file("from-workers/pr-565-review-3n09s8zy/out.md", "리뷰", 0)
    const openPr = file("from-workers/pr-570/body.md", "본문")
    const stray = file("from-workers/plan-old-preview.html", "<p>")
    const owned = file("from-workers/pr-571-preview.html", "<p>")
    const fresh = file("from-workers/note.md", "메모", 1)
    const pending = file("from-workers/pending/gone-worker/body.md", "대기")
    utimesSync(dirname(pending), new Date(Date.now() - 4 * 86_400_000), new Date(Date.now() - 4 * 86_400_000))
    fx.prViews["565"] = { state: "MERGED" }
    fx.prViews["570"] = { state: "OPEN" }
    fx.prViews["571"] = { state: "OPEN" }
    const preview = await runSweep(["--trash", trash])
    for (const target of [dirname(merged), stray, dirname(pending)]) has(preview, `from-workers 산출물을 휴지통으로 옮길 것 ${target}`)
    fx.env.ORCH_OUTPUT = "short"
    const short = (await runSweepFull(["--trash", trash])).stdout
    delete fx.env.ORCH_OUTPUT
    for (const target of [dirname(merged), stray, dirname(pending), owned]) has(short, `WOULD-REMOVE ${target}\n`)
    has(short, "SWEEP-DRY 4 0")
    exists(merged, preview)
    const out = await runSweep(["--apply", "--trash", trash])
    gone(merged, out)
    gone(stray, out)
    gone(pending, out)
    gone(owned, out)
    for (const target of [openPr, fresh]) exists(target, out)
    assert.ok(existsSync(join(trash, "from-workers/pr-565-review-3n09s8zy/out.md")))
  })

  test("머지된 PR 의 from-workers 는 그 브랜치의 worker 가 살아 있으면 남기고, worker 가 끝나면 옮긴다", async () => {
    const trash = join(fx.tmp, "trash")
    const path = worktree("feat-live-handoff")
    ownTerminal(path, { status: "dispatched", state: "running" })
    // 지시서는 산출물을 가리키지 않는다. 남기는 이유가 살아 있는 worker 뿐이어야 한다
    fx.workers[0].taskId = "task_o"
    fx.tasks = [{ id: "task_o", status: "dispatched", spec: "리뷰 지적을 반영한다" }]
    fx.prs["feat-live-handoff"] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    fx.prViews["1"] = { state: "MERGED" }
    fx.prViews["584"] = { state: "MERGED" }
    const review = file("from-workers/pr-1/review.md", "검토", 0)
    const other = file("from-workers/pr-584/review.md", "검토", 0)
    const both = file("from-workers/pr-584-pr-1-compare/review.md", "비교", 0)
    const out = await runSweep(["--apply", "--trash", trash])
    exists(review, out)
    exists(both, out)
    gone(other, out)
    has(out, "PR 1 의 worker 가 아직 살아 있다")
    ownTerminal(path)
    gone(review, await runSweep(["--apply", "--trash", trash]))
  })

  test("워크트리의 PR 을 읽지 못하면 살아 있는 worker 의 것인지 몰라 머지된 PR 의 from-workers 를 남긴다", async () => {
    const path = worktree("feat-unread")
    ownTerminal(path, { status: "dispatched", state: "running" })
    fx.workers[0].taskId = "task_o"
    fx.tasks = [{ id: "task_o", status: "dispatched", spec: "리뷰 지적을 반영한다" }]
    fx.ghRaw["feat-unread"] = "null"
    fx.prViews["1"] = { state: "MERGED" }
    const review = file("from-workers/pr-1/review.md", "검토", 0)
    const out = await runSweep(["--apply", "--trash", join(fx.tmp, "trash")])
    exists(review, out)
    has(out, "살아 있는 worker 의 PR 을 조회하지 못했다")
  })

  test("살아 있는 worker 의 워크트리가 여럿이어도 산출물의 PR 확인은 브랜치 이름을 한 번에 묻는다", async () => {
    const paths = ["live-a", "live-b", "live-c"].map((name) => worktree(name))
    fx.workers = paths.map((path, i) => ({
      runId: "run_x",
      taskId: `task_${i}`,
      dispatchId: `ctx_${i}`,
      dispatchStatus: "dispatched",
      workerState: "running",
      agentTerminalHandle: `term_${i}`,
      resource: { worktreeId: `x::${path}`, terminalHandle: `term_${i}` },
    }))
    fx.allWorkers = fx.workers
    fx.terminals = paths.map((path, i) => ({ handle: `term_${i}`, worktreePath: path }))
    // 지시서는 산출물을 가리키지 않는다. 남기는 이유가 살아 있는 worker 뿐이어야 한다
    fx.tasks = paths.map((_, i) => ({ id: `task_${i}`, status: "dispatched", spec: "리뷰 지적을 반영한다" }))
    fx.prs["live-c"] = ["MERGED", git("-C", paths[2], "rev-parse", "HEAD")]
    fx.prViews["1"] = { state: "MERGED" }
    const review = file("from-workers/pr-1/review.md", "검토", 0)
    const out = await runSweep(["--run", "run_x", "--trash", join(fx.tmp, "trash")])
    has(out, `from-workers 산출물을 남긴다 ${dirname(review)}: PR 1 의 worker 가 아직 살아 있다`)
    const asked = calls().split("\n")
    const count = (part: string) => asked.filter((line) => line.startsWith(part)).length
    assert.deepEqual([count("pulls.byHeads"), count('pulls.list {"state":"all","head":')], [1, 0], calls())
  })

  test("브랜치 없는 워크트리에서 도는 리뷰 worker 가 살아 있으면 그 지시서의 PR 산출물을 남긴다", async () => {
    const trash = join(fx.tmp, "trash")
    const path = worktree("review-live")
    git("-C", path, "checkout", "-q", "--detach")
    ownTerminal(path, { status: "dispatched", state: "running" })
    fx.workers[0].taskId = "task_o"
    fx.tasks = [{ id: "task_o", status: "dispatched", spec: "PR 을 리뷰한다" }]
    const spec = file("specs/spec-review-pr-585.md", "# 리뷰\n리뷰 PR: #585\n", 0)
    file("state/launched-workers/ctx_review.json", JSON.stringify({ dispatch: "ctx_review", worktree: path, spec }), 0)
    fx.prViews["585"] = { state: "MERGED" }
    const review = file("from-workers/pr-585/review.md", "검토", 0)
    const out = await runSweep(["--apply", "--trash", trash])
    exists(review, out)
    has(out, "PR 585 의 worker 가 아직 살아 있다")
  })

  test("진행 중인 지시서가 가리키는 from-workers 검토 파일은 PR 이 머지돼도 정기 정리가 남기고, 그 작업이 끝나면 옮긴다", async () => {
    const trash = join(fx.tmp, "trash")
    const review = file("from-workers/pr-581/review.md", "검토", 0)
    const other = file("from-workers/pr-582/review.md", "검토", 0)
    const spec = file("specs/spec-follow.md", `# 후속\n\n검토: \`${review}\`\n`, 0)
    fx.prViews["581"] = { state: "MERGED" }
    fx.prViews["582"] = { state: "MERGED" }
    fx.tasks = [{ id: "task_f", status: "dispatched", spec: `지시서 ${spec} 를 끝까지 읽는다` }]
    const dry = await runSweep(["--trash", trash])
    has(dry, `from-workers 산출물을 남긴다 ${dirname(review)}: 진행 중인 지시서 spec-follow.md`)
    has(dry, `from-workers 산출물을 휴지통으로 옮길 것 ${dirname(other)}`)
    const out = await runSweep(["--apply", "--trash", trash])
    exists(review, out)
    gone(other, out)
    fx.tasks = [{ id: "task_f", status: "completed", spec: `지시서 ${spec} 를 끝까지 읽는다` }]
    gone(review, await runSweep(["--apply", "--trash", trash]))
  })

  test("옮기지 않은 지식 파일이 있는 from-workers/knowledge 는 기한이 지나도 정기 정리가 남기고, 모두 옮기면 지금 규칙대로 옮긴다", async () => {
    const trash = join(fx.tmp, "trash")
    const note = file("from-workers/knowledge/deploy.md", "배포 절차 메모")
    utimesSync(dirname(note), new Date(Date.now() - 9 * 86_400_000), new Date(Date.now() - 9 * 86_400_000))
    const kept = await runSweep(["--apply", "--trash", trash])
    exists(note, kept)
    const record = join(fx.repo, ".orch", "state", "knowledge-harvest.json")
    const digest = createHash("sha256").update("배포 절차 메모").digest("hex")
    mkdirSync(dirname(record), { recursive: true })
    writeFileSync(record, JSON.stringify({ version: 1, files: { "deploy.md": { sha256: digest, at: "2026-12-14T00:00:00Z", ids: [], none: "이유" } } }))
    const out = await runSweep(["--apply", "--trash", trash])
    gone(note, out)
  })

  test("정기 정리는 옛 handoff/ 를 미리 보기에서 목록만 내고 --apply 에서 옮긴 뒤 짧은 출력에 MOVED 를 낸다", async () => {
    const trash = join(fx.tmp, "trash")
    const merged = file("handoff/pr-565/out.md", "리뷰", 0)
    const body = file("handoff/pending/gone-worker/body.md", "대기", 0)
    fx.prViews["565"] = { state: "MERGED" }
    const moved = join(fx.repo, ".orch", "from-workers/pending/gone-worker/body.md")
    const preview = await runSweep(["--trash", trash])
    has(preview, `옛 handoff 를 옮길 것 ${body} -> ${moved}`)
    has(preview, `옛 handoff 를 휴지통으로 옮길 것 ${dirname(merged)}`)
    exists(body, preview)
    fx.env.ORCH_OUTPUT = "short"
    const short = (await runSweepFull(["--apply", "--trash", trash])).stdout
    delete fx.env.ORCH_OUTPUT
    has(short, `MOVED ${body} ${moved}\n`)
    has(short, `REMOVED ${dirname(merged)}\n`)
    assert.ok(existsSync(moved))
    assert.ok(existsSync(join(trash, "handoff/pr-565/out.md")))
    assert.ok(!existsSync(join(fx.repo, ".orch", "handoff")))
  })

  test("진행, 대기, 결정 필요 항목과 같은 이름만 보존한다", async () => {
    const trash = join(fx.tmp, "trash")
    dataConfig([
      { id: "item-a", status: "doing" },
      { id: "item-b", status: "wait" },
      { id: "item-c", status: "decide" },
    ])
    const doing = dataFile("item-a")
    const waiting = dataFile("item-b")
    const deciding = dataFile("item-c")
    const suffixed = dataFile("item-a-suffix")
    const out = await runSweep(["--apply", "--trash", trash])
    assert.equal(readFileSync(doing, "utf8"), "item-a")
    assert.equal(readFileSync(waiting, "utf8"), "item-b")
    assert.equal(readFileSync(deciding, "utf8"), "item-c")
    gone(dirname(suffixed), out)
    assert.equal(readFileSync(join(trash, "data/item-a-suffix/body.md"), "utf8"), "item-a-suffix")
  })

  test("공개 지식의 처리 기록과 남긴 본문은 오래 바뀌지 않아도 남긴다", async () => {
    const trash = join(fx.tmp, "trash")
    dataConfig()
    const kept = [file("data/knowledge-public-repo/store.json", "{}"), file("data/knowledge-public-repo/edits/a.md", "고친 본문")]
    const old = new Date(Date.now() - 30 * 86_400_000)
    for (const path of [dirname(kept[1]), dirname(kept[0])]) utimesSync(path, old, old)
    const other = dataFile("item-unlisted")
    const out = await runSweep(["--apply", "--trash", trash])
    gone(dirname(other), out)
    for (const path of kept) exists(path, out)
  })

  test("기본 기한을 넘긴 자료를 적용할 때만 옮긴다", async () => {
    const trash = join(fx.tmp, "trash")
    dataConfig([{ id: "item-done", status: "done" }])
    const names = ["item-done", "item-unlisted"]
    const stale = names.map((name) => dataFile(name))
    const fresh = dataFile("item-fresh")
    const now = new Date()
    utimesSync(fresh, now, now)
    const loose = file("data/raw.csv", "a,b\n")

    const preview = await runSweep(["--trash", trash])
    for (const target of stale) {
      has(preview, `data 자료를 휴지통으로 옮길 것 ${dirname(target)}: 보호 대상이 아니고 3일 넘게 바뀌지 않았다`)
      exists(target, preview)
    }
    assert.equal(existsSync(join(trash, "data")), false)
    fx.env.ORCH_OUTPUT = "short"
    const shortPreview = (await runSweepFull(["--trash", trash])).stdout
    const shortApply = (await runSweepFull(["--apply", "--trash", trash])).stdout
    delete fx.env.ORCH_OUTPUT
    for (const [i, target] of stale.entries()) {
      has(shortPreview, `WOULD-REMOVE ${dirname(target)}\n`)
      has(shortApply, `REMOVED ${dirname(target)}\n`)
      gone(dirname(target), shortApply)
      assert.equal(readFileSync(join(trash, "data", names[i], "body.md"), "utf8"), names[i])
    }
    assert.equal(readFileSync(fresh, "utf8"), "item-fresh")
    gone(loose, shortApply)
    assert.equal(readFileSync(join(trash, "data/raw.csv"), "utf8"), "a,b\n")
  })

  test("설정한 자료 보존 기간을 적용한다", async () => {
    const trash = join(fx.tmp, "trash")
    dataConfig([], { handoff_days: 10 })
    const fresh = dataFile("item-fresh", 4)
    const stale = dataFile("item-stale", 11)
    const out = await runSweep(["--apply", "--trash", trash])
    assert.equal(readFileSync(fresh, "utf8"), "item-fresh")
    gone(dirname(stale), out)
    assert.equal(readFileSync(join(trash, "data/item-stale/body.md"), "utf8"), "item-stale")
  })

  test("읽을 수 없는 보드는 자료를 남기고 빈 보드는 기한을 적용한다", async () => {
    const trash = join(fx.tmp, "trash")
    const target = dataFile("item-unlisted")
    file("config.json", JSON.stringify({ finish: { board: "board.json" } }))
    const board = join(fx.repo, "board.json")
    for (const input of [null, "{", "{}", '{"items":[]}']) {
      if (input === null) rmSync(board, { force: true })
      else writeFileSync(board, input)
      const out = await runSweep(["--apply", "--trash", trash])
      if (input === '{"items":[]}') {
        gone(dirname(target), out)
        assert.equal(readFileSync(join(trash, "data/item-unlisted/body.md"), "utf8"), "item-unlisted")
      } else {
        has(out, "data 폴더는 남긴다: 보드를 읽지 못했다")
        assert.equal(readFileSync(target, "utf8"), "item-unlisted")
        assert.equal(existsSync(join(trash, "data")), false)
      }
    }
  })

  test("승인 기록이 깨지면 자료를 남긴다", async () => {
    const trash = join(fx.tmp, "trash")
    dataConfig()
    const target = dataFile("item-unlisted")
    const approvals = file("state/approvals.json", "{")
    const args = ["--apply", "--trash", trash]
    has(await runSweep(args), "data 폴더는 남긴다: 승인 파일을 읽지 못했다")
    assert.equal(readFileSync(target, "utf8"), "item-unlisted")
    assert.equal(existsSync(join(trash, "data")), false)

    rmSync(approvals)
    gone(dirname(target), await runSweep(args))
    assert.equal(readFileSync(join(trash, "data/item-unlisted/body.md"), "utf8"), "item-unlisted")
  })

  test("카드 보존 기간 설정이 잘못되면 앞서 정리한 산출물은 옮기고 자료 폴더는 남긴다", async () => {
    const trash = join(fx.tmp, "trash")
    dataConfig([], { folder_days: "잘못된 기간" })
    const handoff = file("from-workers/old.md", "옮길 산출물")
    const target = dataFile("item-unlisted")
    const { stdout, stderr } = await runSweepFull(["--apply", "--trash", trash], { code: 2 })

    has(stdout + stderr, "data 폴더는 남긴다: 승인 카드 보존 기간을 읽지 못했다")
    gone(handoff, stdout)
    assert.equal(readFileSync(join(trash, "from-workers/old.md"), "utf8"), "옮길 산출물")
    assert.equal(readFileSync(target, "utf8"), "item-unlisted")
    assert.equal(existsSync(join(trash, "data")), false)
  })

  // 승인 카드 하나. preview 는 미리보기 파일 경로, closedMin 은 닫힌 지 몇 분인지(null 이면 열림)
  function card(version: number, id: string, state: string, preview: string, closedMin: number | null) {
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    return {
      id,
      version,
      kind: "post",
      title: id,
      state,
      run: "run-1",
      terminal: null,
      preview: { path: preview, sha256: "x" },
      item: null,
      step: null,
      then: null,
      real: null,
      command: null,
      createdAt: at(300),
      closedAt: closedMin === null ? null : at(closedMin),
      press: null,
      note: null,
      reason: null,
    }
  }

  test("승인 카드가 모두 닫히고 기다리는 시간이 지난 previews/<이름>/ 만 옮긴다", async () => {
    const trash = join(fx.tmp, "trash")
    const used = file("previews/item-used/body.md", "본문", 0)
    const cancelled = file("previews/item-cancel/body.md", "본문", 0)
    const redone = file("previews/item-redo/body.md", "본문", 0)
    const fresh = file("previews/item-fresh/body.md", "본문", 0)
    const pressed = file("previews/item-pressed/body.md", "본문", 0)
    const nested = file("previews/item-nested/body.md", "본문", 0)
    const nestedOpen = file("previews/item-nested/v2/body.md", "본문", 0)
    const loose = file("previews/top.html", "<p>", 0)
    const report = file("previews/report/index.html", "<p>", 9)
    const nineDays = new Date(Date.now() - 9 * 86_400_000)
    utimesSync(dirname(report), nineDays, nineDays)
    const outside = join(fx.tmp, "session", "body.md")
    mkdirSync(dirname(outside), { recursive: true })
    writeFileSync(outside, "본문")
    const entries = [
      card(1, "item-used", "used", used, 120),
      card(2, "item-cancel", "cancelled", cancelled, 120),
      card(3, "item-redo", "replaced", redone, 120),
      card(4, "item-redo", "open", redone, null),
      card(5, "item-fresh", "used", fresh, 5),
      card(6, "item-pressed", "approved", pressed, 10),
      card(7, "item-top", "used", loose, 120),
      card(8, "item-outside", "used", outside, 120),
      card(9, "item-nested", "replaced", nested, 120),
      card(10, "item-nested", "open", nestedOpen, null),
    ]
    file("state/approvals.json", JSON.stringify({ seq: entries.length, entries }), 0)
    const preview = await runSweep(["--trash", trash])
    has(preview, `미리보기를 휴지통으로 옮길 것 ${dirname(used)}`)
    exists(used, preview)
    const out = await runSweep(["--apply", "--trash", trash])
    gone(used, out)
    gone(cancelled, out)
    for (const target of [redone, fresh, pressed, nested, nestedOpen, loose, outside]) exists(target, out)
    // 카드가 없는 미리보기도 cleanup.folder_days(기본 3)일 넘게 바뀌지 않았으면 옮긴다
    gone(report, out)
    has(out, "그 미리보기를 지키는 승인 카드가 없고 3일 넘게 바뀌지 않았다")
    assert.ok(existsSync(join(trash, "previews/item-used/body.md")))
  })

  // 누른 지 pressedDays 일인 카드(approved, revise)
  function pressedCard(version: number, id: string, state: string, preview: string, pressedDays: number) {
    const at = new Date(Date.now() - pressedDays * 86_400_000).toISOString()
    return { ...card(version, id, state, preview, 0), closedAt: at, press: { action: state === "revise" ? "revise" : "approve", terminal: null, origin: "human", at, nonce: "n" } }
  }

  test("사용 중인 승인 미리보기의 직접 경로와 링크를 보존한다", async () => {
    const trash = join(fx.tmp, "trash")
    dataConfig()
    const copy = file("previews/copied/body.md", "복사한 미리보기", 4)
    const direct = dataFile("direct")
    const linked = dataFile("linked")
    const stale = dataFile("stale")
    const alias = join(fx.tmp, "linked-preview")
    symlinkSync(dirname(linked), alias)
    const paths = [copy, direct, join(alias, "body.md")]
    const entries = paths.map((path, i) => card(i + 1, `approval-${i + 1}`, "open", path, null))
    file("state/approvals.json", JSON.stringify({ seq: entries.length, entries }))
    const out = await runSweep(["--apply", "--trash", trash])
    assert.deepEqual(
      paths.map((path) => readFileSync(path, "utf8")),
      ["복사한 미리보기", "direct", "linked"],
    )
    gone(dirname(stale), out)
    assert.equal(readFileSync(join(trash, "data/stale/body.md"), "utf8"), "stale")
  })

  test("자료에서도 승인 카드의 기존 유예 기간을 쓴다", async () => {
    const trash = join(fx.tmp, "trash")
    dataConfig([], { folder_days: 10, handoff_days: 3 })
    const closed = dataFile("just-closed", 12)
    const recent = dataFile("recently-approved", 12)
    const expired = dataFile("expired-revision", 12)
    const entries = [card(1, "just-closed", "used", closed, 5), pressedCard(2, "recently-approved", "approved", recent, 4), pressedCard(3, "expired-revision", "revise", expired, 11)]
    file("state/approvals.json", JSON.stringify({ seq: entries.length, entries }))
    const out = await runSweep(["--apply", "--trash", trash])
    assert.equal(readFileSync(closed, "utf8"), "just-closed")
    assert.equal(readFileSync(recent, "utf8"), "recently-approved")
    gone(dirname(expired), out)
    assert.equal(readFileSync(join(trash, "data/expired-revision/body.md"), "utf8"), "expired-revision")
  })

  test("누른 지 기한이 지난 승인됨과 고쳐 달라 카드는 미리보기를 옮긴 뒤 닫고 끝나지 않은 항목이 폴더를 지켜도 카드는 닫는다", async () => {
    const trash = join(fx.tmp, "trash")
    writeFileSync(join(fx.repo, "board.json"), JSON.stringify({ items: [{ id: "item-live", status: "doing" }] }))
    file("config.json", JSON.stringify({ finish: { board: "board.json" } }))
    const approved = file("previews/item-approved/body.md", "본문", 0)
    const revise = file("previews/item-revise/body.md", "본문", 0)
    const young = file("previews/item-young/body.md", "본문", 0)
    const live = file("previews/item-live/body.md", "본문", 0)
    const entries = [
      pressedCard(1, "item-approved", "approved", approved, 4),
      pressedCard(2, "item-revise", "revise", revise, 3.1),
      pressedCard(3, "item-young", "approved", young, 2),
      pressedCard(4, "item-live", "approved", live, 5),
    ]
    file("state/approvals.json", JSON.stringify({ seq: entries.length, entries }), 0)
    const states = () =>
      (JSON.parse(readFileSync(join(fx.repo, ".orch", "state", "approvals.json"), "utf8")).entries as { id: string; state: string; reason: string | null }[]).map(
        (e) => `${e.id}:${e.state}:${e.reason}`,
      )
    const dry = await runSweep(["--trash", trash])
    has(dry, "APPROVAL-EXPIRED item-approved run-1 item-approved")
    assert.deepEqual(states(), ["item-approved:approved:null", "item-revise:revise:null", "item-young:approved:null", "item-live:approved:null"])
    const out = await runSweep(["--apply", "--trash", trash])
    gone(approved, out)
    gone(revise, out)
    for (const target of [young, live]) exists(target, out)
    for (const id of ["item-approved", "item-revise", "item-live"]) has(out, `APPROVAL-EXPIRED ${id} run-1 ${id}`)
    lacks(out, "APPROVAL-EXPIRED item-young")
    assert.deepEqual(states(), ["item-approved:cancelled:expired", "item-revise:cancelled:expired", "item-young:approved:null", "item-live:cancelled:expired"])
    lacks(await runSweep(["--apply", "--trash", trash]), "APPROVAL-EXPIRED")
  })

  test("cleanup.folder_days 로 카드 없는 미리보기와 누른 카드의 기한을 바꾼다", async () => {
    file("config.json", JSON.stringify({ cleanup: { folder_days: 10 } }))
    const stale = file("previews/report/index.html", "<p>", 5)
    const fiveDays = new Date(Date.now() - 5 * 86_400_000)
    utimesSync(dirname(stale), fiveDays, fiveDays)
    const pressed = file("previews/item-p/body.md", "본문", 0)
    file("state/approvals.json", JSON.stringify({ seq: 1, entries: [pressedCard(1, "item-p", "approved", pressed, 5)] }), 0)
    const out = await runSweep(["--apply", "--trash", join(fx.tmp, "trash")])
    for (const target of [stale, pressed]) exists(target, out)
    lacks(out, "APPROVAL-EXPIRED")
  })

  test("링크가 어디에 있든 열린 카드가 닿는 미리보기 폴더는 남긴다", async () => {
    const trash = join(fx.tmp, "trash")
    const previews = join(fx.repo, ".orch", "previews")
    // 파일 링크: 열린 카드가 previews/current.md 링크로 item-file/body.md 를 본다
    const fileTarget = file("previews/item-file/body.md", "본문", 0)
    const fileLink = join(previews, "current.md")
    symlinkSync(fileTarget, fileLink)
    // 미리보기 폴더 링크: 열린 카드가 item-alias/ 링크로 item-real/ 을 본다
    const realOld = file("previews/item-real/old.md", "본문", 0)
    file("previews/item-real/body.md", "본문", 0)
    symlinkSync(join(previews, "item-real"), join(previews, "item-alias"))
    // 중간 폴더 링크: 열린 카드가 item-a/current/ 링크로 item-b/ 를 본다
    const aOld = file("previews/item-a/old.md", "본문", 0)
    const bBody = file("previews/item-b/body.md", "본문", 0)
    symlinkSync(join(previews, "item-b"), join(previews, "item-a", "current"))
    // 대조군: 열린 카드가 없는 폴더는 옮긴다
    const done = file("previews/item-done/body.md", "본문", 0)
    const entries = [
      card(1, "item-file", "used", fileTarget, 120),
      card(2, "item-current", "open", fileLink, null),
      card(3, "item-real", "used", realOld, 120),
      card(4, "item-alias", "open", join(previews, "item-alias", "body.md"), null),
      card(5, "item-a", "used", aOld, 120),
      card(6, "item-b", "used", bBody, 120),
      card(7, "item-a2", "open", join(previews, "item-a", "current", "body.md"), null),
      card(8, "item-done", "used", done, 120),
    ]
    file("state/approvals.json", JSON.stringify({ seq: entries.length, entries }), 0)
    const out = await runSweep(["--apply", "--trash", trash])
    for (const target of [fileTarget, fileLink, realOld, aOld, bBody, join(previews, "item-alias"), join(previews, "item-a", "current")]) exists(target, out)
    gone(done, out)
  })

  test("previews 폴더 자체가 링크여도 같은 폴더로 판정한다", async () => {
    const trash = join(fx.tmp, "trash")
    const real = join(fx.repo, ".orch", "previews-real")
    const openBody = join(real, "item-open", "body.md")
    const closedBody = join(real, "item-closed", "body.md")
    for (const target of [openBody, closedBody]) {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, "본문")
    }
    symlinkSync(real, join(fx.repo, ".orch", "previews"))
    const entries = [
      card(1, "item-open", "used", openBody, 120),
      card(2, "item-open", "open", join(fx.repo, ".orch", "previews", "item-open", "body.md"), null),
      card(3, "item-closed", "used", join(fx.repo, ".orch", "previews", "item-closed", "body.md"), 120),
    ]
    file("state/approvals.json", JSON.stringify({ seq: entries.length, entries }), 0)
    const out = await runSweep(["--apply", "--trash", trash])
    exists(openBody, out)
    gone(closedBody, out)
  })

  test("승인 카드가 모두 닫혀도 끝나지 않은 보드 항목의 미리보기 폴더는 남기고 끝난 항목의 것은 휴지통으로 옮긴다", async () => {
    const trash = join(fx.tmp, "trash")
    writeFileSync(
      join(fx.repo, "board.json"),
      JSON.stringify({
        items: [
          { id: "item-doing", status: "doing" },
          { id: "item-wait", status: "wait" },
          { id: "item-finished", status: "done" },
        ],
      }),
    )
    file("config.json", JSON.stringify({ finish: { board: "board.json" } }))
    const doing = file("previews/item-doing/deck.html", "<p>", 0)
    const waiting = file("previews/item-wait/deck.pptx", "x", 0)
    const finished = file("previews/item-finished/deck.html", "<p>", 0)
    const unlisted = file("previews/item-removed/deck.html", "<p>", 0)
    const entries = [
      card(1, "item-doing", "used", doing, 120),
      card(2, "item-wait", "used", waiting, 120),
      card(3, "item-finished", "used", finished, 120),
      card(4, "item-removed", "used", unlisted, 120),
    ]
    file("state/approvals.json", JSON.stringify({ seq: entries.length, entries }), 0)
    const out = await runSweep(["--apply", "--trash", trash])
    for (const target of [doing, waiting]) exists(target, out)
    gone(finished, out)
    gone(unlisted, out)
    has(out, "보드 항목 item-doing 가 아직 끝나지 않았다(doing)")
    assert.ok(existsSync(join(trash, "previews/item-finished/deck.html")))
    assert.ok(existsSync(join(trash, "previews/item-removed/deck.html")))
  })

  test("보드 파일을 읽지 못하면 닫힌 카드의 미리보기도 남기고 보드 파일이 없으면 카드 판정만 따른다", async () => {
    const closed = file("previews/item-doing/deck.html", "<p>", 0)
    file("state/approvals.json", JSON.stringify({ seq: 1, entries: [card(1, "item-doing", "used", closed, 120)] }), 0)
    file("config.json", JSON.stringify({ finish: { board: "board.json" } }))
    writeFileSync(join(fx.repo, "board.json"), "{")
    const broken = await runSweep(["--apply", "--trash", join(fx.tmp, "trash")])
    exists(closed, broken)
    has(broken, "미리보기는 남긴다: 보드를 읽지 못했다")
    rmSync(join(fx.repo, "board.json"))
    gone(closed, await runSweep(["--apply", "--trash", join(fx.tmp, "trash")]))
  })

  test("승인 파일을 읽지 못하면 미리보기를 남긴다", async () => {
    const kept = file("previews/item-used/body.md", "본문", 0)
    file("state/approvals.json", "{", 0)
    const out = await runSweep(["--apply", "--trash", join(fx.tmp, "trash")])
    exists(kept, out)
    has(out, "미리보기는 남긴다: 승인 파일을 읽지 못했다")
  })

  test("cleanup.handoff_days 로 from-workers 기한을 바꾼다", async () => {
    file("config.json", JSON.stringify({ cleanup: { handoff_days: 10 } }))
    const stray = file("from-workers/plan-old-preview.html", "<p>", 5)
    const out = await runSweep(["--apply", "--trash", join(fx.tmp, "trash")])
    exists(stray, out)
  })

  test("저장소 설정으로 보존 기한을 바꾼다", async () => {
    file("config.json", JSON.stringify({ cleanup: { queue_days: 6, state_days: "5", gh_log_days: 3, folder_days: 2 } }))
    const kept = [file("queue/finish-51.out", "FINISH-DONE\n", 5), file("state/finish-started/51", "2026-10-01T10:00:00Z\n", 4), file("state/gh/logs/2026-10-01.jsonl", "{}\n", 2)]
    const old = file("state/gh/logs/2026-10-02.jsonl", "{}\n", 4)
    fx.prViews["51"] = { state: "CLOSED" }
    const out = await runSweep(["--apply", "--trash", join(fx.tmp, "trash")])
    for (const target of kept) exists(target, out)
    gone(old, out)
  })
})
