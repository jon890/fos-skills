// launch-worker.ts 의 리뷰 worker 준비, 중간 과정과 다시 열기, 마일스톤 단계, 보드 항목 제목, 모델과 effort 검사, worker 셸의 orch 판정을 가짜 orca 로 본다.
// Orca 에는 닿지 않는다.
// launch-worker.spec.ts 에서 나눈 파일이다. 공유 준비와 도우미는 launch-worker-world.ts 에 있다.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { recordHistory as recordHistoryImpl } from "../lib/launch/launch-history.ts"
import { launchWaits, REPLAY_ID } from "../lib/launch/launch-queue.ts"
import { readRetry } from "../lib/launch/launch-retry.ts"
import { STALE_START_MS } from "../lib/launch/work-assignment.ts"
import { claudeProfile, codexUsage, CREATOR } from "../../tests/fixtures/usage-limits.ts"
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
  makeWorktree,
  orcaReply,
  prepare,
  result,
  shown,
  spec,
  state,
  tmp,
  worktree,
  useLaunchWorld,
  withWorldGit,
} from "../../tests/helpers/launch-worker-world.ts"
import type { Launch } from "../../tests/helpers/launch-worker-world.ts"
import { test as lockTest } from "../../tests/helpers/lock-test.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../lib/github/port.ts"
import { reviewTarget } from "./launch-worker.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import { editCloudRecords } from "../lib/cloud/records.ts"
import { fakeSleeps } from "../../tests/helpers/fake-waits.ts"

useLaunchWorld()

const recordHistory = (...args: Parameters<typeof recordHistoryImpl>) => withWorldGit(() => recordHistoryImpl(...args))

describe("리뷰 worker 준비", () => {
  let proj: string
  let reviewWt: string
  let prHead: string
  const git = (...args: string[]): string => {
    const done = gitCommand(args)
    assert.equal(done.code, 0, `${args.join(" ")}: ${done.stderr}`)
    return done.stdout.trim()
  }

  // origin 에 main 과 PR head(refs/pull/5/head)를 두고, 지시서의 브랜치로 origin/main 위에 워크트리를 만드는 가짜 make-worktree
  beforeEach(() => {
    const origin = join(tmp, "origin.git")
    proj = join(tmp, "proj")
    reviewWt = join(tmp, "hookwt")
    git("init", "-q", "--bare", "-b", "main", origin)
    git("clone", "-q", origin, proj)
    git("-C", proj, "commit", "-q", "--allow-empty", "-m", "init")
    git("-C", proj, "push", "-q", "origin", "main")
    git("-C", proj, "commit", "-q", "--allow-empty", "-m", "pr 5")
    prHead = git("-C", proj, "rev-parse", "HEAD")
    git("-C", proj, "push", "-q", "origin", "HEAD:refs/pull/5/head")
    git("-C", proj, "reset", "-q", "--hard", "origin/main")
    env.MAKE_WORKTREE = join(tmp, "make-review-worktree.sh")
    makeWorktree(reviewWt, ["-C", proj, "worktree", "add", "-q", "-b", "review/pr-5", reviewWt, "origin/main"])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  })

  function reviewSpec(pr: number): void {
    writeFileSync(spec, `# PR #${pr} 리뷰\n\n리뷰 PR: #${pr}\n브랜치: \`review/pr-${pr}\`\n허락: 리뷰 회신까지 허락했다.\n`)
  }

  function config(value: Record<string, unknown>): void {
    mkdirSync(join(proj, ".orch"), { recursive: true })
    writeFileSync(join(proj, ".orch", "config.json"), JSON.stringify(value))
  }

  function launchReview(): Promise<Launch> {
    return launch(["--repo", proj, "--name", "review-pr-5", "--", ...CLAUDE])
  }

  test("리뷰 추첨에서 실제 구현 제공자를 빼고 남은 표 후보에 순위가 없어도 배정한다", async () => {
    const gh = new MemoryGitHub()
    gh.state.prs[5] = { headRefName: "feat/impl", url: "https://github.com/o/r/pull/5" }
    const codex = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
    const sonnet = { agent: "claude", model: "claude-sonnet-5-5", effort: "high" }
    const findImplementer = () => withGitHub(gh, () => withWorldGit(() => reviewTarget(proj, 5).agent))
    assert.equal(findImplementer(), null)
    recordHistory(proj, {
      dispatch: "ctx_impl",
      task: "task_impl",
      run: null,
      terminal: null,
      at: "2026-11-20T00:00:00.000Z",
      branch: "feat/impl",
      worktree,
      spec,
      title: "구현",
      ...codex,
      effective: sonnet,
      row: "impl-explore",
      retry_of: null,
    })
    assert.equal(findImplementer(), "claude")
    reviewSpec(5)
    appendFileSync(spec, "worker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: review. 이유: 다른 제공자.\n담당: `src/a.ts`\n## 할 일\n1. 검토한다\n")
    env.GITHUB_MEMORY = join(tmp, "memory.json")
    writeFileSync(env.GITHUB_MEMORY, JSON.stringify({ state: { prs: gh.state.prs } }))
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    writeFileSync(
      join(env.ORCH_MACHINE_DIR!, "routing-policy.json"),
      JSON.stringify({
        recalculated_at: 1,
        catalog: [sonnet, codex],
        rows: [
          {
            id: "review",
            default_candidate: sonnet,
            distribution: "ready",
            policy_version: "review",
            candidates: [
              { ...sonnet, rank: 1, ratio: 0.95 },
              { ...codex, rank: null, ratio: 0.05 },
            ],
          },
        ],
      }),
    )
    const result = await launch(["--repo", proj, "--name", "review-pr-5"], false)
    assert.equal(result.code, 0, both(result))
    const [work] = JSON.parse(readFileSync(join(proj, ".orch/state/work-assignments.json"), "utf8"))
    assert.equal(work.allocation.reason, "filtered")
    assert.deepEqual(work.allocation.shares, [{ ...codex, ratio: 1 }])
  })

  test("실제 모델을 확인하지 못한 구현은 띄울 때 고른 제공자가 구현했다고 단정하지 않는다", () => {
    const gh = new MemoryGitHub()
    gh.state.prs[5] = { headRefName: "feat/impl", url: "https://github.com/o/r/pull/5" }
    const implementer = () => withGitHub(gh, () => withWorldGit(() => reviewTarget(proj, 5).agent))
    const row = {
      task: "task_impl",
      run: null,
      terminal: null,
      branch: "feat/impl",
      worktree,
      spec,
      title: "구현",
      agent: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
      row: "impl-explore",
      retry_of: null,
    }
    recordHistory(proj, { ...row, dispatch: "ctx_1", at: "2026-11-20T00:00:00.000Z", effective: { model_unverified: true } })
    assert.equal(implementer(), null)
    recordHistory(proj, { ...row, dispatch: "ctx_2", at: "2026-11-21T00:00:00.000Z", effective: { agent: "claude", model_unverified: true } })
    assert.equal(implementer(), "claude")
  })

  const fable = { agent: "claude", model: "claude-fable-5-2", effort: "medium" }
  for (const scenario of [
    { name: "리뷰할 수 있는 제공자가 소진되면 구현 제공자의 한도가 남았어도 워크트리를 만들기 전에 멈춘다", extra: [], stops: true },
    { name: "지시서의 모델이 소진됐어도 대체할 모델이 있는 후보가 있으면 그 후보로 리뷰를 띄운다", extra: [{ ...fable, rank: null, ratio: 0.03 }] },
    { name: "앞서 저장한 배정이 지시서와 같은 모델이고 그 모델이 소진됐으면 띄울 수 있는 후보로 리뷰를 띄운다", extra: [{ ...fable, rank: null, ratio: 0.03 }], saved: "opus" },
    {
      name: "앞서 저장한 배정이 지시서와 다른 모델이고 그 모델이 소진됐으면 띄울 수 있는 후보로 리뷰를 띄운다",
      extra: [{ ...fable, rank: null, ratio: 0.03 }],
      saved: "opus",
      asks: fable,
    },
    {
      name: "저장한 배정과 다른 브랜치로 새로 추첨해도 소진된 지시서의 모델을 뽑지 않는다",
      extra: [{ ...fable, rank: null, ratio: 0.03 }],
      saved: "fable",
      branch: "review/pr-5-again",
    },
    { name: "표의 대체 모델이 행의 후보에 없어도 띄울 수 있는 후보로 리뷰를 띄운다", extra: [{ ...fable, rank: null, ratio: 0.03 }], effort: "xhigh" },
    { name: "지시서의 모델이 소진되고 크기를 재지 못해도 띄울 수 있는 후보로 리뷰를 띄운다", extra: [{ ...fable, rank: null, ratio: 0.03 }], unmeasured: true },
    {
      name: "비율이 없는 옛 모델이 후보 앞에 있어도 띄울 수 있는 후보로 리뷰를 띄운다",
      extra: [
        { ...fable, model: "claude-fable-5-1", rank: null, ratio: null },
        { ...fable, rank: null, ratio: 0.03 },
      ],
    },
  ])
    test(scenario.name, async (t) => {
      const gh = new MemoryGitHub()
      gh.state.prs[5] = { headRefName: "feat/impl", url: "https://github.com/o/r/pull/5" }
      const astra = { agent: "codex", model: "gpt-6.3-astra", effort: "medium" }
      const opus = { agent: "claude", model: "claude-opus-5-6", effort: scenario.effort ?? "high" }
      recordHistory(proj, {
        dispatch: "ctx_impl",
        task: "task_impl",
        run: null,
        terminal: null,
        at: "2026-11-20T00:00:00.000Z",
        branch: "feat/impl",
        worktree,
        spec,
        title: "구현",
        ...astra,
        row: "impl-explore",
        retry_of: null,
      })
      reviewSpec(5)
      appendFileSync(
        spec,
        `worker 선택: \`claude\` \`${(scenario.asks ?? opus).model}\` effort \`${(scenario.asks ?? opus).effort}\`. 행: review. 이유: 다른 제공자.\n` +
          (scenario.unmeasured ? "" : "담당: `src/a.ts`\n") +
          "## 할 일\n1. 검토한다\n",
      )
      env.GITHUB_MEMORY = join(tmp, "memory.json")
      writeFileSync(env.GITHUB_MEMORY, JSON.stringify({ state: { prs: gh.state.prs } }))
      mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
      const row = {
        id: "review",
        default_candidate: scenario.asks ?? opus,
        distribution: "ready",
        policy_version: "review",
        candidates: [...scenario.extra, { ...opus, rank: 1, ratio: scenario.stops ? 0.95 : 0.92 }, { ...astra, rank: null, ratio: 0.05 }],
      }
      writeFileSync(join(env.ORCH_MACHINE_DIR!, "routing-policy.json"), JSON.stringify({ recalculated_at: 1, catalog: [opus, astra, fable], rows: [row] }))
      env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
      codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 0)
      const codexAccounts = { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } }
      if (scenario.saved) {
        const draw = t.mock.method(Math, "random", () => (scenario.saved === "fable" ? 0 : 0.5))
        state({ accounts: { codex: codexAccounts, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) }, start_error_obj: { code: "invalid_argument", message: "거절" } })
        const first = await launch(["--repo", proj, "--name", "review-pr-5"], false)
        const [work] = JSON.parse(readFileSync(join(proj, ".orch/state/work-assignments.json"), "utf8"))
        assert.deepEqual(work.allocation.selected, scenario.saved === "fable" ? fable : opus, both(first))
        draw.mock.mockImplementation(() => 0.5)
        git("-C", proj, "worktree", "remove", "--force", reviewWt)
        gitCommand(["-C", proj, "branch", "-D", "review/pr-5"])
        rmSync(env.ORCA_CLAUDE_PROFILES!, { recursive: true, force: true })
        if (scenario.branch) {
          writeFileSync(spec, readFileSync(spec, "utf8").replace("`review/pr-5`", `\`${scenario.branch}\``))
          makeWorktree(reviewWt, ["-C", proj, "worktree", "add", "-q", "-b", scenario.branch, reviewWt, "origin/main"])
        }
      }
      const startsBefore = lines("orca orchestration worker-start").length
      state({ accounts: { codex: codexAccounts, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) }, next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--repo", proj, "--name", "review-pr-5"], false)
      if (!scenario.stops) {
        assert.equal(r.code, 0, both(r))
        assert.equal(lines("orca orchestration worker-start").length, startsBefore + 1)
        return
      }
      assert.equal(r.code, 1, both(r))
      assert.equal(existsSync(reviewWt), false, both(r))
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    })

  test("리뷰 PR 줄이 있으면 워크트리를 PR head 에 detached 로 두고 공유 저장소에 pr-N 브랜치를 만들지 않는다", async () => {
    reviewSpec(5)
    const r = await launchReview()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, new RegExp(`^REVIEW-CHECKOUT #5 ${prHead}$`, "m"))
    assert.equal(git("-C", reviewWt, "rev-parse", "HEAD"), prHead)
    assert.equal(git("-C", reviewWt, "branch", "--show-current"), "")
    assert.equal(gitCommand(["-C", proj, "rev-parse", "--verify", "-q", "refs/heads/pr-5"]).code, 1)
    assert.doesNotMatch(r.stdout, /REVIEW-PREPARE/)
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("한도로 같아진 리뷰 제공자를 표시하고 같은 Task 의 다음 선택으로 갱신한다", async () => {
    reviewSpec(5)
    const args = ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "high"]
    writeFileSync(spec, readFileSync(spec, "utf8") + "worker 선택: `codex` `gpt-6.2-sol` effort `high`. 행: review. 이유: 다른 제공자.\n")
    // 리뷰 PR 조회는 GitHub 포트의 메모리 모델이 답한다(fixtures/launch-worker-run.ts 의 GITHUB_MEMORY)
    env.GITHUB_MEMORY = join(tmp, "memory.json")
    writeFileSync(env.GITHUB_MEMORY, JSON.stringify({ state: { prs: { 5: { headRefName: "feat/impl", url: "https://github.com/o/r/pull/5" } } } }))
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    const accounts = { codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } } }
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    // Grok 도 소진시켜 구현과 같은 제공자인 Claude 로 대체되게 한다
    env.GROK_BIN = linkBin(tmp, "fake-grok", "")
    const grokReset = new Date(Date.now() + 3_600_000).toISOString()
    command("fake-grok", () => ({ code: 0, stdout: JSON.stringify({ status: "ok", period: "weekly", usedPercent: 100, resetsAt: grokReset }), stderr: "", timedOut: false }))
    recordHistory(proj, {
      dispatch: "ctx_impl",
      task: "task_impl",
      run: null,
      terminal: null,
      at: "2026-11-20T00:00:00.000Z",
      branch: "feat/impl",
      worktree,
      spec,
      title: "구현",
      agent: "claude",
      model: "opus",
      effort: "medium",
      row: "impl-explore",
      retry_of: null,
    })
    state({ accounts, next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const result = await launch(["--repo", proj, "--name", "review-pr-5", "--", ...args], false)
    assert.equal(result.code, 0, both(result))
    const file = git("-C", reviewWt, "rev-parse", "--path-format=absolute", "--git-path", "review-launch.json")
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { repo: "o/r", pr: 5, sameProviderDueToLimit: true })
    assert.equal(existsSync(git("-C", proj, "rev-parse", "--path-format=absolute", "--git-path", "review-launch.json")), false)
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 0)
    state({ accounts, next_ids: ["ctx_2"], dispatches: { ctx_2: shown("input_accepted") } })
    const retried = await launch(["--repo", proj, "--task", "task_1", "--", ...args], false)
    assert.equal(retried.code, 0, both(retried))
    assert.equal(JSON.parse(readFileSync(file, "utf8")).sameProviderDueToLimit, false)
  })

  // 구현 worker 의 이력과 리뷰 지시서를 두고 한도가 남은 계정에서 리뷰를 띄운다
  function implementedBy(agent: string, model: string, effort: string | null, dispatch = "ctx_impl", at = "2026-12-18T00:00:00.000Z"): void {
    env.GITHUB_MEMORY = join(tmp, "memory.json")
    writeFileSync(env.GITHUB_MEMORY, JSON.stringify({ state: { prs: { 5: { headRefName: "feat/impl", url: "https://github.com/o/r/pull/5" } } } }))
    recordHistory(proj, { dispatch, task: "task_impl", run: null, terminal: null, at, branch: "feat/impl", worktree, spec, title: "구현", agent, model, effort, row: "impl-explore", retry_of: null })
  }
  function chooseReviewer(agent: string, model: string, effort: string, row = "review"): string[] {
    reviewSpec(5)
    appendFileSync(spec, `worker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: ${row}. 이유: 리뷰.\n`)
    return ["--agent", agent, "--model", model, "--effort", effort]
  }
  const reviewLaunch = (args: string[], ...options: string[]) => launch(["--repo", proj, "--name", "review-pr-5", ...options, "--", ...args], false)

  test("리뷰 모델이 구현 모델보다 낮으면 워크트리를 만들기 전에 거절하고 고칠 조합을 알린다", async () => {
    implementedBy("claude", "claude-opus-5-5", "high")
    const low = await reviewLaunch(chooseReviewer("codex", "gpt-6.2-sol", "medium"))
    assert.equal(low.code, 1, both(low))
    assert.match(
      low.stderr,
      /거부: 리뷰 모델 codex gpt-6\.2-sol effort medium\(2등급\)가 구현 모델 claude claude-opus-5-5 effort high\(3등급\)보다 낮다\. 지시서의 worker 를 codex gpt-6\.2-sol effort high 로 고친다/,
    )
    assert.equal(existsSync(reviewWt), false)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    const same = await reviewLaunch(chooseReviewer("codex", "gpt-6.2-sol", "high"))
    assert.equal(same.code, 0, both(same))
  })

  test("추첨으로 고를 리뷰라도 지시서의 리뷰 모델이 구현 모델보다 낮으면 effort 를 올려 띄우지 않고 거절한다", async () => {
    implementedBy("claude", "claude-opus-5-5", "high")
    chooseReviewer("codex", "gpt-6.2-sol", "medium")
    const [low, high] = ["medium", "high"].map((effort) => ({ agent: "codex", model: "gpt-6.2-sol", effort }))
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    const row = { id: "review", default_candidate: low, distribution: "ready", policy_version: "p", candidates: [{ ...high, rank: 1, ratio: 1 }] }
    writeFileSync(join(env.ORCH_MACHINE_DIR!, "routing-policy.json"), JSON.stringify({ recalculated_at: Date.now(), catalog: [high], rows: [row] }))
    const r = await launch(["--repo", proj, "--name", "review-pr-5"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: 리뷰 모델 .*보다 낮다/)
    assert.deepEqual([existsSync(reviewWt), lines("orca orchestration worker-start")], [false, []])
  })

  // 두 후보의 비율을 반씩 두고 띄운 뒤, 저장된 최초 배정을 돌려준다
  const drawReview = async (row: string, agent: string, candidates: object[], extra: string[] = []) => {
    const [text, choice] = [readFileSync(spec, "utf8"), candidates[0]]
    writeFileSync(spec, `${text}담당: \`src/a.ts\`\n## 할 일\n1. 검토한다\n`)
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    const rows = [{ id: row, default_candidate: choice, distribution: "ready", policy_version: "p", candidates: candidates.map((one) => ({ ...one, rank: 1, ratio: 0.5 })) }]
    writeFileSync(join(env.ORCH_MACHINE_DIR!, "routing-policy.json"), JSON.stringify({ recalculated_at: Date.now(), catalog: candidates, rows }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", proj, "--name", "review-pr-5", ...extra], false)
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration worker-start")[0], new RegExp(`--agent ${agent} `))
    return JSON.parse(readFileSync(join(proj, ".orch/state/work-assignments.json"), "utf8"))[0].allocation
  }
  const opusHigh = { agent: "claude", model: "claude-opus-5-6", effort: "high" }
  const solHigh = { agent: "codex", model: "gpt-6.2-sol", effort: "high" }

  test("보안 리뷰는 구현이 Claude 여도 추첨에서 Claude 만 고른다", async () => {
    implementedBy("claude", "claude-opus-5-5", "high")
    chooseReviewer(opusHigh.agent, opusHigh.model, opusHigh.effort, "security-review")
    const allocation = await drawReview("security-review", "claude", [opusHigh, solHigh])
    assert.deepEqual(allocation.shares, [{ ...opusHigh, ratio: 1 }])
  })

  test("구현한 제공자를 모르는 리뷰는 같은 제공자를 뽑을 수 있으므로 추첨하지 않고 지시서의 조합을 쓴다", async () => {
    chooseReviewer(solHigh.agent, solHigh.model, solHigh.effort)
    writeFileSync(spec, readFileSync(spec, "utf8").replace(/^리뷰 PR: .*\n/m, ""))
    const allocation = await drawReview("review", "codex", [solHigh, opusHigh])
    assert.deepEqual([allocation.kind, allocation.selected], ["default", solHigh])
  })

  // 브랜치만 맞는 Claude 클라우드 작업 뒤에 같은 브랜치의 맥 이력이 생겨 구현한 쪽을 모른다
  const unsure = (agent: string, model: string, provider?: "codex") => {
    implementedBy(agent, model, "high")
    const cloud = {
      ...(provider ? { provider, model: "gpt-6.2-sol", base: "main", codex: { slug: "o/r", start: "a".repeat(40) } } : {}),
      branch: "feat/impl",
      specBranch: "feat/impl",
      launchedAt: 1_800_000_000_000,
      state: "running" as const,
    }
    withWorldGit(() => editCloudRecords(proj, (rows) => void rows.push(cloudRow("c1", proj, cloud))))
  }

  test("구현한 쪽을 모르면 그쪽일 수 있는 제공자로 띄우지 않고, --impl-agent 를 주면 그 제공자를 뺀 후보로 띄운다", async () => {
    unsure("codex", "gpt-6.2-sol")
    const args = chooseReviewer(solHigh.agent, solHigh.model, solHigh.effort)
    for (const extra of [[], ["--grade-ack", "문구만 바꾼 PR"]]) {
      const refused = await reviewLaunch(args, ...extra)
      assert.equal(refused.code, 1, both(refused))
      assert.match(refused.stderr, /거부: 리뷰 PR #5 을 구현한 쪽을 모른다\..*--impl-agent/)
      assert.deepEqual([existsSync(reviewWt), lines("orca orchestration worker-start")], [false, []])
    }
    const wrong = await reviewLaunch(args, "--impl-agent", "gemini")
    assert.equal(wrong.code, 2, both(wrong))
    const same = await reviewLaunch(args, "--impl-agent", "codex")
    assert.equal(same.code, 1, both(same))
    assert.match(same.stderr, /구현한 codex 가 리뷰 worker 와 같은 제공자다\. 지시서의 worker 를 claude /)
    assert.deepEqual([existsSync(reviewWt), lines("orca orchestration worker-start")], [false, []])
    chooseReviewer(opusHigh.agent, opusHigh.model, opusHigh.effort)
    const allocation = await drawReview("review", "claude", [opusHigh, solHigh], ["--impl-agent", "codex"])
    assert.deepEqual(allocation.shares, [{ ...opusHigh, ratio: 1 }])
  })

  test("구현한 쪽을 몰라도 그쪽일 수 없는 제공자의 리뷰는 그대로 띄운다", async () => {
    unsure("grok", "grok-4.5")
    const r = await reviewLaunch(chooseReviewer(solHigh.agent, solHigh.model, solHigh.effort))
    assert.equal(r.code, 0, both(r))
  })

  // Codex 의 한도만 찬 맥
  const codexFull = () => {
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    state({ accounts: { codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } } }, next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  }
  const limited = (args: string[]) => launch(["--repo", proj, "--name", "review-pr-5", "--", ...args], false)

  test("구현한 쪽을 모르는 확인은 지시서의 제공자가 아니라 한도로 바꾼 뒤 실제로 띄울 제공자를 본다", async () => {
    unsure("grok", "grok-4.5", "codex")
    const args = chooseReviewer(solHigh.agent, solHigh.model, solHigh.effort)
    codexFull()
    const r = await limited(args)
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration worker-start")[0], /--agent claude /)
  })

  test("한도로 바꿀 제공자가 모두 구현했을 수 있는 쪽이면 띄우지 않고 --impl-agent 를 안내한다", async () => {
    unsure("grok", "grok-4.5")
    const args = chooseReviewer(solHigh.agent, solHigh.model, solHigh.effort)
    codexFull()
    const r = await limited(args)
    assert.equal(r.code, 1, both(r))
    assert.match(both(r), /거부: .*바꿀 모델은 있지만 리뷰 PR #5 을 구현한 쪽을 모른다\..*--impl-agent/)
    assert.deepEqual([existsSync(reviewWt), lines("orca orchestration worker-start")], [false, []])
  })

  test("Codex 의 hook 이 신뢰를 기다려도 구현한 쪽을 몰라 띄우지 못하는 것이면 그 이유를 안내한다", async () => {
    unsure("codex", "gpt-6.2-sol")
    const args = chooseReviewer(solHigh.agent, solHigh.model, solHigh.effort)
    // key 와 currentHash 가 없는 응답이라 자동으로 신뢰하지 않는다
    const hook = { eventName: "preToolUse", command: "/plugins/x/bin/hook", source: "plugin", pluginId: "x@market", enabled: true, trustStatus: "untrusted" }
    const models = [{ slug: "gpt-6.2-sol", visibility: "list", supported_reasoning_levels: [{ effort: "high" }] }]
    env.CODEX_HOME = join(tmp, "codex-home")
    env.CODEX_BIN = linkBin(
      tmp,
      "codex",
      `
      if (process.argv[2] === 'hooks-list') console.log(JSON.stringify({ id: 2, result: { data: [{ cwd: '/', hooks: [${JSON.stringify(hook)}], warnings: [], errors: [] }] } }))
      else console.log(${JSON.stringify(JSON.stringify({ models }))})`,
    )
    const r = await limited(args)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: 리뷰 PR #5 을 구현한 쪽을 모른다\..*--impl-agent/)
  })

  test("알려 준 구현 제공자는 대기 항목에 남아 차례가 됐을 때 다시 묻지 않고, 다시 띄울 때는 같은 확인을 거친다", async () => {
    unsure("codex", "gpt-6.2-sol")
    const args = chooseReviewer(solHigh.agent, solHigh.model, solHigh.effort)
    env.ORCH_CAPACITY_FORCE = "memory"
    const queued = await reviewLaunch(args, "--impl-agent", "claude")
    assert.match(queued.stdout, /LAUNCH-QUEUED/, both(queued))
    const [row] = withWorldGit(() => launchWaits(proj))
    env.ORCH_CAPACITY_FORCE = "open"
    env[REPLAY_ID] = row.id
    const replayed = await launch(row.args.slice(row.args.indexOf("--repo")), false)
    assert.equal(replayed.code, 0, both(replayed))
    delete env[REPLAY_ID]
    state({ next_ids: ["ctx_2"], dispatches: { ctx_1: shown("failed"), ctx_2: shown("input_accepted") } })
    const again = await launch(["--repo", proj, "--task", "task_1", "--", ...args], false)
    assert.equal(again.code, 1, both(again))
    assert.match(again.stderr, /구현한 쪽을 모른다/)
    const told = await launch(["--repo", proj, "--task", "task_1", "--impl-agent", "claude", "--", ...args], false)
    assert.equal(told.code, 0, both(told))
  })

  test("보안 리뷰도 구현 모델보다 낮으면 거절하고 같은 등급 이상의 Claude 를 알린다", async () => {
    implementedBy("claude", "claude-opus-5-5", "high")
    const low = await reviewLaunch(chooseReviewer("claude", "claude-sonnet-5-5", "high", "security-review"))
    assert.equal(low.code, 1, both(low))
    assert.match(low.stderr, /지시서의 worker 를 claude claude-opus-5-6 effort high 로 고친다/)
    const same = await reviewLaunch(chooseReviewer("claude", "claude-opus-5-5", "high", "security-review"))
    assert.equal(same.code, 0, both(same))
  })

  test("높은 모델의 구현을 낮은 모델이 이어 고쳤어도 높은 모델과 대조한다", async () => {
    implementedBy("codex", "gpt-6.3-astra", "medium")
    implementedBy("codex", "gpt-6.2-sol", "low", "ctx_fix", "2026-12-18T01:00:00.000Z")
    const low = await reviewLaunch(chooseReviewer("claude", "claude-sonnet-5-5", "high"))
    assert.equal(low.code, 1, both(low))
    assert.match(low.stderr, /구현 모델 codex gpt-6\.3-astra effort medium\(4등급\)보다 낮다\. 지시서의 worker 를 claude claude-opus-5-6 effort high 로 고친다/)
  })

  test("--grade-ack 은 이유를 출력하고 낮은 리뷰 모델로 띄우며, 빈 이유는 사용법 오류다", async () => {
    implementedBy("claude", "claude-opus-5-5", "high")
    const args = chooseReviewer("codex", "gpt-6.2-sol", "medium")
    const empty = await reviewLaunch(args, "--grade-ack", " ")
    assert.equal(empty.code, 2, both(empty))
    const acked = await reviewLaunch(args, "--grade-ack", "문구만 바꾼 PR")
    assert.equal(acked.code, 0, both(acked))
    assert.match(acked.stdout, /^grade-ack: 문구만 바꾼 PR$/m)
  })

  test("구현 모델을 이력에서 찾지 못하면 경고하고 띄운다", async () => {
    implementedBy("claude", "claude-opus-5-5", "high")
    writeFileSync(env.GITHUB_MEMORY!, JSON.stringify({ state: { prs: { 5: { headRefName: "feat/direct", url: "https://github.com/o/r/pull/5" } } } }))
    const r = await reviewLaunch(chooseReviewer("codex", "gpt-6.2-sol", "medium"))
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: 리뷰 PR #5 의 구현 모델 등급을 확인하지 못해/)
  })

  test("한도 때문에 리뷰 모델을 바꿀 때 구현 모델보다 낮은 후보를 건너뛰고, 남는 후보가 없으면 띄우지 않는다", async () => {
    // Astra 의 대응은 Fable 과 Grok 이다. Grok 은 마지막에 보고, Fable 구현보다 낮아 건너뛴다
    implementedBy("claude", "claude-fable-5-2", "medium")
    const args = chooseReviewer("codex", "gpt-6.3-astra", "medium")
    const none = await reviewLaunch(args, "--limited-provider", "codex,claude")
    assert.equal(none.code, 1, both(none))
    assert.match(none.stderr, /구현 모델보다 낮은 리뷰 모델로는 바꾸지 않는다/)
    assert.equal(existsSync(reviewWt), false)
    const raised = await reviewLaunch(args, "--limited-provider", "codex")
    assert.equal(raised.code, 0, both(raised))
    assert.match(lines("orca orchestration worker-start").join("\n"), /--agent claude --model fable|--agent claude --model claude-fable-5-2/)
  })

  // 전체 주간과 Fable 주간의 사용률을 따로 준 Claude 계정과 Codex 계정
  function usage(used: { codex: number; claude: number; fable?: number }): void {
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, used.codex)
    const claude = claudeProfile(env.ORCA_CLAUDE_PROFILES!, used.claude)
    Object.assign(claude.rateLimits, { fableWeekly: { usedPercent: used.fable ?? 0, resetsAt: Date.now() + 3_600_000 } })
    state({ accounts: { codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } }, claude }, next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  }

  test("보안 리뷰는 Claude 가 소진되면 다른 제공자로 바꾸지 않고 워크트리를 만들기 전에 알린다", async () => {
    implementedBy("codex", "gpt-6.2-sol", "medium")
    usage({ codex: 0, claude: 100 })
    const r = await reviewLaunch(chooseReviewer("claude", "claude-sonnet-5-6", "high", "security-review"))
    assert.deepEqual(lines("orca orchestration worker-start"), [], both(r))
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: 보안 리뷰는 Claude 로만 하는데 사용 한도가 남은 Claude 모델이 없다/)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: sonnet 주간 100%, /m)
    assert.match(r.stdout, /^USAGE-RESET /m)
    assert.equal(existsSync(reviewWt), false)
  })

  test("보안 리뷰는 Codex 가 남아도 Claude 안에서 쓸 수 있는 조합으로 대체한다", async () => {
    implementedBy("codex", "gpt-6.2-sol", "medium")
    usage({ codex: 0, claude: 0, fable: 100 })
    const args = chooseReviewer("claude", "claude-fable-5-2", "medium", "security-review")
    writeFileSync(spec, readFileSync(spec, "utf8").trimEnd() + " 후보 밖: 사용자 지정.\n")
    const r = await reviewLaunch(args)
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration worker-start")[0], /--agent claude --model opus --effort medium/)
  })

  test("보안이 아닌 리뷰는 구현 등급만 지키면 처음 리뷰 모델보다 낮은 조합으로도 대체한다", async () => {
    implementedBy("codex", "gpt-6.2-sol", "medium")
    usage({ codex: 100, claude: 0, fable: 100 })
    const r = await reviewLaunch(chooseReviewer("codex", "gpt-6.3-astra", "medium"))
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration worker-start")[0], /--agent claude --model opus --effort medium/)
  })

  test("hook 승인 때문에 구현과 같은 제공자로 바꾼 리뷰에는 한도 표시를 남기지 않는다", async () => {
    implementedBy("claude", "claude-sonnet-5-6", "high")
    const hook = { eventName: "preToolUse", command: "/plugins/x/bin/hook", source: "plugin", pluginId: "x@market", enabled: true, trustStatus: "modified" }
    const models = [{ slug: "gpt-6.2-sol", visibility: "list", supported_reasoning_levels: [{ effort: "medium" }] }]
    env.CODEX_HOME = join(tmp, "codex-home")
    env.CODEX_BIN = linkBin(
      tmp,
      "codex",
      `console.log(process.argv[2] === "hooks-list" ? ${JSON.stringify(JSON.stringify({ id: 2, result: { data: [{ cwd: "/", hooks: [hook], warnings: [], errors: [] }] } }))} : ${JSON.stringify(JSON.stringify({ models }))})`,
    )
    const r = await reviewLaunch(chooseReviewer("codex", "gpt-6.2-sol", "medium"))
    assert.equal(r.code, 0, both(r))
    assert.match(lines("orca orchestration worker-start")[0], /--agent claude --model sonnet --effort high/)
    const file = git("-C", reviewWt, "rev-parse", "--path-format=absolute", "--git-path", "review-launch.json")
    assert.equal(JSON.parse(readFileSync(file, "utf8")).sameProviderDueToLimit, false)
  })

  // PR 전 검증 지시서(lib/review/review.ts 의 「PR 전 검증」)의 검증 대상 줄. 구현 브랜치 feat/impl 의 끝은 prHead 다
  function verifySpec(target: string): void {
    git("-C", proj, "push", "-q", "origin", `${prHead}:refs/heads/feat/impl`)
    writeFileSync(spec, `# 인수 검증\n\nworker 역할: 검증\n검증 대상: ${target}\n브랜치: \`verify/impl\`\n허락: 검증만 한다.\n`)
  }

  test("PR 전 검증 지시서의 검증 대상 줄이 있으면 워크트리를 그 브랜치 끝이나 적은 커밋에 detached 로 둔다", async () => {
    verifySpec("`feat/impl`")
    const r = await launchReview()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, new RegExp(`^VERIFY-CHECKOUT feat/impl ${prHead}$`, "m"))
    assert.equal(git("-C", reviewWt, "rev-parse", "HEAD"), prHead)
    assert.equal(git("-C", reviewWt, "branch", "--show-current"), "")
    assert.equal(git("-C", proj, "for-each-ref", "refs/orch/"), "")
  })

  test("검증 대상 커밋이 그 브랜치에 없거나 줄 꼴이 틀리면 띄우지 않는다", async () => {
    const base = git("-C", proj, "rev-parse", "origin/main")
    verifySpec(`\`feat/impl\` ${base}`)
    const ok = await launchReview()
    assert.equal(ok.code, 0, both(ok))
    // 워크트리가 origin/main 위에 만들어져 이미 그 커밋이어도 브랜치에서 떼어 detached 로 둔다
    assert.match(ok.stdout, new RegExp(`^VERIFY-CHECKOUT feat/impl ${base}$`, "m"))
    assert.equal(git("-C", reviewWt, "branch", "--show-current"), "")
    state({ next_ids: ["ctx_2"], dispatches: { ctx_2: shown("input_accepted") } })
    verifySpec(`\`main\` ${prHead}`)
    const off = await launch(["--repo", proj, "--task", "task_1", "--", ...CLAUDE])
    assert.equal(off.code, 1, both(off))
    assert.match(off.stderr, new RegExp(`검증 대상 커밋 ${prHead} 이 main 에 없다`))
    verifySpec("feat/impl 그리고 더")
    const bad = await launch(["--repo", proj, "--task", "task_1", "--", ...CLAUDE])
    assert.equal(bad.code, 2, both(bad))
    assert.match(bad.stdout + bad.stderr, /거부: 검증 대상 줄은/)
  })

  test("review.prepare 를 PR head 의 워크트리에서 한 번 돌리고 결과 코드를 낸다", async () => {
    reviewSpec(5)
    const seen = join(tmp, "prepare.txt")
    config({
      review: {
        prepare: prepare("prepare-review", (_argv, opts) => {
          assert.equal(opts.cwd, reviewWt)
          const head = git("-C", opts.cwd!, "rev-parse", "HEAD")
          appendFileSync(seen, `${opts.env?.ORCH_REVIEW_PR} ${opts.cwd} ${head}\n`)
          return result()
        }),
      },
    })
    const r = await launchReview()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^REVIEW-PREPARE 0$/m)
    assert.deepEqual(readFileSync(seen, "utf8").trim().split("\n"), [`5 ${realpathSync(reviewWt)} ${prHead}`])
  })

  test("review.prepare 가 실패해도 경고하고 띄운다", async () => {
    reviewSpec(5)
    config({ review: { prepare: prepare("prepare-fails", () => result(3, "생성기 실패\n")) } })
    const r = await launchReview()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^REVIEW-PREPARE 3$/m)
    assert.match(r.stderr, /생성기 실패/)
    assert.match(r.stderr, /경고: 리뷰 생성물 준비가 종료 코드 3 로 끝났다/)
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("같은 PR 이나 브랜치를 준비하는 다른 띄우기가 자기 임시 ref 를 지워도 받은 커밋으로 띄운다", async () => {
    for (const [write, prefix] of [
      [() => reviewSpec(5), "refs/orch/review/pr-5"],
      [() => verifySpec("`feat/impl`"), `refs/orch/verify/${createHash("sha256").update("feat/impl").digest("hex").slice(0, 16)}`],
    ] as const) {
      write()
      command("git", (argv, opts) => {
        const done = gitCommand(argv.slice(1), opts)
        if (argv.includes("fetch") && argv.some((word) => word.includes(`:${prefix}`))) gitCommand(["-C", proj, "update-ref", "-d", prefix])
        return done
      })
      state({ next_ids: [`ctx_${prefix.length}`], dispatches: { [`ctx_${prefix.length}`]: shown("input_accepted") } })
      const r = existsSync(reviewWt) ? await launch(["--worktree", reviewWt, "--grade-ack", "x", "--", ...CLAUDE]) : await launchReview()
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, new RegExp(`^(?:REVIEW-CHECKOUT #5|VERIFY-CHECKOUT feat/impl) ${prHead}`, "m"))
      assert.equal(git("-C", proj, "for-each-ref", "refs/orch/"), "")
    }
  })

  test("PR head 를 받지 못하면 띄우지 않고 1 이며 임시 ref 를 남기지 않는다", async () => {
    reviewSpec(9)
    const r = await launchReview()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /리뷰 PR head 를 받지 못했다\(#9\)/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    assert.equal(git("-C", proj, "for-each-ref", "refs/orch/"), "")
  })

  test("PR head 를 받지 못해 멈춘 워크트리를 --worktree 로 다시 띄우면 PR head 로 옮긴 뒤 띄운다", async () => {
    reviewSpec(9)
    assert.equal((await launchReview()).code, 1)
    // 그사이 PR head 가 생겼다(일시 장애가 풀린 것과 같다)
    git("-C", proj, "push", "-q", "origin", `${prHead}:refs/pull/9/head`)
    const r = await launch(["--worktree", reviewWt, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, new RegExp(`^REVIEW-CHECKOUT #9 ${prHead}$`, "m"))
    assert.equal(git("-C", reviewWt, "rev-parse", "HEAD"), prHead)
  })

  test("이미 PR head 에 놓인 워크트리를 다시 띄우면 준비 명령을 다시 돌리지 않는다", async () => {
    reviewSpec(5)
    const seen = join(tmp, "prepare.txt")
    config({
      review: {
        prepare: prepare("prepare-once", () => {
          appendFileSync(seen, "run\n")
          return result()
        }),
      },
    })
    assert.equal((await launchReview()).code, 0)
    state({ next_ids: ["ctx_2"], dispatches: { ctx_2: shown("input_accepted") } })
    const r = await launch(["--repo", proj, "--task", "task_1", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, new RegExp(`^REVIEW-CHECKOUT #5 ${prHead} 이미 준비됨$`, "m"))
    assert.deepEqual(readFileSync(seen, "utf8").trim().split("\n"), ["run"])
  })

  test("워크트리에 커밋 안 된 변경이 있으면 PR head 로 옮기지 않고 1 이다", async () => {
    reviewSpec(9)
    assert.equal((await launchReview()).code, 1)
    git("-C", proj, "push", "-q", "origin", `${prHead}:refs/pull/9/head`)
    writeFileSync(join(reviewWt, "local.txt"), "x")
    const r = await launch(["--worktree", reviewWt, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /커밋 안 된 변경이 있어 PR head 로 옮기지 않는다/)
  })

  test("review.prepare 가 문자열이 아니면 설정 오류 2 다", async () => {
    reviewSpec(5)
    config({ review: { prepare: ["pnpm", "gen"] } })
    const r = await launchReview()
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /review\.prepare 는 bash 명령 문자열이어야 한다/)
  })

  test("리뷰 PR 줄이 없으면 PR head 를 꺼내지 않는다", async () => {
    config({ review: { prepare: "exit 1" } })
    const r = await launchReview()
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stdout, /REVIEW-/)
    assert.equal(git("-C", reviewWt, "branch", "--show-current"), "review/pr-5")
  })

  // 고른 Git 명령만 끼어들어 답을 바꾼다. null 이면 본래 가짜가 답한다
  function gitReply(reply: (args: string[], opts: Parameters<typeof gitCommand>[1]) => ReturnType<typeof result> | null): void {
    command("git", (argv, opts) => reply(argv.slice(1), opts) ?? gitCommand(argv.slice(1), opts))
  }
  const verifyFetch = (args: string[]) => args.includes("fetch") && args.some((word) => word.includes(":refs/orch/verify/"))
  const notStarted = (r: Launch) => {
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, new RegExp(`^워크트리는 남아 있다: ${reviewWt}$`, "m"))
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    assert.equal(git("-C", proj, "for-each-ref", "refs/orch/"), "")
  }

  test("검증 대상 브랜치를 받지 못하면 띄우지 않고 1 이며 임시 ref 를 남기지 않는다", async () => {
    verifySpec("`feat/impl`")
    gitReply((args) => (verifyFetch(args) ? result(128, "", "fatal: couldn't find remote ref\n") : null))
    const r = await launchReview()
    notStarted(r)
    assert.match(r.stderr, /검증 대상 브랜치를 받지 못했다\(feat\/impl\): fatal: couldn't find remote ref/)
    assert.doesNotMatch(r.stdout, /VERIFY-CHECKOUT/)
  })

  lockTest("대기열이 다시 부른 검증에서 대상 브랜치를 받다 끊기면 만든 워크트리로 다시 시도할 원인을 남긴다", async () => {
    verifySpec("`feat/impl`")
    env.ORCH_CAPACITY_FORCE = "memory"
    assert.match((await launchReview()).stdout, /^LAUNCH-QUEUED /m)
    env.ORCH_CAPACITY_FORCE = "open"
    gitReply((args) => (verifyFetch(args) ? result(128, "", "fatal: unable to access: Could not resolve host: github.com\n") : null))
    env[REPLAY_ID] = withWorldGit(() => launchWaits(proj))[0].id
    const r = await launchReview()
    delete env[REPLAY_ID]
    notStarted(r)
    const retry = readRetry(r.stderr)
    assert.match(retry?.reason ?? "", /Could not resolve host/)
    assert.equal(retry?.worktree, reviewWt)
  })

  test("등록한 뒤 검증 대상 브랜치가 다른 커밋으로 바뀌어 적은 커밋이 없으면 옮기지 않고 1 이다", async () => {
    verifySpec(`\`feat/impl\` ${prHead}`)
    gitReply((args) => {
      if (verifyFetch(args)) git("-C", proj, "push", "-q", "--force", "origin", "origin/main:refs/heads/feat/impl")
      return null
    })
    const r = await launchReview()
    notStarted(r)
    assert.match(r.stderr, new RegExp(`검증 대상 커밋 ${prHead} 이 feat/impl 에 없다`))
    assert.equal(git("-C", reviewWt, "branch", "--show-current"), "review/pr-5")
  })

  lockTest("만든 워크트리가 다른 저장소의 것이면 그 워크트리로 이어 다시 시도하라고 남기지 않는다", async () => {
    verifySpec("`feat/impl`")
    makeWorktree(reviewWt, ["init", "-q", "-b", "elsewhere", reviewWt])
    env.ORCH_CAPACITY_FORCE = "memory"
    assert.match((await launchReview()).stdout, /^LAUNCH-QUEUED /m)
    env.ORCH_CAPACITY_FORCE = "open"
    gitReply((args) => (verifyFetch(args) ? result(128, "", "fatal: unable to access: Could not resolve host: github.com\n") : null))
    env[REPLAY_ID] = withWorldGit(() => launchWaits(proj))[0].id
    const r = await launchReview()
    delete env[REPLAY_ID]
    notStarted(r)
    assert.equal(readRetry(r.stderr), null)
  })

  test("다시 띄우는 사이 PR head 가 움직였으면 앞 head 에 놓인 워크트리를 새 head 로 옮긴다", async () => {
    reviewSpec(5)
    assert.equal((await launchReview()).code, 0)
    git("-C", proj, "checkout", "-q", "--detach", prHead)
    git("-C", proj, "commit", "-q", "--allow-empty", "-m", "pr 5 고침")
    const moved = git("-C", proj, "rev-parse", "HEAD")
    git("-C", proj, "push", "-q", "origin", "HEAD:refs/pull/5/head")
    state({ next_ids: ["ctx_2"], dispatches: { ctx_2: shown("input_accepted") } })
    const r = await launch(["--repo", proj, "--task", "task_1", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, new RegExp(`^REVIEW-CHECKOUT #5 ${moved}$`, "m"))
    assert.equal(git("-C", reviewWt, "rev-parse", "HEAD"), moved)
  })

  test("리뷰 워크트리의 변경을 조회하지 못하면 변경이 없다고 보지 않고 옮기지 않는다", async () => {
    reviewSpec(5)
    gitReply((args) => (args.includes("status") && args.includes(reviewWt) ? result(128, "", "fatal: index file corrupt\n") : null))
    const r = await launchReview()
    notStarted(r)
    assert.match(r.stderr, /git 상태를 읽지 못해 PR head 로 옮기지 않는다: .*fatal: index file corrupt/)
    assert.doesNotMatch(r.stderr, /커밋 안 된 변경/)
    assert.equal(git("-C", reviewWt, "branch", "--show-current"), "review/pr-5")
  })

  test("PR head 를 꺼내지 못하면 기준 브랜치의 내용으로 리뷰를 띄우지 않는다", async () => {
    reviewSpec(5)
    gitReply((args) => (args.includes("checkout") && args.includes(prHead) ? result(1, "", "error: unable to write file\n") : null))
    const r = await launchReview()
    notStarted(r)
    assert.match(r.stderr, /리뷰 PR head 를 꺼내지 못했다\(#5\): error: unable to write file/)
    assert.doesNotMatch(r.stdout, /REVIEW-CHECKOUT/)
  })

  test("리뷰 실행 정보를 저장하지 못하면 PR 을 모르는 리뷰 worker 를 시작하지 않는다", async () => {
    reviewSpec(5)
    beforeLaunch(() => mkdirSync(git("-C", reviewWt, "rev-parse", "--path-format=absolute", "--git-path", "review-launch.json")))
    const r = await launchReview()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /리뷰 실행 정보를 저장하지 못했다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  // 준비를 마치고 worker 를 시작하기 직전에 도는 before-launch 핸들러
  function beforeLaunch(change: () => void): void {
    mkdirSync(join(proj, ".orch", "hooks"), { recursive: true })
    writeFileSync(join(proj, ".orch", "hooks", "before-launch.ts"), "")
    hook("before-launch", () => {
      change()
      return { code: 0 }
    })
  }

  for (const [name, same, used] of [
    ["준비하는 사이 계정이 바뀌면", 0, { codex: 0, claude: 0 }],
    ["한도 때문에 바꾼 리뷰에서 리뷰 실행 정보를 적는 사이 계정이 바뀌어도", 1, { codex: 100, claude: 0 }],
  ] as const)
    test(`${name} 앞 계정의 한도로 고른 리뷰 worker 를 시작하지 않는다`, async () => {
      implementedBy("codex", "gpt-6.2-sol", "medium")
      const args = used.codex ? chooseReviewer("codex", "gpt-6.3-astra", "medium") : chooseReviewer("claude", "claude-opus-5-6", "high")
      usage(used)
      let reads = -1
      beforeLaunch(() => void (reads = 0))
      // 시작 직전의 확인은 계정마다 한 번씩 다시 읽는다. same 번의 확인까지는 앞 계정이 그대로다
      orcaReply((asked) => {
        if (asked[0] !== "account" || reads < 0 || !asked.includes("claude")) return null
        return ++reads <= same ? null : result(0, JSON.stringify({ ok: true, result: { activeAccountId: "other", accounts: [{ id: "other", home: tmp, authMethod: "subscription-oauth" }] } }))
      })
      const r = await reviewLaunch(args)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /선택 계정이 준비 중 바뀌었다/)
      assert.deepEqual(lines("orca orchestration worker-start"), [])
      assert.equal(existsSync(git("-C", reviewWt, "rev-parse", "--path-format=absolute", "--git-path", "review-launch.json")), same > 0)
    })
})

describe("중간 과정과 다시 열기", () => {
  type Item = Record<string, unknown> & { id: string }
  let file: string

  beforeEach(() => {
    file = join(worktree, ".orch", "board.json")
    mkdirSync(dirname(file), { recursive: true })
    state({ next_ids: ["ctx_1", "ctx_2"], dispatches: { ctx_1: shown("input_accepted"), ctx_2: shown("input_accepted") } })
  })

  const items = (): Item[] => JSON.parse(readFileSync(file, "utf8")).items
  const run = () => launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])

  test("중간 과정 지시서는 그 PR 의 항목에 줄 하나만 남기고 항목, 제목, status, 단계 완료 값은 그대로다", async () => {
    const target = {
      id: "feat",
      title: "기능",
      status: "doing",
      pr: 7,
      worktree: "old-wt",
      branch: "feat/x",
      details: [
        { text: "1. 구현", done: true },
        { text: "2. 머지", done: false },
      ],
    }
    const other = { id: "other", title: "다른 일", status: "doing", worktree: "wt", details: [{ text: "1. 구현", done: false }] }
    writeFileSync(file, JSON.stringify({ items: [target, other] }))
    writeFileSync(spec, "# PR #7 CI 고치기\n허락: push\n중간 과정: PR #7\n\n## 할 일\n1. CI 고치기\n")
    for (let i = 0; i < 2; i++) {
      const r = await run()
      assert.equal(r.code, 0, both(r))
      assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
    }
    const after = items()
    assert.deepEqual(
      after.map((i) => i.id),
      ["feat", "other"],
    )
    const item = after[0]
    assert.equal(item.title, "기능")
    assert.equal(item.status, "doing")
    assert.equal(item.pr, 7)
    assert.equal(item.worktree, "wt")
    // 새 대표의 브랜치를 읽지 못하면 앞 worker 의 브랜치를 남기지 않는다
    assert.equal(item.branch, undefined)
    assert.deepEqual(item.details, [...target.details, { text: "중간 과정: PR #7 CI 고치기", done: false }])
    assert.deepEqual(after[1], other)
  })

  test("중간 과정 지시서에 맞는 항목이 없으면 항목을 만들지 않고 알린다", async () => {
    const done = { id: "feat", title: "기능", status: "done", pr: 7, worktree: "wt", details: [{ text: "1. 구현", done: true }] }
    writeFileSync(file, JSON.stringify({ items: [done] }))
    writeFileSync(spec, "# PR #7 충돌 풀기\n허락: push\n중간 과정: PR #7\n")
    const r = await run()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /보드를 갱신하지 못했다: 중간 과정 지시서의 보드 항목을 찾지 못해 만들지 않는다/)
    assert.deepEqual(items(), [done])
  })

  test("PR 번호가 없는 중간 과정 지시서는 결정과 목표 항목을 빼고 같은 브랜치의 항목을 찾는다", async () => {
    // 워크트리가 git 저장소여야 launch-worker 가 브랜치를 읽는다
    const git = (...args: string[]) => assert.equal(gitCommand(args).code, 0, args.join(" "))
    rmSync(worktree, { recursive: true, force: true })
    git("init", "-q", "-b", "feat/x", worktree)
    // 실제 저장소처럼 보드와 orch 설정 폴더는 git 이 무시한다. 무시하지 않으면 커밋 안 된 변경으로 거부된다
    writeFileSync(join(worktree, ".git", "info", "exclude"), ".orch/\n.omc/\n")
    mkdirSync(dirname(file), { recursive: true })
    const target = { id: "feat", title: "기능", status: "doing", branch: "feat/x", worktree: "old-wt", details: [{ text: "1. 구현", done: false }] }
    const decide = { id: "ask", title: "정할 것", status: "decide", branch: "feat/x", details: [{ text: "이름", done: false }] }
    const other = { id: "other", title: "다른 항목", status: "doing", branch: "feat/other", details: [{ text: "1. 구현", done: false }] }
    writeFileSync(file, JSON.stringify({ items: [decide, other, target] }))
    writeFileSync(spec, "# 리뷰 반영하기\n허락: push\n중간 과정: 리뷰 반영\n")
    const r = await run()
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
    const after = items()
    assert.deepEqual(after.slice(0, 2), [decide, other])
    assert.deepEqual(after[2].details, [...target.details, { text: "중간 과정: 리뷰 반영하기", done: false }])
    assert.equal(after[2].status, "doing")
  })

  test("중간 과정 지시서에 맞는 항목이 둘 이상이면 보드를 쓰지 않고 알린다", async () => {
    const one = { id: "one", title: "하나", status: "doing", pr: 7, details: [{ text: "1. 구현", done: false }] }
    const two = { id: "two", title: "둘", status: "wait", pr: "7, 8", details: [{ text: "1. 구현", done: false }] }
    writeFileSync(file, JSON.stringify({ items: [one, two] }))
    writeFileSync(spec, "# PR #7 CI 고치기\n허락: push\n중간 과정: PR #7\n")
    const r = await run()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /보드를 갱신하지 못했다: 중간 과정 지시서의 보드 항목을 찾지 못해 만들지 않는다: 항목이 둘 이상이다: one, two/)
    assert.deepEqual(items(), [one, two])
  })

  test("보드 항목 id 가 가리키는 done 항목은 다시 열고 남은 일과 중간 과정 줄을 빼고 details 와 next 의 마지막 번호 다음부터 마일스톤 단계를 붙인다", async () => {
    const done = {
      id: "a",
      title: "옛 제목",
      status: "done",
      pr: 12,
      "merged-pr": 9,
      progress: "2/2",
      worktree: "old-wt",
      branch: "feat/a",
      details: [
        { text: "1. 구현", done: true },
        { text: "2. 머지", done: true },
        { text: "남은 일: PR #13", done: false },
        // 옛 문자열 줄은 앞에 완료 표시가 붙어 있다
        "✓ 중간 과정: PR #12 CI 고치기",
      ],
      next: ["5. 배포 확인"],
    }
    writeFileSync(file, JSON.stringify({ items: [done] }))
    writeFileSync(spec, "# 후속 기능\n허락: push\n보드 항목 id: a\n\n## 할 일\n1. 후속 구현\n\n## 보드 단계\n1. [pr] 후속 PR\n2. [merge] 후속 머지\n")
    const r = await run()
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
    const [item] = items()
    assert.equal(item.status, "doing")
    // 제목은 마일스톤이라 다시 연 지시서의 머리줄로 바꾸지 않는다
    assert.equal(item.title, "옛 제목")
    assert.equal(item.worktree, "wt")
    assert.equal(item.branch, undefined)
    assert.deepEqual(item.details, [
      { text: "1. 구현", done: true },
      { text: "2. 머지", done: true },
      { text: "6. 후속 PR", done: false },
      { text: "7. 후속 머지", done: false },
    ])
    assert.equal(item.stages, "pr=6,merge=7")
    assert.equal("pr" in item, false, JSON.stringify(item))
    assert.equal(item["merged-pr"], "12, 9")
    assert.equal("progress" in item, false, JSON.stringify(item))
  })
})

describe("마일스톤 단계", () => {
  let file: string
  beforeEach(() => {
    file = join(worktree, ".orch", "board.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ items: [] }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  })
  const config = (body: unknown) => {
    mkdirSync(join(worktree, ".orch"), { recursive: true })
    writeFileSync(join(worktree, ".orch", "config.json"), JSON.stringify(body))
  }
  const made = async () => {
    const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    return { r, item: JSON.parse(readFileSync(file, "utf8")).items[0] }
  }
  const texts = (item: { details: { text: string }[] }) => item.details.map((d) => d.text)

  test("배포 워크플로가 있어도 기본 단계에 배포 단계를 만들지 않는다", async () => {
    config({ finish: { deploy_workflow: "deploy.yml", deploy_branch: "stage" } })
    const { item } = await made()
    assert.deepEqual(texts(item), ["1. PR 머지"])
    assert.equal(item.stages, "merge=1")
  })

  test("board.steps 가 기본 단계를 바꾸고 꼬리표 없는 줄은 stages 에 넣지 않는다", async () => {
    config({ board: { steps: ["[pr] 구현", "QA 확인", "[merge] 기준 브랜치 머지"] } })
    const { item } = await made()
    assert.deepEqual(texts(item), ["1. 구현", "2. QA 확인", "3. 기준 브랜치 머지"])
    assert.equal(item.stages, "pr=1,merge=3")
  })

  test("지시서의 보드 단계 절이 설정보다 앞선다", async () => {
    config({ board: { steps: ["[pr] 설정 단계"] } })
    writeFileSync(spec, "# 일\n허락: push\n보드 항목 id: s\n\n## 보드 단계\n1. [pr] 지시서 단계\n2. [release] 출시\n\n## 할 일\n1. 구현 세부\n")
    const { item } = await made()
    assert.deepEqual(texts(item), ["1. 지시서 단계", "2. 출시"])
    assert.equal(item.stages, "pr=1,release=2")
  })

  test("꼬리표가 틀리면 보드를 쓰지 않고 알린다", async () => {
    config({ board: { steps: ["[qa] 확인"] } })
    const { r, item } = await made()
    assert.equal(item, undefined)
    assert.match(r.stderr, /보드를 갱신하지 못했다: .*board\.steps/)
  })
})

test("보드가 없으면 LAUNCHED 뒤에도 파일을 만들지 않는다", async () => {
  state({ next_ids: ["ctx_1"] })
  const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
  assert.equal(r.code, 0, both(r))
  assert.equal(existsSync(join(worktree, ".orch", "board.json")), false)
  assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
})

describe("보드 항목 제목과 같은 업무", () => {
  type Item = Record<string, unknown> & { id: string; title: string }
  let file: string
  beforeEach(() => {
    file = join(worktree, ".orch", "board.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ items: [] }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  })
  const items = (): Item[] => JSON.parse(readFileSync(file, "utf8")).items
  const run = async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /보드를 갱신하지 못했다/)
    return r
  }

  test("제목 줄이 없으면 목표 절의 첫 문장을 제목으로 쓴다", async () => {
    writeFileSync(spec, "공통 지시서를 먼저 읽는다.\n허락: push\n\n## 목표\n\n- **보드가** 업무 목적을 보인다. 나머지 설명.\n\n## 할 일\n- 고친다\n")
    await run()
    assert.equal(items()[0].title, "보드가 업무 목적을 보인다.")
  })

  test("업무 연결 줄의 제목을 쓰고 번호는 번호 칸에 둔다", async () => {
    writeFileSync(spec, "공통 지시서를 먼저 읽는다.\n허락: push\n두레이 업무: EXAMPLE-PROJECT/271 「일별 집계 끝내기」\n")
    await run()
    assert.equal(items()[0].title, "일별 집계 끝내기")
    assert.equal(items()[0]["task-ref"], "EXAMPLE-PROJECT/271")
  })

  test("board.task_line 정규식이 업무 연결 줄의 꼴을 바꾼다", async () => {
    mkdirSync(join(worktree, ".orch"), { recursive: true })
    writeFileSync(join(worktree, ".orch", "config.json"), JSON.stringify({ board: { task_line: "^이슈: (?<number>#\\d+) (?<title>.+)$" } }))
    writeFileSync(spec, "# 이슈 고치기\n허락: push\n이슈: #12 로그인 실패\n")
    await run()
    assert.equal(items()[0].title, "이슈 고치기")
    assert.equal(items()[0]["task-ref"], "#12")
  })

  test("같은 업무 번호의 끝나지 않은 항목은 다른 워크트리여도 이어 쓰고 단계는 그대로 둔다", async () => {
    const first = {
      id: "attention",
      title: "EXAMPLE-PROJECT/282 주의 확인 화면",
      status: "doing",
      worktree: "pr1-wt",
      branch: "feat/pr1",
      stages: "pr=1,merge=2",
      details: [
        { text: "1. PR", done: true },
        { text: "2. 머지", done: false },
      ],
    }
    const other = { id: "other", title: "EXAMPLE-PROJECT/2821 다른 일", status: "doing", worktree: "x", details: [{ text: "1. PR", done: false }] }
    writeFileSync(file, JSON.stringify({ items: [other, first] }))
    writeFileSync(spec, "# 두 번째 PR\n허락: push\n두레이 업무: EXAMPLE-PROJECT/282\n")
    const attached = await run()
    assert.match(attached.stdout, /BOARD-ATTACH attention follow/)
    const after = items()
    assert.equal(after[1].workers.length, 2)
    assert.deepEqual(
      after.map((i) => i.id),
      ["other", "attention"],
    )
    assert.equal(after[1].worktree, "wt")
    assert.equal(after[1].title, first.title)
    assert.deepEqual(after[1].details, first.details)
    assert.equal(after[0].worktree, "x")
  })

  test("업무 연결 줄의 주소만 네 등록 길의 빈 칸에 넣고 도구를 부르지 않는다", async () => {
    mkdirSync(join(worktree, ".orch"), { recursive: true })
    writeFileSync(join(worktree, ".orch/config.json"), JSON.stringify({ board: { task: { adapter: "dooray", web_url: "https://x.dooray.com", project: "P" } } }))
    const called = join(tmp, "dooray-called")
    env.DOORAY_BIN = join(tmp, "fake-dooray")
    writeFileSync(env.DOORAY_BIN, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(called)}, 'called')`)
    chmodSync(env.DOORAY_BIN, 0o755)
    const line = "두레이 업무: P/458 https://x.dooray.com/project/tasks/9 「제목」"
    for (const variant of ["fresh", "existing", "reopen", "interim", "list"]) {
      const old = variant === "fresh" || variant === "list" ? [] : [{ id: "a", title: "기존 제목", status: variant === "reopen" ? "done" : "doing", worktree: "wt", pr: 77, details: ["1. PR"] }]
      writeFileSync(file, JSON.stringify({ items: old }))
      writeFileSync(
        spec,
        "# 제목\n허락: push\n\n" +
          (variant === "list" ? "- " : "") +
          line +
          "\nhttps://x.dooray.com/wiki/1\n" +
          (variant === "reopen" ? "보드 항목 id: a\n" : variant === "interim" ? "중간 과정: PR #77\n" : ""),
      )
      await run()
      assert.equal(items()[0]["task-ref"], "P/458", variant)
      assert.equal(items()[0].task, "https://x.dooray.com/project/tasks/9", variant)
    }
    assert.equal(existsSync(called), false)
    delete env.DOORAY_BIN
  })

  test("번호 칸을 먼저 찾고 이미 있는 업무 칸과 제목을 지킨다", async () => {
    const rows = [
      { id: "wrong", title: "P/458 옛 제목", "task-ref": "P/1", status: "wait" },
      { id: "right", title: "번호 없는 제목", "task-ref": "P/458", task: "https://x/old", status: "wait" },
    ]
    writeFileSync(file, JSON.stringify({ items: rows }))
    writeFileSync(spec, "# 다음 작업\n허락: push\n두레이 업무: P/458\n")
    await run()
    assert.equal(items().length, 2)
    assert.equal(items()[1].worktree, "wt")
    assert.equal(items()[1].title, rows[1].title)
    assert.equal(items()[1].task, "https://x/old")
    writeFileSync(file, JSON.stringify({ items: [{ ...rows[0], worktree: "wt", task: "https://x/1" }] }))
    await run()
    assert.equal(items()[0]["task-ref"], "P/1")
    assert.equal(items()[0].task, "https://x/1")
    writeFileSync(file, JSON.stringify({ items: [{ id: "url-only", title: "주소만", status: "wait", worktree: "wt", task: "https://x/1" }] }))
    await run()
    assert.equal(items()[0]["task-ref"], undefined)
  })

  test("틀린 어댑터여도 번호를 그대로 저장한다", async () => {
    mkdirSync(join(worktree, ".orch"), { recursive: true })
    writeFileSync(join(worktree, ".orch/config.json"), JSON.stringify({ board: { task: { adapter: "unknown" } } }))
    writeFileSync(spec, "# 제목\n허락: push\n두레이 업무: P/458\n")
    const r = await launch(["--worktree", worktree, "--watch", "0", "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /설정 board.task/)
    assert.equal(items()[0]["task-ref"], "P/458")
  })

  test("업무 번호도 제목 줄도 목표 절도 없으면 id 를 제목으로 쓰고 번호가 든 항목에 붙지 않는다", async () => {
    writeFileSync(file, JSON.stringify({ items: [{ id: "task", title: "EXAMPLE-PROJECT/282 업무", status: "doing", worktree: "x", details: [{ text: "1. PR", done: false }] }] }))
    writeFileSync(spec, "공통 지시서를 먼저 읽는다.\n허락: push\n\n## 할 일\n- 고친다\n")
    await run()
    const after = items()
    assert.equal(after.length, 2)
    assert.equal(after[1].id, "wt")
    assert.equal(after[1].title, "wt")
  })
})

describe("모델과 effort 검사", () => {
  const MODELS = {
    models: [
      { slug: "gpt-6.1-sol", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }] },
      { slug: "gpt-6-luna", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
      { slug: "gpt-6-sol", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] },
      { slug: "gpt-hidden", visibility: "hide", supported_reasoning_levels: [{ effort: "low" }] },
    ],
  }

  function fakeCodex(output: string, code = 0): void {
    env.CODEX_BIN = linkBin(tmp, "codex", `process.stdout.write(${JSON.stringify(output)}); process.exit(${code})`)
  }

  function launchCodex(...extra: string[]): Promise<Launch> {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    return launch(["--worktree", worktree, "--", "--agent", "codex", ...extra])
  }

  test("목록에 없는 모델은 4 로 거부하고 쓸 수 있는 목록을 내며 worker 를 띄우지 않는다", async () => {
    fakeCodex(JSON.stringify(MODELS))
    const r = await launchCodex("--model", "gpt-5.5")
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /MODEL-UNAVAILABLE gpt-5.5 기본/)
    // 한도 표에 같은 계열의 줄이 없는 모델은 대체 후보를 붙이지 않는다
    assert.doesNotMatch(r.stderr, /같은 등급 대체 모델/)
    assert.match(r.stderr, /gpt-6\.1-sol: low, high, ultra/)
    assert.doesNotMatch(r.stderr, /gpt-hidden/)
    assert.deepEqual(lines("orca orchestration"), [])
  })

  test("새 워크트리도 만들기 전에 멈춘다", async () => {
    fakeCodex(JSON.stringify(MODELS))
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", tmp, "--name", "x", "--", "--agent", "codex", "--model", "gpt-5.5"])
    assert.equal(r.code, 4, both(r))
    assert.deepEqual(lines("make "), [])
  })

  test("모델이 지원하지 않는 effort 는 4 로 거부한다", async () => {
    fakeCodex(JSON.stringify(MODELS))
    const r = await launchCodex("--model", "gpt-6-luna", "--effort", "ultra")
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /EFFORT-UNAVAILABLE gpt-6-luna ultra/)
    assert.match(r.stderr, /gpt-6-luna 의 effort: low, high/)
  })

  test("목록에 있는 모델과 숨긴 모델의 effort 가 맞으면 통과한다", async () => {
    fakeCodex(JSON.stringify(MODELS))
    writeFileSync(spec, "# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n")
    const r = await launchCodex("--model", "gpt-6.1-sol", "--effort", "low")
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /경고/)
    // 같은 계열의 새 세대가 그 effort 를 지원하는데 직접 고른 옛 세대는 거절한다(MODEL-OUTDATED)
    writeFileSync(spec, "# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n")
    const old = await launchCodex("--model", "gpt-6-sol", "--effort", "low")
    assert.equal(old.code, 4, both(old))
    assert.match(old.stderr, /MODEL-OUTDATED gpt-6-sol → gpt-6\.1-sol/)
    writeFileSync(spec, "# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n")
    const hidden = await launchCodex("--model", "gpt-hidden", "--effort", "low")
    assert.equal(hidden.code, 0, both(hidden))
  })

  test("조회 명령이 실패하면 경고만 내고 띄운다", async () => {
    fakeCodex("", 1)
    const r = await launchCodex("--model", "gpt-5.5")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: .*종료 코드 1/)
  })

  test("조회 출력이 JSON 이 아니거나 목록이 없어도 경고만 내고 띄운다", async () => {
    for (const output of ["not json", "{}"]) {
      fakeCodex(output)
      const r = await launchCodex("--model", "gpt-5.5")
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, /경고: /)
    }
  })

  test("claude 는 목록을 조회할 수 없어 경고만 내고 띄운다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "claude", "--model", "nonexistent"])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: claude 는 모델 목록을 조회하는 명령이 없어/)
  })

  test("--model 이 없으면 모델 검사 전에 선택 줄 대조가 거부한다", async () => {
    env.CODEX_BIN = join(tmp, "missing-codex")
    writeFileSync(spec, "# 일\n허락: push\nworker 선택: `codex` `gpt-6.1-sol` effort `medium`. 행: impl-planned. 이유: 테스트.\n")
    const r = await launchCodex()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /--model \(없음\), 지시서 gpt-6\.1-sol/)
    assert.doesNotMatch(r.stderr, /경고/)
  })
})

describe("worker 셸의 orch 판정", () => {
  // 임시 HOME 으로 ~/.local/bin 사본의 유무를 정한다
  function withoutOrchOnPath(copy: boolean): void {
    const home = join(tmp, "home")
    mkdirSync(join(home, ".local", "bin"), { recursive: true })
    if (copy) writeFileSync(join(home, ".local", "bin", "orch"), "#!/usr/bin/env node\n// fos-skills orch launcher\n")
    env.HOME = home
    env.ORCH_WORKER_PATH = "/usr/bin:/bin"
    // 안내 문구가 셸 종류로 갈리므로 이 기계의 SHELL 에 기대지 않는다
    env.ORCH_WORKER_SHELL = "/bin/zsh"
  }

  test("worker 셸의 PATH 에 orch 가 없으면 codex 는 워크트리를 만들거나 띄우기 전에 install-cli 를 안내하고 멈춘다", async () => {
    withoutOrchOnPath(false)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: worker 터미널에서 orch 를 부를 수 없다\. .*PATH=\/usr\/bin:\/bin/m)
    assert.match(r.stderr, /^orch doctor install-cli$/m)
    assert.match(r.stderr, /^~\/\.zshenv에 export PATH=".*\/\.local\/bin:\$PATH" 를 더한다/m)
    assert.match(r.stderr, /^~\/\.zshrc 에만 있는 PATH 설정은 읽지 않는다/m)
    assert.equal(lines("orca orchestration").length, 0)
  })

  test("claude worker 는 플러그인 bin/ 이 PATH 에 들어가 보지 않는다", async () => {
    withoutOrchOnPath(false)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(both(r), /worker 터미널에서 orch 를 부를 수 없다/)
  })

  test("사본이 이미 깔려 있으면 PATH 설정만 안내한다", async () => {
    withoutOrchOnPath(true)
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--worktree", worktree, "--", ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.doesNotMatch(r.stderr, /install-cli/)
    assert.match(r.stderr, /export PATH=/)
  })

  test("새 워크트리를 만드는 호출도 make-worktree 전에 멈춘다", async () => {
    withoutOrchOnPath(false)
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", tmp, "--name", "x", "--", ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /worker 터미널에서 orch 를 부를 수 없다/)
    assert.doesNotMatch(both(r), /워크트리를 만들었다/)
  })

  // 원격 확인 터미널의 화면. 명령을 친 줄과 결과 줄이 함께 보인다
  const probeScreen = (orch: string, node: string) => ['% printf \'__ORCH_%s__ orch=%s node=%s\\n\' PROBE "$(command -v orch)" "$(command -v node)"', `__ORCH_PROBE__ orch=${orch} node=${node}`]

  for (const option of [["--on", "macbook"], ["--environment", "macbook"], ["--on=macbook"]]) {
    test(`원격 환경(${option.join(" ")})은 이 머신의 PATH 가 아니라 원격 터미널에서 orch 와 node 를 찾고 확인 터미널을 닫는다`, async () => {
      withoutOrchOnPath(false)
      state({ next_ids: ["ctx_1"], screen: probeScreen("/r/.local/bin/orch", "/r/bin/node"), dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--", ...CODEX, ...option])
      assert.equal(r.code, 0, both(r))
      const create = lines("orca terminal create")[0]
      assert.ok(create.includes(`--worktree path:${worktree}`) && create.includes("--environment macbook") && create.includes("command -v orch"), create)
      assert.ok(lines("orca terminal close")[0].includes("--terminal term_probe --environment macbook"))
      assert.ok(lines("orca terminal create").length === 1 && lines("orca orchestration worker-start").length === 1)
      // 원격 worker 는 이 머신의 경로를 박은 훅 폴더를 쓰지 못해 한국어 커밋 검사를 걸지 않고 알린다
      assert.match(r.stdout, /^COMMIT-CHECK-SKIP 원격 환경의 worker 라 걸지 않는다$/m)
    })
  }

  for (const [name, vars, args, remote] of [
    ["--environment 로 고른 원격", {}, ["--environment", "box"], true],
    ["이름이 local 이어도 --on 으로 고른 원격", {}, ["--on", "local"], true],
    ["ORCA_ENVIRONMENT 로 고른 원격", { ORCA_ENVIRONMENT: "box" }, [], true],
    ["ORCA_PAIRING_CODE 로 고른 원격", { ORCA_PAIRING_CODE: "code" }, [], true],
    ["--environment local", {}, ["--environment", "local"], false],
    ["ORCA_ENVIRONMENT=local", { ORCA_ENVIRONMENT: "local" }, [], false],
  ] as const)
    test(`이 컴퓨터에 자리가 없으면 ${name} 작업은 ${remote ? "기다리지 않고 바로 띄운다" : "대기열에서 기다린다"}`, async () => {
      gitRepo(worktree)
      Object.assign(env, vars, { ORCH_CAPACITY_FORCE: "memory" })
      state({ next_ids: ["ctx_1"], screen: probeScreen("/r/bin/orch", "/r/bin/node"), dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--", ...CLAUDE, ...args])
      assert.equal(r.code, 0, both(r))
      assert.equal(lines("orca orchestration worker-start").length, remote ? 1 : 0, both(r))
      assert.equal(/^LAUNCH-QUEUED /m.test(r.stdout), !remote, both(r))
    })

  test("원격에 띄우는 저장소는 이 컴퓨터의 Orca 에 등록돼 있지 않아도 띄운다", async () => {
    gitRepo(worktree)
    state({ next_ids: ["ctx_1"], repo_missing: true, screen: probeScreen("/r/bin/orch", "/r/bin/node"), dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", worktree, "--name", "x", "--", ...CLAUDE, "--environment", "box"])
    assert.equal(r.code, 0, both(r))
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("시작했는지 모르는 원격 작업은 시간이 지나도 이 컴퓨터의 조회로 풀지 않고 다시 띄우지 않는다", async () => {
    gitCommand(["init", "-q", "-b", "feat/x", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    const file = join(worktree, ".orch/state/work-assignments.json")
    const remote = { screen: probeScreen("/r/bin/orch", "/r/bin/node"), capacity_runs: [{ id: "run_a" }] }
    const start = (...option: string[]) => launch(["--worktree", worktree, "--", ...CLAUDE, ...option])
    state({ ...remote, start_fail_receipt: {} })
    const first = await start("--environment", "box")
    assert.equal(first.code, 1, both(first))
    const rows = JSON.parse(readFileSync(file, "utf8"))
    rows[0].pending.at = new Date(Date.now() - 2 * STALE_START_MS).toISOString()
    delete rows[0].pending.owner
    writeFileSync(file, JSON.stringify(rows))
    state({ ...remote, next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    for (const option of [["--environment", "box"], []]) {
      const again = await start(...option)
      assert.equal(again.code, 1, both(again))
      assert.match(again.stderr, /원격 인스턴스의 시작이라 이 컴퓨터에서 확인하지 못한다/)
    }
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("원격의 node 경로에 공백이 있어도 확인 줄을 읽어 띄운다", async () => {
    withoutOrchOnPath(false)
    env.LAUNCH_PROBE_WAIT = "0"
    state({ next_ids: ["ctx_1"], screen: probeScreen("/r/orch", "/r/Library/Application Support/fnm/node"), dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CODEX, "--on", "macbook"])
    assert.equal(r.code, 0, both(r))
  })

  test("--pairing-code 는 페어링 코드를 그대로 넘겨 확인한다", async () => {
    withoutOrchOnPath(false)
    state({ next_ids: ["ctx_1"], screen: probeScreen("/r/orch", "/r/node"), dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CODEX, "--pairing-code", "orca://pair?x"])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("orca terminal create")[0].includes("--pairing-code orca://pair?x"))
  })

  for (const [name, orch, node, missing] of [
    ["orch", "", "/r/node", "orch"],
    ["node", "/r/orch", "", "node"],
    ["둘", "", "", "orch, node"],
  ]) {
    test(`원격 PATH 에 ${name} 가 없으면 원격 install-cli 를 안내하고 worker-start 없이 멈추며 확인 터미널을 닫는다`, async () => {
      withoutOrchOnPath(false)
      state({ next_ids: ["ctx_1"], screen: probeScreen(orch, node), dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--", ...CODEX, "--on", "macbook"])
      assert.equal(r.code, 1, both(r))
      assert.ok(r.stderr.includes(`거부: 원격 환경(--on macbook)의 worker 터미널 PATH 에서 ${missing} 를 찾지 못했다`), r.stderr)
      assert.match(r.stderr, /그 머신에서 `orch doctor install-cli` 를 돌리고/)
      assert.match(r.stderr, new RegExp(`워크트리는 남아 있다: ${worktree}`))
      assert.equal(lines("orca orchestration worker-start").length, 0)
      assert.equal(lines("orca terminal close").length, 1)
    })
  }

  test("원격 확인 터미널을 열지 못하면 문서를 확인하지 못해 띄우지 않는다", async () => {
    withoutOrchOnPath(false)
    state({ next_ids: ["ctx_1"], create_fails: true, dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CODEX, "--on", "macbook"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: 원격 환경.*확인하지 못했다\. 확인 터미널을 열지 못했다/m)
    assert.equal(lines("orca terminal close").length, 0)
  })

  test("원격 확인 터미널을 열었다는 답에 터미널 이름이 없으면 확인한 것으로 보지 않고 띄우지 않는다", async () => {
    withoutOrchOnPath(false)
    state({ next_ids: ["ctx_1"], screen: probeScreen("/r/orch", "/r/node"), dispatches: { ctx_1: shown("input_accepted") } })
    orcaReply((args) => (args[0] === "terminal" && args[1] === "create" ? result(0, JSON.stringify({ ok: true, result: null })) : null))
    const r = await launch(["--worktree", worktree, "--", ...CODEX, "--on", "macbook"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /확인 터미널을 열지 못했다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("원격에 명령이 있어도 지시서가 같은지 읽지 못했으면 띄우지 않는다", async () => {
    withoutOrchOnPath(false)
    env.LAUNCH_PROBE_WAIT = "0"
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    orcaReply((args) => (args[0] === "terminal" && args[1] === "read" ? result(0, JSON.stringify({ ok: true, result: { terminal: { tail: probeScreen("/r/orch", "/r/node") } } })) : null))
    const r = await launch(["--worktree", worktree, "--", ...CODEX, "--on", "macbook"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /0초 안에 확인 터미널의 결과를 읽지 못했다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("원격 확인 터미널의 결과를 시간 안에 읽지 못하면 띄우지 않고 터미널을 닫는다", async () => {
    withoutOrchOnPath(false)
    env.LAUNCH_PROBE_WAIT = "0"
    state({ next_ids: ["ctx_1"], screen: ["% "], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CODEX, "--on", "macbook"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /0초 안에 확인 터미널의 결과를 읽지 못했다/)
    assert.equal(lines("orca terminal close").length, 1)
  })

  test("원격 터미널 읽기가 멎어도 대기 한도 안에서 끝내고 띄우지 않으며 터미널을 닫는다", async (t) => {
    const waits = fakeSleeps(t)
    withoutOrchOnPath(false)
    env.LAUNCH_PROBE_WAIT = "1"
    env.LAUNCH_PROBE_POLL = "5"
    state({ next_ids: ["ctx_1"], screen: probeScreen("/r/orch", "/r/node"), read_delay: 6, dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CODEX, "--on", "macbook"])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /1초 안에 확인 터미널의 결과를 읽지 못했다/)
    // 조회 간격 5초보다 남은 한도 1초가 짧아 남은 만큼만 한 번 쉰다
    assert.deepEqual(waits, [1000])
    assert.equal(lines("orca terminal close").length, 1)
  })

  test("원격 환경의 claude worker 는 문서만 확인하고 PATH 에 orch 가 없어도 띄운다", async () => {
    withoutOrchOnPath(false)
    state({ next_ids: ["ctx_1"], screen: probeScreen("", ""), dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE, "--on", "macbook"])
    assert.equal(r.code, 0, both(r))
    assert.equal(lines("orca terminal create").length, 1)
  })

  test("--terminal 로 이어 쓰는 터미널은 이미 떠 있어 보지 않는다", async () => {
    withoutOrchOnPath(false)
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"])
    assert.equal(r.code, 0, both(r))
  })

  test("worker 셸의 PATH 에 orch 가 있으면 띄운다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })
})
