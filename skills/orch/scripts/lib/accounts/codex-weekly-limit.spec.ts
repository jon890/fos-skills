import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { linkBin } from "../../../../../modules/testkit/fake-bin.ts"
import { codexWeekly } from "../../../tests/fixtures/codex-cap.ts"
import { claudeProfile, CREATOR, rollout, session, token, turn, window } from "../../../tests/fixtures/usage-limits.ts"
import { both, command, env, gitRepo, launch, lines, result, shown, spec, state, tmp, useLaunchWorld, worktree } from "../../../tests/helpers/launch-worker-world.ts"

useLaunchWorld()

const CODEX_PICK = "# 일\n허락: push\nworker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: impl-explore. 이유: 테스트."
const CLAUDE_PICK = "# 일\n허락: push\nworker 선택: `claude` `claude-sonnet-5-6` effort `low`. 행: simple-apply. 이유: 테스트."
const CODEX_ARGS = ["--agent", "codex", "--model", "gpt-6.2-sol", "--effort", "medium"]

function prepare({
  cap = 70,
  weekly = 80,
  weeklyExpired = false,
  sessionUsed = 0,
  claudeUsed = 0,
  noRecord = false,
}: { cap?: number | null; weekly?: number; weeklyExpired?: boolean; sessionUsed?: number; claudeUsed?: number; noRecord?: boolean } = {}) {
  if (cap !== null) writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ limits: { codex_weekly: cap } }))
  env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
  const now = Date.now()
  const reset = Math.floor(now / 1000) + 3600
  if (!noRecord) {
    rollout(env.ORCH_SYSTEM_CODEX_HOME, "current", [
      session(),
      turn("task_started"),
      token(new Date(now).toISOString(), {
        primary: window(sessionUsed, reset, 300),
        secondary: window(weekly, weeklyExpired ? Math.floor(now / 1000) - 1 : reset),
      }),
    ])
  }
  state({
    next_ids: ["ctx_1"],
    dispatches: { ctx_1: shown("input_accepted") },
    accounts: {
      codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } },
      claude: claudeAccount(claudeUsed),
    },
  })
}

function claudeAccount(used: number) {
  const account = claudeProfile(env.ORCA_CLAUDE_PROFILES!, used)
  return { ...account, rateLimits: { ...account.rateLimits, fableWeekly: account.rateLimits.weekly } }
}

const started = () => lines("orca orchestration worker-start")[0] ?? ""

function grokUsage(used: number): void {
  env.GROK_BIN = linkBin(tmp, "fake-grok", "")
  command("fake-grok", () => result(0, JSON.stringify({ status: "ok", period: "weekly", usedPercent: used, resetsAt: new Date(Date.now() + 3600_000).toISOString() })))
}

for (const { title, options, selection } of [
  { title: "설정이 없으면 주간 사용량이 80%여도 Codex 로 띄운다", options: { cap: null } },
  { title: "주간 사용량이 상한보다 낮으면 Codex 로 띄운다", options: { weekly: 69.9 } },
  { title: "주간 창의 초기화 시각이 지났으면 Codex 로 띄운다", options: { weeklyExpired: true } },
  { title: "5시간 사용량만 상한을 넘으면 Codex 로 띄운다", options: { weekly: 30, sessionUsed: 95 } },
  { title: "Claude 주간 사용량이 Codex 상한을 넘어도 Claude 로 띄운다", options: { claudeUsed: 95 }, selection: CLAUDE_PICK },
]) {
  test(title, async () => {
    prepare(options)
    writeFileSync(spec, selection ?? CODEX_PICK)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), selection === CLAUDE_PICK ? /--agent claude / : /--agent codex /)
  })
}

for (const { title, weekly } of [
  { title: "주간 사용량이 상한과 같으면 대체하고 두 값을 기록한다", weekly: 70 },
  { title: "주간 사용량이 상한보다 높으면 대체하고 두 값을 기록한다", weekly: 80 },
]) {
  test(title, async () => {
    prepare({ weekly })
    writeFileSync(spec, CODEX_PICK)
    const r = await launch(["--worktree", worktree], false)
    assert.equal(r.code, 0, both(r))
    assert.match(started(), /--agent claude --model sonnet --effort high/)
    assert.match(r.stdout, new RegExp(`주간 사용량 ${weekly}% \\(설정 상한 70%\\)`))
  })
}

test("Codex 한도 기록이 없으면 알리고 Codex 로 띄운다", async () => {
  prepare({ noRecord: true })
  writeFileSync(spec, CODEX_PICK)
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(r.stdout, /^USAGE-UNKNOWN codex /m)
  assert.match(started(), /--agent codex /)
})

test("Claude 가 소진되고 등급이 낮은 Codex 후보도 주간 상한에 이르면 Grok 으로 띄운다", async () => {
  prepare({ claudeUsed: 100 })
  grokUsage(10)
  writeFileSync(spec, CODEX_PICK.replace("gpt-6.2-sol", "gpt-6.3-astra").replace("impl-explore", "hard-design"))
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(started(), /--agent grok --model grok-4\.7 --effort high/)
  assert.match(r.stdout, /주간 사용량 80% \(설정 상한 70%\)/)
})

test("이 머신을 직접 골라도 Codex 주간 상한에 이르면 대체한다", async () => {
  prepare()
  writeFileSync(spec, CODEX_PICK)
  const r = await launch(["--worktree", worktree, "--", "--environment", "local"], false)
  assert.equal(r.code, 0, both(r))
  assert.match(started(), /--agent claude /)
  assert.match(r.stdout, /주간 사용량 80% \(설정 상한 70%\)/)
})

test("환경 변수로 고른 원격 worker 는 이 머신의 Codex 상한으로 막지 않는다", async () => {
  gitRepo(worktree)
  prepare({ cap: null, claudeUsed: 100 })
  grokUsage(100)
  writeFileSync(spec, CODEX_PICK)
  const first = await launch(["--worktree", worktree], false)
  assert.equal(first.code, 0, both(first))

  writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ limits: { codex_weekly: 70 } }))
  env.ORCA_ENVIRONMENT = "box"
  const r = await launch(["--repo", worktree, "--task", "task_1", "--preflight", "--", ...CODEX_ARGS], false)
  assert.equal(r.code, 0, both(r))
  assert.match(r.stdout, /^PREFLIGHT-OK$/m)
})

test("다시 띄우기 사전 검사에서 대체 후보가 모두 소진되면 Codex 사용량과 상한을 알린다", async () => {
  gitRepo(worktree)
  prepare({ cap: null, claudeUsed: 100 })
  writeFileSync(spec, CODEX_PICK)
  const first = await launch(["--worktree", worktree], false)
  assert.equal(first.code, 0, both(first))
  assert.match(started(), /--agent codex /)

  writeFileSync(env.ORCH_MACHINE_CONFIG!, JSON.stringify({ limits: { codex_weekly: 70 } }))
  grokUsage(100)
  const r = await launch(["--repo", worktree, "--task", "task_1", "--preflight", "--", ...CODEX_ARGS], false)
  assert.equal(r.code, 1, both(r))
  assert.match(r.stdout, /^USAGE-LIMIT 한도: gpt-6\.2-sol 주간 사용량 80% \(설정 상한 70%\), /m, both(r))
  assert.equal(lines("orca orchestration worker-start").length, 1)
})

test("자체 리뷰를 Codex 로 골라도 주간 상한에 이르면 다른 제공자로 띄운다", async () => {
  prepare()
  writeFileSync(spec, CODEX_PICK.replace("impl-explore", "review"))
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(started(), /--agent claude /)
})

test("Codex 세션 기록이 옛 값이어도 루프가 방금 읽은 사용량이 상한에 이르렀으면 Codex 로 띄우지 않는다", async () => {
  prepare({ weekly: 30 })
  codexWeekly(env, { used: 88 })
  writeFileSync(spec, CODEX_PICK)
  const r = await launch(["--worktree", worktree], false)
  assert.equal(r.code, 0, both(r))
  assert.match(started(), /--agent claude /)
  assert.match(r.stdout, /주간 사용량 88% \(설정 상한 70%\)/)
})
