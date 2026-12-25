// 지시서의 worker 값을 고치고 다시 띄울 때 저장된 최초 배정과 지시서 중 무엇을 따르는지, 한도 대체가 순서와 등급을 지키는지 가짜 orca 로 본다. Orca 에는 닿지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { test as lockTest } from "../../tests/helpers/lock-test.ts"
import { retryLaunchWaits } from "../loop/steps/launch-queue.ts"
import { launchHistory } from "../lib/launch/launch-history.ts"
import { editLaunchWaits, launchWaits, REPLAY_FROM, REPLAY_ID, REPLAY_RUN } from "../lib/launch/launch-queue.ts"
import { holdRelaunch, relaunchHoldAt } from "../lib/launch/relaunch-hold.ts"
import { claudeProfile, codexUsage, CREATOR } from "../../tests/fixtures/usage-limits.ts"
import { both, command, env, gitCommand, gitRepo, launch, lines, orcaReply, result, shown, spec, state, tmp, useLaunchWorld, withWorldGit, worktree } from "../../tests/helpers/launch-worker-world.ts"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"

useLaunchWorld()

type Choice = { agent: string; model: string; effort: string }
const astra: Choice = { agent: "codex", model: "gpt-6.3-astra", effort: "medium" }
const sol: Choice = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
const opus: Choice = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }

// 행의 후보가 아닌 조합(Claude 로 바꾼 지시서)은 `후보 밖:` 이유가 있어야 검사를 통과한다
const writeSpec = ({ agent, model, effort }: Choice, outside = "") =>
  writeFileSync(
    spec,
    ["# 설계 작업", "허락: push", `worker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: hard-design. 이유: 테스트. ${outside}`, "담당: `src/a.ts`", "## 할 일", "1. 한 가지 일"].join("\n"),
  )

const weightedPolicy = (first: Choice, current: Choice) => {
  mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
  writeFileSync(
    join(env.ORCH_MACHINE_DIR!, "routing-policy.json"),
    JSON.stringify({
      recalculated_at: Date.now(),
      catalog: [first],
      rows: [{ id: "hard-design", default_candidate: current, policy_version: first.model, distribution: "ready", candidates: [{ ...first, rank: 1, ratio: 1 }] }],
    }),
  )
}

const prepare = () => {
  gitRepo(worktree)
  gitCommand(["-C", worktree, "checkout", "-qb", "feat/a"])
}
const nextStart = (dispatch: string) => state({ next_ids: [dispatch], dispatches: { [dispatch]: shown("input_accepted") } })
const firstArgs = () => ["--worktree", worktree, "--run", "run_a", "--dirty-ack", "임시 설정"]
const retryArgs = () => ["--repo", worktree, "--task", "task_1", "--retry-of", "ctx_first", "--run", "run_a", "--dirty-ack", "임시 설정"]
const starts = () => lines("orca orchestration worker-start")
const history = () => withWorldGit(() => launchHistory(worktree))
const effectiveLine = (stdout: string) =>
  JSON.parse(
    stdout
      .split("\n")
      .find((row) => row.startsWith("LAUNCH-EFFECTIVE "))!
      .slice("LAUNCH-EFFECTIVE ".length),
  )

async function launchFirst() {
  prepare()
  nextStart("ctx_first")
  const first = await launch(firstArgs(), false)
  assert.equal(first.code, 0, both(first))
  nextStart("ctx_next")
}

describe("지시서를 고치고 다시 띄우기", () => {
  test("첫 배정이 Codex 인 작업의 지시서를 Claude 로 고치면 Claude 로 띄우고 바꾼 이유를 남긴다", async () => {
    writeSpec(astra)
    await launchFirst()
    writeSpec(opus, "후보 밖: 직접 지정.")
    const retried = await launch(retryArgs(), false)
    assert.equal(retried.code, 0, both(retried))
    assert.match(starts().at(-1)!, /--agent claude --model claude-opus-5-5 --effort medium/)
    assert.deepEqual(effectiveLine(retried.stdout).selection_changes.includes("spec_changed"), true, both(retried))
    assert.ok(history().at(-1)!.effective?.selection_changes?.includes("spec_changed"))
  })

  test("지시서를 고치지 않은 재시도는 최초 배정을 그대로 쓰고 바꾼 이유를 남기지 않는다", async () => {
    writeSpec(astra)
    await launchFirst()
    const retried = await launch(retryArgs(), false)
    assert.equal(retried.code, 0, both(retried))
    assert.match(starts().at(-1)!, /--agent codex --model gpt-6\.3-astra/)
    assert.equal(history().at(-1)!.effective?.selection_changes, undefined)
  })

  test("추첨 배정은 지시서가 그대로면 다시 추첨하지 않고 추첨 결과를 지키며 이유를 남긴다", async (t) => {
    writeSpec(opus)
    weightedPolicy(sol, opus)
    const draw = t.mock.method(Math, "random", () => 0)
    await launchFirst()
    assert.match(starts()[0], /--agent codex --model gpt-6\.2-sol/)
    weightedPolicy(astra, opus)
    const retried = await launch(retryArgs(), false)
    assert.equal(retried.code, 0, both(retried))
    assert.equal(draw.mock.callCount(), 1)
    assert.match(starts().at(-1)!, /--agent codex --model gpt-6\.2-sol/)
    assert.ok(history().at(-1)!.effective?.selection_changes?.includes("weighted_assignment"))
  })

  test("추첨 배정이라도 지시서를 고치면 추첨 결과 대신 지시서를 따른다", async (t) => {
    writeSpec(opus)
    weightedPolicy(sol, opus)
    t.mock.method(Math, "random", () => 0)
    await launchFirst()
    writeSpec(astra)
    const retried = await launch(retryArgs(), false)
    assert.equal(retried.code, 0, both(retried))
    assert.match(starts().at(-1)!, /--agent codex --model gpt-6\.3-astra/)
    assert.ok(history().at(-1)!.effective?.selection_changes?.includes("spec_changed"))
  })

  const rejectStart = async () => {
    prepare()
    state({ start_error_obj: { code: "invalid_argument", message: "거절" } })
    const rejected = await launch(firstArgs(), false)
    assert.notEqual(rejected.code, 0, both(rejected))
    nextStart("ctx_next")
  }

  test("시작이 거절된 추첨 배정은 지시서가 그대로면 다시 추첨하지 않고 추첨 결과를 지킨다", async (t) => {
    writeSpec(opus)
    weightedPolicy(sol, opus)
    const draw = t.mock.method(Math, "random", () => 0)
    await rejectStart()
    const unchanged = await launch(firstArgs(), false)
    assert.equal(unchanged.code, 0, both(unchanged))
    assert.equal(draw.mock.callCount(), 1)
    assert.match(starts().at(-1)!, /--agent codex --model gpt-6\.2-sol/)
  })

  test("시작이 거절된 추첨 배정의 지시서를 고쳐 새로 띄우면 고친 값으로 띄운다", async (t) => {
    writeSpec(opus)
    weightedPolicy(sol, opus)
    t.mock.method(Math, "random", () => 0)
    await rejectStart()
    writeSpec(astra)
    const edited = await launch(firstArgs(), false)
    assert.equal(edited.code, 0, both(edited))
    assert.match(starts().at(-1)!, /--agent codex --model gpt-6\.3-astra/)
    assert.ok(history().at(-1)!.effective?.selection_changes?.includes("spec_changed"))
  })

  test("첫 실행 기록에 실행 값이 없어도 추첨 배정의 고친 지시서를 따른다", async (t) => {
    writeSpec(opus)
    weightedPolicy(sol, opus)
    t.mock.method(Math, "random", () => 0)
    await launchFirst()
    // 판정 줄 없이 끊겨 대기열이 복구한 기록에는 effective 가 없다
    const strip = (file: string) => {
      const rows = readFileSync(file, "utf8").trim().split("\n")
      writeFileSync(file, rows.map((row) => JSON.stringify({ ...JSON.parse(row), effective: undefined })).join("\n") + "\n")
    }
    strip(join(worktree, ".orch/state/launch-history.jsonl"))
    const launched = join(worktree, ".orch/state/launched-workers/ctx_first.json")
    writeFileSync(launched, JSON.stringify({ ...JSON.parse(readFileSync(launched, "utf8")), effective: undefined }))
    writeSpec(astra)
    const retried = await launch(retryArgs(), false)
    assert.equal(retried.code, 0, both(retried))
    assert.match(starts().at(-1)!, /--agent codex --model gpt-6\.3-astra/)
  })

  test("requested 칸이 없는 옛 추첨 배정도 시작에 실패한 기록의 요청값으로 고친 지시서를 따른다", async (t) => {
    writeSpec(opus)
    weightedPolicy(sol, opus)
    t.mock.method(Math, "random", () => 0)
    prepare()
    state({ start_fail_receipt: { error: { code: "start_failed" }, dispatchId: "ctx_first", taskId: "task_1", failedStage: "agent_readiness" } })
    const failed = await launch(firstArgs(), false)
    assert.notEqual(failed.code, 0, both(failed))
    const file = join(worktree, ".orch/state/work-assignments.json")
    const rows = JSON.parse(readFileSync(file, "utf8"))
    delete rows[0].allocation.requested
    writeFileSync(file, JSON.stringify(rows))
    nextStart("ctx_next")
    writeSpec(astra)
    const edited = await launch(firstArgs(), false)
    assert.equal(edited.code, 0, both(edited))
    assert.match(starts().at(-1)!, /--agent codex --model gpt-6\.3-astra/)
  })

  test("시작 응답에 실제 모델이 없으면 Orca 가 뒤에 알려 준 모델을 구현한 모델로 기록한다", async () => {
    writeSpec(astra)
    prepare()
    nextStart("ctx_first")
    orcaReply((args) => {
      if (args[1] !== "worker-show") return null
      return result(0, JSON.stringify({ ok: true, result: { dispatch: { id: "ctx_first", taskId: "task_1" }, worker: { stage: "input_accepted", launch: { effective: sol } } } }))
    })
    const r = await launch(firstArgs(), false)
    assert.equal(r.code, 0, both(r))
    const { agent, model, model_unverified } = history().at(-1)!.effective!
    assert.deepEqual([agent, model, model_unverified], [sol.agent, sol.model, undefined])
  })

  test("Run 을 적지 않은 재시도는 앞 실행의 Run 에서 다시 시작한다", async () => {
    writeSpec(astra)
    await launchFirst()
    const r = await launch(["--repo", worktree, "--task", "task_1", "--retry-of", "ctx_first", "--dirty-ack", "임시 설정"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(starts().at(-1)!, / --run run_a --task task_1 --retry-of ctx_first /)
  })

  test("--retry-of 가 다른 Task 의 dispatch 면 그 dispatch 의 워크트리에 시작하지 않는다", async () => {
    writeSpec(astra)
    await launchFirst()
    const r = await launch(["--repo", worktree, "--task", "task_other", "--retry-of", "ctx_first", "--dirty-ack", "임시 설정"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /다시 띄울 dispatch 와 Task 를 이력에서 찾지 못했다/)
    assert.equal(starts().length, 1)
  })

  test("추첨할 행의 지시서라도 worker 선택이 잘못됐으면 워크트리를 만들지 않고 거절한다", async () => {
    writeSpec(opus)
    writeFileSync(spec, readFileSync(spec, "utf8").replace("이유: 테스트.", ""))
    weightedPolicy(sol, opus)
    prepare()
    nextStart("ctx_first")
    const r = await launch(["--repo", worktree, "--name", "x"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: .*이유/m)
    assert.deepEqual([lines("make "), starts()], [[], []])
  })

  // 대기열에 넣은 재시도를 상주 루프가 다시 부른 것처럼 돌린다
  const replayRetry = async (queue: string[], next: Parameters<typeof state>[0]) => {
    env.ORCH_CAPACITY_FORCE = "memory"
    const queued = await launch(queue, false)
    assert.match(queued.stdout, /^LAUNCH-QUEUED /m, both(queued))
    env.ORCH_CAPACITY_FORCE = "open"
    state(next)
    env[REPLAY_ID] = withWorldGit(() => launchWaits(worktree))[0].id
    try {
      return await launch(queue, false)
    } finally {
      for (const name of [REPLAY_ID, REPLAY_FROM, REPLAY_RUN]) delete env[name]
    }
  }
  const ready = { next_ids: ["ctx_next"], dispatches: { ctx_next: shown("input_accepted") } }
  const failedWith = (more: object) => ({ start_fail_receipt: { error: { code: "start_failed" }, dispatchId: "ctx_next", taskId: "task_1", failedStage: "agent_readiness", ...more } })

  for (const [name, next, held] of [
    ["새 worker 가 떴으면 옛 worker 의 보존 표시를 지운다", ready, false],
    ["새 worker 가 첫 화면에서 사람을 기다려도 떠 있으므로 보존 표시를 지운다", failedWith({ blockedReason: "agent-trust-workspace" }), false],
    ["새 worker 가 시작에 실패했으면 워크트리를 정리하지 못하게 보존 표시를 남긴다", failedWith({}), true],
  ] as const)
    lockTest(`대기열이 다시 부른 재시도에서 ${name}`, async () => {
      writeSpec(astra)
      await launchFirst()
      withWorldGit(() => holdRelaunch(worktree, { dispatch: "ctx_first", worktree, spec }))
      const r = await replayRetry(retryArgs(), next)
      assert.equal(starts().length, 2, both(r))
      assert.equal(withWorldGit(() => relaunchHoldAt(worktree, worktree)) !== null, held, both(r))
    })

  lockTest("대기열이 다시 부른 띄우기는 등록할 때의 코디네이터 터미널 대신 지금 코디네이터의 터미널과 Run 으로 시작한다", async () => {
    writeSpec(astra)
    prepare()
    env[REPLAY_FROM] = "term_now"
    env[REPLAY_RUN] = "run_now"
    const r = await replayRetry(["--worktree", worktree, "--dirty-ack", "임시 설정", "--", "--from", "term_old", "--from=term_older"], ready)
    assert.match(r.stdout, /^LAUNCHED ctx_next/m, both(r))
    assert.match(starts()[0], / --run run_now /)
    assert.match(starts()[0], / --agent codex .*--from term_now$/)
    assert.doesNotMatch(starts()[0], /term_old/)
  })

  lockTest("대기열에서 다시 부른 재시도도 고친 지시서로 띄우고 알림에 실제 에이전트, 모델, effort 를 보인다", async () => {
    writeSpec(astra)
    await launchFirst()
    writeSpec(opus, "후보 밖: 직접 지정.")
    env.ORCH_CAPACITY_FORCE = "memory"
    const queued = await launch(retryArgs(), false)
    assert.match(queued.stdout, /^LAUNCH-QUEUED /m, both(queued))
    env.ORCH_CAPACITY_FORCE = "open"
    state({ next_ids: ["ctx_next"], dispatches: { ctx_next: shown("input_accepted") }, effective: opus })
    const notices: string[] = []
    await withWorldGit(() =>
      retryLaunchWaits(worktree, "run_a", {
        observe: async () => ({ open: true }) as never,
        notify: (_run, kind, content) => {
          notices.push(`${kind} ${content}`)
          return { ok: true as const, id: "sent" }
        },
        replay: async (row) => {
          env[REPLAY_ID] = row.id
          env.ORCH_OUTPUT = "short"
          // launch 도우미가 `--spec <지시서>` 를 앞에 붙이므로 저장한 인자에서는 그 두 낱말을 뺀다
          const done = await launch(row.args.slice(2), false)
          // 실제 재실행은 자식 프로세스라 끝나면 선점이 풀린다. 같은 프로세스에서 돌렸으므로 끝난 pid 로 바꾼다
          await editLaunchWaits(worktree, (rows) => Object.assign(rows[0], { claimedBy: 999999999 }))
          return { code: done.code ?? 1, stdout: done.stdout, stderr: done.stderr, timedOut: false }
        },
      }),
    )
    assert.match(starts().at(-1)!, /--agent claude --model claude-opus-5-5/)
    assert.deepEqual(launchWaits(worktree), [])
    assert.match(notices.join("\n"), /^LAUNCH-WAIT-STARTED [\s\S]*LAUNCHED ctx_next[\s\S]*agent=claude model=claude-opus-5-5 effort=medium/)
    assert.equal(JSON.parse(readFileSync(join(worktree, ".orch/state/work-assignments.json"), "utf8")).length, 1)
  })
})

describe("한도 대체의 순서와 등급", () => {
  const fable: Choice = { agent: "claude", model: "claude-fable-5-2", effort: "medium" }
  // Codex 는 늘 소진이다. claude 는 전체 주간, fable 은 Fable 주간 창의 사용률이다
  const spent = (used: { claude: number; fable: number; grok: number }) => {
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    env.GROK_BIN = linkBin(tmp, "fake-grok", "")
    const reset = new Date(Date.now() + 3_600_000).toISOString()
    command("fake-grok", () => result(0, JSON.stringify({ status: "ok", period: "weekly", usedPercent: used.grok, resetsAt: reset })))
    const claude = claudeProfile(env.ORCA_CLAUDE_PROFILES!, used.claude)
    Object.assign(claude.rateLimits, { fableWeekly: { usedPercent: used.fable, resetsAt: Date.now() + 3_600_000 } })
    state({ accounts: { codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } }, claude }, next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  }

  for (const grok of [10, 100])
    test(`Astra 와 Fable 만 소진되고 Opus 가 남으면 Grok 도 낮은 Opus 도 쓰지 않고 알린다: Grok 사용률 ${grok}`, async () => {
      prepare()
      writeSpec(astra)
      spent({ claude: 0, fable: 100, grok })
      const r = await launch(firstArgs(), false)
      assert.deepEqual(starts(), [], both(r))
      assert.equal(r.code, 1, both(r))
      assert.match(r.stdout, /^USAGE-LIMIT 한도: gpt-6\.3-astra 주간 100%, /m)
      assert.match(r.stdout, /^USAGE-LIMIT 한도: fable fable 주간 100%, /m)
      assert.match(r.stdout, /^USAGE-RESET /m)
    })

  test("Codex 와 Claude 가 모두 소진되면 Astra 를 Grok 으로 대체한다", async () => {
    prepare()
    writeSpec(astra)
    spent({ claude: 100, fable: 100, grok: 10 })
    const r = await launch(firstArgs(), false)
    assert.equal(r.code, 0, both(r))
    assert.match(starts()[0], /--agent grok --model grok-4\.7 --effort high/)
  })

  test("한도 표가 그 모델에 직접 적은 대응은 등급이 낮아도 지금처럼 쓴다", async () => {
    prepare()
    writeSpec(fable, "후보 밖: 직접 지정.")
    spent({ claude: 0, fable: 100, grok: 10 })
    const r = await launch(firstArgs(), false)
    assert.equal(r.code, 0, both(r))
    assert.match(starts()[0], /--agent claude --model opus --effort medium/)
  })
})
