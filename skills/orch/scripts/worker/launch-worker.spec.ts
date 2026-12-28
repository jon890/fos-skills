// launch-worker.ts 의 거부와 사용법, worker 선택 줄 대조, 시작 전 모델 한도, 모델 세대를 가짜 orca 로 본다. Orca 에는 닿지 않는다.
// launch-worker.spec.ts 에서 나눈 파일이다. 공유 준비와 도우미는 launch-worker-world.ts 에 있다.

import { followDispatch as followDispatchImpl } from "../lib/board/dispatch-links.ts"
import { recordLimitReset, recordWorkerLimited } from "../lib/worker/worker-limited.ts"
import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { describe, test } from "node:test"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { launchHistory as launchHistoryImpl, recordHistory as recordHistoryImpl } from "../lib/launch/launch-history.ts"
import { readLaunch as readLaunchImpl } from "../lib/launch/launched.ts"
import { claudeProjectName } from "../lib/usage/tokens-claude.ts"
import { claudeProfile, codexUsage, CREATOR, rollout, session, token, turn } from "../../tests/fixtures/usage-limits.ts"
import {
  CLAUDE,
  CODEX,
  both,
  command,
  env,
  result,
  gitCommand,
  gitRepo,
  launch,
  lines,
  log,
  orcaReply,
  resetLog,
  shellScript,
  shown,
  spec,
  state,
  tmp,
  worktree,
  useLaunchWorld,
  withWorldGit,
} from "../../tests/helpers/launch-worker-world.ts"
import type { Launch } from "../../tests/helpers/launch-worker-world.ts"
import { callIn } from "../../tests/helpers/queue-world.ts"
import { main as limitClear } from "./limit-clear.ts"
import type { launchLimits } from "../lib/accounts/launch-limits.ts"
import { decideSettings } from "./launch-worker.ts"
import { fakeSleeps } from "../../tests/helpers/fake-waits.ts"

useLaunchWorld()

const launchHistory = (...args: Parameters<typeof launchHistoryImpl>) => withWorldGit(() => launchHistoryImpl(...args))

const recordHistory = (...args: Parameters<typeof recordHistoryImpl>) => withWorldGit(() => recordHistoryImpl(...args))

const readLaunch = (...args: Parameters<typeof readLaunchImpl>) => withWorldGit(() => readLaunchImpl(...args))

const followDispatch = (...args: Parameters<typeof followDispatchImpl>) => withWorldGit(() => followDispatchImpl(...args))

describe("거부와 사용법", () => {
  test("허락 줄이 없는 지시서는 worker-start 전에 거부한다", async () => {
    writeFileSync(spec, "# 일\n")
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: 첫 지시 줄을 만들지 못했다\. spec-line: .*허락:/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("기존 워크트리에 남은 터미널이 있으면 목록과 함께 거부한다", async () => {
    state({
      next_ids: ["ctx_1"],
      terminals: [
        { handle: "term_old", title: "claude 앞 세션", worktreePath: worktree },
        { handle: "term_other", worktreePath: "/elsewhere" },
      ],
    })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /터미널이 남아 있다/)
    assert.match(r.stdout, /term_old claude 앞 세션/)
    assert.doesNotMatch(r.stdout, /term_other/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("기존 워크트리에 커밋 안 된 변경이 있으면 목록과 함께 거부하고 --dirty-ack 이면 이유를 남기고 띄운다", async () => {
    gitCommand(["init", "-q", worktree])
    writeFileSync(join(worktree, "kept.txt"), "a\n")
    gitCommand(["-C", worktree, "add", "kept.txt"])
    gitCommand(["-C", worktree, "commit", "-q", "-m", "init"])
    writeFileSync(join(worktree, "kept.txt"), "b\n")
    mkdirSync(join(worktree, "other"))
    writeFileSync(join(worktree, "other", "revert.ts"), "x\n")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /거부: 이 워크트리에 커밋 안 된 변경이 2개 있다/)
    assert.match(r.stdout, /^ M kept\.txt$/m)
    assert.match(r.stdout, /^\?\? other\/revert\.ts$/m)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    const acked = await launch(["--worktree", worktree, "--dirty-ack", "끊긴 worker 의 변경을 이어받는다", "--", ...CLAUDE])
    assert.equal(acked.code, 0, both(acked))
    assert.match(acked.stdout, /^dirty-ack: 끊긴 worker 의 변경을 이어받는다$/m)
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("커밋 안 된 변경 검사는 launch 가 복사한 설정 파일과 --terminal 이어 쓰기를 보지 않는다", async () => {
    gitCommand(["init", "-q", worktree])
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    mkdirSync(join(worktree, ".claude"))
    writeFileSync(join(worktree, ".claude", "settings.local.json"), "{}\n")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    writeFileSync(join(worktree, "wip.txt"), "x\n")
    state({ next_ids: ["ctx_2"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_2: shown("input_accepted") } })
    const reused = await launch(["--worktree", worktree, "--", "--terminal", "term_old"])
    assert.equal(reused.code, 0, both(reused))
    assert.doesNotMatch(both(reused), /커밋 안 된 변경/)
  })

  test("--dirty-ack 에 빈 이유를 주면 사용법 오류다", async () => {
    const r = await launch(["--worktree", worktree, "--dirty-ack", " ", "--", ...CLAUDE])
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /--dirty-ack 에는 그대로 띄우는 이유를 적는다/)
  })

  test("--terminal 로 이어 쓰는 터미널은 남은 터미널로 세지 않는다", async () => {
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("orca orchestration worker-start")[0].includes(`--worktree path:${worktree} --terminal term_old`))
  })

  test("--terminal 과 --agent, --model, --effort 는 orca 를 부르기 전에 거부한다", async () => {
    state({ next_ids: ["ctx_1"] })
    for (const opt of ["--agent", "--model", "--effort"]) {
      const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old", opt, "x"])
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /함께 쓰지 못한다/)
      assert.ok(r.stderr.includes(opt), r.stderr)
    }
    for (const args of [
      ["--terminal=term_old", "--agent", "claude"],
      ["--terminal", "term_old", "--model=opus"],
    ]) {
      const r = await launch(["--worktree", worktree, "--", ...args])
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /함께 쓰지 못한다/)
    }
    assert.equal(existsSync(log), false)
  })

  test("등호로 붙인 --terminal= 도 이어 쓰는 터미널로 보고 지시서의 조합을 덧붙이지 않는다", async () => {
    writeFileSync(spec, "# 일\n허락: push\nworker 선택: `claude` `m` effort `기본`. 행: impl-planned. 이유: 테스트. 후보 밖: 가짜 모델.\n")
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--terminal=term_old"])
    assert.equal(r.code, 0, both(r))
    const [started] = lines("orca orchestration worker-start")
    assert.ok(started.includes(`--worktree path:${worktree} --terminal term_old`), started)
    assert.doesNotMatch(started, /--agent|--model|--effort/)
  })

  test("등호로 붙여 고른 조합은 지시서와 대조하고 한 벌만 넘긴다", async () => {
    writeFileSync(spec, "# 일\n허락: push\nworker 선택: `claude` `m` effort `기본`. 행: impl-planned. 이유: 테스트. 후보 밖: 가짜 모델.\n")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const joined = CLAUDE.flatMap((word, at) => (at % 2 ? [] : [`${word}=${CLAUDE[at + 1]}`]))
    const r = await launch(["--worktree", worktree, "--", ...joined])
    assert.equal(r.code, 0, both(r))
    const [started] = lines("orca orchestration worker-start")
    assert.ok(started.endsWith(CLAUDE.join(" ")), started)
    assert.equal(started.split("--agent").length, 2, started)
  })

  test("이어 쓰는 터미널의 agent_unconfigured 는 터미널을 닫지 않고 3 이다", async () => {
    state({
      next_ids: ["ctx_1"],
      terminals: [{ handle: "term_old", worktreePath: worktree }],
      start_errors: ["agent_unconfigured: Terminal term_old is not running a recognized agent"],
    })
    const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"])
    assert.equal(r.code, 3, both(r))
    assert.match(r.stderr, /agent_unconfigured/)
    assert.match(r.stderr, /orca terminal close/)
    assert.deepEqual(lines("orca terminal close"), [])
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("지시서 파일이 없으면 `허락:` 줄 오류 대신 파일 없음과 휴지통 경로로 거부한다", async () => {
    const trashed = join(tmp, "trash", "orch-cleanup-20261202", "orch", "specs", basename(spec))
    mkdirSync(dirname(trashed), { recursive: true })
    writeFileSync(trashed, readFileSync(spec))
    unlinkSync(spec)
    env.ORCH_TRASH_ROOT = join(tmp, "trash")
    const r = await launch(["--worktree", worktree, "--", ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: 지시서 파일이 없다: /m)
    assert.ok(r.stderr.includes(`휴지통에 같은 이름이 있다: ${trashed}. `), both(r))
    assert.doesNotMatch(r.stderr, /허락:/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("hooks review prompt 는 계정 홈에서 hook 신뢰를 고르라고 알린다", async () => {
    state({ next_ids: ["ctx_1"], start_errors: ["Agent startup blocked: agent-hooks-review-prompt"] })
    const r = await launch(["--worktree", worktree, "--", ...CODEX])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^Codex 가 hook 신뢰 확인 화면에서 멈췄다\..*신뢰를 고르기 전까지는 한도 표의 대체 순서에 있는 claude 로 띄운다/m)
    assert.doesNotMatch(r.stderr, /marketplace upgrade/)
  })

  test("--terminal 없이 난 agent_unconfigured 는 보통 실패다", async () => {
    state({ next_ids: ["ctx_1"], start_errors: ["agent_unconfigured: x"] })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
  })

  test("사용법 오류는 2 다", async () => {
    for (const args of [[], ["--worktree", "x", "--name", "y"], ["--repo", "x"], ["--worktree", "x", "--agent", "c"], ["--worktree", "x", "--watch", "1.5"]]) {
      assert.equal((await launch(args)).code, 2, JSON.stringify(args))
    }
  })

  test("옵션의 고유 접두는 펼치고 여러 옵션에 맞는 접두는 2 다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--work", worktree, "--wat=0", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.ok(lines("orca orchestration worker-start")[0].includes(`--worktree path:${worktree} --agent claude`), lines("").join("\n"))
    // --re 는 --repo 와 --resume-remote 에 맞는다
    const ambiguous = await launch(["--re", tmp, "--name", "x", "--", ...CLAUDE])
    assert.equal(ambiguous.code, 2, both(ambiguous))
    assert.match(ambiguous.stderr, /--re 이 여러 옵션의 접두다: --retry-of, --repo, --resume-remote/)
  })
})

describe("worker 선택 줄 대조", () => {
  const SELECTED = "# 일\n허락: push\n- **worker 선택:** `codex` `gpt-6.1-sol` effort `medium`. 행: impl-planned. 이유: CI 리뷰가 Claude 다.\n"

  test("선택 줄이 없으면 orca 를 부르기 전에 형식과 함께 거부한다", async () => {
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /`worker 선택:` 줄이 없다/)
    assert.match(r.stderr, /형식: worker 선택: `<에이전트>` `<모델>` effort/)
    assert.equal(existsSync(log), false)
  })

  test("행이나 이유가 빠진 선택 줄은 거부하고 --lint-ack 으로도 넘기지 못한다", async () => {
    writeFileSync(spec, "# 일\n허락: push\nworker 선택: `codex` `gpt-6.1-sol` effort `medium`\n")
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--worktree", worktree, "--lint-ack", "의도", "--", "--agent", "codex", "--model", "gpt-6.1-sol"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /행 가 빠졌거나 형식이 틀렸다; 이유 가 빠졌거나 형식이 틀렸다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("--agent 나 --model 이 선택 줄과 다르면 둘 다 알리고 거부한다", async () => {
    writeFileSync(spec, SELECTED)
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--worktree", worktree, "--", "--agent", "claude", "--model", "claude-fable-5-2"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /--agent claude, 지시서 codex; --model claude-fable-5-2, 지시서 gpt-6\.1-sol/)
    assert.equal(existsSync(log), false)
  })

  test("선택 줄과 effort 가 같으면 띄운다", async () => {
    writeFileSync(spec, SELECTED)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  for (const [row, effort, reason, allowed] of [
    ["impl-planned", "medium", "", true],
    ["impl-planned", "low", "", false],
    ["impl-explore", "medium", "", true],
    ["impl-explore", "high", "", false],
    ["impl-explore", "high", "후보 밖: 재현에 깊은 추론이 필요하다.", true],
    ["hard-design", "high", "", false],
  ] as const) {
    test(`행의 worker 를 실제 띄우기 전에 검사한다: ${row} ${effort} ${reason}`, async () => {
      writeFileSync(spec, SELECTED.replace("impl-planned", row).replace("effort `medium`", `effort \`${effort}\``).trimEnd() + ` ${reason}\n`)
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--lint-ack", "의도", "--", "--agent", "codex", "--model", "gpt-6.1-sol", ...(effort === "기본" ? [] : ["--effort", effort])], false)
      assert.equal(r.code, allowed ? 0 : 1, both(r))
      if (!allowed) {
        assert.match(r.stderr, /의 worker:/)
        assert.match(r.stderr, /후보 밖: <이유>/)
        assert.deepEqual(lines("orca orchestration worker-start"), [])
      } else if (reason) {
        const line = r.stdout.split("\n").find((line) => line.startsWith("LAUNCH-EFFECTIVE "))!
        assert.deepEqual(JSON.parse(line.slice("LAUNCH-EFFECTIVE ".length)).candidateOverride, {
          row,
          agent: "codex",
          model: "gpt-6.1-sol",
          reason: "재현에 깊은 추론이 필요하다",
          effort: "high",
          effortLimit: "medium",
        })
      } else assert.match(r.stdout, /LAUNCHED ctx_1/)
    })
  }

  test("--agent, --model, --effort 를 모두 빼면 선택 줄의 값으로 띄우고 기록한다", async () => {
    writeFileSync(spec, SELECTED)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /지시서 3번 줄의 `worker 선택:` 값으로 띄운다: --agent codex --model gpt-6\.1-sol --effort medium/)
    assert.match(lines("orca orchestration worker-start")[0], /--agent codex --model gpt-6\.1-sol --effort medium/)
    assert.deepEqual(
      ["agent", "model", "effort"].map((k) => readLaunch(worktree, "ctx_1")?.[k as "agent"]),
      ["codex", "gpt-6.1-sol", "medium"],
    )
  })

  test("선택 줄의 effort 가 기본이면 값을 채울 때 --effort 를 넣지 않는다", async () => {
    writeFileSync(
      spec,
      SELECTED.replace("impl-planned", "simple-apply").replace("`codex` `gpt-6.1-sol` effort `medium`", "`claude` `claude-haiku-5-5` effort `기본`").trimEnd() + " 후보 밖: 사용자 지정.\n",
    )
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--"], false)
    assert.equal(r.code, 0, both(r))
    // 채운 값은 알림 줄로 본다
    assert.match(r.stderr, /값으로 띄운다: --agent claude --model claude-haiku-5-5$/m)
  })

  test("선택 인자를 하나라도 주면 채우지 않고 빠진 값을 거부한다", async () => {
    writeFileSync(spec, SELECTED)
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /--model \(없음\), 지시서 gpt-6\.1-sol; --effort \(없음\), 지시서 medium/)
    assert.doesNotMatch(r.stderr, /`worker 선택:` 값으로 띄운다/)
    assert.equal(existsSync(log), false)
  })

  test("선택 줄이 없으면 채우지 않고 지금처럼 거부한다", async () => {
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /`worker 선택:` 줄이 없다/)
    assert.doesNotMatch(r.stderr, /`worker 선택:` 값으로 띄운다/)
  })

  test("Haiku 기본 effort 는 옵션을 생략하고 띄운다", async () => {
    writeFileSync(
      spec,
      SELECTED.replace("impl-planned", "simple-apply").replace("`codex` `gpt-6.1-sol` effort `medium`", "`claude` `claude-haiku-5-5` effort `기본`").trimEnd() + " 후보 밖: 사용자 지정.\n",
    )
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "claude", "--model", "claude-haiku-5-5"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  for (const reason of ["", " 후보 밖:", " 후보 밖:   ."]) {
    test(`후보 밖 모델은 유효한 이유 없이 시작하지 않는다: ${reason || "표시 없음"}`, async () => {
      writeFileSync(spec, SELECTED.replace("gpt-6.1-sol", "gpt-6-astra").trimEnd() + reason + "\n")
      state({ next_ids: ["ctx_1"] })
      const r = await launch(["--worktree", worktree, "--lint-ack", "의도", "--", "--agent", "codex", "--model", "gpt-6-astra", "--effort", "medium"], false)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /worker: codex gpt-6\.2-sol effort medium/)
      assert.match(r.stderr, /후보 밖: <이유>/)
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    })
  }

  for (const short of [false, true]) {
    test(`후보 밖 이유가 있으면 띄우고 LAUNCH-EFFECTIVE 에 이유를 남긴다: short=${short}`, async () => {
      writeFileSync(spec, SELECTED.replace("gpt-6.1-sol", "gpt-6-astra").trimEnd() + " 후보 밖: 사용자 지정 비교 작업.\n")
      if (short) env.ORCH_OUTPUT = "short"
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6-astra", "--effort", "medium"], false)
      assert.equal(r.code, 0, both(r))
      const line = r.stdout.split("\n").find((line) => line.startsWith("LAUNCH-EFFECTIVE "))!
      assert.deepEqual(JSON.parse(line.slice("LAUNCH-EFFECTIVE ".length)).candidateOverride, {
        row: "impl-planned",
        agent: "codex",
        effort: "medium",
        model: "gpt-6-astra",
        reason: "사용자 지정 비교 작업",
      })
      const history = readFileSync(join(worktree, ".orch/state/launch-history.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      assert.deepEqual(history.at(-1).effective.candidateOverride, JSON.parse(line.slice("LAUNCH-EFFECTIVE ".length)).candidateOverride)
    })
  }

  for (const [model, row, marker, effort] of [
    ["gpt-6.1-sol", "review", "", "medium"],
    ["claude-sonnet-5-5", "visual", "", "low"],
    ["claude-opus-5-5", "ui-design", "", "high"],
  ]) {
    test(`리뷰와 후보 모델을 띄운다: ${model}`, async () => {
      const agent = model.startsWith("claude-") ? "claude" : "codex"
      writeFileSync(spec, `# 일\n허락: push\nworker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: ${row}. 이유: 실험. ${marker}\n`)
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--", "--agent", agent, "--model", model, ...(effort === "기본" ? [] : ["--effort", effort])], false)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /LAUNCHED ctx_1/)
      if (row === "review") {
        assert.match(lines("orca orchestration worker-start")[0], /--agent codex/)
        assert.equal(existsSync(join(env.ORCH_MACHINE_DIR!, "model-turns.json")), false)
      }
    })
  }

  for (const row of ["impl-planned"]) {
    test(`후보 밖 이유가 있어도 실제 예외가 아니면 기록하지 않는다: ${row}`, async () => {
      writeFileSync(spec, SELECTED.replace("impl-planned", row).trimEnd() + " 후보 밖: 선택 줄에서 복사한 이유.\n")
      env.ORCH_OUTPUT = "short"
      const effective = { agent: "codex", model: "gpt-6.1-sol", effort: "medium" }
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, effective })
      const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
      assert.equal(r.code, 0, both(r))
      const line = r.stdout.split("\n").find((line) => line.startsWith("LAUNCH-EFFECTIVE "))!
      assert.deepEqual(JSON.parse(line.slice("LAUNCH-EFFECTIVE ".length)), effective)
    })
  }

  test("--terminal 로 이어 쓸 때도 선택 줄을 검사한다", async () => {
    writeFileSync(spec, "# 일\n허락: push\n")
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", worktreePath: worktree }], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--terminal", "term_old"], false)
    assert.equal(r.code, 1, both(r))
  })

  for (const extra of [" 비교: Sonnet.", "\nexperiment: old"]) {
    test(`새 지시서의 금지 형식은 ack 으로도 넘기지 못한다: ${extra}`, async () => {
      writeFileSync(spec, extra.startsWith(" 비교:") ? SELECTED.replace("이유:", `${extra.trim()} 이유:`) : SELECTED.trimEnd() + extra + "\n")
      const r = await launch(["--worktree", worktree, "--lint-ack", "의도", "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
      assert.equal(r.code, 1, both(r))
      assert.match(r.stderr, /쓰지 않는다/)
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    })
  }
})

for (const value of ["-1", "3초"])
  test(`기다릴 시간의 환경 변수가 0 이상의 초가 아니면 끝없이 기다리지 않고 worker 를 띄우기 전에 2 로 멈춘다: ${value}`, async () => {
    env.LAUNCH_WT_WAIT = value
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /LAUNCH_WT_WAIT 는 0 이상의 초여야 한다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

describe("시작 전 모델 한도", () => {
  const SOL = ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"]
  const PLANNED = "# 일\n허락: push\nworker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: impl-explore. 이유: 테스트."
  const started = () => lines("orca orchestration worker-start")[0] ?? ""
  const once = { next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } }
  function codex(used: number) {
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    const reset = codexUsage(env.ORCH_SYSTEM_CODEX_HOME, used)
    return { reset, account: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } } }
  }
  function override(r: Launch) {
    const line = r.stdout.split("\n").find((line) => line.startsWith("LAUNCH-EFFECTIVE "))
    return line ? JSON.parse(line.slice("LAUNCH-EFFECTIVE ".length)).candidateOverride : undefined
  }

  test("REQ1: 같은 지시서를 두 번 띄워도 지시서의 조합으로 뜨고 같은 행의 다른 후보를 인자로 주면 거부한다", async () => {
    const claude = ["--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium"]
    const selected = PLANNED.replace("`codex` `gpt-6.2-sol`", "`claude` `claude-opus-5-5`") + " 후보 밖: 사용자 지정."
    const next_ids = ["ctx_1", "ctx_2", "ctx_3"]
    state({ next_ids, dispatches: Object.fromEntries(next_ids.map((id) => [id, shown("input_accepted")])) })
    writeFileSync(spec, selected)
    for (const _ of [1, 2]) {
      const r = await launch(["--worktree", worktree, "--", ...claude], false)
      assert.equal(r.code, 0, both(r))
      assert.doesNotMatch(r.stderr + r.stdout, /교대|alternation/)
    }
    // 같은 행의 후보(codex sol medium)라도 지시서와 다르면 거부한다
    const other = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(other.code, 1, both(other))
    assert.match(other.stderr, /`worker 선택:` 과 띄우는 값이 다르다: --agent codex, 지시서 claude/)
    const history = launchHistory(worktree)
    assert.deepEqual(
      history.map((h) => [h.agent, h.effective?.alternation]),
      [
        ["claude", undefined],
        ["claude", undefined],
      ],
    )
    assert.equal(existsSync(join(env.ORCH_MACHINE_DIR!, "model-turns.json")), false)
  })

  for (const value of ["codex", "grok"]) {
    test(`옛 설정 worker.prefer_provider(${value}) 가 남아 있으면 지우라는 경고 한 줄만 내고 지시서의 제공자로 띄운다`, async () => {
      const claude = ["--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium"]
      mkdirSync(join(worktree, ".orch"), { recursive: true })
      writeFileSync(join(worktree, ".orch", "config.json"), JSON.stringify({ worker: { prefer_provider: value } }))
      writeFileSync(spec, PLANNED.replace("`codex` `gpt-6.2-sol`", "`claude` `claude-opus-5-5`") + " 후보 밖: 사용자 지정.")
      state(once)
      const r = await launch(["--worktree", worktree, "--", ...claude], false)
      assert.equal(r.code, 0, both(r))
      assert.deepEqual(r.stderr.match(/^경고: .*prefer_provider.*$/gm), ["경고: worker.prefer_provider 는 없어졌다. 지시서의 worker 선택으로 띄운다. 저장소 설정에서 이 키를 지운다"])
      assert.match(started(), /--agent claude --model claude-opus-5-5 --effort medium/)
    })
  }

  test("REQ1: 선택 인자를 빼고 띄워도 지시서의 조합으로 뜨고 기록에 교대 이유가 남지 않는다", async () => {
    const selected = PLANNED.replace("`codex` `gpt-6.2-sol`", "`claude` `claude-opus-5-5`") + " 후보 밖: 사용자 지정."
    const next_ids = ["ctx_1", "ctx_2"]
    state({ next_ids, dispatches: Object.fromEntries(next_ids.map((id) => [id, shown("input_accepted")])) })
    writeFileSync(spec, selected)
    for (const _ of next_ids) {
      const r = await launch(["--worktree", worktree], false)
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, /값으로 띄운다: --agent claude --model claude-opus-5-5 --effort medium/)
    }
    assert.deepEqual(
      launchHistory(worktree).map((h) => [h.agent, h.effective?.alternation]),
      [
        ["claude", undefined],
        ["claude", undefined],
      ],
    )
  })

  test("usage-limit REQ1: 지시서 모델이 소진되면 한도 표의 같은 등급으로 시작하고 사전 검사에 교대 기록이 없다", async () => {
    gitRepo(worktree)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model sonnet --effort high/)
    assert.match(override(r)?.reason, /^한도: gpt-6\.2-sol /)
    const next = await launch(["--repo", worktree, "--task", "task_1", "--preflight", "--", ...SOL], false)
    assert.equal(next.code, 0, both(next))
    assert.doesNotMatch(next.stdout, /alternation/)
    assert.match(next.stdout, /^PREFLIGHT-OK$/m)
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("작은 수정에서 Grok 을 직접 고르면 후보 밖 이유 없이 띄울 수 없다", async () => {
    writeFileSync(spec, GROK_SMALL.replace(" 후보 밖: 사용자 지정.", ""))
    state(once)
    const r = await launch(["--worktree", worktree], false)
    assert.notEqual(r.code, 0, both(r))
    assert.match(both(r), /후보 밖/)
    assert.equal(started(), "")
  })

  // 가짜 `grok usage --json`. used 가 null 이면 Grok Build 1.0 처럼 요금제 한도를 내지 않고 1 로 끝난다
  const GROK_SMALL = "# 일\n허락: push\nworker 선택: `grok` `grok-4.7` effort `high`. 행: small-fix. 이유: 정해진 작은 수정. 후보 밖: 사용자 지정."
  const CODEX_SMALL = "# 일\n허락: push\n결제 승인 화면의 문구를 고친다.\nworker 선택: `codex` `gpt-6.2-sol` effort `low`. 행: small-fix. 이유: 정해진 작은 수정."
  function grok(used: number | null) {
    const reset = new Date(Date.now() + 3_600_000).toISOString()
    env.GROK_BIN = linkBin(tmp, "fake-grok", "")
    command("fake-grok", (argv) => {
      appendFileSync(log, `grok ${argv.slice(1).join(" ")}\n`)
      return used === null ? result(1, "", "Run /usage inside grok instead\n") : result(0, JSON.stringify({ status: "ok", period: "weekly", usedPercent: used, resetsAt: reset }))
    })
    return reset
  }

  test("usage-limit REQ4: Grok 한도가 남아 있으면 요금제 한도를 한 번 읽고 Grok 으로 띄운다", async () => {
    grok(99.9)
    writeFileSync(spec, GROK_SMALL)
    state(once)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
    assert.doesNotMatch(r.stdout, /USAGE-UNKNOWN grok/)
    assert.equal(lines("grok usage --json").length, 1)
    assert.equal(override(r)?.reason, "사용자 지정")
  })

  test("usage-limit REQ4: Grok 이 요금제 한도를 내지 않으면(Grok Build 1.0) 종료 코드를 이유로 USAGE-UNKNOWN 을 내고 Grok 으로 띄운다", async () => {
    grok(null)
    writeFileSync(spec, GROK_SMALL)
    state(once)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok/)
    assert.deepEqual(r.stdout.match(/^USAGE-UNKNOWN grok .*$/gm), ["USAGE-UNKNOWN grok grok usage 가 요금제 한도를 내지 않았다(종료 코드 1). Grok 결제 인증 파일을 읽지 못했다"])
    assert.doesNotMatch(r.stdout, /Run \/usage/)
  })

  test("usage-limit REQ1, REQ2: Grok 이 소진되면 small-fix 행의 첫 비Grok 후보를 그 칸의 effort 로 띄우고 한도 이유를 기록한다", async () => {
    const reset = grok(100)
    writeFileSync(spec, GROK_SMALL)
    state(once)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex --model gpt-6\.2-sol --effort low/)
    assert.deepEqual(override(r), {
      row: "small-fix",
      agent: "codex",
      model: "gpt-6.2-sol",
      effort: "low",
      from: { agent: "grok", model: "grok-4.7", effort: "high", outsideReason: "사용자 지정" },
      reason: `한도: grok-4.7 주간 100%, ${reset}`,
    })
    assert.deepEqual(launchHistory(worktree).at(-1)?.effective?.candidateOverride?.from?.agent, "grok")
  })

  test("usage-limit REQ2: simple-apply 의 Grok 이 소진되면 행의 첫 후보 Claude Sonnet 을 그 칸의 effort low 로 띄운다", async () => {
    grok(100)
    writeFileSync(spec, GROK_SMALL.replace("small-fix", "simple-apply"))
    state(once)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model (?:sonnet|claude-sonnet-5-6) --effort low/)
    assert.equal(override(r)?.effort, "low")
  })

  test("usage-limit REQ3: Grok 과 행의 다른 후보가 모두 소진되면 Task 를 만들기 전에 풀리는 시각을 알리고 멈춘다", async () => {
    grok(100)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    env.ORCH_OUTPUT = "short"
    writeFileSync(spec, GROK_SMALL)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^REFUSED Grok 과 행 small-fix 의 다른 후보 모두 사용 한도가 남지 않았다/m)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: grok-4\.7 주간/m)
    assert.match(r.stdout, /^USAGE-RESET /m)
    assert.equal(started(), "")
  })

  test("usage-limit REQ2: Codex 와 같은 등급 Claude 가 소진되면 한도 표 끝의 Grok 으로 대체하고 결제 낱말 경고와 기록을 남긴다", async () => {
    grok(10)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    writeFileSync(spec, CODEX_SMALL)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
    assert.deepEqual(r.stderr.match(/^경고: 한도 때문에 Grok .*$/gm), ["경고: 한도 때문에 Grok 으로 대체했다. 지시서 3번 줄에 결제나 잠금 낱말(결제)이 있다. 다른 제공자의 리뷰로 결과를 확인한다"])
    const recorded = override(r)
    assert.equal(recorded?.agent, "grok")
    assert.deepEqual(recorded?.from, { agent: "codex", model: "gpt-6.2-sol", effort: "low" })
    assert.match(recorded?.reason, /^한도: gpt-6\.2-sol /)
  })

  for (const row of ["impl-planned", "impl-explore", "design"]) {
    test(`${row}의 Sol과 Opus가 모두 소진되면 한도 표 끝의 Grok으로 띄운다`, async () => {
      grok(10)
      const { account } = codex(100)
      state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
      writeFileSync(spec, PLANNED.replace("impl-explore", row))
      const r = await launch(["--worktree", worktree], false)
      assert.equal(r.code, 0, both(r))
      assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
    })
  }

  test("단순 반영에서 Sonnet과 Sol이 모두 소진되면 한도 표 끝의 Grok으로 띄운다", async () => {
    grok(10)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    writeFileSync(spec, "# 일\n허락: push\nworker 선택: `claude` `claude-sonnet-5-6` effort `low`. 행: simple-apply. 이유: 문구 수정.")
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
  })

  test("usage-limit REQ2: Grok 으로 대체하지 않으면 결제 낱말이 있어도 한도 경고를 내지 않는다", async () => {
    grok(100)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, CODEX_SMALL)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude/)
    assert.doesNotMatch(r.stderr, /한도 때문에 Grok/)
  })

  test("다른 제공자에 여유가 더 많아도 지시서의 모델을 유지한다", async () => {
    const { account } = codex(99.9)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex --model gpt-6\.2-sol --effort medium/)
    assert.equal(override(r), undefined)
    // 계정과 한도는 판정에서 한 번에 읽는다. 나머지 두 번은 Task 를 만들기 전과 띄우기 직전의 계정 확인이다
    assert.equal(lines("orca account list").length, 3)
  })

  // `codex app-server` 의 hooks/list 와 `codex debug models` 를 흉내 낸다. trust 는 플러그인 hook 하나의 trustStatus 다
  function codexWithHook(trust: string): void {
    const models = ["gpt-6.2-sol", "gpt-6.3-astra"].map((slug) => ({ slug, visibility: "list", supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }] }))
    const hook = { eventName: "preToolUse", command: "/plugins/x/bin/hook", source: "plugin", pluginId: "x@market", enabled: true, trustStatus: trust }
    // 실제 Codex 홈을 고치지 않게 빈 홈을 준다. key 와 currentHash 가 없는 응답이라 자동 신뢰하지 않는다
    env.CODEX_HOME = join(tmp, "codex-home")
    env.CODEX_BIN = linkBin(
      tmp,
      "codex",
      `
      if (process.argv[2] === 'hooks-list') {
        console.log(JSON.stringify({ id: 2, result: { data: [{ cwd: '/', hooks: [${JSON.stringify(hook)}], warnings: [], errors: [] }] } }))
      } else console.log(${JSON.stringify(JSON.stringify({ models }))})`,
    )
  }

  test("Codex 계정 홈의 hook 이 신뢰를 기다리면 같은 등급 claude 로 띄우고 신뢰를 고르는 방법을 알린다", async () => {
    codexWithHook("modified")
    state(once)
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model sonnet --effort high/)
    assert.match(r.stderr, /^경고: Codex 계정 홈의 hook 이 신뢰를 기다려\(x@market 1개\(modified\)\) 같은 등급 claude sonnet 로 바꿨다\. .*CODEX_HOME=.* codex 를 한 번 열어/m)
    assert.equal(override(r)?.reason, "Codex hook 신뢰 대기: x@market 1개(modified)")
    assert.equal(launchHistory(worktree)[0].effective?.candidateOverride?.reason, "Codex hook 신뢰 대기: x@market 1개(modified)")
  })

  test("설치된 플러그인의 hook 이 신뢰를 기다리면 신뢰로 기록하고 codex 로 띄운다", async () => {
    const home = join(tmp, "codex-home")
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, "config.toml"), '[plugins."x@market"]\nenabled = true\n')
    const hooks = join(tmp, "fake-hooks.json")
    const key = "x@market:hooks/hooks.json:pre_tool_use:0:0"
    writeFileSync(
      hooks,
      JSON.stringify([
        {
          key,
          eventName: "preToolUse",
          command: "/plugins/x/bin/hook",
          source: "plugin",
          pluginId: "x@market",
          enabled: true,
          trustStatus: "modified",
          currentHash: "sha256:c1/sha256:d2e3f4a5b6c7d8e9",
        },
      ]),
    )
    Object.assign(env, {
      CODEX_BIN: linkBin(tmp, "codex", ""),
      CODEX_HOME: home,
      FAKE_CODEX_HOOKS: hooks,
      FAKE_CODEX_MODELS: JSON.stringify({ models: [{ slug: "gpt-6.2-sol", visibility: "list", supported_reasoning_levels: [{ effort: "medium" }] }] }),
    })
    command("codex", () => result(0, env.FAKE_CODEX_MODELS))
    command("node", (argv) => {
      assert.ok(argv[2].endsWith("/codex-hook-trust.ts"), argv.join(" "))
      const config = join(home, "config.toml")
      if (argv[3] === "--write") {
        for (const [name, entry] of Object.entries(JSON.parse(argv[4]) as Record<string, Record<string, string>>)) {
          appendFileSync(config, `\n[hooks.state.${JSON.stringify(name)}]\n`)
          for (const [k, value] of Object.entries(entry)) appendFileSync(config, `${k} = ${JSON.stringify(value)}\n`)
        }
        return result(0, JSON.stringify({ result: { status: "ok" } }))
      }
      assert.equal(argv[3], "--list")
      const pending = JSON.parse(readFileSync(hooks, "utf8"))
      if (readFileSync(config, "utf8").includes("trusted_content_hash")) pending[0].trustStatus = "trusted"
      return result(0, JSON.stringify({ result: { data: [{ hooks: pending }] } }))
    })
    state(once)
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex --model gpt-6\.2-sol --effort medium/)
    assert.ok(r.stdout.includes(`HOOK-TRUSTED ${home} ${key} d2e3f4a5b6c7`), both(r))
    assert.doesNotMatch(r.stderr, /신뢰를 기다려/)
    assert.equal(override(r), undefined)
    assert.match(readFileSync(join(home, "config.toml"), "utf8"), /trusted_content_hash = "sha256:d2e3f4a5b6c7d8e9"/)
  })

  test("Codex hook 이 모두 신뢰됐으면 codex 로 띄운다", async () => {
    codexWithHook("trusted")
    state(once)
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex --model gpt-6\.2-sol --effort medium/)
    assert.doesNotMatch(r.stderr, /신뢰를 기다려/)
    assert.equal(override(r), undefined)
  })

  test("hook 신뢰를 기다리는데 한도 표에 대신 띄울 모델이 없으면 워크트리를 만들기 전에 멈춘다", async () => {
    codexWithHook("untrusted")
    state(once)
    // 선택 표의 어느 행에도 없는 모델이라 한도 표에서 대체 후보를 찾지 못한다
    writeFileSync(spec, PLANNED.replace("gpt-6.2-sol", "gpt-9-test") + " 후보 밖: 사용자 지정.")
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-9-test", "--effort", "medium"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /^거부: Codex 계정 홈의 hook 이 신뢰를 기다려\(x@market 1개\(untrusted\)\).*한도 표의 순서에 대신 띄울 Claude 모델이 없다/m)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  // hook 이 승인을 기다리는 Codex(한도는 남았다)와 Claude 의 전체 주간, Fable 주간 사용률
  function hookWait(used: { claude: number; fable: number }): void {
    codexWithHook("untrusted")
    grok(10)
    const claude = claudeProfile(env.ORCA_CLAUDE_PROFILES!, used.claude)
    Object.assign(claude.rateLimits, { fableWeekly: { usedPercent: used.fable, resetsAt: Date.now() + 3_600_000 } })
    state({ ...once, accounts: { codex: codex(0).account, claude } })
  }
  const selected = (agent: string, model: string, effort: string, row: string, outside = "") =>
    writeFileSync(spec, `# 일\n허락: push\nworker 선택: \`${agent}\` \`${model}\` effort \`${effort}\`. 행: ${row}. 이유: 테스트.${outside}`)
  const OUTSIDE = " 후보 밖: 사용자 지정."

  // grade 는 요청한 모델의 등급과 견준 말이다. grok-4.7 은 3등급이고 astra 는 4, sol high 는 3, sol medium 은 2등급이다
  for (const [model, effort, row, outside, grade] of [
    ["gpt-6.3-astra", "medium", "hard-design", "", "등급이 낮은 "],
    ["gpt-6.3-astra", "medium", "impl-hard", "", "등급이 낮은 "],
    ["gpt-6.2-sol", "high", "impl-explore", OUTSIDE, "같은 등급 "],
    ["gpt-6.2-sol", "medium", "impl-explore", "", ""],
  ] as const) {
    test(`Claude 가 모두 소진되고 Codex 가 hook 승인을 기다리면 Grok 으로 띄운다: ${row} ${model} ${effort}`, async () => {
      hookWait({ claude: 100, fable: 100 })
      selected("codex", model, effort, row, outside)
      const r = await launch(["--worktree", worktree], false)
      assert.equal(r.code, 0, both(r))
      assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
      assert.equal(override(r)?.agent, "grok")
      assert.match(override(r)?.reason ?? "", /^한도: /)
      // 처음 고른 Claude 가 아니라 실제로 띄운 조합을 적는다
      const warning = r.stderr.split("\n").find((line) => line.startsWith("경고: Codex 계정 홈의 hook")) ?? ""
      assert.ok(warning.startsWith(`경고: Codex 계정 홈의 hook 이 신뢰를 기다려(x@market 1개(untrusted)) ${grade}grok grok-4.7 로 바꿨다. `), r.stderr)
      assert.match(warning, / codex 를 한 번 열어/)
      assert.doesNotMatch(r.stderr, /claude .*로 바꿨다/)
    })
  }

  test("Claude 에서 시작해 모두 소진되고 Codex 가 hook 승인을 기다려도 Grok 으로 띄운다", async () => {
    hookWait({ claude: 100, fable: 100 })
    selected("claude", "claude-fable-5-2", "medium", "impl-hard", OUTSIDE)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
  })

  for (const [model, effort, row, outside, claude] of [
    ["gpt-6.3-astra", "medium", "hard-design", "", /--agent claude --model (?:fable|claude-fable-5-2) --effort medium/],
    ["gpt-6.2-sol", "high", "impl-explore", OUTSIDE, /--agent claude --model (?:opus|claude-opus-5-6) --effort high/],
  ] as const) {
    test(`Codex 가 hook 승인을 기다려도 Claude 한도가 남으면 Claude 로 띄운다: ${model} ${effort}`, async () => {
      hookWait({ claude: 0, fable: 0 })
      selected("codex", model, effort, row, outside)
      const r = await launch(["--worktree", worktree], false)
      assert.equal(r.code, 0, both(r))
      assert.match(started(), claude)
    })
  }

  test("Codex 가 hook 승인을 기다려도 등급이 낮은 Claude 모델의 한도가 남으면 Grok 을 쓰지 않는다", async () => {
    hookWait({ claude: 0, fable: 100 })
    selected("codex", "gpt-6.3-astra", "medium", "hard-design")
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^USAGE-LIMIT 한도: fable /m)
    assert.equal(started(), "")
    // 띄우지 않았으니 바꿨다고 하지 않고, 신뢰를 고르는 방법은 그대로 알린다
    assert.doesNotMatch(r.stderr, /로 바꿨다/)
    assert.match(r.stderr, /^경고: Codex 계정 홈의 hook 이 신뢰를 기다려.* codex 를 한 번 열어/m)
  })

  test("보안 리뷰는 Claude 가 모두 소진되고 Codex 가 hook 승인을 기다려도 Grok 으로 바꾸지 않는다", async () => {
    hookWait({ claude: 100, fable: 100 })
    selected("claude", "claude-sonnet-5-6", "high", "security-review")
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: 보안 리뷰는 Claude 로만 하는데/)
    assert.equal(started(), "")
  })

  test("Claude 가 모두 소진되고 Codex 가 hook 승인을 기다려도 구현 등급보다 낮은 Grok 으로는 리뷰하지 않는다", async () => {
    gitRepo(worktree)
    env.GITHUB_MEMORY = join(tmp, "memory.json")
    writeFileSync(env.GITHUB_MEMORY, JSON.stringify({ state: { prs: { 5: { headRefName: "feat/impl", url: "https://github.com/o/r/pull/5" } } } }))
    const impl = { agent: "codex", model: "gpt-6.3-astra", effort: "medium", row: "impl-hard" }
    recordHistory(worktree, {
      ...impl,
      dispatch: "ctx_impl",
      task: "task_impl",
      run: null,
      terminal: null,
      at: "2026-12-18T00:00:00.000Z",
      branch: "feat/impl",
      worktree,
      spec,
      title: "구현",
      retry_of: null,
    })
    hookWait({ claude: 100, fable: 100 })
    selected("codex", impl.model, impl.effort, "review", OUTSIDE)
    appendFileSync(spec, "\n리뷰 PR: #5\n")
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /구현 모델보다 낮은 리뷰 모델로는 바꾸지 않는다/)
    assert.equal(started(), "")
  })

  // 지금 모델 표에는 다른 후보 없이 Grok 만 남는 줄이 없어, Claude 후보를 모두 빼는 조건을 주고 판정을 직접 부른다
  test("hook 승인 대기만 있고 남은 후보가 Grok 뿐이면 Grok 을 고르지 않고 거절한다", async () => {
    env.CODEX_BIN = "codex"
    writeFileSync(spec, PLANNED)
    const pending = { eventName: "preToolUse", command: "/plugins/x/bin/hook", source: "plugin", pluginId: "x@market", enabled: true, trustStatus: "untrusted" }
    const home = join(tmp, "codex-home")
    const usage: ReturnType<typeof launchLimits> = {
      read: () => ({ windows: [] }),
      account: () => null,
      codexHome: () => ({ home, failure: null }),
      changed: () => false,
      readings: () => [],
    }
    const belowFloor = (c: { agent: string | null }) => (c.agent === "claude" ? "뺀 후보" : null)
    let text = ""
    await callIn(
      () => {
        text = decideSettings(spec, [...SOL], worktree, { retry: false, continuation: false, belowFloor, usage }).reject?.text ?? ""
        return 0
      },
      env,
      { node: () => result(0, JSON.stringify({ result: { data: [{ hooks: [pending] }] } })), codex: () => result(1), git: (argv, opts) => gitCommand(argv.slice(1), opts) },
    )
    assert.match(text, /^Codex 계정 홈의 hook 이 신뢰를 기다려.*한도 표의 순서에 대신 띄울 Claude 모델이 없다/)
  })

  for (const short of [false, true]) {
    test(`소진이면 같은 등급을 실행하고 처음 요청을 출력과 이력에 남긴다: short=${short}`, async () => {
      const { account, reset } = codex(100)
      state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
      writeFileSync(spec, PLANNED + " 후보 밖: 사용자 지정.")
      if (short) env.ORCH_OUTPUT = "short"
      const r = await launch(["--worktree", worktree, "--", ...SOL], false)
      assert.equal(r.code, 0, both(r))
      assert.match(started(), /--agent claude --model sonnet --effort high/)
      const expected = {
        row: "impl-explore",
        agent: "claude",
        model: "sonnet",
        effort: "high",
        from: { agent: "codex", model: "gpt-6.2-sol", effort: "medium", outsideReason: "사용자 지정" },
        reason: `한도: gpt-6.2-sol 주간 100%, ${reset}`,
      }
      assert.deepEqual(override(r), expected)
      assert.deepEqual(launchHistory(worktree).at(-1)?.effective?.candidateOverride, expected)
      assert.deepEqual(readLaunch(worktree, "ctx_1")?.effective?.candidateOverride, expected)
    })
  }

  test("한도 표의 대체 후보가 모두 소진되면 Task 와 워크트리를 만들기 전에 멈춘다", async () => {
    gitRepo(worktree)
    grok(100)
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    env.ORCH_OUTPUT = "short"
    writeFileSync(spec, PLANNED.replace("행: impl-explore", "행: design") + "\n브랜치: feat/limit\n")
    const r = await launch(["--repo", worktree, "--name", "limit", "--", ...SOL], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^REFUSED 한도 표의 순서에서/m)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: gpt-6\.2-sol 주간/m)
    assert.match(r.stdout, /^USAGE-LIMIT 한도: opus 주간/m)
    assert.match(r.stdout, /^USAGE-RESET /m)
    assert.equal(started(), "")
    assert.deepEqual(lines("make "), [])
  })

  for (const left of ["none", "claude"] as const) {
    const title = {
      none: "추첨할 작업도 모든 제공자가 소진되면 Task 와 워크트리를 만들기 전에 멈춘다",
      claude: "추첨할 작업은 지시서의 제공자가 소진돼도 다른 제공자가 남았으면 워크트리를 만든다",
    }[left]
    test(title, async () => {
      gitRepo(worktree)
      grok(100)
      const { account } = codex(100)
      state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, left === "none" ? 100 : 0) } })
      const sol = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
      const opus = { agent: "claude", model: "claude-opus-5-6", effort: "medium" }
      mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
      const row = {
        id: "design",
        default_candidate: sol,
        distribution: "ready",
        policy_version: "design",
        candidates: [
          { ...sol, rank: 1, ratio: 0.95 },
          { ...opus, rank: null, ratio: 0.05 },
        ],
      }
      writeFileSync(join(env.ORCH_MACHINE_DIR!, "routing-policy.json"), JSON.stringify({ recalculated_at: 1, catalog: [sol, opus], rows: [row] }))
      env.ORCH_OUTPUT = "short"
      writeFileSync(spec, PLANNED.replace("행: impl-explore", "행: design") + "\n브랜치: feat/limit\n")
      const r = await launch(["--repo", worktree, "--name", "limit"], false)
      assert.equal(lines("make ").length, left === "none" ? 0 : 1, both(r))
      if (left === "claude") {
        assert.equal(r.code, 0, both(r))
        assert.match(started(), /--agent claude /)
        return
      }
      assert.equal(r.code, 1, both(r))
      assert.match(r.stdout, /^USAGE-RESET /m)
      assert.equal(started(), "")
    })
  }

  test("탐색 구현 행은 Codex 와 Claude 가 소진되면 후보 끝의 Grok grok-4.7 high 로 띄운다", async () => {
    const { account } = codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
    assert.equal(override(r)?.agent, "grok")
    assert.equal(override(r)?.effort, "high")
    assert.deepEqual(override(r)?.from, { agent: "codex", model: "gpt-6.2-sol", effort: "medium" })
    assert.match(override(r)?.reason ?? "", /^한도: gpt-6\.2-sol /)
    assert.match(r.stdout, /^USAGE-UNKNOWN grok /m)
  })

  // 크레딧이 소진된 Codex 계정. 실제 기록처럼 두 창이 모두 비어 있다
  function codexCredits() {
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    rollout(env.ORCH_SYSTEM_CODEX_HOME, "credits", [
      session(),
      turn("task_started"),
      token(new Date(Date.now() - 1000).toISOString(), { limit_id: "premium", limit_name: null, primary: null, secondary: null, rate_limit_reached_type: "workspace_member_credits_depleted" }),
    ])
    return { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } }
  }

  test("Codex 크레딧이 소진되면 Grok 보다 Claude 를 먼저 고르고, 푸는 방법과 대체 이유를 보여 준다", async () => {
    grok(10)
    state({ ...once, accounts: { codex: codexCredits(), claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model sonnet --effort high/)
    assert.equal(override(r)?.reason, "한도: gpt-6.2-sol 크레딧 소진, 풀리는 시각 모름")
    assert.equal(r.stdout.match(/^USAGE-DEPLETED codex .*limit-clear codex/gm)?.length, 1)
  })

  test("Orca 경보로 초기화 시각을 알면 Codex 소진 안내에 그 시각을 보이고, 충전을 전제로 말하지 않는다", async () => {
    grok(10)
    state({ ...once, accounts: { codex: codexCredits(), claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, PLANNED)
    const until = Date.now() + 86_400_000
    await callIn(async () => {
      recordWorkerLimited(Date.now(), { run: "run_1", provider: "codex", dispatch: "d" })
      recordLimitReset("run_1", "d", until, Date.now())
      return 0
    }, env)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    const line = r.stdout.split("\n").find((text) => text.startsWith("USAGE-DEPLETED codex")) ?? ""
    assert.ok(line.includes(new Date(until).toISOString()), line)
    assert.doesNotMatch(line, /채웠/)
    assert.match(override(r)?.reason ?? "", /Orca 경보의 초기화 시각/)
  })

  test("limit-clear codex 를 부른 뒤에는 앞서 본 크레딧 소진을 풀고 Codex 로 띄운다", async () => {
    grok(10)
    state({ ...once, accounts: { codex: codexCredits(), claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, PLANNED)
    const cleared = await callIn(async () => limitClear(["codex", "--run", "run_1"]), env)
    assert.equal(cleared.code, 0, cleared.stderr)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex --model gpt-6\.2-sol --effort medium/)
    assert.doesNotMatch(r.stdout, /USAGE-DEPLETED/)
  })

  test("두 제공자가 함께 소진이면 세 번째로 간다: Codex 에서 시작하면 Claude 를 건너뛰고 Grok 으로 띄우며 이유를 둘 다 남긴다", async () => {
    grok(10)
    state({ ...once, accounts: { codex: codexCredits(), claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
    assert.match(override(r)?.reason ?? "", /^한도: gpt-6\.2-sol 크레딧 소진, 풀리는 시각 모름; 한도: sonnet 주간 100%, /)
  })

  test("두 제공자가 함께 소진이면 세 번째로 간다: Grok 에서 시작하고 행 후보가 Codex 하나여도 Claude 로 띄운다", async () => {
    grok(100)
    state({ ...once, accounts: { codex: codexCredits(), claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0) } })
    writeFileSync(spec, GROK_SMALL.replace("small-fix", "impl-planned"))
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model sonnet --effort high/)
  })

  for (const [claudeUsed, agent] of [
    [0, "claude"],
    [100, "grok"],
  ] as const) {
    test(`spec 단계 지시서는 Claude 를 먼저 보고 Grok 을 마지막에 본다: Claude 사용률 ${claudeUsed} 이면 ${agent}`, async () => {
      grok(10)
      state({ ...once, accounts: { codex: codexCredits(), claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, claudeUsed) } })
      writeFileSync(spec, `${PLANNED.replace("impl-explore", "design")}\n기능 단계: spec\n`)
      const r = await launch(["--worktree", worktree], false)
      assert.equal(r.code, 0, both(r))
      assert.match(started(), new RegExp(`--agent ${agent} `))
    })
  }

  test("한도 미확인과 옛 설정을 한 번씩 알리고 원래 모델로 띄운다", async () => {
    writeFileSync(spec, PLANNED)
    mkdirSync(join(worktree, ".orch"))
    writeFileSync(join(worktree, ".orch", "config.json"), JSON.stringify({ routing: { usage_boost: "old" } }))
    state(once)
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(r.code, 0, both(r))
    assert.equal([...r.stdout.matchAll(/^USAGE-UNKNOWN codex /gm)].length, 1)
    assert.equal([...r.stderr.matchAll(/routing\.usage_boost/g)].length, 1)
    assert.match(started(), /--agent codex/)
  })

  test("계정이 바뀌면 예약 전에 새 계정의 한도를 다시 읽는다", async () => {
    const { account } = codex(100)
    const other = { activeAccountId: null, systemDefault: { providerAccountId: "new-creator" } }
    state({ ...once, accounts: { codex: other }, account_schedule: { codex: [account, other] } })
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent codex/)
  })

  test("워크트리가 준비된 뒤 계정이 바뀌면 시작하지 않는다", async () => {
    const { account } = codex(0)
    const other = { activeAccountId: null, systemDefault: { providerAccountId: "new-creator" } }
    state({ ...once, accounts: { codex: other }, account_schedule: { codex: [account, account] } })
    writeFileSync(spec, PLANNED)
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /선택 계정이 준비 중 바뀌었다/)
    assert.equal(started(), "")
  })

  // 계정을 처음 읽은 뒤로 읽을 때마다 다른 계정이 선택돼 있다. from 은 그대로 답할 횟수다
  const accountsKeepChanging = (first: unknown, from = 1) => {
    let reads = 0
    orcaReply((args) => {
      if (args[0] !== "account") return null
      const codex = ++reads <= from ? first : { activeAccountId: null, systemDefault: { providerAccountId: `creator-${reads}` } }
      return result(0, JSON.stringify({ ok: true, result: args.includes("--agent") ? codex : { codex } }))
    })
  }

  test("계정이 검사하는 동안 계속 바뀌면 어느 계정의 한도인지 모르므로 워크트리를 만들지 않고 멈춘다", async () => {
    const { account } = codex(0)
    state(once)
    accountsKeepChanging(account)
    writeFileSync(spec, PLANNED + "\n브랜치: feat/limit\n")
    gitRepo(worktree)
    const r = await launch(["--repo", worktree, "--name", "limit", "--", ...SOL], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: Orca 의 선택 계정이 검사 중 계속 바뀌었다/)
    assert.deepEqual([lines("make "), started()], [[], ""])
  })

  test("검사하는 사이 바뀐 계정까지 모두 소진이면 앞 계정의 여유를 믿지 않고 워크트리를 만들기 전에 멈춘다", async () => {
    gitRepo(worktree)
    grok(100)
    const { account } = codex(100)
    const before = { activeAccountId: null, systemDefault: { providerAccountId: "old-creator" } }
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) }, account_schedule: { codex: [before, account] } })
    writeFileSync(spec, PLANNED.replace("행: impl-explore", "행: design") + "\n브랜치: feat/limit\n")
    const r = await launch(["--repo", worktree, "--name", "limit", "--", ...SOL], false)
    assert.equal(r.code, 1, both(r))
    assert.match(both(r), /^USAGE-LIMIT 한도: gpt-6\.2-sol 주간/m)
    assert.deepEqual([lines("make "), started()], [[], ""])
  })

  const exhaust = (account: unknown) => {
    codex(100)
    state({ ...once, accounts: { codex: account, claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 100) } })
  }

  for (const [name, change, reason] of [
    ["계정이 계속 바뀌면", accountsKeepChanging, /거부: Orca 의 선택 계정이 검사 중 계속 바뀌었다/],
    ["그 계정과 대신할 모델의 한도가 모두 차면", exhaust, /^USAGE-LIMIT 한도: gpt-6\.2-sol 주간/m],
  ] as const)
    test(`추첨한 뒤 ${name} worker 를 시작하지 않는다`, async () => {
      gitRepo(worktree)
      const { account } = codex(0)
      grok(100)
      state(once)
      const sol = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
      mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
      const row = { id: "impl-explore", default_candidate: sol, distribution: "ready", policy_version: "p", candidates: [{ ...sol, rank: 1, ratio: 1 }] }
      writeFileSync(join(env.ORCH_MACHINE_DIR!, "routing-policy.json"), JSON.stringify({ recalculated_at: 1, catalog: [sol], rows: [row] }))
      writeFileSync(spec, PLANNED + "\n브랜치: feat/limit\n")
      let made = false
      const usual = env.MAKE_WORKTREE!
      shellScript(usual, () => {
        mkdirSync(join(tmp, "new"), { recursive: true })
        made = true
        change(account)
        return result(0, `${join(tmp, "new")}\n`)
      })
      const r = await launch(["--repo", worktree, "--name", "limit"], false)
      assert.equal(made, true, both(r))
      assert.equal(r.code, 1, both(r))
      assert.match(both(r), reason)
      assert.equal(started(), "")
    })

  test("워크트리 선택 거절 뒤 다시 부르기 전에 계정이 바뀌면 다시 부르지 않고 배정을 풀어 준다", async () => {
    gitRepo(worktree)
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    const { account } = codex(0)
    state({ ...once, accounts: { codex: account } })
    writeFileSync(spec, PLANNED)
    const other = { activeAccountId: null, systemDefault: { providerAccountId: "new-creator" } }
    orcaReply((args) => {
      if (args[1] !== "worker-start") return null
      state({ ...once, accounts: { codex: other }, start_errors: ["selector_not_found"] })
      return null
    })
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /선택 계정이 준비 중 바뀌었다/)
    assert.equal(lines("orca orchestration worker-start").length, 1)
    const [work] = JSON.parse(readFileSync(join(worktree, ".orch/state/work-assignments.json"), "utf8"))
    assert.equal(work.pending, undefined)
  })

  test("워크트리 선택 거절 뒤 계정을 다시 읽다 실패해도 다시 부르지 않고 배정을 풀어 준다", async () => {
    gitRepo(worktree)
    gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"])
    const { account } = codex(0)
    state({ ...once, accounts: { codex: account }, start_errors: ["selector_not_found"] })
    writeFileSync(spec, PLANNED)
    orcaReply((args) => {
      if (args[0] === "account" && lines("orca orchestration worker-start").length) throw new Error("계정 조회가 끊겼다")
      return null
    })
    const r = await launch(["--worktree", worktree, "--", ...SOL], false)
    assert.notEqual(r.code, 0, both(r))
    assert.equal(lines("orca orchestration worker-start").length, 1)
    const [work] = JSON.parse(readFileSync(join(worktree, ".orch/state/work-assignments.json"), "utf8"))
    assert.equal(work.pending, undefined)
  })

  test("--task 재시도는 한도를 읽고 터미널 이어 쓰기는 읽지 않는다", async () => {
    const { account } = codex(100)
    writeFileSync(spec, PLANNED)
    gitRepo(worktree)
    recordHistory(worktree, {
      dispatch: "ctx_old",
      task: "task_1",
      run: null,
      terminal: "term_old",
      at: "2026-11-20T00:00:00.000Z",
      branch: null,
      worktree,
      spec,
      title: "일",
      agent: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
      row: "impl-explore",
      retry_of: null,
    })
    state({ ...once, accounts: { codex: account } })
    const r = await launch(["--repo", worktree, "--task", "task_1", "--", ...SOL], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--task task_1 .*--agent claude --model sonnet --effort high/)
    assert.match(readLaunch(worktree, "ctx_1")?.effective?.candidateOverride?.reason ?? "", /^한도:/)
    resetLog()
    state(once)
    const reused = await launch(["--worktree", worktree, "--", "--terminal", "term_old"], false)
    assert.equal(reused.code, 0, both(reused))
    assert.deepEqual(lines("orca account list"), [])
    assert.equal(existsSync(join(env.ORCH_MACHINE_DIR!, "model-turns.json")), false)
  })
})

describe("모델 세대", () => {
  const SOL = "# 일\n허락: push\n- **worker 선택:** `codex` `gpt-6.1-sol` effort `medium`. 행: impl-explore. 이유: 탐색이 필요하다.\n"
  const NEW_SOL = SOL.replace("gpt-6.1-sol", "gpt-6.2-sol")
  const FABLE = "# 일\n허락: push\n- **worker 선택:** `claude` `claude-fable-5-2` effort `기본`. 행: impl-hard. 이유: 어렵다. 후보 밖: 사용자 지정.\n"
  const sol = (slug: string, description: string) => ({ slug, visibility: "list", description, supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] })

  // 실제 codex 를 부르지 않고 `codex debug models` 출력을 흉내 낸다
  function codexList(models: unknown[]): void {
    env.CODEX_BIN = linkBin(tmp, "codex", `console.log(${JSON.stringify(JSON.stringify({ models }))})`)
  }
  function started(): string {
    return lines("orca orchestration worker-start")[0] ?? ""
  }
  function effective(r: Launch): Record<string, unknown> | undefined {
    const line = r.stdout.split("\n").find((line) => line.startsWith("LAUNCH-EFFECTIVE "))
    return line ? JSON.parse(line.slice("LAUNCH-EFFECTIVE ".length)) : undefined
  }
  function history(): Record<string, any> {
    return JSON.parse(readFileSync(join(worktree, ".orch/state/launch-history.jsonl"), "utf8").trim().split("\n").at(-1)!)
  }

  test("지시서에 옛 세대가 적혀도 거절하지 않고 같은 계열의 새 세대로 띄운다. effort 는 그대로다", async () => {
    writeFileSync(spec, SOL)
    codexList([sol("gpt-6.2-sol", "Fast, go-to model for coding."), sol("gpt-6.1-sol", "Previous generation model for coding."), sol("gpt-6.2-astra", "Our most capable model.")])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --agent codex --model gpt-6\.2-sol --effort medium(?: |$)/)
    const generation = { from: "gpt-6.1-sol", to: "gpt-6.2-sol", reason: "같은 계열 새 세대" }
    assert.deepEqual(effective(r)?.generation, generation)
    assert.equal(history().model, "gpt-6.2-sol")
    assert.deepEqual(history().effective.generation, generation)
  })

  test("새 세대를 이 계정이 받지 못하면 그 띄우기만 받을 수 있는 옛 세대로 띄우고 이유를 남긴다", async () => {
    writeFileSync(spec, NEW_SOL)
    codexList([sol("gpt-6.1-sol", "Fast, go-to model for coding."), sol("gpt-6-sol", "Legacy model.")])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model gpt-6\.1-sol --effort medium(?: |$)/)
    assert.deepEqual(effective(r)?.generation, { from: "gpt-6.2-sol", to: "gpt-6.1-sol", reason: "gpt-6.2-sol 를 이 계정이 받지 못해 이 띄우기만 옛 세대로 띄웠다" })
  })

  test("표의 세대가 목록의 최신이면 바꾸지 않고 기록에 남기지 않는다", async () => {
    writeFileSync(spec, NEW_SOL)
    codexList([sol("gpt-6.2-sol", "Fast, go-to model for coding."), sol("gpt-6.1-sol", "Previous generation model.")])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model gpt-6\.2-sol --effort medium(?: |$)/)
    assert.equal(effective(r)?.generation, undefined)
    assert.equal(history().effective?.generation, undefined)
  })

  test("`후보 밖:` 으로 직접 고른 옛 세대는 MODEL-OUTDATED 로 거절하고 worker 를 띄우지 않는다", async () => {
    writeFileSync(spec, SOL.replace("이유: 탐색이 필요하다.", "이유: 탐색이 필요하다. 후보 밖: 6.1 세대로 재현한다.").replace("effort `medium`", "effort `low`"))
    codexList([sol("gpt-6.2-sol", "Fast, go-to model for coding."), sol("gpt-6.1-sol", "Previous generation model for coding.")])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "low"], false)
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /MODEL-OUTDATED gpt-6\.1-sol → gpt-6\.2-sol/)
    assert.match(r.stderr, /지시서를 새 세대로 고친다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("worker 계정이 새 세대를 받지 못하면 직접 고른 옛 세대를 그대로 띄운다", async () => {
    writeFileSync(spec, SOL.replace("이유: 탐색이 필요하다.", "이유: 탐색이 필요하다. 후보 밖: 계정에 6.2 가 없다.").replace("effort `medium`", "effort `low`"))
    codexList([sol("gpt-6.1-sol", "Fast, go-to model for coding.")])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "low"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model gpt-6\.1-sol --effort low(?: |$)/)
    assert.equal(effective(r)?.generation, undefined)
  })

  test("새 세대가 그 effort 를 지원하지 않으면 직접 고른 옛 세대를 거절하지 않는다", async () => {
    writeFileSync(spec, SOL.replace("이유: 탐색이 필요하다.", "이유: 탐색이 필요하다. 후보 밖: ultra 가 필요하다.").replace("effort `medium`", "effort `ultra`"))
    codexList([sol("gpt-6.2-sol", "Fast, go-to model for coding."), { ...sol("gpt-6.1-sol", "Previous generation."), supported_reasoning_levels: [{ effort: "ultra" }] }])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "ultra"], false)
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /MODEL-OUTDATED/)
  })

  test("모델 목록을 읽지 못해도 감지 기록이 새 세대를 알면 직접 고른 옛 세대를 거절한다", async () => {
    writeFileSync(spec, SOL.replace("이유: 탐색이 필요하다.", "이유: 탐색이 필요하다. 후보 밖: 옛 세대.").replace("effort `medium`", "effort `low`"))
    env.CODEX_BIN = linkBin(tmp, "codex", "process.exit(7)")
    mkdirSync(join(tmp, "machine"), { recursive: true })
    writeFileSync(join(tmp, "machine", "model-watch.json"), JSON.stringify({ models: [{ slug: "gpt-6.2-sol", visibility: "list", description: "Fast.", efforts: ["low"] }] }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "low"], false)
    assert.equal(r.code, 4, both(r))
    assert.match(r.stderr, /MODEL-OUTDATED gpt-6\.1-sol → gpt-6\.2-sol \(모델 목록을 읽지 못했지만 감지 기록에 gpt-6\.2-sol 가 있다\)/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("새 세대를 아는데 계정이 받지 못해 직접 고른 옛 세대로 띄우면 이유를 기록에 남긴다", async () => {
    writeFileSync(spec, SOL.replace("이유: 탐색이 필요하다.", "이유: 탐색이 필요하다. 후보 밖: 계정에 6.2 가 없다.").replace("effort `medium`", "effort `low`"))
    codexList([sol("gpt-6.1-sol", "Fast, go-to model for coding.")])
    mkdirSync(join(tmp, "machine"), { recursive: true })
    writeFileSync(join(tmp, "machine", "model-watch.json"), JSON.stringify({ models: [{ slug: "gpt-6.2-sol", visibility: "list", description: "Fast.", efforts: ["low"] }] }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "low"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model gpt-6\.1-sol --effort low(?: |$)/)
    assert.deepEqual(history().effective.generation, { from: "gpt-6.1-sol", to: "gpt-6.1-sol", reason: "worker 계정 목록에 gpt-6.2-sol 가 없어 직접 고른 세대 그대로 띄웠다" })
  })

  test("원격 worker 는 이 머신의 모델 목록으로 세대를 바꾸거나 직접 고른 옛 세대를 거절하지 않는다", async () => {
    const screen = ["% printf ...", "__ORCH_PROBE__ orch=/r/orch node=/r/node"]
    codexList([sol("gpt-6.2-sol", "Fast, go-to model for coding."), sol("gpt-6.1-sol", "Previous generation model for coding.")])
    writeFileSync(spec, SOL)
    state({ next_ids: ["ctx_1"], screen, dispatches: { ctx_1: shown("input_accepted") } })
    const plain = await launch(["--worktree", worktree, "--", "--agent", "codex", "--model", "gpt-6.1-sol", "--effort", "medium", "--on", "macbook"], false)
    assert.equal(plain.code, 0, both(plain))
    assert.match(started(), / --model gpt-6\.1-sol --effort medium /)
    assert.match(plain.stderr, /원격 worker 라 이 머신의 Codex 모델 목록으로 세대를 바꾸지 않는다/)
  })

  test("`후보 밖:` 으로 정한 Claude 모델 ID 는 계열 이름으로 바꾸지 않는다", async () => {
    writeFileSync(spec, "# 일\n허락: push\n- **worker 선택:** `claude` `claude-opus-5-5` effort `medium`. 행: impl-explore. 이유: 탐색. 후보 밖: codex 사용 한도.\n")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "claude", "--model", "claude-opus-5-5", "--effort", "medium"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --model claude-opus-5-5 --effort medium(?: |$)/)
    assert.equal(effective(r)?.generation, undefined)
  })

  const SONNET = "# 일\n허락: push\nworker 선택: `claude` `claude-sonnet-5-6` effort `low`. 행: simple-apply. 이유: 문구 수정."
  test("Claude 는 계열 이름으로 띄우고 worker 세션 기록의 실제 모델 ID 를 기록에 남긴다", async () => {
    writeFileSync(spec, SONNET)
    const home = join(tmp, "claude-home")
    env.CLAUDE_CONFIG_DIR = home
    env.LAUNCH_MODEL_WAIT = "1"
    const project = join(home, "projects", claudeProjectName(worktree))
    mkdirSync(project, { recursive: true })
    // Orca 가 띄운 worker 가 첫 응답을 쓴 것처럼 세션 기록을 미리 둔다. 띄우기 시작 뒤에 고친 파일만 읽는다
    const session = join(project, "session.jsonl")
    // 띄우기 뒤에 시작한 세션처럼 시각을 앞으로 둔다. 같은 워크트리의 옛 세션은 띄우기 뒤에 갱신돼도 읽지 않는다
    const at = (ms: number) => new Date(Date.now() + ms).toISOString()
    writeFileSync(
      session,
      [JSON.stringify({ type: "user", timestamp: at(30_000), message: { content: "hi" } }), JSON.stringify({ type: "assistant", timestamp: at(31_000), message: { model: "claude-sonnet-5-7" } })].join(
        "\n",
      ) + "\n",
    )
    const old = join(project, "old.jsonl")
    writeFileSync(
      old,
      [
        JSON.stringify({ type: "user", timestamp: at(-3_600_000), message: { content: "old" } }),
        JSON.stringify({ type: "assistant", timestamp: at(40_000), message: { model: "claude-sonnet-5-6" } }),
      ].join("\n") + "\n",
    )
    utimesSync(old, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    const later = new Date(Date.now() + 60_000)
    utimesSync(session, later, later)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "claude", "--model", "claude-sonnet-5-6", "--effort", "low"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --agent claude --model sonnet --effort low(?: |$)/)
    const generation = { from: "claude-sonnet-5-6", to: "sonnet", reason: "계열 이름으로 최신" }
    assert.deepEqual(effective(r)?.generation, generation)
    assert.equal(history().model, "claude-sonnet-5-7")
    assert.equal(history().effective.modelId, "claude-sonnet-5-7")
  })

  test("Claude 세션 기록을 읽지 못하면 modelId 는 null 이고 기록의 model 은 표의 모델 ID 다", async (t) => {
    const waits = fakeSleeps(t)
    writeFileSync(spec, SONNET)
    env.CLAUDE_CONFIG_DIR = join(tmp, "empty-home")
    env.LAUNCH_MODEL_WAIT = "0.5"
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "claude", "--model", "claude-sonnet-5-6", "--effort", "low"], false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history().model, "claude-sonnet-5-6")
    assert.equal(history().effective.modelId, null)
    // LAUNCH_MODEL_WAIT 0.5초를 한 번 쉬며 채운 뒤 그만둔다
    assert.deepEqual(waits, [500])
  })

  test("지시서가 처음부터 계열 이름이어도 실제 모델 ID 와 지시서의 할 일·파일 수를 이력에 남긴다", async () => {
    writeFileSync(
      spec,
      "# 일\n허락: push\n- **worker 선택:** `claude` `fable` effort `기본`. 행: impl-hard. 이유: 어렵다. 후보 밖: 사용자 지정.\n\n## 할 일\n\n1. `lib/a.ts` 를 고친다\n2. `docs/b.md` 와 `lib/a.ts:3` 을 맞춘다\n",
    )
    const home = join(tmp, "claude-home-family")
    env.CLAUDE_CONFIG_DIR = home
    env.LAUNCH_MODEL_WAIT = "1"
    const project = join(home, "projects", claudeProjectName(worktree))
    mkdirSync(project, { recursive: true })
    const at = (ms: number) => new Date(Date.now() + ms).toISOString()
    const session = join(project, "session.jsonl")
    writeFileSync(
      session,
      [JSON.stringify({ type: "user", timestamp: at(30_000), message: { content: "hi" } }), JSON.stringify({ type: "assistant", timestamp: at(31_000), message: { model: "claude-fable-5-2" } })].join(
        "\n",
      ) + "\n",
    )
    const later = new Date(Date.now() + 60_000)
    utimesSync(session, later, later)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", "--agent", "claude", "--model", "fable"], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), / --agent claude --model fable(?: |$)/)
    assert.equal(history().model, "claude-fable-5-2")
    assert.equal(history().effective.modelId, "claude-fable-5-2")
    assert.equal(history().spec_todos, 2)
    assert.equal(history().spec_files, 2)
  })

  test("까닭 없이 이어 띄우면(--follows) 새 dispatch 를 앞 dispatch 에 잇기만 하고 이력의 까닭과 앞 dispatch 는 비운다", async () => {
    writeFileSync(spec, FABLE)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--follows", "ctx_prev", "--", "--agent", "claude", "--model", "claude-fable-5-2"], false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history().origin, undefined)
    assert.equal(history().retry_of, null)
    assert.deepEqual(followDispatch(worktree, "ctx_prev"), ["ctx_prev", "ctx_1"])
  })

  test("다시 띄운 이어 맡기기는 까닭과 앞 dispatch 를 이력에 남기고 한쪽만 주면 사용법 오류다", async () => {
    writeFileSync(spec, FABLE)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--origin", "returned", "--continued-from", "ctx_prev", "--", "--agent", "claude", "--model", "claude-fable-5-2"], false)
    assert.equal(r.code, 0, both(r))
    assert.equal(history().origin, "returned")
    assert.equal(history().retry_of, "ctx_prev")
    assert.deepEqual(followDispatch(worktree, "ctx_prev"), ["ctx_prev", "ctx_1"])
    assert.equal((await launch(["--worktree", worktree, "--origin", "returned", "--", "--agent", "claude"], false)).code, 2)
    assert.equal((await launch(["--worktree", worktree, "--origin", "other", "--continued-from", "x", "--", "--agent", "claude"], false)).code, 2)
  })
})
