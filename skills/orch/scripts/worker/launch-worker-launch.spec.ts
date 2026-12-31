// launch-worker.ts 의 선택 정책과 영구 이력, 띄우기, Orca 의 워크트리 인식을 가짜 orca 로 본다. Orca 에는 닿지 않는다.
// launch-worker.spec.ts 에서 나눈 파일이다. 공유 준비와 도우미는 launch-worker-world.ts 에 있다.

import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { describe, test } from "node:test"
import { codexWeekly } from "../../tests/fixtures/codex-cap.ts"
import { fileURLToPath } from "node:url"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { launchHistory as launchHistoryImpl, recordHistory as recordHistoryImpl } from "../lib/launch/launch-history.ts"
import { editLaunchWaits, launchWaits, REPLAY_ID } from "../lib/launch/launch-queue.ts"
import { readLaunch as readLaunchImpl, recordLaunch as recordLaunchImpl } from "../lib/launch/launched.ts"
import { followDispatch } from "../lib/board/dispatch-links.ts"
import { cloudSpec } from "../../tests/helpers/cloud-world.ts"
import { test as lockTest } from "../../tests/helpers/lock-test.ts"
import { prReadyCases } from "../../tests/fixtures/pr-ready-cases.ts"
import {
  CLAUDE,
  CODEX,
  both,
  command,
  env,
  gitCommand,
  gitRepo,
  hook,
  launch,
  lines,
  log,
  makeWorktree,
  orcaReply,
  resetLog,
  result,
  shellScript,
  shown,
  spec,
  state,
  tmp,
  worktree,
  useLaunchWorld,
  withWorldGit,
} from "../../tests/helpers/launch-worker-world.ts"
import { FAKE_LINT_ENV } from "../../tests/fixtures/fake-spec-lint.ts"
import { claudeProfile, codexUsage, CREATOR } from "../../tests/fixtures/usage-limits.ts"
import { fixture as routingFixture, msg } from "../../tests/fixtures/routing-fakes.ts"
import { withGitHub } from "../lib/github/port.ts"
import { withRun } from "../lib/proc.ts"
import { recordRouting, routingRecords } from "../lib/usage/routing-log.ts"
import { createCoordinatorReader } from "../lib/usage/coordinator-tokens.ts"
import { SLACK_MS } from "../lib/usage/session-tokens.ts"
import { candidatesJson, recommendationSnapshot, snapshot, taskCardsJson, taskLogJson } from "../lib/usage/dashboard-data.ts"

// 함수 진입점 서버가 아니라 명령 전체를 띄워 진입점 계약(셸, 인자 오류, 종료 코드)을 보는 테스트가 쓴다
const SCRIPT = fileURLToPath(new URL("./launch-worker.ts", import.meta.url))

// SCRIPT 를 실제로 띄우는 테스트는 진짜 지시서 검사를 받는다. 그 검사를 통과하게 브랜치 줄과 할 일 절을 더한다
function passRealLint(): void {
  writeFileSync(spec, `${readFileSync(spec, "utf8")}브랜치: \`feat/x\`\n## 할 일\n루프 없이: 테스트 지시서다\n`)
}

useLaunchWorld()

const launchHistory = (...args: Parameters<typeof launchHistoryImpl>) => withWorldGit(() => launchHistoryImpl(...args))

const recordHistory = (...args: Parameters<typeof recordHistoryImpl>) => withWorldGit(() => recordHistoryImpl(...args))

const recordLaunch = (...args: Parameters<typeof recordLaunchImpl>) => withWorldGit(() => recordLaunchImpl(...args))

describe("선택 정책과 영구 이력", () => {
  const select = (agent = "codex", model = "gpt-6.1-sol", effort = "medium", extra = "") =>
    writeFileSync(
      spec,
      `# 선택 검사\n허락: push\nworker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: ${model.startsWith("claude-opus-") ? "hard-design" : model.startsWith("claude-haiku-") ? "simple-apply" : "impl-explore"}. ${extra} 이유: 테스트.\n`,
    )
  const history = () =>
    readFileSync(join(worktree, ".orch/state/launch-history.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  const prior = (extra = {}) => ({
    dispatch: "ctx_old",
    task: "task_1",
    terminal: "term_old",
    worktree,
    branch: "feat/a",
    run: null,
    at: "2026-11-05T00:00:00Z",
    title: "이전 작업",
    row: "impl-explore",
    agent: "codex",
    model: "gpt-6.1-sol",
    effort: "medium",
    retry_of: null,
    ...extra,
  })

  const sol = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
  const astra = { agent: "codex", model: "gpt-6.3-astra", effort: "medium" }
  const opus = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }
  const policy = (row: string, first = astra, current = sol) => {
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    writeFileSync(
      join(env.ORCH_MACHINE_DIR!, "routing-policy.json"),
      JSON.stringify({
        recalculated_at: Date.now(),
        catalog: [first],
        rows: [{ id: row, default_candidate: current, policy_version: first.model, distribution: "ready", candidates: [{ ...first, rank: 1, ratio: 1 }] }],
      }),
    )
  }
  const assignmentsOfWorktree = () => JSON.parse(readFileSync(join(worktree, ".orch/state/work-assignments.json"), "utf8"))

  test("한도로 대체된 가중 배정 작업의 최초 배정과 실제 모델을 시작부터 종료 PR과 작업 카드까지 연결한다", async (t) => {
    gitRepo(worktree)
    gitCommand(["-C", worktree, "checkout", "-qb", "feat/a"])
    const orchDir = join(worktree, ".orch")
    const assignments = join(orchDir, "state/work-assignments.json")
    const actual = { agent: "claude", model: "claude-fable-5-2", effort: "medium" }
    const writeSpec = (files: number) =>
      writeFileSync(
        spec,
        [
          "# 설계 작업",
          "허락: push",
          "worker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: design. 이유: 테스트.",
          "담당: " + Array.from({ length: files }, (_, i) => `\`src/file-${i}.ts\``).join(", "),
          "## 할 일",
          "1. 첫 번째 일",
          "2. 두 번째 일",
          "3. 세 번째 일",
          "4. 네 번째 일",
        ].join("\n"),
      )
    mkdirSync(join(orchDir, "hooks"), { recursive: true })
    writeFileSync(join(orchDir, "hooks/before-launch.ts"), "")
    policy("design", astra, astra)
    writeSpec(8)
    const draw = t.mock.method(Math, "random", () => 0)
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME!, 100)
    // Grok 도 소진시켜 마지막 후보인 Claude 로 대체되는 실행을 본다
    env.GROK_BIN = linkBin(tmp, "fake-grok", "")
    const grokReset = new Date(Date.now() + 3_600_000).toISOString()
    command("fake-grok", () => ({ code: 0, stdout: JSON.stringify({ status: "ok", period: "weekly", usedPercent: 100, resetsAt: grokReset }), stderr: "", timedOut: false }))
    const accounts = {
      codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } },
      claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0),
    }
    let beforeStart = 0
    hook("before-launch", () => {
      beforeStart++
      const [work] = JSON.parse(readFileSync(assignments, "utf8"))
      assert.ok(work.pending)
      assert.deepEqual(work.allocation.selected, astra)
      assert.equal(work.input_size.bucket, "small")
      return { code: 0 }
    })
    state({ accounts, next_ids: ["ctx_first"], dispatches: { ctx_first: shown("input_accepted") }, effective: actual })
    const first = await launch(["--worktree", worktree, "--run", "run_a", "--dirty-ack", "임시 설정"], false)
    assert.equal(first.code, 0, both(first))
    assert.match(lines("orca orchestration worker-start")[0], /--agent claude --model fable/)
    const [initial] = JSON.parse(readFileSync(assignments, "utf8"))
    assert.equal(initial.allocation.kind, "weighted")
    assert.equal(initial.allocation.policy_version, astra.model)
    assert.deepEqual(initial.allocation.shares, [{ ...astra, ratio: 1 }])
    assert.deepEqual([initial.input_size.todo_count, initial.input_size.owned_file_count], [4, 8])
    const duplicate = await launch(["--worktree", worktree, "--run", "run_a", "--dirty-ack", "임시 설정"], false)
    assert.equal(duplicate.code, 1, both(duplicate))
    assert.match(duplicate.stderr, /이미 시작했다/)
    assert.equal(lines("orca orchestration worker-start").length, 1)

    writeSpec(13)
    policy("design", opus)
    const contents = readFileSync(assignments, "utf8")
    const retry = ["--repo", worktree, "--task", "task_1", "--run", "run_a", "--dirty-ack", "임시 설정"]
    const preflight = await launch([...retry, "--preflight"], false)
    assert.equal(preflight.code, 0, both(preflight))
    assert.equal(readFileSync(assignments, "utf8"), contents)
    state({ accounts, next_ids: ["ctx_retry"], dispatches: { ctx_retry: shown("input_accepted") }, effective: actual })
    // 스냅샷 기본 후보와 달라도 최초 요청을 그대로 명시한 재시도는 같은 배정을 쓴다.
    const second = await launch([...retry, "--", "--agent", sol.agent, "--model", sol.model, "--effort", sol.effort], false)
    assert.equal(second.code, 0, both(second))
    assert.equal(beforeStart, 2)
    assert.equal(draw.mock.callCount(), 1)
    const executions = launchHistory(worktree)
    assert.deepEqual(
      executions.map((row) => row.work_id),
      [initial.work_id, initial.work_id],
    )
    assert.deepEqual(
      executions.map((row) => row.effective?.candidateOverride?.from),
      [astra, astra],
    )
    assert.deepEqual(
      executions.map((row) => row.effective?.model),
      [actual.model, actual.model],
    )
    assert.equal(executions[1].retry_of, "ctx_first")
    const savedRows = JSON.parse(readFileSync(assignments, "utf8"))
    assert.equal(savedRows.length, 1)
    const [saved] = savedRows
    assert.deepEqual(saved.allocation, initial.allocation)
    assert.deepEqual(saved.input_size, initial.input_size)

    const f = routingFixture()
    t.after(f.close)
    const previousRepos = process.env.ORCH_DASHBOARD_REPOS
    t.after(() => {
      if (previousRepos === undefined) delete process.env.ORCH_DASHBOARD_REPOS
      else process.env.ORCH_DASHBOARD_REPOS = previousRepos
    })
    process.env.ORCH_DIR = orchDir
    process.env.ORCH_DASHBOARD_REPOS = worktree
    const start = Date.parse(executions[0].at)
    const next = Date.parse(executions[1].at)
    const iso = (time: number) => new Date(time).toISOString()
    Object.assign(f.state.pr, { createdAt: iso(start + 1), mergedAt: iso(next + 60_000) })
    const message = (id: string, values: Record<string, unknown>) => msg(id, { dispatch_id: "ctx_first", from_handle: "dispatch:ctx_first", created_at: iso(next + 10_000), ...values })
    const messages = [message("ready", { body: `준비됨 #7, head ${"a".repeat(40)}` }), message("question", { type: "question", body: "사용자에게 물어볼 한 가지" })]
    f.claudeSession(
      worktree,
      executions.map((row, i) => ({
        type: "assistant",
        timestamp: iso(Date.parse(row.at) - SLACK_MS),
        message: { id: `turn-${i}`, model: actual.model, usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      })),
    )
    const context = {
      now: next + 120_000,
      prices: new Map([
        [actual.model, { input: 3 }],
        [astra.model, { input: 12 }],
      ]),
      home: f.home(),
      coordinator: createCoordinatorReader(),
    }
    await withGitHub(f.github, () =>
      withRun(
        (argv, opts) => {
          if (argv[0] === "git") return gitCommand(argv.slice(1), opts)
          const stdout = argv.includes("inbox") ? JSON.stringify({ ok: true, result: { messages } }) : "{}"
          return { code: 0, stdout, stderr: "", timedOut: false }
        },
        async () => {
          const live = taskLogJson(snapshot(context), worktree, "ctx_retry", context)
          assert.deepEqual(live?.allocation, initial.allocation)
          assert.deepEqual(
            live?.executions?.map((row) => row.worker.model),
            [actual.model, actual.model],
          )
          await recordRouting(worktree, 7, "merged")
          const [record] = routingRecords(worktree)
          assert.equal(record.work_id, initial.work_id)
          assert.equal(record.input_size?.bucket, "small")
          assert.equal(record.size?.files, 3)
          assert.equal(record.ci_failures, 1)
          assert.equal(record.human_questions, 1)
          assert.equal(record.redispatched, true)
          const stored = readFileSync(assignments, "utf8")
          const snap = snapshot(context)
          const cards = taskCardsJson(snap, context, worktree, "all", "design", 0)
          const card = cards.cards.find((entry) => entry.worker.model === actual.model)!
          assert.deepEqual(
            card.tasks.map((task) => task.key),
            ["7"],
          )
          assert.equal(card.average_cost.value, 6)
          assert.ok(!cards.cards.some((entry) => entry.worker.model === astra.model && entry.tasks.length))
          const detail = taskLogJson(snap, worktree, card.tasks[0].key, context)
          assert.deepEqual(detail?.allocation, initial.allocation)
          assert.deepEqual(
            detail?.executions?.map((row) => row.cost.value),
            [3, 3],
          )
          assert.ok(detail?.executions?.every((row) => row.selection_changes?.length))
          const comparison = candidatesJson(recommendationSnapshot(context), context, "design")
          assert.deepEqual(comparison.size_weights, { small: 1, medium: 0, large: 0 })
          assert.equal(comparison.candidates.find((entry) => entry.model === astra.model)?.prs ?? 0, 0)
          assert.equal(readFileSync(assignments, "utf8"), stored)
        },
      ),
    )
  })

  test("시작이 거절돼 추첨 배정이 남은 작업도 조합을 인자로 직접 고르면 남은 배정 대신 고른 조합으로 띄운다", async () => {
    gitRepo(worktree)
    gitCommand(["-C", worktree, "checkout", "-qb", "feat/a"])
    writeFileSync(spec, "# 설계 작업\n허락: push\nworker 선택: `claude` `claude-opus-5-5` effort `medium`. 행: hard-design. 이유: 테스트.\n담당: `src/a.ts`\n## 할 일\n1. 한 가지 일\n")
    policy("hard-design", sol, opus)
    state({ start_error_obj: { code: "invalid_argument", message: "거절" } })
    const rejected = await launch(["--worktree", worktree, "--dirty-ack", "임시 설정"], false)
    assert.equal(rejected.code, 1, both(rejected))
    assert.deepEqual(assignmentsOfWorktree()[0].allocation.selected, sol)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const chosen = await launch(["--worktree", worktree, "--dirty-ack", "임시 설정", "--", "--agent", opus.agent, "--model", opus.model, "--effort", opus.effort], false)
    assert.equal(chosen.code, 0, both(chosen))
    assert.match(lines("orca orchestration worker-start").at(-1)!, /--agent claude --model opus --effort medium/)
  })

  test("고정한 조합은 추첨을 건너뛰고 한도를 소진하면 같은 등급으로 대체한다", async (t) => {
    gitRepo(worktree)
    writeFileSync(spec, ["# 설계 작업", "허락: push", "worker 선택: `codex` `gpt-6.3-astra` effort `high`. 행: design. 이유: 테스트.", "담당: `src/a.ts`", "## 할 일", "1. 한 가지 일", ""].join("\n"))
    const orchDir = join(worktree, ".orch")
    mkdirSync(orchDir, { recursive: true })
    writeFileSync(
      join(orchDir, "config.json"),
      JSON.stringify({
        routing: {
          pins: { design: { agent: "codex", model: "gpt-6.3-astra", effort: "high" } },
          challengers: "옛 설정은 읽지 않는다",
        },
      }),
    )
    const draw = t.mock.method(Math, "random", () => assert.fail("추첨하면 안 된다"))
    policy("design", opus)
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    state({
      next_ids: ["ctx_pin"],
      dispatches: { ctx_pin: shown("input_accepted") },
      accounts: { codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } }, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) },
    })
    const result = await launch(["--worktree", worktree, "--dirty-ack", "임시 설정"], false)
    assert.equal(result.code, 0, both(result))
    assert.equal(draw.mock.callCount(), 0)
    assert.equal(result.stderr.match(/routing\.challengers 는 없어졌다/g)?.length, 1)
    assert.match(lines("orca orchestration worker-start")[0], /--agent claude --model fable --effort high/)
    const line = result.stdout.split("\n").find((row) => row.startsWith("LAUNCH-EFFECTIVE "))
    const override = line ? JSON.parse(line.slice("LAUNCH-EFFECTIVE ".length)).candidateOverride : undefined
    assert.match(override?.reason, /^한도: gpt-6\.3-astra /)
    const [assignment] = JSON.parse(readFileSync(join(orchDir, "state/work-assignments.json"), "utf8"))
    assert.equal(assignment.allocation.kind, "default")
    assert.equal(assignment.allocation.reason, "explicit_selection")
    assert.deepEqual(assignment.allocation.selected, { agent: "codex", model: "gpt-6.3-astra", effort: "high" })
  })

  for (const source of ["explicit", "table", "computed"] as const) {
    const title = {
      explicit: "어려운 설계에 Astra를 인자로 직접 지정하면 최초 배정으로 지킨다",
      table: "어려운 설계의 표 후보 Astra는 인자를 생략하면 추첨할 수 있다",
      computed: "지시서가 계산된 기본 후보를 고르고 인자를 생략하면 추첨할 수 있다",
    }[source]
    test(title, async (t) => {
      gitRepo(worktree)
      const chosen = source === "computed" ? opus : astra
      writeFileSync(
        spec,
        [
          "# 설계 작업",
          "허락: push",
          `worker 선택: \`${chosen.agent}\` \`${chosen.model}\` effort \`${chosen.effort}\`. 행: hard-design. 이유: 테스트.`,
          "담당: `src/a.ts`",
          "## 할 일",
          "1. 한 가지 일",
        ].join("\n"),
      )
      const picked = source === "computed" ? sol : opus
      policy("hard-design", picked, chosen)
      const draw = t.mock.method(Math, "random", () => 0)
      state({ next_ids: ["ctx_first"], dispatches: { ctx_first: shown("input_accepted") } })
      const selection = source === "explicit" ? ["--", "--agent", chosen.agent, "--model", chosen.model, "--effort", chosen.effort] : []
      const result = await launch(["--worktree", worktree, "--dirty-ack", "임시 설정", ...selection], false)
      assert.equal(result.code, 0, both(result))
      const [{ allocation }] = assignmentsOfWorktree()
      assert.equal(draw.mock.callCount(), source === "explicit" ? 0 : 1)
      assert.equal(allocation.kind, source === "explicit" ? "default" : "weighted")
      assert.deepEqual(allocation.selected, source === "explicit" ? chosen : picked)
    })
  }

  test("결제 작업을 띄울 때 Grok을 제외하고 남은 후보의 비율을 기록한다", async () => {
    gitRepo(worktree)
    select(sol.agent, sol.model, sol.effort)
    writeFileSync(spec, readFileSync(spec, "utf8") + "담당: `src/a.ts`\n## 할 일\n1. 결제 처리\n")
    const grok = { agent: "grok", model: "grok-4.7", effort: "high" }
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    writeFileSync(
      join(env.ORCH_MACHINE_DIR!, "routing-policy.json"),
      JSON.stringify({
        recalculated_at: 1,
        catalog: [sol, grok],
        rows: [
          {
            id: "impl-explore",
            default_candidate: grok,
            distribution: "ready",
            policy_version: "payment",
            candidates: [
              { ...grok, rank: 1, ratio: 0.95 },
              { ...sol, rank: null, ratio: 0.05 },
            ],
          },
        ],
      }),
    )
    state({ next_ids: ["ctx_first"], dispatches: { ctx_first: shown("input_accepted") } })
    const result = await launch(["--worktree", worktree, "--dirty-ack", "임시 설정"], false)
    assert.equal(result.code, 0, both(result))
    const [{ allocation }] = assignmentsOfWorktree()
    assert.equal(allocation.reason, "filtered")
    assert.deepEqual(allocation.shares, [{ ...sol, ratio: 1 }])
  })

  for (const scenario of [
    { name: "후보 밖 이유를 적은 작업", extra: "후보 밖: 직접 지정.", reason: "explicit_selection" },
    { name: "고정 행에서 모델 표를 골랐을 때", pin: true, reason: "explicit_selection" },
    { name: "명시적으로 로컬 환경을 골랐을 때", remote: true, reason: "remote_account" },
    { name: "크기를 확인할 수 없을 때", unmeasured: true, reason: "input_unverified" },
    { name: "스냅샷이 없을 때", absent: true, reason: "policy_unavailable" },
    { name: "스냅샷이 깨졌을 때", corrupt: true, reason: "policy_unavailable" },
  ]) {
    test(`${scenario.name} 추첨을 건너뛰고 원래 선택과 사유를 기록한다`, async (t) => {
      gitRepo(worktree)
      const chosen = scenario.extra ? astra : sol
      select(chosen.agent, chosen.model, chosen.effort, scenario.extra)
      if (!scenario.unmeasured) writeFileSync(spec, readFileSync(spec, "utf8") + "담당: `src/a.ts`\n## 할 일\n1. 한 가지 일\n")
      const dir = join(worktree, ".orch")
      if (scenario.pin) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, "config.json"), JSON.stringify({ routing: { pins: { "impl-explore": astra } } }))
      }
      if (!scenario.absent) policy("impl-explore", opus)
      if (scenario.corrupt) writeFileSync(join(env.ORCH_MACHINE_DIR!, "routing-policy.json"), "{")
      const draw = t.mock.method(Math, "random", () => assert.fail("추첨하면 안 된다"))
      state({ next_ids: ["ctx_first"], dispatches: { ctx_first: shown("input_accepted") } })
      const args = ["--worktree", worktree, "--dirty-ack", "임시 설정", ...(scenario.remote ? ["--", "--environment", "local"] : [])]
      const result = await launch(args, false)
      assert.equal(result.code, 0, both(result))
      assert.equal(draw.mock.callCount(), 0)
      const [assignment] = assignmentsOfWorktree()
      assert.equal(assignment.allocation.kind, "default")
      assert.equal(assignment.allocation.reason, scenario.reason)
      assert.deepEqual(assignment.allocation.selected, chosen)
    })
  }

  for (const reuse of [false, true]) {
    test(`${reuse ? "터미널을 다시 써도" : "새로 띄워 이어 맡겨도"} 최초 배정을 유지한다`, async (t) => {
      gitRepo(worktree)
      select(sol.agent, sol.model, sol.effort)
      writeFileSync(spec, readFileSync(spec, "utf8") + "담당: `src/a.ts`\n## 할 일\n1. 한 가지 일\n")
      policy("impl-explore", opus)
      const draw = t.mock.method(Math, "random", () => 0)
      const shownFirst = { ...shown("input_accepted"), worker: { agentTerminalHandle: "term_first" } }
      state({ next_ids: ["ctx_first"], dispatches: { ctx_first: shownFirst }, effective: opus })
      const args = ["--worktree", worktree, "--dirty-ack", "임시 설정"]
      const first = await launch(args, false)
      assert.equal(first.code, 0, both(first))
      const [initial] = assignmentsOfWorktree()
      assert.equal(initial.allocation.kind, "weighted")
      assert.deepEqual(initial.allocation.selected, opus)
      const [firstRun] = launchHistory(worktree)
      policy("impl-explore", astra)
      state({
        next_ids: ["ctx_next"],
        dispatches: { ctx_next: shown("input_accepted") },
        effective: opus,
        ...(reuse && firstRun.terminal ? { terminals: [{ handle: firstRun.terminal, worktreePath: worktree }] } : {}),
      })
      if (reuse) assert.ok(firstRun.terminal)
      const second = await launch([...args, "--origin", "returned", "--continued-from", "ctx_first", ...(reuse ? ["--", "--terminal", firstRun.terminal!] : [])], false)
      assert.equal(second.code, 0, both(second))
      assert.equal(draw.mock.callCount(), 1)
      const [saved] = assignmentsOfWorktree()
      assert.deepEqual(saved.allocation, initial.allocation)
      const [_, next] = launchHistory(worktree)
      assert.equal(next.work_id, initial.work_id)
      if (!reuse) assert.match(lines("orca orchestration worker-start").at(-1)!, /--agent claude --model opus/)
    })
  }

  test("배정 기록을 저장할 수 없으면 추첨 결과 대신 원래 조합으로 띄운다", async () => {
    gitRepo(worktree)
    select(sol.agent, sol.model, sol.effort)
    writeFileSync(spec, readFileSync(spec, "utf8") + "담당: `src/a.ts`\n## 할 일\n1. 한 가지 일\n")
    policy("impl-explore", opus)
    const dir = join(worktree, ".orch/state")
    mkdirSync(join(dir, "work-assignments.json"), { recursive: true })
    state({ next_ids: ["ctx_first"], dispatches: { ctx_first: shown("input_accepted") } })
    const result = await launch(["--worktree", worktree, "--dirty-ack", "임시 설정"], false)
    assert.equal(result.code, 0, both(result))
    assert.match(result.stderr, /최초 배정 기록을 쓰지 못해/)
    assert.match(lines("orca orchestration worker-start")[0], /--agent codex --model gpt-6.2-sol/)
  })

  test("행 누락, 후보 밖 이유 누락과 effort 불일치는 ack 으로도 새 워크트리를 만들기 전에 거부한다", async () => {
    for (const kind of ["row", "high", "effort"]) {
      select(kind === "high" ? "claude" : "codex", kind === "high" ? "claude-opus-5-5" : "gpt-6.1-sol", kind === "high" ? "high" : "medium")
      if (kind === "row") writeFileSync(spec, readFileSync(spec, "utf8").replace("행: impl-explore.", ""))
      state({ next_ids: ["ctx_1"] })
      const r = await launch(
        [
          "--repo",
          tmp,
          "--name",
          "new",
          "--lint-ack",
          "의도",
          "--",
          "--agent",
          kind === "high" ? "claude" : "codex",
          "--model",
          kind === "high" ? "claude-opus-5-5" : "gpt-6.1-sol",
          "--effort",
          "low",
        ],
        "bash",
        false,
      )
      assert.equal(r.code, 1, both(r))
      assert.deepEqual(lines("make"), [])
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    }
  })

  test("요청 값, effective 와 행이 정리용 기록과 영구 이력에 남는다", async () => {
    select()
    const effective = { agent: "codex", model: "gpt-6.1-sol", effort: "medium" }
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, effective })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
    assert.equal(r.code, 0, both(r))
    const record = JSON.parse(readFileSync(join(worktree, ".orch/state/launched-workers/ctx_1.json"), "utf8"))
    assert.deepEqual([record.agent, record.model, record.effort, record.effective, record.experiment], ["codex", "gpt-6.1-sol", "medium", effective, null])
    assert.deepEqual(history()[0].effective, record.effective)
    assert.equal(history()[0].row, "impl-explore")
    assert.equal(history()[0].title, "선택 검사")
    assert.equal(history()[0].retry_of, null)
  })

  test("최초 배정 기록을 읽을 수 없어도 실행하고 확인된 크기 키는 남기지 않는다", async () => {
    select()
    gitCommand(["init", "-q", "-b", "feat/x", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    const stateDir = join(worktree, ".orch/state")
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, "work-assignments.json"), "{")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const result = await launch(["--worktree", worktree, "--dirty-ack", "테스트 상태 파일", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
    assert.equal(result.code, 0, both(result))
    assert.match(result.stderr, /최초 배정 기록을 쓰지 못해 크기 없이 시작한다/)
    assert.equal(history()[0].work_id, undefined)
  })

  test("띄운 뒤 지시서가 사라져도 이력을 남기고 성공을 유지한다", async () => {
    select()
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, remove_spec: spec, effective: "unknown" })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history()[0].row, "impl-explore")
    // receipt 에 실행 설정이 없으면 effective 는 비우고 요청한 값만 남긴다
    assert.equal(history()[0].agent, "codex")
    assert.equal(history()[0].effective, null)
  })

  test("옛 experiment 지시서는 같은 터미널에서 이어 쓰고 이전 이력을 보존한다", async () => {
    select()
    writeFileSync(spec, readFileSync(spec, "utf8") + "experiment: continue-trial. 후보: `codex` `gpt-6.1-sol` effort `medium` / `claude` `claude-sonnet-5-5` effort `medium`.\n")
    recordHistory(worktree, prior({ spec, experiment: "continue-trial" }))
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"], false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history()[1].retry_of, "ctx_old")
    assert.equal(history().filter((row) => row.experiment === "continue-trial" && !row.retry_of).length, 1)
  })

  test("새 형식으로 옮긴 experiment 지시서도 이어 띄우면 줄 형식과 같은 실험 이름을 이력에 남긴다", async () => {
    writeFileSync(join(tmp, "spec-common.md"), "# 공통\n")
    writeFileSync(
      spec,
      [
        "---",
        "version: 1",
        "kind: work",
        "branch: feat/a",
        `common: "${join(tmp, "spec-common.md")}"`,
        "paths: [src/fixture.ts]",
        "worker: {agent: codex, model: gpt-6.1-sol, effort: medium, row: impl-explore, reason: 테스트}",
        "experiment:",
        "  name: continue-trial",
        "  candidates:",
        "    - { agent: codex, model: gpt-6.1-sol, effort: medium }",
        "    - { agent: claude, model: claude-sonnet-5-5, effort: medium }",
        "board: {none: 테스트}",
        "loop: {none: 테스트}",
        "permissions: [push]",
        "---",
        "# 선택 검사",
        "## 할 일",
        "1. 이어 한다.",
      ].join("\n"),
    )
    recordHistory(worktree, prior({ spec, experiment: "continue-trial" }))
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"], false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history()[1].retry_of, "ctx_old")
    assert.equal(history()[1].experiment, "continue-trial")
  })

  test("Codex 주간 상한에 이르렀으면 열린 Codex 터미널에 새 일을 잇지 않는다", async () => {
    select()
    recordHistory(worktree, prior())
    codexWeekly(env)
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree, agentIdentity: "codex" }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(both(r), /설정 상한 70% 에 이르렀다.*term_old 에 일을 잇지 않는다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("terminal 이어 쓰기는 마지막 이력의 요청값을 물려받는다", async () => {
    select()
    recordHistory(worktree, prior())
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"], false)
    assert.equal(r.code, 0, both(r))
    assert.deepEqual([history()[1].agent, history()[1].model, history()[1].effort], ["codex", "gpt-6.1-sol", "medium"])
  })

  for (const noPr of [false, true])
    test(`터미널을 다시 쓰는 구현은 이전 리뷰의 제외 표시 대신 이번 요청을 기록한다(no-pr=${noPr})`, async () => {
      select()
      recordHistory(worktree, prior({ completion: "none", row: "review" }))
      state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, ...(noPr ? ["--no-pr"] : []), "--", "--terminal", "term_old"], false)
      assert.equal(r.code, 0, both(r))
      assert.equal(history()[1].completion, noPr ? "none" : undefined)
      const entry = JSON.parse(readFileSync(join(worktree, ".orch/state/launched-workers/ctx_1.json"), "utf8"))
      assert.equal(entry.completion, noPr ? "none" : undefined)
    })

  test("같은 Task 재시도는 이력의 워크트리를 쓰고 새 Task 나 배정을 만들지 않는다", async () => {
    select()
    recordHistory(tmp, prior({ completion: "none" }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
    assert.equal(r.code, 0, both(r))
    const call = lines("orca orchestration worker-start")[0]
    assert.match(call, /--task task_1 --retry-of ctx_old/)
    assert.doesNotMatch(call, /--spec/)
    assert.equal(JSON.parse(readFileSync(join(tmp, ".orch/state/launch-history.jsonl"), "utf8").trim().split("\n")[1]).retry_of, "ctx_old")
    assert.equal(JSON.parse(readFileSync(join(tmp, ".orch/state/launch-history.jsonl"), "utf8").trim().split("\n")[1]).completion, undefined)
    assert.deepEqual(lines("make"), [])
  })

  test("띄우기 기록이 없는 실패 dispatch 는 Orca 가 같은 Task 의 것이라고 답할 때만 앞 기록의 워크트리로 다시 띄운다", async () => {
    select()
    recordHistory(tmp, prior())
    const args = ["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_lost", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"]
    const lost = (taskId: string) => ({ dispatch: { id: "ctx_lost", taskId, status: "failed" } })
    for (const dispatches of [{}, { ctx_lost: lost("task_other") }]) {
      state({ next_ids: ["ctx_1"], dispatches: { ...dispatches, ctx_1: shown("input_accepted") } })
      const refused = await launch(args, false)
      assert.equal(refused.code, 1, both(refused))
      assert.match(refused.stderr, /다시 띄울 dispatch 와 Task 를 이력에서 찾지 못했다/)
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    }
    state({ next_ids: ["ctx_1"], dispatches: { ctx_lost: lost("task_1"), ctx_1: shown("input_accepted") } })
    const r = await launch(args, false)
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("orca orchestration worker-start")[0].includes(`--task task_1 --retry-of ctx_lost --worktree path:${worktree}`))
    assert.equal(JSON.parse(readFileSync(join(tmp, ".orch/state/launch-history.jsonl"), "utf8").trim().split("\n")[1]).retry_of, "ctx_lost")
  })

  test("기존 Task 를 다시 띄우다 새 실행 없이 거절되면 배정을 해제한다", async () => {
    gitCommand(["init", "-q", "-b", "feat/a", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    select()
    recordHistory(tmp, prior())
    const args = ["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"]
    state({ start_fail_receipt: { error: { code: "invalid_argument" }, task: { id: "task_1" } } })
    const refused = await launch(args, false)
    assert.equal(refused.code, 1, both(refused))
    const [saved] = JSON.parse(readFileSync(join(tmp, ".orch/state/work-assignments.json"), "utf8"))
    assert.equal(saved.pending, undefined)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const retried = await launch(args, false)
    assert.equal(retried.code, 0, both(retried))
    assert.match(retried.stdout, /LAUNCHED ctx_1/)
  })

  test("같은 Task 재시도에서도 사용할 수 없는 Codex 모델은 시작 전에 거부한다", async () => {
    select()
    recordHistory(tmp, prior({ completion: "none" }))
    env.CODEX_BIN = linkBin(tmp, "codex", `console.log(JSON.stringify({ models: [{ slug: 'gpt-6-luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }] }] }))`)
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
    assert.equal(r.code, 4, both(r))
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    assert.deepEqual(lines("make "), [])
  })

  test("같은 Task 의 지시서를 워크트리에서 찾지 못하면 이력에 남은 원래 경로를 안내한다", async () => {
    select()
    recordHistory(tmp, prior({ spec }))
    const r = await launch(["--spec", join(worktree, ".orch", "spec.md"), "--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: 지시서 파일이 없다: /m)
    assert.ok(r.stderr.includes("이력에 있는 지시서로 다시 띄운다: --spec ") && r.stderr.includes(spec), both(r))
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("ready Task 는 retry-of 없이도 이력에서 이어 띄운다", async () => {
    select()
    recordHistory(tmp, prior())
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--task", "task_1", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration worker-start")[0], /--task task_1/)
    assert.doesNotMatch(lines("orca orchestration worker-start")[0], /--retry-of/)
  })

  test("같은 Task 를 열린 터미널에 다시 이을 때 선택 검사와 이력을 모두 거친다", async () => {
    select()
    recordLaunch(tmp, prior())
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_new", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const args = ["--repo", tmp, "--task", "task_1", "--", "--terminal", "term_new"]
    writeFileSync(spec, readFileSync(spec, "utf8").replace("행: impl-explore.", "행: unknown-row."))
    const rejected = await launch(args, false)
    assert.equal(rejected.code, 1, both(rejected))
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    select()
    const r = await launch(args, false)
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration worker-start")[0], /--task task_1 .*--terminal term_new/)
    const recorded = JSON.parse(readFileSync(join(tmp, ".orch/state/launch-history.jsonl"), "utf8"))
    assert.equal(recorded.retry_of, "ctx_old")
    assert.equal(recorded.row, "impl-explore")
    assert.equal(recorded.terminal, "term_new")
  })

  test("effort 기본은 --effort 를 생략한 경우에만 허용한다", async () => {
    select("claude", "claude-haiku-5-5", "기본", "후보 밖: 사용자 지정.")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const args = ["--worktree", worktree, "--", "--agent", "claude", "--model", "claude-haiku-5-5"]
    const rejected = await launch([...args, "--effort", "medium"], false)
    assert.equal(rejected.code, 1, both(rejected))
    const explicitDefault = await launch([...args, "--effort", "기본"], false)
    assert.equal(explicitDefault.code, 1, both(explicitDefault))
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    assert.equal((await launch(args, false)).code, 0)
  })

  test("resume NEXT 새 터미널은 이전 모델을 물려받고 새 모델은 후보 밖 이유가 필요하다", async () => {
    select("claude", "claude-sonnet-5-5", "medium")
    recordLaunch(tmp, prior({ agent: "claude", model: "claude-sonnet-5-5" }))
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_new", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--task", "task_1", "--", "--terminal", "term_new"], false)
    assert.equal(r.code, 0, both(r))
    const recorded = JSON.parse(readFileSync(join(tmp, ".orch/state/launch-history.jsonl"), "utf8"))
    assert.deepEqual([recorded.agent, recorded.model, recorded.effort], ["claude", "claude-sonnet-5-5", "medium"])
    select("claude", "claude-opus-5-5", "high")
    const raised = await launch(["--repo", tmp, "--name", "raised", "--", "--agent", "claude", "--model", "claude-opus-5-5", "--effort", "high"], false)
    assert.equal(raised.code, 1, both(raised))
    assert.match(raised.stderr, /후보 밖/)
  })

  // 정리와 PR 갈무리는 기록의 기준 브랜치로 머지됐는지 본다
  const recordedLaunch = () => JSON.parse(readFileSync(join(tmp, ".orch/state/launched-workers/ctx_1.json"), "utf8"))

  test("같은 터미널에 다시 이은 worker 의 기록에 앞 기록의 계정과 기준 브랜치를 물려준다", async () => {
    select()
    recordLaunch(tmp, prior({ account: "account_1", base: "release/1" }))
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_new", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--task", "task_1", "--", "--terminal", "term_new"], false)
    assert.equal(r.code, 0, both(r))
    assert.deepEqual([recordedLaunch().account, recordedLaunch().base], ["account_1", "release/1"])
  })

  test("앞 worker 를 이어 맡은 띄우기는 그 뒤 지시서의 pr_base 가 바뀌었어도 워크트리가 갈라진 기준 브랜치를 남긴다", async () => {
    cloudSpec(tmp, "spec", { lines: ["branch: feat/a", "pr_base: design/x"] })
    recordLaunch(tmp, prior({ base: "release/1" }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--task", "task_1", "--origin", "returned", "--continued-from", "ctx_old"], false)
    assert.equal(r.code, 0, both(r))
    assert.equal(recordedLaunch().base, "release/1")
  })

  for (const mode of ["task-retry", "resume-terminal", "terminal"] as const) {
    test(`옛 선택 줄의 행 누락은 이미 띄운 지시서의 ${mode} 경로에서 호환한다`, async () => {
      select()
      writeFileSync(spec, readFileSync(spec, "utf8").replace("행: impl-explore.", ""))
      env.GIT_CEILING_DIRECTORIES = dirname(tmp)
      gitCommand(["init", "-q", "-b", "main", tmp])
      writeFileSync(join(tmp, ".gitignore"), "*\n")
      writeFileSync(join(tmp, ".git", "info", "exclude"), "!/.gitignore\n")
      gitCommand(["-C", tmp, "add", "-A"])
      gitCommand(["-C", tmp, "commit", "-qm", "initial"])
      gitCommand(["-C", tmp, "update-ref", "refs/remotes/origin/main", "HEAD"])
      recordHistory(tmp, prior({ spec }))
      delete env[FAKE_LINT_ENV]
      const terminal = mode === "resume-terminal" ? "term_new" : "term_old"
      state({ next_ids: ["ctx_1"], terminals: mode === "task-retry" ? [] : [{ handle: terminal, worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
      const args =
        mode === "terminal"
          ? ["--worktree", worktree, "--", "--terminal", terminal]
          : mode === "resume-terminal"
            ? ["--repo", tmp, "--task", "task_1", "--", "--terminal", terminal]
            : ["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"]
      const r = await launch(args, false)
      assert.equal(r.code, 0, both(r))
      const recorded = readFileSync(join(tmp, ".orch/state/launch-history.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .at(-1)
      assert.equal(recorded.row, null)
      assert.equal(recorded.retry_of, "ctx_old")
    })
  }

  for (const mode of ["task-retry", "resume-terminal", "terminal"] as const) {
    test(`이전 effort 그대로 ${mode} 하면 새 규칙으로 기존 작업을 막지 않는다`, async () => {
      select()
      writeFileSync(spec, readFileSync(spec, "utf8").replace("행: impl-explore.", "행: impl-planned."))
      recordHistory(mode === "terminal" ? worktree : tmp, prior({ spec }))
      state({ next_ids: ["ctx_1"], terminals: mode === "task-retry" ? [] : [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
      const args =
        mode === "terminal"
          ? ["--worktree", worktree, "--", "--terminal", "term_old"]
          : mode === "resume-terminal"
            ? ["--repo", tmp, "--task", "task_1", "--", "--terminal", "term_old"]
            : ["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"]
      const r = await launch(args, false)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /LAUNCHED ctx_1/)
    })
  }

  test("재시도에서 effort 를 바꾸면 행의 worker 와 다시 대조한다", async () => {
    select("codex", "gpt-6.1-sol", "high")
    recordHistory(tmp, prior({ spec }))
    const r = await launch(["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "high"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /의 worker: codex gpt-6\.2-sol effort medium/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("옛 지시서라도 모델을 바꿔 재시도하면 행이 필요하다", async () => {
    select("claude", "claude-sonnet-5-5", "medium")
    writeFileSync(spec, readFileSync(spec, "utf8").replace("행: impl-explore.", ""))
    recordHistory(tmp, prior({ spec }))
    const r = await launch(["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "claude", "--model", "claude-sonnet-5-5", "--effort", "medium"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /행/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  for (const change of ["effort", "spec"] as const) {
    test(`옛 선택 줄도 ${change}를 바꿔 재시도하면 행이 필요하다`, async () => {
      select("codex", "gpt-6.1-sol", change === "effort" ? "high" : "medium")
      writeFileSync(spec, readFileSync(spec, "utf8").replace("행: impl-explore.", ""))
      recordHistory(tmp, prior({ spec: change === "spec" ? join(tmp, "previous-spec.md") : spec }))
      const r = await launch(
        ["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", change === "effort" ? "high" : "medium"],
        "bash",
        false,
      )
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /행/)
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    })
  }

  test("이력의 마지막 손상 줄은 경고하고 정상 dispatch 로 다시 띄운다", async () => {
    select("claude", "claude-opus-5-5", "high", "후보 밖: 사용자가 지정한 모델.")
    recordHistory(tmp, prior({ agent: "claude", model: "claude-opus-5-5" }))
    const file = join(tmp, ".orch/state/launch-history.jsonl")
    writeFileSync(file, readFileSync(file, "utf8") + '{"dispatch":')
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "claude", "--model", "claude-opus-5-5", "--effort", "high"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /LAUNCH-HISTORY-SKIP/)
    assert.match(readFileSync(file, "utf8"), /"dispatch":"ctx_1"/)
    assert.equal(launchHistory(tmp).at(-1)?.dispatch, "ctx_1")
  })

  test("이전 dispatch 의 터미널이 열려 있으면 다른 에이전트를 같은 워크트리에 띄우지 않는다", async () => {
    select()
    recordHistory(tmp, prior())
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--task", "task_1", "--retry-of", "ctx_old", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(both(r), /터미널이 남아 있다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("모델 없는 옛 Launch 가 있어도 새 Opus 선택은 후보 밖 이유로 띄운다", async () => {
    select("claude", "claude-opus-5-5", "high", "후보 밖: 사용자가 지정한 모델.")
    recordLaunch(worktree, { dispatch: "ctx_old", terminal: null, worktree, run: null })
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "claude", "--model", "claude-opus-5-5", "--effort", "high"], false)
    assert.equal(r.code, 0, both(r))
  })
})

describe("띄우기", () => {
  function yamlLaunchSpec(task: string): string {
    return [
      "---",
      "version: 1",
      "kind: work",
      "branch: feat/fake",
      `common: "${join(tmp, "spec-common.md")}"`,
      "paths: [src/fixture.ts]",
      "worker: {agent: codex, model: m, effort: 기본, row: impl-planned, outside: 테스트 조합, reason: 테스트}",
      "board: {id: work-board-id}",
      "loop: {none: 테스트}",
      "permissions: [pr-create]",
      "pr_base: main",
      "---",
      "# 시작 경로 확인",
      "## 할 일",
      task,
    ].join("\n")
  }

  test("새 워크트리를 만들고 첫 지시 줄에 허락을 싣는다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "feat", "--base", "develop", "--run", "run_x", "--", "--agent", "codex", "--model", "m"])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("make"), [`make --repo ${tmp} --spec ${spec} --name feat --base develop`])
    const start = lines("orca orchestration worker-start")[0]
    assert.ok(start.includes("--run run_x --spec 지시서 "), start)
    assert.ok(start.includes("push 와 draft PR 생성은 사용자가 허락했다."), start)
    assert.ok(start.includes(`--worktree path:${tmp}/new --agent codex --model m`), start)
    assert.ok(r.stdout.trimEnd().endsWith(`LAUNCHED ctx_1 ${tmp}/new`), r.stdout)
  })

  test("새 형식 지시서의 시작 메시지에 허락과 배정한 PR 본문 위치를 함께 싣는다", async () => {
    writeFileSync(spec, yamlLaunchSpec("검증한다."))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "feat", "--run", "run_x", "--", "--agent", "codex", "--model", "m"])
    assert.equal(r.code, 0, both(r))
    const start = lines("orca orchestration worker-start")[0]
    assert.match(start, /사용자가 다음 동작을 허락했다\. 이 작업의 PR 생성\(base main\)과 그 PR 본문 수정/)
    assert.match(start, /orch paths tmp.*pr-body-new\.md.*data\/work-board-id\//)
  })

  test("올바르지 않은 YAML이나 직접 지정한 출력 경로는 워크트리를 만들기 전에 거절한다", async () => {
    for (const [body, message] of [
      ["---\nversion: 1\n", /1: 프론트매터:.*닫는/],
      [yamlLaunchSpec("PR 본문을 `pr-body-manual.md`에 쓴다."), /\d+: 작업 경로:/],
    ] as const) {
      writeFileSync(spec, body)
      const result = await launch(["--repo", tmp, "--name", "feat", "--lint-ack", "테스트", "--", ...CODEX])
      assert.equal(result.code, 5, both(result))
      assert.match(both(result), message)
      assert.deepEqual(lines("make"), [])
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    }
  })

  test("--resume-remote 를 워크트리 만들기에 넘긴다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "feat", "--resume-remote", "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("make")[0].includes("--resume-remote"))
  })

  describe("원격 브랜치와 --resume-remote 의 어긋남", () => {
    // origin 에 feat/a 를 둔 저장소를 만들고 지시서 브랜치를 branch 로 둔다
    function projWithRemote(branch: string): string {
      const origin = join(tmp, "origin.git")
      const proj = join(tmp, "proj")
      gitCommand(["init", "-q", "--bare", origin])
      gitCommand(["init", "-q", "-b", "main", proj])
      gitCommand(["-C", proj, "commit", "-q", "--allow-empty", "-m", "i"])
      gitCommand(["-C", proj, "remote", "add", "origin", origin])
      assert.equal(gitCommand(["-C", proj, "push", "-q", "origin", "HEAD:refs/heads/main"]).code, 0)
      assert.equal(gitCommand(["-C", proj, "push", "-q", "origin", "HEAD:refs/heads/feat/a"]).code, 0)
      writeFileSync(spec, `${readFileSync(spec, "utf8")}브랜치: \`${branch}\`\n`)
      return proj
    }

    test("원격에 이미 있는 브랜치를 --resume-remote 없이 띄우면 대기열에 넣기 전에 거부하고 고칠 명령을 보인다", async () => {
      const proj = projWithRemote("feat/a")
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--repo", proj, "--name", "feat", "--", ...CODEX])
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /^거부: 원격 브랜치 origin\/feat\/a 가 이미 있는데 --resume-remote 가 없다/m)
      assert.match(r.stderr, /worker launch --spec \S+ --repo \S+ --name feat --resume-remote -- /)
      assert.doesNotMatch(r.stdout, /LAUNCH-QUEUED/)
      assert.deepEqual(lines("make"), [])
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    })

    lockTest("기다리는 동안 같은 브랜치가 원격에 생겼으면 대기열이 다시 부른 띄우기도 워크트리를 만들기 전에 거부한다", async () => {
      const proj = projWithRemote("feat/b")
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      env.ORCH_CAPACITY_FORCE = "memory"
      const queued = await launch(["--repo", proj, "--name", "feat", "--", ...CODEX])
      assert.match(queued.stdout, /^LAUNCH-QUEUED /m, both(queued))
      gitCommand(["-C", proj, "push", "-q", "origin", "HEAD:refs/heads/feat/b"])
      env.ORCH_CAPACITY_FORCE = "open"
      env[REPLAY_ID] = withWorldGit(() => launchWaits(proj))[0].id
      const r = await launch(["--repo", proj, "--name", "feat", "--", ...CODEX])
      delete env[REPLAY_ID]
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /^거부: 원격 브랜치 origin\/feat\/b 가 이미 있는데/m)
      assert.deepEqual([lines("make"), lines("orca orchestration worker-start")], [[], []])
    })

    test("원격에 없는 브랜치를 --resume-remote 로 띄우면 바로 거부하고 옵션을 뺀 명령을 보인다", async () => {
      const proj = projWithRemote("feat/b")
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--repo", proj, "--name", "feat", "--resume-remote", "--", ...CODEX])
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /^거부: 이어 받을 원격 브랜치 origin\/feat\/b 가 없다/m)
      assert.match(r.stderr, /worker launch --spec \S+ --repo \S+ --name feat -- /)
      assert.deepEqual(lines("make"), [])
      // 줄여 쓴 옵션(--resume-rem)도 고친 명령에서 빠진다
      const short = await launch(["--repo", proj, "--name", "feat", "--resume-rem", "--", ...CODEX])
      assert.equal(short.code, 1, both(short))
      assert.match(short.stderr, /worker launch --spec \S+ --repo \S+ --name feat -- /)
      assert.doesNotMatch(short.stderr.split("\n")[1], /--resume-rem/)
    })

    test("원격 브랜치가 있고 --resume-remote 를 주면 그대로 워크트리 만들기로 간다", async () => {
      const proj = projWithRemote("feat/a")
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--repo", proj, "--name", "feat", "--resume-remote", "--", ...CODEX])
      assert.equal(r.code, 0, both(r))
      assert.ok(lines("make")[0].includes("--resume-remote"))
    })
  })

  test("선택 옵션을 따로인 낱말로 넘긴다", async () => {
    // zsh 는 ${run:+--run "$run"} 를 나누지 않아 worker-start 가 Unknown flag --run run_x 로 실패한 일이 있다
    passRealLint()
    rmSync(join(tmp, "new"), { recursive: true, force: true })
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "feat", "--base", "develop", "--run", "run_x", "--watch", "1", "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("make"), [`make --repo ${tmp} --spec ${spec} --name feat --base develop`])
    const [first] = lines("orca orchestration worker-start")
    assert.ok(first.startsWith("orca orchestration worker-start --run run_x --spec "), first)
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("--run 과 --base 가 없으면 빈 낱말을 넘기지 않는다", async () => {
    passRealLint()
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "feat", "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("make"), [`make --repo ${tmp} --spec ${spec} --name feat`])
    assert.ok(lines("orca orchestration worker-start")[0].startsWith("orca orchestration worker-start --spec "))
  })

  test("--worktree 는 path: 접두를 받는다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", `path:${worktree}`, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("orca orchestration worker-start")[0].includes(`--worktree path:${worktree} --agent claude`))
    assert.match(lines("orca orchestration worker-start")[0], /지시서 .*\/\.orch\/worker-specs\/[^ ]+\.md 를 끝까지 읽고/)
    assert.doesNotMatch(lines("orca orchestration worker-start")[0], new RegExp(`지시서 ${spec} 를`))
    assert.ok(lines("orca orchestration worker-start")[0].includes(`원본 지시서 경로(정리용): ${JSON.stringify(spec)}`))
    assert.ok(r.stdout.trimEnd().endsWith(`LAUNCHED ctx_1 ${worktree}`), r.stdout)
  })

  test("워크트리를 만든 뒤 실패하면 이어 띄우는 명령을 알린다", async () => {
    passRealLint()
    state({ start_fails: true, terminals: [{ handle: "term_left", title: "codex hooks review", worktreePath: `${tmp}/new` }] })
    const r = await launch(["--repo", tmp, "--name", "feat", "--run", "run_x", "--", "--agent", "codex", "--model", "gpt 6"])
    assert.equal(r.code, 1, both(r))
    assert.ok(r.stderr.includes(`워크트리는 남아 있다: ${tmp}/new`), r.stderr)
    // 사람이 그대로 붙여 넣는 명령이라 실행 규칙의 꼴(node 와 경고 끄기, 이 파일의 절대경로)이다
    const hint = `  node --disable-warning=ExperimentalWarning ${SCRIPT} --spec ${spec} --worktree ${tmp}/new --run run_x -- --agent codex --model 'gpt 6'`
    assert.ok(r.stderr.split("\n").includes(hint), r.stderr)
    assert.match(r.stderr, /term_left codex hooks review/)
  })

  test("worker-start 가 성공한 뒤의 실패는 이어 띄우는 명령을 알리지 않는다", async () => {
    // dispatch 가 이미 떠 있으면 --worktree 로 다시 띄우라고 하지 않는다. 같은 일의 task 가 하나 더 생긴다
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("worktree_creating") } })
    const r = await launch(["--repo", tmp, "--name", "feat", "--watch", "1", "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stderr, /워크트리는 남아 있다/)
  })

  test("기존 워크트리의 실패와 성공은 이어 띄우는 명령을 알리지 않는다", async () => {
    state({ start_fails: true })
    let r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stderr, /워크트리는 남아 있다/)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    r = await launch(["--repo", tmp, "--name", "feat", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /워크트리는 남아 있다/)
  })

  test("worktree_creating 에서 시간이 넘으면 멈춤만 알리고 abandon 과 재시도를 하지 않는다", async () => {
    gitCommand(["init", "-q", "-b", "feat/x", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("worktree_creating") } })
    const r = await launch(["--worktree", worktree, "--watch", "3", "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.deepEqual(lines("orca orchestration worker-abandon"), [])
    assert.equal(lines("orca orchestration worker-start").length, 1)
    assert.match(r.stdout, /^STALLED-START ctx_1 worktree_creating watch=3s,no-signs-of-life terminal=- screen=unavailable\. 다음: /m)
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
    const rows = JSON.parse(readFileSync(join(worktree, ".orch/state/work-assignments.json"), "utf8"))
    assert.equal(rows[0].first_started_at, undefined)
    assert.equal(rows[0].pending.receipt.dispatch, "ctx_1")
    assert.equal(rows[0].pending.receipt.task, "task_1")
  })

  test("worktree_creating 이어도 heartbeat 가 있으면 abandon 하지 않고 LAUNCHED 다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: { ...shown("worktree_creating"), dispatch: { lastHeartbeatAt: "2026-11-02T08:00:00Z" } } } })
    const r = await launch(["--worktree", worktree, "--watch", "1", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration worker-abandon"), [])
    assert.equal(lines("orca orchestration worker-start").length, 1)
    assert.match(r.stdout, /ctx_1 단계는 worktree_creating 지만 일하는 흔적이 있어\(heartbeat 2026-11-02T08:00:00Z\) 다시 띄우지 않는다/)
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  test("worktree_creating 이어도 워크트리가 바뀌었으면 abandon 하지 않는다", async () => {
    gitCommand(["init", "-q", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    // 가짜 worker-show 가 불릴 때 워크트리에 파일이 생긴 것처럼, 첫 worker-show 앞에 미리 바꿔 둘 수 없어 단계 목록을 길게 둔다
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("worktree_creating") }, touch: join(worktree, "made-by-worker.txt") })
    const r = await launch(["--worktree", worktree, "--watch", "1", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration worker-abandon"), [])
    assert.match(r.stdout, /일하는 흔적이 있어\(워크트리 변경\)/)
  })

  for (const sample of [
    { screen: ["›"], state: "idle", stalled: true },
    { screen: undefined, state: "unknown", stalled: true },
    { screen: ["• Working (1s • esc to interrupt)"], state: "working", stalled: false },
    { screen: ["Do you want to proceed?"], state: "permission", stalled: false },
  ])
    test(`시작 확인 화면 ${sample.state} 의 관측을 남기고 자동 포기하지 않는다`, async () => {
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: { ...shown("worktree_creating"), worker: { agentTerminalHandle: "term_wait" } } }, screen: sample.screen })
      const r = await launch(["--worktree", worktree, "--watch", "1", "--", ...CLAUDE])
      assert.equal(r.code, sample.stalled ? 1 : 0, both(r))
      if (sample.stalled) {
        assert.match(r.stdout, new RegExp(`^STALLED-START ctx_1 worktree_creating .*terminal=term_wait screen=${sample.state}\\. 다음: `, "m"))
        assert.doesNotMatch(r.stdout, /LAUNCHED/)
      } else {
        assert.match(r.stdout, /LAUNCHED ctx_1/)
        assert.match(r.stdout, new RegExp(`터미널 화면 ${sample.state}`))
      }
      assert.deepEqual(lines("orca orchestration worker-abandon"), [])
      assert.equal(lines("orca orchestration worker-start").length, 1)
    })

  test("줄인 보기의 stage 키도 단계로 읽는다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: { flat: "input_accepted" } } })
    const r = await launch(["--worktree", worktree, "--watch", "3", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /ctx_1 단계: input_accepted/)
  })

  test("지켜보는 동안 단계가 넘어가면 그대로 둔다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("worktree_creating", "agent_starting") } })
    const r = await launch(["--worktree", worktree, "--watch", "5", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lines("orca orchestration worker-abandon"), [])
    assert.match(r.stdout, /ctx_1 단계: agent_starting/)
  })

  describe("띄운 worker 의 기록", () => {
    const recordOf = (dispatch: string) => join(worktree, ".orch/state/launched-workers", `${dispatch}.json`)

    for (const sample of prReadyCases)
      test(`${sample.name}의 PR 준비 필요 여부를 기록한다`, async () => {
        writeFileSync(spec, readFileSync(spec, "utf8") + "\n" + sample.text)
        state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
        const r = await launch(["--spec", spec, "--worktree", worktree, "--watch", "0", "--", ...CLAUDE])
        assert.equal(r.code, 0, both(r))
        const entry = JSON.parse(readFileSync(recordOf("ctx_1"), "utf8"))
        assert.equal(entry.completion, sample.skip ? "none" : undefined)
        assert.equal(launchHistory(worktree).at(-1)?.completion, entry.completion)
      })

    test("--no-pr 는 정리 기록과 영구 이력에 PR 없는 작업을 남긴다", async () => {
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: { ...shown("input_accepted"), worker: { agentTerminalHandle: "term_w" } } } })
      const r = await launch(["--spec", spec, "--worktree", worktree, "--run", "run_a", "--no-pr", "--watch", "0", "--", ...CLAUDE])
      assert.equal(r.code, 0, r.stderr + r.stdout)
      const entry = JSON.parse(readFileSync(join(worktree, ".orch", "state", "launched-workers", "ctx_1.json"), "utf8"))
      assert.equal(entry.completion, "none")
      const history = readFileSync(join(worktree, ".orch", "state", "launch-history.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      assert.equal(history.at(-1).completion, "none")
    })

    test("LAUNCHED 뒤 dispatch, Task, 터미널, 워크트리, 브랜치, 지시서를 상태 폴더에 남긴다", async () => {
      const init = gitCommand(["init", "-q", "-b", "feature/record", worktree])
      assert.equal(init.code, 0, init.stderr)
      state({
        next_ids: ["ctx_1"],
        dispatches: { ctx_1: { ...shown("input_accepted"), worker: { agentTerminalHandle: "term_w" } } },
      })
      const r = await launch(["--worktree", worktree, "--run", "run_a", "--", ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      const { main_guard, work_id, ...saved } = JSON.parse(readFileSync(recordOf("ctx_1"), "utf8"))
      assert.equal(main_guard.main, null)
      assert.equal(main_guard.target_repo, worktree)
      assert.match(work_id, /^[a-f0-9-]{36}$/)
      assert.equal(launchHistory(worktree)[0].work_id, work_id)
      assert.deepEqual(saved, {
        opens_pr: true,
        dispatch: "ctx_1",
        task: "task_1",
        terminal: "term_w",
        branch: "feature/record",
        worktree,
        run: "run_a",
        spec: resolve(spec),
        agent: "claude",
        model: "m",
        effort: null,
        effective: {
          candidateOverride: { row: "impl-planned", agent: "claude", model: "m", effort: "기본", reason: "실행 경로 테스트용 가짜 모델" },
          requested: { agent: "claude", model: "m", effort: null },
          model_unverified: true,
        },
        experiment: null,
      })
    })

    test("시간 초과도 재개용 기록을 남기고 같은 Task 의 워크트리를 다시 찾는다", async () => {
      const board = join(worktree, ".orch/board.json")
      mkdirSync(dirname(board), { recursive: true })
      writeFileSync(board, JSON.stringify({ items: [] }))
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("worktree_creating") } })
      const r = await launch(["--worktree", worktree, "--watch", "3", "--", ...CLAUDE])
      assert.equal(r.code, 1, both(r))
      assert.ok(existsSync(recordOf("ctx_1")))
      assert.ok(!existsSync(recordOf("ctx_2")))
      assert.ok(!existsSync(join(worktree, ".orch/state/launch-history.jsonl")))
      assert.equal(JSON.parse(readFileSync(board, "utf8")).items[0].status, "doing")
      resetLog()
      // 사용자가 포기를 결정해 기존 dispatch 를 정리한 뒤 ready Task 를 다시 띄우는 상황이다.
      state({ next_ids: ["ctx_2"], dispatches: { ctx_2: shown("input_accepted") } })
      // 첫 띄우기는 git 저장소가 아닌 워크트리로 기록을 남기므로, 다시 띄우기 직전에 --repo 로 줄 수 있게 만든다
      gitRepo(worktree)
      const resumed = await launch(["--repo", worktree, "--task", "task_1", "--", ...CLAUDE])
      assert.equal(resumed.code, 0, both(resumed))
      assert.match(lines("orca orchestration worker-start")[0], /--task task_1 --worktree path:/)
      assert.doesNotMatch(lines("orca orchestration worker-start")[0], /--retry-of/)
      assert.ok(existsSync(recordOf("ctx_2")))
    })

    test("--terminal 이어 쓰기는 그 터미널을 기록한다", async () => {
      state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"])
      assert.equal(r.code, 0, both(r))
      assert.equal(JSON.parse(readFileSync(recordOf("ctx_1"), "utf8")).terminal, "term_old")
    })

    test("기존 활성 터미널은 맥 상태가 닫히고 상한에 차도 이어 쓴다", async () => {
      env.ORCH_CAPACITY_FORCE = "memory"
      writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ capacity: { worker_max: 1 } }))
      state({
        capacity_runs: [{ id: "other_run" }],
        workers: [{ dispatchId: "ctx_old", workerState: "ready", agentTerminalHandle: "term_old" }],
        next_ids: ["ctx_1"],
        terminals: [{ handle: "term_old", worktreePath: worktree }],
        dispatches: { ctx_1: shown("input_accepted") },
      })
      const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
      assert.match(lines("orca orchestration worker-start")[0], /--terminal term_old/)
    })

    test("기록하지 못해도 LAUNCHED 와 종료 코드는 그대로다", async () => {
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      mkdirSync(join(worktree, ".orch", "state"), { recursive: true })
      writeFileSync(join(worktree, ".orch", "state", "launched-workers"), "폴더가 아니라 파일이다")
      const r = await launch(["--worktree", worktree, "--", ...CODEX])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /LAUNCHED ctx_1/)
      assert.match(r.stderr, /띄운 worker 를 기록하지 못했다/)
    })
  })

  test("worker-start 의 오류 code 와 message 를 한 줄로 낸다", async () => {
    state({ start_error_obj: { code: "invalid_argument", message: "Agent claude model haiku does not support effort low." } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "claude", "--model", "haiku", "--effort", "low"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^worker-start 오류: invalid_argument: Agent claude model haiku does not support effort low\.$/m)
  })

  test("실패한 worker-start 는 다시 띄우지 않는다", async () => {
    state({ start_fails: true })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })
})

describe("Orca 의 워크트리 인식", () => {
  test("Orca 에 등록되지 않은 저장소면 번호 예약과 워크트리를 만들기 전에 등록 명령을 안내하고 멈춘다", async () => {
    gitRepo(worktree)
    writeFileSync(spec, "# 일\n\n브랜치: `feat/x`\n허락: push 는 허락했다.\n번호 예약: sql analysis-api x\n")
    const reserve = join(tmp, "reserve.sh")
    shellScript(reserve, () => {
      appendFileSync(log, "reserve 호출\n")
      return result(0)
    })
    env.RESERVE_MIGRATION = reserve
    state({ next_ids: ["ctx_1"], repo_missing: true })
    const r = await launch(["--repo", worktree, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /저장소가 Orca 에 등록되지 않았다/)
    assert.ok(r.stderr.includes(`orca repo add --path ${worktree}`), r.stderr)
    assert.deepEqual(lines("make "), [])
    assert.deepEqual(lines("reserve "), [])
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    assert.ok(!readFileSync(spec, "utf8").includes("orch-reserved"))
  })

  test("워크트리를 만드는 명령이 실패로 끝났으면 경로를 냈어도 그 자리에 시작하지 않는다", async () => {
    gitRepo(worktree)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    shellScript(env.MAKE_WORKTREE!, () => ({ code: 1, stdout: `${worktree}\n`, stderr: "설정 파일을 복사하지 못했다", timedOut: false }))
    const r = await launch(["--repo", worktree, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /설정 파일을 복사하지 못했다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("등록 여부를 읽지 못하면 경고하고 띄운다", async () => {
    gitRepo(worktree)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, repo_show_fails: true })
    const r = await launch(["--repo", worktree, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /등록됐는지 확인하지 못해 그대로 진행한다/)
    assert.equal(lines("make ").length, 1)
  })

  test("orca worktree list 에 보일 때까지 기다린다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, worktree_lists: [[], [], [worktree]] })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(lines("orca worktree list").length, 3)
    assert.match(r.stderr, /알아보기까지 2초 기다렸다/)
  })

  test("기다린 초는 옛 명령의 :g 꼴로 낸다", async () => {
    // 0.1 을 세 번 더하면 0.30000000000000004 다. 옛 명령은 0.3 으로 냈다
    env.LAUNCH_WT_POLL = "0.1"
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, worktree_lists: [[], [], [], [worktree]] })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /^Orca 가 워크트리를 알아보기까지 0\.3초 기다렸다$/m)
  })

  test("끝까지 보이지 않으면 띄우지 않고 멈춘다", async () => {
    state({ next_ids: ["ctx_1"], worktree_lists: Array.from({ length: 20 }, () => []) })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /Orca 가 워크트리를 알아보지 못했다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("알아보지 못하면 표시 설정과 사용자 조치를 알린다", async () => {
    const repo = join(tmp, "proj")
    const git = (...args: string[]) => assert.equal(gitCommand(args).code, 0, args.join(" "))
    git("init", "-q", repo)
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", "i")
    const wt = join(tmp, "elsewhere", "x")
    git("-C", repo, "worktree", "add", "-q", "-b", "b", wt)
    state({ next_ids: ["ctx_1"], worktree_lists: Array.from({ length: 20 }, () => []), visibility: "hide" })
    const r = await launch(["--worktree", wt, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.ok(r.stderr.includes(`만든 경로: ${wt}`), r.stderr)
    assert.match(r.stderr, /externalWorktreeVisibility: hide/)
    assert.ok(r.stderr.includes(`orca repo set --repo path:${repo} --external-worktree-visibility show`), r.stderr)
    assert.deepEqual(lines("orca repo set"), [])
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("selector_not_found 는 한 번 다시 부른다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, start_errors: ["selector_not_found"] })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(lines("orca orchestration worker-start").length, 2)
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  test("잘못된 인자로 Task 생성 전에 거절되면 같은 최초 배정으로 다시 시작한다", async () => {
    gitCommand(["init", "-q", "-b", "feat/x", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    state({ start_error_obj: { code: "invalid_argument", message: "지원하지 않는 인자" } })
    const refused = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(refused.code, 1, both(refused))
    const file = join(worktree, ".orch/state/work-assignments.json")
    const [before] = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(before.pending, undefined)
    assert.equal(before.first_started_at, undefined)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const resumed = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(resumed.code, 0, both(resumed))
    const [after] = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(after.work_id, before.work_id)
    assert.equal(after.first_dispatch, "ctx_1")
  })

  test("오류 메시지에만 워크트리 선택 오류 이름이 있으면 배정은 해제하고 자동 재시도는 하지 않는다", async () => {
    gitCommand(["init", "-q", "-b", "feat/x", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    state({ start_error_obj: { code: "unexpected_error_code", message: "selector_not_found 문자열을 포함한 새 오류" } })
    const result = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(result.code, 1, both(result))
    const [saved] = JSON.parse(readFileSync(join(worktree, ".orch/state/work-assignments.json"), "utf8"))
    assert.equal(saved.pending, undefined)
    assert.equal(saved.first_started_at, undefined)
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("실패 응답에 생성된 Task 가 있으면 최초 배정을 확인 대기로 남긴다", async () => {
    gitCommand(["init", "-q", "-b", "feat/x", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    state({ start_fail_receipt: { error: { code: "invalid_argument" }, task: { id: "task_started" } } })
    const result = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(result.code, 1, both(result))
    const [saved] = JSON.parse(readFileSync(join(worktree, ".orch/state/work-assignments.json"), "utf8"))
    assert.ok(saved.pending)
  })

  test("selector_not_found 가 두 번이면 실패하고 다른 오류는 다시 부르지 않는다", async () => {
    state({ next_ids: ["ctx_1"], start_errors: ["selector_not_found", "selector_not_found"] })
    let r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.equal(lines("orca orchestration worker-start").length, 2)
    resetLog()
    state({ next_ids: ["ctx_1"], start_errors: ["agent_not_found"] })
    r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })
})

describe("시작 직전과 직후의 실패", () => {
  const starts = () => lines("orca orchestration worker-start")
  const once = { next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } }
  const assignments = () => JSON.parse(readFileSync(join(worktree, ".orch/state/work-assignments.json"), "utf8"))
  // 최초 배정은 브랜치가 있는 워크트리에서만 남는다
  const branched = () => {
    gitCommand(["init", "-q", "-b", "feat/x", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
  }
  const run = (...args: string[]) => launch(["--worktree", worktree, ...args, "--", ...CLAUDE])

  for (const [name, listed] of [
    ["실패 코드로 끝난다", () => result(1, JSON.stringify({ result: { worktrees: [{ path: worktree }] } }))],
    ["JSON 이 아니다", () => result(0, "잠깐의 오류")],
    ["목록 자리에 목록이 없다", () => result(0, JSON.stringify({ result: { worktrees: { path: worktree } } }))],
  ] as const)
    test(`Orca 의 워크트리 목록을 읽지 못하면 알아본 것으로 보지 않고 띄우지 않는다: ${name}`, async () => {
      state(once)
      orcaReply((args) => (args[0] === "worktree" && args[1] === "list" ? listed() : null))
      const r = await run()
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /Orca 가 워크트리를 알아보지 못했다/)
      assert.deepEqual(starts(), [])
    })

  test("없는 워크트리로 띄우면 폴더를 만들거나 worker 를 시작하지 않고 멈춘다", async () => {
    state(once)
    const missing = join(tmp, "new")
    const r = await launch(["--worktree", missing, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^워크트리가 없다: /m)
    assert.deepEqual([starts(), existsSync(missing)], [[], false])
  })

  test("worker-start 답에서 dispatch 를 읽지 못하면 떴다고 알리지 않고 확인 대기로 남긴다", async () => {
    branched()
    state(once)
    orcaReply((args) => (args[1] === "worker-start" ? result(0, JSON.stringify({ ok: true, result: { task: { id: "task_1" } } })) : null))
    const r = await run("--watch", "0")
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
    assert.match(r.stderr, /dispatch id 를 읽지 못했다/)
    assert.ok(assignments()[0].pending)
  })

  for (const [name, receipt] of [
    ["dispatchId", { dispatchId: "ctx_made" }],
    ["dispatch.id", { dispatch: { id: "ctx_made" } }],
    ["taskId", { taskId: "task_made" }],
    ["task.id", { task: { id: "task_made" } }],
  ] as const)
    test(`selector_not_found 라도 만든 실행이나 Task(${name})가 답에 있으면 다시 부르지 않고 같은 명령도 막는다`, async () => {
      branched()
      state({ ...once, start_fail_receipt: { error: { code: "selector_not_found" }, ...receipt } })
      const failed = await run()
      assert.equal(failed.code, 1, both(failed))
      assert.equal(starts().length, 1)
      assert.ok(assignments()[0].pending)
      state(once)
      const again = await run()
      assert.equal(again.code, 1, both(again))
      assert.equal(starts().length, 1)
    })

  for (const [name, receipt] of [
    ["만든 것이 답에 없다", {}],
    ["만든 dispatch 와 Task 가 답에 있다", { dispatchId: "ctx_made", taskId: "task_made" }],
  ] as const)
    test(`시간 안에 끝나지 않은 worker-start 는 오류 답이 있어도 시작하지 않은 것으로 보지 않고 같은 명령을 막는다: ${name}`, async () => {
      branched()
      state(once)
      let calls = 0
      orcaReply((args) => {
        if (args[1] !== "worker-start") return null
        calls++
        return { ...result(124, JSON.stringify({ ok: false, error: { code: "runtime_timeout" }, result: receipt })), timedOut: true }
      })
      const failed = await run()
      assert.equal(failed.code, 1, both(failed))
      assert.ok(assignments()[0].pending, both(failed))
      const again = await run()
      assert.equal(again.code, 1, both(again))
      assert.equal(calls, 1, both(again))
    })

  test("이어 띄우는 Task 의 selector_not_found 는 그 Task 만 답에 있으면 한 번 다시 부른다", async () => {
    gitRepo(worktree)
    recordHistory(worktree, {
      dispatch: "ctx_old",
      task: "task_1",
      run: null,
      terminal: null,
      worktree,
      branch: "main",
      at: "2026-11-05T00:00:00Z",
      title: "일",
      row: "impl-planned",
      agent: "claude",
      model: "m",
      effort: null,
      retry_of: null,
    })
    state(once)
    let calls = 0
    orcaReply((args) => (args[1] === "worker-start" && ++calls === 1 ? result(1, JSON.stringify({ ok: false, error: { code: "selector_not_found" }, result: { task: { id: "task_1" } } })) : null))
    const r = await launch(["--repo", worktree, "--task", "task_1", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(calls, 2)
  })

  // 이 컴퓨터의 동시 띄우기 자리
  const seat = () => {
    const dir = join(env.ORCH_MACHINE_DIR!, "worker-launch")
    const rows = readdirSync(dir).filter((name) => name.startsWith("start-"))
    return rows.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as { startedAt: number | null; dispatch: string | null })
  }

  test("worker-start 를 부르기 전에 멈춘 띄우기는 잡아 둔 동시 띄우기 자리를 돌려준다", async () => {
    let held = 0
    mkdirSync(join(worktree, ".orch/hooks"), { recursive: true })
    writeFileSync(join(worktree, ".orch/hooks/before-launch.ts"), "")
    hook("before-launch", () => {
      held = seat().length
      return { code: 1 }
    })
    state(once)
    const r = await run()
    assert.equal(r.code, 1, both(r))
    assert.deepEqual([starts().length, held, seat()], [0, 1, []])
  })

  test("맥의 동시 띄우기 자리는 worker-start 를 부르기 전에 시작한 것으로 적고, 뜨면 그 dispatch 를 적는다", async () => {
    state(once)
    let calling: ReturnType<typeof seat> = []
    orcaReply((args) => {
      if (args[1] === "worker-start") calling = seat()
      return null
    })
    const r = await run()
    assert.equal(r.code, 0, both(r))
    // 여기서 끊기면 시작했는지 모르므로 다음 띄우기가 이 자리를 비우지 않는다
    assert.deepEqual(
      calling.map((row) => [row.startedAt !== null, row.dispatch]),
      [[true, null]],
    )
    assert.deepEqual(
      seat().map((row) => row.dispatch),
      ["ctx_1"],
    )
  })

  // dispatch 와 Task 를 만든 뒤 첫 화면에서 멈춘 시작. Orca 는 뒤에 단계가 넘어갔다고 답한다
  const stoppedAtFirstScreen = (blockedReason: string) =>
    state({ ...once, start_fail_receipt: { taskId: "task_1", dispatchId: "ctx_1", failedStage: "awaiting_agent", blockedReason, launch: { terminalHandle: "term_1" } } })
  const launched = (dispatch: string) => withWorldGit(() => readLaunchImpl(worktree, dispatch))

  test("첫 화면에서 사람을 기다리는 worker 는 단계가 넘어간 것으로 보여도 떴다고 알리지 않고, 같은 일을 다시 띄우라고 안내하지 않는다", async () => {
    branched()
    stoppedAtFirstScreen("agent-trust-workspace")
    const r = await run()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^LAUNCH-WAITING-PERSON ctx_1 term_1 /m)
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
    assert.doesNotMatch(r.stderr, /--retry-of|다시 띄운다/)
  })

  test("사람의 선택으로 풀리지 않는 이유로 첫 화면에서 멈췄으면 사람 대기로 알리지 않고 같은 Task 로 다시 띄우는 명령을 낸다", async () => {
    branched()
    stoppedAtFirstScreen("agent-crashed")
    const r = await run()
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stdout, /LAUNCH-WAITING-PERSON|LAUNCHED/)
    assert.match(r.stderr, /--task task_1 --retry-of ctx_1/)
  })

  test("Task 만 만들고 dispatch 없이 실패한 시작은 앞 dispatch 가 빈 재시도 명령을 내지 않는다", async () => {
    branched()
    state({ ...once, start_fail_receipt: { error: { code: "start_failed", message: "거절" }, taskId: "task_1" } })
    const r = await run()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /worker-start 오류: start_failed/)
    assert.doesNotMatch(r.stderr, /--retry-of/)
  })

  test("다른 띄우기가 이미 맡은 작업이면 새로 만든 워크트리로 이어 띄우라고 안내하지 않는다", async () => {
    branched()
    state({ ...once, start_fail_receipt: { taskId: "task_1" } })
    const first = await run()
    assert.equal(first.code, 1, both(first))
    assert.ok(assignments()[0].pending)
    const made = join(tmp, "new")
    makeWorktree(made, ["init", "-q", "-b", "feat/x", made])
    state(once)
    const again = await launch(["--repo", worktree, "--name", "new", "--", ...CLAUDE])
    assert.equal(again.code, 1, both(again))
    assert.match(again.stderr, /최초 배정의 시작이 확인 중이거나 이미 시작했다/)
    assert.doesNotMatch(again.stderr, /--worktree 로 이어 띄운다/)
    assert.equal(starts().length, 1)
  })

  test("에이전트 없는 빈 셸만 남은 워크트리는 그 셸을 닫고 띄운다", async () => {
    state({ ...once, terminals: [{ handle: "term_shell", worktreePath: worktree, title: "Terminal 1" }] })
    command("lsof", () => result(0, `p4242\nn${worktree}\n`))
    command("ps", (argv) => (argv.includes("-axo") ? result(0, " 4242 1 -/bin/zsh\n") : argv.includes("-p") ? result(0, "node\n") : result()))
    orcaReply((args) => {
      if (args[0] !== "terminal" || args[1] !== "close") return null
      assert.equal(args[args.indexOf("--terminal") + 1], "term_shell")
      state(once)
      return result(0, JSON.stringify({ ok: true, result: {} }))
    })
    const r = await run()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^LAUNCH-SHELL term_shell /m)
    assert.equal(starts().length, 1)
  })

  test("Run 을 주지 않고 시작 확인을 건너뛰어도 worker-start 가 답한 Run 과 터미널을 기록해 다음 재시도와 정리가 찾는다", async () => {
    branched()
    state(once)
    orcaReply((args) =>
      args[1] === "worker-start" ? result(0, JSON.stringify({ ok: true, result: { dispatch: { id: "ctx_1", taskId: "task_1", runId: "run_made", assigneeHandle: "term_made" } } })) : null,
    )
    const r = await run("--watch", "0")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual([launched("ctx_1")?.run, launched("ctx_1")?.terminal], ["run_made", "term_made"])
  })

  for (const [name, next] of [
    ["같은 Task 를 다시 띄우면", () => launch(["--repo", worktree, "--task", "task_1", "--", ...CLAUDE])],
    ["같은 터미널에 이어 맡기면", () => launch(["--worktree", worktree, "--", "--terminal", "term_old"])],
  ] as const)
    test(`${name} 새 dispatch 를 앞 dispatch 에 이어, 앞 dispatch 를 적은 보드 줄이 새 worker 를 찾는다`, async () => {
      branched()
      state({ next_ids: ["ctx_old"], dispatches: { ctx_old: { ...shown("input_accepted"), worker: { agentTerminalHandle: "term_old" } } } })
      const first = await run()
      assert.equal(first.code, 0, both(first))
      state(once)
      const r = await next()
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(
        withWorldGit(() => followDispatch(worktree, "ctx_old")),
        ["ctx_old", "ctx_1"],
      )
    })

  // origin 에 닿지 못하는 컴퓨터
  const offline = () => command("git", (argv, opts) => (argv.includes("fetch") ? result(128, "", "fatal: unable to access: Could not resolve host: github.com\n") : gitCommand(argv.slice(1), opts)))

  test("대기열을 거치지 않은 띄우기는 origin 에 닿지 못해도 거절하지 않고 워크트리 만들기에 맡긴다", async () => {
    offline()
    state(once)
    const r = await launch(["--repo", tmp, "--name", "new", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(starts().length, 1)
  })

  lockTest("대기열이 있는 워크트리로 다시 부른 띄우기는 origin 에 닿지 못해도 시작한다", async () => {
    branched()
    env.ORCH_CAPACITY_FORCE = "memory"
    state(once)
    const queued = await run()
    assert.match(queued.stdout, /^LAUNCH-QUEUED /m, both(queued))
    env.ORCH_CAPACITY_FORCE = "open"
    env[REPLAY_ID] = withWorldGit(() => launchWaits(worktree))[0].id
    offline()
    const r = await run()
    delete env[REPLAY_ID]
    assert.equal(r.code, 0, both(r))
    assert.equal(starts().length, 1)
  })

  test("대기열에 넣는 띄우기는 --run 으로 준 Run 을 적어 그 Run 의 루프가 다시 띄운다", async () => {
    branched()
    env.ORCH_CAPACITY_FORCE = "memory"
    state(once)
    const r = await run("--run", "run_x")
    assert.match(r.stdout, /^LAUNCH-QUEUED /m, both(r))
    assert.equal(withWorldGit(() => launchWaits(worktree))[0].run, "run_x")
  })

  test("검사하는 사이 바뀐 계정의 한도 때문에 Claude 로 대체하면 그 프로필을 다시 확인하고, 갖춰지지 않았으면 워크트리를 만들지 않는다", async () => {
    gitRepo(worktree)
    writeFileSync(spec, "# 일\n허락: push\nworker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: impl-explore. 이유: 테스트.\n")
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    const claude = claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0)
    rmSync(join(env.ORCA_CLAUDE_PROFILES!, "claude-profile", "home", "settings.json"))
    const account = (providerAccountId: string) => ({ activeAccountId: null, systemDefault: { providerAccountId } })
    state({ ...once, accounts: { codex: account(CREATOR), claude }, account_schedule: { codex: [account("old-creator"), account(CREATOR)] } })
    const r = await launch(["--repo", worktree, "--name", "new"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: 선택된 Orca 의 Claude 프로필 claude-profile 에 settings\.json 가 없어/)
    assert.deepEqual([lines("make "), starts()], [[], []])
  })

  test("Orca 가 dispatch 를 running 으로 답하면 단계가 늦어도 일하는 것으로 본다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: { ...shown("worktree_creating"), dispatch: { status: "running" } } } })
    const r = await run("--watch", "1")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /일하는 흔적이 있어\(dispatch running\)/)
  })

  for (const broken of ["rev-parse", "status"])
    test(`시작을 확인하는 동안 워크트리를 읽지 못하면 워크트리 변경으로 보지 않는다: git ${broken} 실패`, async () => {
      branched()
      // 커밋 안 된 변경이 있어야 실패한 status 의 빈 출력이 앞과 달라진다
      writeFileSync(join(worktree, "left.txt"), "하던 일")
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("worktree_creating") } })
      command("git", (argv, opts) => {
        const failing = starts().length > 0 && argv[2] === worktree && (broken === "status" ? argv.at(-1) === "--porcelain" : argv.at(-1) === "HEAD")
        return failing ? result(128, "", "fatal: 읽지 못했다") : gitCommand(argv.slice(1), opts)
      })
      const r = await run("--watch", "1", "--dirty-ack", "이어 할 일")
      assert.equal(r.code, 1, both(r))
      assert.match(r.stdout, /^STALLED-START ctx_1 /m)
      assert.doesNotMatch(r.stdout, /LAUNCHED/)
    })

  test("화면을 읽은 답이 실패 코드면 일하는 화면이 담겨 있어도 흔적으로 보지 않는다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: { ...shown("worktree_creating"), worker: { agentTerminalHandle: "term_wait" } } } })
    orcaReply((args) => (args[1] === "read" ? result(1, JSON.stringify({ result: { terminal: { tail: ["• Working (1s • esc to interrupt)"] } } })) : null))
    const r = await run("--watch", "1")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STALLED-START ctx_1 .*screen=unknown/m)
  })
})

describe("클라우드에서 시작하기를 기다리는 작업의 보드 항목", () => {
  const start = () => launch(["--repo", tmp, "--name", "a", "--"], false)
  const items = () => JSON.parse(readFileSync(join(tmp, ".orch/board.json"), "utf8")).items as Record<string, unknown>[]
  const waits = () => withWorldGit(() => launchWaits(tmp))
  const wait = async (): Promise<string> => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    env.ORCH_CAPACITY_FORCE = "memory"
    cloudSpec(tmp, "spec", { lines: ["branch: feat/a", "cloud: true", "board: { new: true }"] })
    mkdirSync(join(tmp, ".orch"), { recursive: true })
    writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
    writeFileSync(join(tmp, ".orch/board.json"), JSON.stringify({ items: [] }))
    const done = await start()
    assert.match(done.stdout, /^LAUNCH-QUEUED /m, both(done))
    assert.deepEqual(
      items().map((item) => [item.id, item.status, item.branch]),
      [["a", "wait", "feat/a"]],
      both(done),
    )
    return waits()[0].id
  }

  lockTest("대기 목록에 넣을 때 만든 항목에, 맥에서 대신 뜬 worker 가 붙는다", async () => {
    env[REPLAY_ID] = await wait()
    env.ORCH_CAPACITY_FORCE = "open"
    const done = await start()
    delete env[REPLAY_ID]
    assert.match(done.stdout, /^LAUNCHED /m, both(done))
    const [item, ...rest] = items()
    assert.deepEqual([rest, item.id, item.status, item.branch], [[], "a", "doing", "feat/a"])
    assert.deepEqual(
      (item.workers as Record<string, unknown>[]).map((row) => [row.role, row.status]),
      [["impl", "working"]],
    )
  })

  lockTest("기다리는 사이 지시서의 board 를 고쳤으면 맥에서 뜬 worker 는 새로 지정한 항목에 붙고, 만들어 둔 항목은 없어진다", async () => {
    env[REPLAY_ID] = await wait()
    cloudSpec(tmp, "spec", { lines: ["branch: feat/a", "cloud: true", "board: { id: feat-b }"] })
    writeFileSync(join(tmp, ".orch/board.json"), JSON.stringify({ items: [...items(), { id: "feat-b", title: "원래 있던 일", status: "wait" }] }))
    env.ORCH_CAPACITY_FORCE = "open"
    const done = await start()
    delete env[REPLAY_ID]
    assert.match(done.stdout, /^LAUNCHED /m, both(done))
    assert.deepEqual(
      items().map((item) => [item.id, (item.workers as unknown[]).length]),
      [["feat-b", 1]],
    )
  })

  lockTest("대기열이 다시 부른 띄우기가 워크트리를 만들지 못해도 대기 항목이 남아 있으므로 보드 항목을 지우지 않는다", async () => {
    env[REPLAY_ID] = await wait()
    env.ORCH_CAPACITY_FORCE = "open"
    shellScript(env.MAKE_WORKTREE!, () => ({ code: 1, stdout: "", stderr: "디스크가 찼다", timedOut: false }))
    const done = await start()
    delete env[REPLAY_ID]
    assert.equal(done.code, 1, both(done))
    assert.deepEqual([waits().length, items().map((item) => [item.id, item.status])], [1, [["a", "wait"]]], both(done))
  })

  lockTest("같은 명령을 다시 불러 맥이 가져갔지만 worker 가 시작에 실패하면 대기 항목 없는 보드 항목을 남기지 않는다", async () => {
    await wait()
    await withWorldGit(() => editLaunchWaits(tmp, (rows) => void (rows[0].cloudFirst = true)))
    env.ORCH_CAPACITY_FORCE = "open"
    state({ start_fail_receipt: { taskId: "task_1", dispatchId: "ctx_1", failedStage: "agent_readiness" } })
    const done = await start()
    assert.equal(done.code, 1, both(done))
    assert.match(done.stderr, /^워크트리는 남아 있다: /m)
    assert.deepEqual([waits(), items()], [[], []], both(done))
  })

  lockTest("같은 명령을 다시 불러 맥이 가져갔지만 워크트리를 만들지 못하면 대기 항목과 보드 항목이 함께 없어진다", async () => {
    await wait()
    await withWorldGit(() => editLaunchWaits(tmp, (rows) => void (rows[0].cloudFirst = true)))
    env.ORCH_CAPACITY_FORCE = "open"
    shellScript(env.MAKE_WORKTREE!, () => ({ code: 1, stdout: "", stderr: "디스크가 찼다", timedOut: false }))
    const done = await start()
    assert.equal(done.code, 1, both(done))
    assert.match(done.stderr, /디스크가 찼다/)
    assert.deepEqual([waits(), items()], [[], []])
  })
})
