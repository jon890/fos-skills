// launch-worker.ts 의 띄우기 전 검사(claude 프로필, spec-lint, 정리 대기, ssh-agent, 한국어 커밋 검사, 번호 미리 잡기, 기능 이슈)와
// 짧은 출력, CLI 와 함수 진입점 대응을 가짜 orca 로 본다. Orca 에는 닿지 않는다.
// launch-worker.spec.ts 에서 나눈 파일이다. 공유 준비와 도우미는 launch-worker-world.ts 에 있다.

import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { delimiter, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { splitNext } from "../lib/help/next.ts"
import { linkBin } from "../../../../modules/testkit/fake-bin.ts"
import { recordHistory as recordHistoryImpl } from "../lib/launch/launch-history.ts"
import { launchWaits as launchWaitsImpl, REPLAY_ID } from "../lib/launch/launch-queue.ts"
import { readLaunch } from "../lib/launch/launched.ts"
import { readRetry } from "../lib/launch/launch-retry.ts"
import { grokRules, itemFinishRunning as itemFinishRunningImpl, lintLaunchLines, unackableRefusal } from "./launch-worker.ts"
import type { Finding } from "../spec/spec-lint.ts"
import { claudeProfile, codexUsage, CREATOR } from "../../tests/fixtures/usage-limits.ts"
import { FAKE_LINT_ENV, fakeLintValue, type LoggedLint } from "../../tests/fixtures/fake-spec-lint.ts"
import { cloudSpec } from "../../tests/helpers/cloud-world.ts"
import { claimMarker, ME, PEER } from "../../tests/helpers/claims-fixture.ts"
import { boardItems, creates, issueFixture, patchGh, type IssueFixture } from "../../tests/helpers/issues-fixture.ts"
import { recordFile } from "../../tests/fixtures/verification-events.ts"
import { verifySpec } from "../../tests/fixtures/verification-specs.ts"
import { test as lockTest } from "../../tests/helpers/lock-test.ts"
import {
  CLAUDE,
  CODEX,
  both,
  env,
  gitCommand,
  gitRepo,
  launch,
  lines,
  makeWorktree,
  result,
  shellScript,
  log,
  resetLog,
  shown,
  spec,
  state,
  tmp,
  worktree,
  useLaunchWorld,
  useGit,
  withWorldGit,
} from "../../tests/helpers/launch-worker-world.ts"

useLaunchWorld()

const itemFinishRunning = (...args: Parameters<typeof itemFinishRunningImpl>) => withWorldGit(() => itemFinishRunningImpl(...args))

const launchWaits = (...args: Parameters<typeof launchWaitsImpl>) => withWorldGit(() => launchWaitsImpl(...args))

const recordHistory = (...args: Parameters<typeof recordHistoryImpl>) => withWorldGit(() => recordHistoryImpl(...args))

// 원격 터미널이 orch 와 node 를 모두 찾은 화면
const remoteReady = ["__ORCH_PROBE__ orch=/r/bin/orch node=/r/bin/node"]

describe("claude 프로필 준비 판정", () => {
  // 임시 프로필 폴더에 선택된 프로필 하나를 만든다. ready 면 plugins 링크와 settings.json 을 둔다
  function profiles(ready: boolean): string {
    const root = join(tmp, "profiles")
    const home = join(root, "p1", "home")
    mkdirSync(home, { recursive: true })
    writeFileSync(join(root, "selected-host"), `${home}\n`)
    if (ready) {
      mkdirSync(join(tmp, "config", "plugins"), { recursive: true })
      symlinkSync(join(tmp, "config", "plugins"), join(home, "plugins"))
      writeFileSync(join(home, "settings.json"), "{}")
    } else {
      mkdirSync(join(home, "plugins"))
    }
    env.ORCA_CLAUDE_PROFILES = root
    return home
  }

  test("선택된 프로필에 plugins 링크와 settings.json 이 없으면 맞추는 명령을 내고 띄우지 않는다", async () => {
    profiles(false)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /프로필 p1 에 plugins 링크, settings\.json 가 없어/)
    assert.match(r.stderr, / worker link-profile p1 --apply$/m)
    assert.equal(lines("orca orchestration").length, 0)
  })

  test("추첨이 고른 Claude 의 프로필이 갖춰지지 않았으면 플러그인을 보지 못하는 worker 를 시작하지 않는다", async () => {
    profiles(false)
    gitRepo(worktree)
    const codex = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
    const claude = { agent: "claude", model: "claude-opus-5-5", effort: "medium" }
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    const row = { id: "impl-explore", default_candidate: codex, distribution: "ready", policy_version: "p", candidates: [{ ...claude, rank: 1, ratio: 1 }] }
    writeFileSync(join(env.ORCH_MACHINE_DIR!, "routing-policy.json"), JSON.stringify({ recalculated_at: Date.now(), catalog: [codex, claude], rows: [row] }))
    writeFileSync(spec, "# 일\n허락: push\nworker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: impl-explore. 이유: 테스트.\n담당: `src/a.ts`\n## 할 일\n1. 한 가지 일\n")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--dirty-ack", "테스트"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /프로필 p1 에 plugins 링크, settings\.json 가 없어/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("갖춰진 프로필이면 띄운다", async () => {
    profiles(true)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
  })

  test("선택된 프로필에서 다른 플러그인의 설치 경로도 확인하고, 못 찾으면 띄우기 전에 멈춘다", async () => {
    const home = profiles(true)
    env.CLAUDE_CONFIG_DIR = join(tmp, "coordinator")
    const file = join(home, "plugins", "installed_plugins.json")
    const missing = join(tmp, "old profile", "home", "plugins", "cache", "omc", "oh-my-claudecode", "1")
    const name = "oh-my-claudecode@omc"
    const record = JSON.stringify({ plugins: { [name]: [{ scope: "user", installPath: missing }] } })
    writeFileSync(file, record)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.ok(r.stderr.includes(`PLUGIN-PATH-MISSING ${name} user ${missing}`), r.stderr)
    assert.ok(r.stderr.includes(`CLAUDE_CONFIG_DIR=${home} claude plugin install --scope user -- ${name}`), r.stderr)
    assert.deepEqual(lines("make "), [])
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    assert.equal(readFileSync(file, "utf8"), record)
  })

  for (const location of ["현재", "기본"]) {
    test(`${location} 설정 폴더에서 대체 경로를 찾으면 경고하고 띄운다`, async () => {
      const home = profiles(true)
      const tail = join("cache", "omc", "oh-my-claudecode", "1")
      const missing = join(tmp, "old", "home", "plugins", tail)
      const config = location === "현재" ? home : join(env.HOME!, ".claude")
      const moved = join(config, "plugins", tail)
      mkdirSync(moved, { recursive: true })
      const record = JSON.stringify({ plugins: { "oh-my-claudecode@omc": [{ scope: "user", installPath: missing }] } })
      const file = join(home, "plugins", "installed_plugins.json")
      writeFileSync(file, record)
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stderr, /^경고: .*옛 경로/m)
      assert.ok(r.stderr.includes(`${location} 설정 폴더에 같은 경로가 있다: ${moved}`), r.stderr)
      assert.match(r.stdout, /LAUNCHED ctx_1/)
      assert.equal(readFileSync(file, "utf8"), record)
    })
  }

  test("다른 저장소의 project·local 설치 기록이 끊겨도 worker 를 띄운다", async () => {
    const home = profiles(true)
    const projectPath = `${worktree}-other`
    const installPath = join(tmp, "old", "plugins", "cache", "gone")
    const plugins = { "gone@test": ["project", "local"].map((scope) => ({ scope, projectPath, installPath })) }
    writeFileSync(join(home, "plugins", "installed_plugins.json"), JSON.stringify({ plugins }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
    assert.doesNotMatch(r.stderr, /PLUGIN-PATH-MISSING/)
  })

  test("대상 워크트리의 local 설치 기록이 끊기면 복구 명령을 내고 멈춘다", async () => {
    const home = profiles(true)
    const installPath = join(tmp, "old", "plugins", "cache", "gone")
    const plugins = { "gone@test": [{ scope: "local", projectPath: worktree, installPath }] }
    writeFileSync(join(home, "plugins", "installed_plugins.json"), JSON.stringify({ plugins }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", `path:${worktree}`, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.ok(r.stderr.includes(`PLUGIN-PATH-MISSING gone@test local ${installPath}`), r.stderr)
    assert.ok(r.stderr.includes(`(cd -- ${worktree} && CLAUDE_CONFIG_DIR=${home} claude plugin`), r.stderr)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  for (const [name, option, starts] of [
    ["원격에 띄우면 이 컴퓨터의 플러그인 설치 경로가 끊겨도 막지 않는다", ["--environment", "box"], 1],
    ["이름이 local 이어도 --on 으로 고른 원격이면 이 컴퓨터의 플러그인 설치 경로로 막지 않는다", ["--on", "local"], 1],
    ["--environment local 은 이 컴퓨터라 플러그인 설치 경로가 끊기면 띄우지 않는다", ["--environment", "local"], 0],
  ] as const)
    test(name, async () => {
      const home = profiles(true)
      const installPath = join(tmp, "old", "plugins", "cache", "gone")
      writeFileSync(join(home, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "gone@test": [{ scope: "user", installPath }] } }))
      state({ next_ids: ["ctx_1"], screen: remoteReady, dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--", ...CLAUDE, ...option])
      assert.equal(lines("orca orchestration worker-start").length, starts, both(r))
      assert.equal(r.stderr.includes("PLUGIN-PATH-MISSING gone@test"), starts === 0, r.stderr)
    })

  test("Orca 프로필이 없으면 CLAUDE_CONFIG_DIR 의 설치 기록을 보고, 경로가 끊겼으면 띄우지 않는다", async () => {
    env.CLAUDE_CONFIG_DIR = join(tmp, "config")
    mkdirSync(join(env.CLAUDE_CONFIG_DIR, "plugins"), { recursive: true })
    const installPath = join(tmp, "old", "plugins", "cache", "gone")
    writeFileSync(join(env.CLAUDE_CONFIG_DIR, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "gone@test": [{ scope: "user", installPath }] } }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.ok(r.stderr.includes(`PLUGIN-PATH-MISSING gone@test user ${installPath}`), r.stderr)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("codex 는 Claude 프로필을 보지 않는다", async () => {
    profiles(false)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
  })

  test("Orca 프로필 폴더가 없으면 판정을 건너뛴다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stderr, /link-claude-profile/)
  })
})

// 막을 발견 하나
const blocking = (kind: string, text: string, line = 1): Finding => ({ kind, blocking: true, file: "spec.md", line, text })

// 발견 목록을 내는 가짜 지시서 검사(fake-spec-lint.ts). unusable 이면 저장소를 읽지 못한 것처럼 검사하지 못한다. 받은 옵션은 FAKE_LOG 에 남긴다
function lintWith(findings: Finding[], unusable = false): void {
  env[FAKE_LINT_ENV] = fakeLintValue(findings, { log: true, ...(unusable ? { usage: "저장소를 읽지 못했다" } : {}) })
}

// 가짜 지시서 검사가 처음 받은 옵션
function lintCall(): LoggedLint {
  const line = lines("lint ")[0]
  assert.ok(line, "지시서 검사를 부르지 않았다")
  return JSON.parse(line.slice("lint ".length)) as LoggedLint
}

// 루프 검사가 스펙을 읽을 곳과 검사할 지시서, 1등
function lintSource(call: LoggedLint) {
  return { base: call.base, specRoot: call.specRoot, specRef: call.specRef, specs: call.specs, recommend: call.recommend }
}

describe("spec-lint 검사", () => {
  // 받은 옵션을 기록하는 가짜 지시서 검사. 1 이면 겹침 발견을 내고, 2 면 검사하지 못한다
  function fakeLint(code: 0 | 1 | 2): void {
    lintWith(code === 1 ? [blocking("겹침", "담당 경로가 겹친다", 3)] : [], code === 2)
  }

  test("한도 대체 전 스냅샷의 공동 1위를 검사에 넘기고 첫 후보를 이력에 기록한다", async () => {
    fakeLint(0)
    const codex = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
    const challenger = { ...codex, effort: "high" }
    const catalog = [challenger, codex]
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    writeFileSync(
      join(env.ORCH_MACHINE_DIR!, "routing-policy.json"),
      JSON.stringify({
        recalculated_at: 1,
        catalog,
        rows: [{ id: "impl-planned", candidates: catalog.map((worker) => ({ ...worker, rank: 1, ratio: 0.5 })) }],
      }),
    )
    writeFileSync(spec, "# 일\n허락: push\nworker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: impl-planned. 이유: 계획 반영.\n")
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    state({
      next_ids: ["ctx_1"],
      dispatches: { ctx_1: shown("input_accepted") },
      accounts: {
        codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } },
        claude: claudeProfile(env.ORCA_CLAUDE_PROFILES!, 0),
      },
    })
    const r = await launch(["--worktree", worktree, "--", "--agent", codex.agent, "--model", codex.model, "--effort", codex.effort], false)
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lintCall().recommend, [challenger, codex])
    const history = JSON.parse(readFileSync(join(worktree, ".orch/state/launch-history.jsonl"), "utf8").trim().split("\n").at(-1)!)
    assert.deepEqual(history.recommended, challenger)
    assert.match(lines("orca orchestration worker-start")[0], /--agent claude --model sonnet/)
  })

  test("기록이 없어 1등이 없으면 지시서 검사에 1등 없음을 넘기고 이력의 1등은 null 이다", async () => {
    fakeLint(0)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lintCall().recommend, [])
    const history = JSON.parse(readFileSync(join(tmp, ".orch/state/launch-history.jsonl"), "utf8").trim().split("\n").at(-1)!)
    assert.equal(history.recommended, null)
  })

  test("막을 발견이 있으면 워크트리를 만들기 전에 발견 줄과 5 로 멈춘다", async () => {
    fakeLint(1)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /spec\.md:3: 겹침: 담당 경로가 겹친다/)
    assert.match(r.stderr, /--lint-ack/)
    assert.deepEqual(lines("make "), [])
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("--lint-ack 은 이유를 출력하고 띄운다. 이유는 worker 기록에 남는다", async () => {
    fakeLint(1)
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", proj, "--name", "x", "--lint-ack", "두 PR 이 plugin.json 버전 줄을 함께 고친다", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^lint-ack: 두 PR 이 plugin\.json 버전 줄을 함께 고친다$/m)
    assert.match(r.stdout, /LAUNCHED ctx_1/)
    const record = JSON.parse(readFileSync(join(proj, ".orch/state/launched-workers/ctx_1.json"), "utf8"))
    assert.equal(record.lint_ack, "두 PR 이 plugin.json 버전 줄을 함께 고친다")
  })

  test("「보드」 발견은 --lint-ack 으로도 넘기지 못하고 워크트리를 만들기 전에 5 로 멈춘다", async () => {
    lintWith([blocking("보드", "붙일 보드 항목을 찾지 못했다(브랜치 없음)"), blocking("겹침", "담당 경로가 겹친다", 3)])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "x", "--lint-ack", "겹침은 의도했다", "--", ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /--lint-ack 으로도 넘기지 못한다/)
    assert.match(r.stderr, /`보드 항목: 새로`/)
    assert.doesNotMatch(r.stdout, /^lint-ack:/m)
    assert.deepEqual(lines("make "), [])
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("다른 발견을 넘길 이유가 있어도 원격 조회를 허락한 Codex 지시서는 띄우지 않는다", async () => {
    lintWith([blocking("겹침", "담당 경로가 겹친다", 3), blocking("원격", "허락 줄에 원격 조회가 있다", 2)])
    const r = await launch(["--repo", tmp, "--name", "x", "--lint-ack", "겹침은 의도했다", "--", ...CODEX])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /원격 조회를 허락한 Codex 지시서는 --lint-ack 으로도 넘기지 못한다/)
    assert.doesNotMatch(r.stdout, /^lint-ack:/m)
    assert.deepEqual(lines("make "), [])
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("설정을 켠 저장소에서 처음 띄우는 줄 형식 지시서(「전환」 발견)는 --lint-ack 으로도 넘기지 못하고 전환 도구를 안내한다", async () => {
    lintWith([blocking("전환", "저장소 설정 worker.require_frontmatter 가 켜져 처음 띄우는 지시서는 YAML 프론트매터를 쓴다")])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", tmp, "--name", "x", "--lint-ack", "옛 형식으로 띄운다", "--", ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /worker\.require_frontmatter/)
    assert.match(r.stderr, /orch spec migrate/)
    assert.doesNotMatch(r.stdout, /^lint-ack:/m)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("「전환」 경고(막지 않는 발견)는 거부 근거로 세지 않고, 막는 「전환」 만 --lint-ack 을 막는다", async () => {
    const warning: Finding = { kind: "전환", blocking: false, file: "a.md", line: 1, text: "줄 형식 지시서는 계속 읽는다" }
    assert.equal(unackableRefusal([blocking("겹침", "x", 3), warning], "이유", false), null)
    assert.match(unackableRefusal([blocking("전환", "처음 띄우는 지시서")], null, false) ?? "", /orch spec migrate/)
  })

  test("launch 가 보이는 spec-lint 줄은 막는 발견과 띄우는 지시서만 남기고 나머지는 한 줄로 묶는다", async () => {
    const specPath = "/tmp/spec-mine.md"
    const warn = (file: string, line: number, kind: string, text: string): Finding => ({ kind, blocking: false, file, line, text })
    const findings: Finding[] = [
      { kind: "겹침", blocking: true, file: "spec-mine.md", line: 1, text: "담당이 겹친다" },
      warn("spec-mine.md", 4, "제목", "제목이 없다"),
      warn("spec-other.md", 2, "공통", "표지가 낡았다"),
      warn("spec-common.md", 1, "공통", "표지가 없다"),
      warn("spec-other.md", 2, "공통", "표지가 낡았다"),
    ]
    const shown = lintLaunchLines(findings, specPath)
    assert.match(shown, /spec-mine\.md:1: 겹침/)
    assert.match(shown, /spec-mine\.md:4: 제목/)
    assert.doesNotMatch(shown, /spec-other|spec-common/)
    assert.match(shown, /spec-lint: 그 밖 경고 2건\(orch spec lint \/tmp\/spec-mine\.md 로 전부 본다\)/)
    const blocked = lintLaunchLines(
      [{ kind: "보드", blocking: true, file: "other.md", line: 1, text: "없다" }, warn("mine.md", 2, "제목", "짧다"), warn("common.md", 1, "공통", "낡음")],
      "/repo/mine.md",
    )
    assert.match(blocked, /^other\.md:1: 보드: 없다/m)
    assert.match(blocked, /mine\.md:2: 제목/)
    assert.match(blocked, /그 밖 경고 1건\(orch spec lint \/repo\/mine\.md 로 전부 본다\)/)
    assert.equal(lintLaunchLines([], specPath), "")
  })

  test("「보드」 경고(id 뒤 설명)는 --lint-ack 을 막지 않고, 막는 「보드」 발견만 막는다", async () => {
    const note: Finding = { kind: "보드", blocking: false, file: "a.md", line: 2, text: "id 뒤 설명" }
    assert.equal(unackableRefusal([blocking("겹침", "x", 3), note], "이유", false), null)
    assert.match(unackableRefusal([blocking("보드", "못 찾음"), note], "이유", false) ?? "", /`보드 항목 id: <id>`.*\(받은 --lint-ack: 이유\)/)
    assert.match(unackableRefusal([blocking("보드", "못 찾음"), note], null, true) ?? "", /`board\.id`.*`board\.new: true`.*`board\.none`/)
  })

  test("이유가 빈 --lint-ack 은 사용법 오류다", async () => {
    fakeLint(1)
    for (const reason of ["", "  "]) {
      const r = await launch(["--worktree", worktree, "--lint-ack", reason, "--", ...CLAUDE])
      assert.equal(r.code, 2, both(r))
      assert.match(r.stderr, /--lint-ack 에는 넘기는 이유/)
    }
  })

  test("발견이 없으면 그대로 띄우고 기록에 lint_ack 이 없다", async () => {
    fakeLint(0)
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", proj, "--name", "x", "--lint-ack", "쓰이지 않는 이유", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stdout, /lint-ack/)
    const record = JSON.parse(readFileSync(join(proj, ".orch/state/launched-workers/ctx_1.json"), "utf8"))
    assert.equal("lint_ack" in record, false)
  })

  test("--base 로 띄우면 그 기준 브랜치를 띄운 기록에 남긴다", async () => {
    fakeLint(0)
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", proj, "--name", "x", "--base", "origin/release", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    const record = JSON.parse(readFileSync(join(proj, ".orch/state/launched-workers/ctx_1.json"), "utf8"))
    assert.equal(record.base, "release")
  })

  test("--base 가 없으면 지시서의 pr_base 를 워크트리, 지시서 검사, 띄운 기록에 쓰고, 준 --base 가 앞선다", async () => {
    fakeLint(0)
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    cloudSpec(tmp, "spec", { lines: ["branch: feat/a", "pr_base: origin/design/x"] })
    for (const [given, base, passed] of [
      [[], "design/x", "design/x"],
      [["--base", "origin/release"], "release", "origin/release"],
    ] as const) {
      resetLog()
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--repo", proj, "--name", "x", ...given, "--"], false)
      assert.equal(r.code, 0, both(r))
      assert.ok(lines("make ")[0].endsWith(` --base ${passed}`), lines("make ")[0])
      assert.equal(lintCall().base, base)
      assert.equal(JSON.parse(readFileSync(join(proj, ".orch/state/launched-workers/ctx_1.json"), "utf8")).base, base)
    }
  })

  test("pr_base 가 기본 브랜치면 적지 않은 것과 같게 띄운다", async () => {
    fakeLint(0)
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    cloudSpec(tmp, "spec", { lines: ["branch: feat/a", "pr_base: main"] })
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--repo", proj, "--name", "x", "--"], false)
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(lines("make ")[0], /--base/)
    assert.equal("base" in JSON.parse(readFileSync(join(proj, ".orch/state/launched-workers/ctx_1.json"), "utf8")), false)
  })

  for (const wrong of [["--lint-ack", "이유"], ["--dirty-ack=이유"], ["--grade-ack", "이유"], ["--preflight"]]) {
    test(`-- 뒤에 적은 launch 옵션 ${wrong[0]} 는 검사와 워크트리 생성 전에 종료 코드 2 로 거절한다`, async () => {
      fakeLint(0)
      const r = await launch(["--repo", tmp, "--name", "x", "--", ...CLAUDE, ...wrong])
      assert.equal(r.code, 2, both(r))
      assert.match(r.stderr, new RegExp(`${wrong[0].split("=")[0]}.*-- 앞으로`))
      assert.deepEqual(lines("lint "), [])
      assert.deepEqual(lines("make "), [])
    })
  }

  test("-- 뒤의 worker-start 도 받는 이름은 그대로 통과한다", async () => {
    fakeLint(0)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE, "--task-title", "제목", "--run", "run_1"])
    assert.equal(r.code, 0, both(r))
  })

  test("spec-lint 가 검사하지 못하면(2) 경고만 내고 띄운다", async () => {
    fakeLint(2)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: spec-lint 가 종료 코드 2 로 끝나/)
  })

  test("지시서 검사가 예기치 않게 죽으면 통과로 보지 않고 이유와 함께 5 로 멈춘다", async () => {
    // 발견 목록이 아닌 값을 돌려줘 검사가 TypeError 로 죽는다
    env[FAKE_LINT_ENV] = JSON.stringify({ findings: null })
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /TypeError/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("같은 폴더에서 살아 있는 dispatch 의 지시서만 함께 넘기고 자신과 공통 지시서는 뺀다", async () => {
    fakeLint(0)
    const other = join(tmp, "spec-other.md")
    const common = join(tmp, "spec-common.md")
    const elsewhere = join(tmp, "sub", "spec-far.md")
    mkdirSync(join(tmp, "sub"))
    for (const file of [other, elsewhere]) writeFileSync(file, "# 다른 일\n")
    state({
      next_ids: ["ctx_1"],
      dispatches: { ctx_1: shown("input_accepted") },
      tasks: [
        { id: "t1", status: "running", spec: `다음 지시서를 읽는다: ${other}` },
        { id: "t2", status: "running", spec: `${spec} 와 ${common}` },
        { id: "t3", status: "running", spec: elsewhere },
        { id: "t4", status: "completed", spec: join(tmp, "spec-done.md") },
      ],
    })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    const call = lintCall()
    // 활성 지시서는 active 로 넘겨 선택 검사를 하지 않게 한다. 자신, 공통 지시서, 다른 폴더, 끝난 dispatch 의 지시서는 빠진다
    assert.deepEqual(call.specs, [spec])
    assert.deepEqual(call.active, [other])
  })

  test("다른 활성 지시서끼리만 겹치면 경고를 보이고 새 worker 를 띄운다", async () => {
    delete env[FAKE_LINT_ENV]
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    const first = join(tmp, "spec-first.md")
    const second = join(tmp, "spec-second.md")
    for (const file of [first, second]) writeFileSync(file, "# 앞\n담당: `shared.txt`\n")
    writeFileSync(spec, "# 리뷰\n허락: push 는 허락했다.\n브랜치: `feat/x`\n## 할 일\n루프 없이: 테스트 지시서다\n")
    state({
      next_ids: ["ctx_1"],
      dispatches: { ctx_1: shown("input_accepted") },
      tasks: [
        { id: "t1", status: "running", spec: first },
        { id: "t2", status: "running", spec: second },
      ],
    })
    const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /spec-lint: 그 밖 경고 \d+건\(orch spec lint .*spec\.md 로 전부 본다\)/)
    assert.doesNotMatch(r.stderr, /spec-first\.md:\d+: 겹침 경고/)
    assert.match(r.stdout, /LAUNCHED ctx_1/)
    assert.doesNotMatch(r.stdout, /lint-ack/)
  })

  test("활성 지시서의 옛 인계 경로는 경고로 남기고 새 worker 를 띄운다", async () => {
    delete env[FAKE_LINT_ENV]
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    const other = join(tmp, "spec-other.md")
    const oldPath = "자료는 `handoff/pending/old/result.md` 에 둔다.\n"
    const target = "# 일\n허락: push 는 허락했다.\n브랜치: `feat/x`\n## 할 일\n루프 없이: 테스트 지시서다\n"
    writeFileSync(other, "# 앞\n" + oldPath)
    writeFileSync(spec, target)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, tasks: [{ id: "t1", status: "running", spec: other }] })

    const args = ["--repo", proj, "--name", "x", "--", ...CLAUDE]
    const allowed = await launch(args)
    assert.equal(allowed.code, 0, both(allowed))
    assert.match(allowed.stderr, /spec-lint: 그 밖 경고 [1-9]\d*건/)
    assert.doesNotMatch(allowed.stderr, /spec-other\.md:\d+: 인계:/)
    assert.match(allowed.stdout, /LAUNCHED ctx_1/)

    writeFileSync(spec, target + oldPath)
    const rejected = await launch(args)
    assert.equal(rejected.code, 5, both(rejected))
    assert.match(rejected.stderr, /spec\.md:\d+: 인계: `handoff\/pending\/old\/result\.md`/)
  })

  test("살아 있는 dispatch 의 지시서와 담당이 겹치면 진짜 spec-lint 가 막는다", async () => {
    delete env[FAKE_LINT_ENV]
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    gitCommand(["-C", proj, "commit", "-q", "--allow-empty", "-m", "i"])
    const first = join(tmp, "spec-first.md")
    writeFileSync(first, "# 앞\n\n담당: `plugin.json`, `CHANGELOG.md`\n")
    writeFileSync(spec, "# 일\n\n허락: push 는 허락했다.\n담당: `plugin.json`\n\n## 할 일\n루프 없이: 테스트 지시서다\n")
    state({ next_ids: ["ctx_1"], tasks: [{ id: "t1", status: "running", spec: first }] })
    const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /겹침/)
    // 앞 지시서에는 선택 줄도 할 일 절도 없지만 이미 띄운 것이라 선택, 루프 발견을 내지 않는다
    assert.doesNotMatch(r.stderr, /선택:|루프:/)
    assert.deepEqual(lines("make "), [])
  })

  test("기준 브랜치와 상대경로 스펙을 읽을 곳을 spec-lint 에 넘긴다", async () => {
    fakeLint(0)
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    let r = await launch(["--repo", tmp, "--name", "x", "--base", "origin/release", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lintSource(lintCall()), { base: "release", specRoot: undefined, specRef: undefined, specs: [spec], recommend: [] })
    // --base 가 없으면 origin/HEAD 의 브랜치다
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    gitCommand(["-C", proj, "commit", "-q", "--allow-empty", "-m", "i"])
    gitCommand(["-C", proj, "update-ref", "refs/remotes/origin/develop", "HEAD"])
    gitCommand(["-C", proj, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"])
    resetLog()
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lintSource(lintCall()), { base: "develop", specRoot: undefined, specRef: undefined, specs: [spec], recommend: [] })
    // --resume-remote 면 지시서 브랜치의 원격 ref 에서 읽는다
    writeFileSync(spec, `${readFileSync(spec, "utf8")}브랜치: \`feat/a\`\n`)
    resetLog()
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    r = await launch(["--repo", proj, "--name", "x", "--base", "main", "--resume-remote", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(lintSource(lintCall()), { base: "main", specRoot: undefined, specRef: "origin/feat/a", specs: [spec], recommend: [] })
    // --worktree 면 그 워크트리 아래 디스크에서 읽는다
    resetLog()
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(lintCall().specRoot, worktree)
  })

  describe("할 일 첫 줄의 루프 선택(진짜 spec-lint)", () => {
    let proj: string

    beforeEach(() => {
      delete env[FAKE_LINT_ENV]
      proj = join(tmp, "proj")
      gitCommand(["init", "-q", "-b", "main", proj])
      mkdirSync(join(proj, "docs/features/a"), { recursive: true })
      writeFileSync(join(proj, "docs/features/a/spec.md"), "# 기능\n확인: 2026-11-02\n\n## 목표\n\n고친다\n")
      gitCommand(["-C", proj, "add", "-A"])
      gitCommand(["-C", proj, "commit", "-q", "-m", "i"])
      gitCommand(["-C", proj, "update-ref", "refs/remotes/origin/main", "HEAD"])
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    })

    test("확인받은 스펙이 없는 기능 지시서는 워크트리를 만들기 전에 5 로 멈춘다", async () => {
      writeFileSync(spec, "# 일\n허락: push 는 허락했다.\n\n## 할 일\n1. 화면에 취소 버튼을 더한다\n")
      const r = await launch(["--repo", proj, "--name", "x", "--base", "main", "--", ...CLAUDE])
      assert.equal(r.code, 5, both(r))
      assert.match(r.stderr, /spec\.md:5: 루프: `## 할 일` 아래 첫 줄이 .* 가운데 하나가 아니다: 화면에 취소 버튼을 더한다/)
      assert.match(r.stderr, /--lint-ack/)
      assert.deepEqual(lines("make "), [])
      assert.deepEqual(lines("orca orchestration worker-start"), [])
      // 작업 트리에만 있는 스펙을 상대경로로 적어도 막는다
      writeFileSync(join(proj, "docs/features/a/draft.md"), "# 기능\n확인: 2026-11-02\n")
      writeFileSync(spec, "# 일\n허락: push 는 허락했다.\n기능 단계: implementation\n\n## 할 일\n루프를 쓴다(스펙: docs/features/a/draft.md)\n")
      const draft = await launch(["--repo", proj, "--name", "x", "--base", "main", "--", ...CLAUDE])
      assert.equal(draft.code, 5, both(draft))
      assert.match(draft.stderr, /루프: 스펙 `docs\/features\/a\/draft\.md` 이 origin\/main 에 없다/)
      assert.deepEqual(lines("make "), [])
    })

    test("기준 브랜치의 확인받은 스펙을 가리키면 띄운다", async () => {
      writeFileSync(spec, "# 일\n허락: push 는 허락했다.\n기능 단계: implementation\n브랜치: `feat/x`\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md). plan 부터 한다\n")
      const r = await launch(["--repo", proj, "--name", "x", "--base", "main", "--", ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /LAUNCHED ctx_1/)
      assert.doesNotMatch(r.stderr, /루프:/)
    })

    test("PR 줄이 있는 기능 항목에 구현 worker 를 띄우면 붙은 PR 줄을 출력한다", async () => {
      const row = (id: string, number: number, name: string, after: string[] = []) => ({ id, number, name, requirements: [], after, status: after.length ? "차례 전" : "계획 전", prs: [] })
      mkdirSync(join(proj, ".orch"), { recursive: true })
      writeFileSync(
        join(proj, ".orch", "board.json"),
        JSON.stringify({
          items: [
            {
              id: "feat-a",
              title: "기능",
              status: "doing",
              feature: "docs/features/a",
              "feature-repo": realpathSync(proj),
              details: [{ text: "1. 기능 technical-design", done: true }],
              "pr-rows": [row("r1", 1, "저장"), row("r2", 2, "화면", ["r1"])],
            },
          ],
        }),
      )
      // 번호를 정하지 않으면 가장 앞 미머지 줄에 붙고 그 줄이 출력에 보인다
      writeFileSync(
        spec,
        "# 일\n허락: push 는 허락했다.\n보드 항목 id: feat-a\n기능 단계: implementation 1/2\n브랜치: `feat/x`\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md). plan 부터 한다\n",
      )
      const r = await launch(["--repo", proj, "--name", "x", "--base", "main", "--", ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      assert.match(r.stdout, /^BOARD-PR-ROW feat-a PR1 저장$/m)
      // 없는 줄 번호는 워크트리를 만들기 전에 막는다
      resetLog()
      writeFileSync(
        spec,
        "# 일\n허락: push 는 허락했다.\n보드 항목 id: feat-a\n기능 단계: implementation 2/2\nPR 줄: 9\n브랜치: `feat/y`\n## 할 일\n루프를 쓴다(스펙: docs/features/a/spec.md). plan 부터 한다\n",
      )
      const none = await launch(["--repo", proj, "--name", "y", "--base", "main", "--", ...CLAUDE])
      assert.equal(none.code, 5, both(none))
      assert.match(none.stderr, /보드: 항목 feat-a 에 PR 줄 9 가 없다\. 있는 줄: 1 저장, 2 화면/)
      assert.deepEqual(lines("orca orchestration worker-start"), [])
    })

    test("`루프 없이: <이유>` 와 `스펙: 새로 쓴다` 도 띄운다", async () => {
      for (const first of ["루프 없이: 오타만 고친다", "루프를 쓴다(스펙: 새로 쓴다)"]) {
        resetLog()
        state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
        writeFileSync(spec, `# 일\n허락: push 는 허락했다.\n브랜치: \`feat/x\`\n기능 단계: spec\n## 할 일\n${first}\n`)
        const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
        assert.equal(r.code, 0, `${first}\n${both(r)}`)
        assert.match(r.stdout, /LAUNCHED ctx_1/)
      }
    })

    test("보드 항목 id 도 붙일 항목도 없으면 5 로 멈추고, id 를 적은 버그 수정은 새 항목을 만든다", async () => {
      const board = join(proj, ".orch/board.json")
      mkdirSync(dirname(board), { recursive: true })
      writeFileSync(board, JSON.stringify({ items: [] }))
      const head = "# 일\n허락: push 는 허락했다.\n브랜치: `fix/typo`\n"
      writeFileSync(spec, `${head}\n## 할 일\n루프 없이: 오타만 고친다\n`)
      const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
      assert.equal(r.code, 5, both(r))
      assert.match(r.stderr, /보드: 붙일 보드 항목을 찾지 못했다\(브랜치 fix\/typo, 업무 없음, 기능 폴더 없음\)/)
      assert.deepEqual(lines("make "), [])
      assert.deepEqual(lines("orca orchestration worker-start"), [])
      resetLog()
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      writeFileSync(spec, `${head}보드 항목 id: fix-typo\n\n## 할 일\n루프 없이: 오타만 고친다\n`)
      const given = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
      assert.equal(given.code, 0, both(given))
      assert.deepEqual(
        JSON.parse(readFileSync(board, "utf8")).items.map((item: { id: string }) => item.id),
        ["fix-typo"],
      )
    })
  })
})

describe("같은 항목의 정리가 도는 동안 단계가 맞지 않으면 기다린다", () => {
  const STAGE: Finding = {
    kind: "보드",
    blocking: true,
    file: "spec.md",
    line: 5,
    text: "항목 feature-a 의 다음 단계는 technical-design 인데 지시서는 implementation 1/1 부터 시작한다. 같은 항목의 정리(finish)가 끝났는지 확인한다",
  }

  function localEnv(): void {
    delete env.ORCA_ENVIRONMENT
    delete env.ORCA_PAIRING_CODE
  }

  function projWithBoard(item: Record<string, unknown>): string {
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    mkdirSync(join(proj, ".orch"), { recursive: true })
    writeFileSync(join(proj, ".orch/board.json"), JSON.stringify({ items: [item] }))
    writeFileSync(spec, "# 일\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n보드 항목 id: feature-a\n기능 단계: implementation 1/1\n")
    return proj
  }

  function finishPid(proj: string, number: string, pid: string): void {
    const dir = join(proj, ".orch/queue")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `finish-${number}.pid`), `${pid}\n`)
  }

  function stageLint(rows: Finding[]): void {
    lintWith(rows)
  }

  test("같은 항목의 정리가 도는 동안 단계가 맞지 않으면 대기열에 넣고 워크트리를 만들지 않는다", async () => {
    localEnv()
    const proj = projWithBoard({ id: "feature-a", status: "doing", pr: "#289" })
    finishPid(proj, "289", String(process.pid))
    stageLint([STAGE])
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /LAUNCH-QUEUED \S+ 같은 보드 항목의 정리\(finish\)가 돌아 단계가 아직 맞지 않는다/)
    assert.doesNotMatch(r.stderr, /거부:/)
    assert.doesNotMatch(both(r), /끝났는지 확인한다/)
    assert.deepEqual(lines("make "), [])
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    const rows = launchWaits(proj)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].item, "feature-a")
    assert.equal(rows[0].stage, "implementation 1/1")
    assert.equal(rows[0].lastTry?.cause, "other")
    assert.equal(rows[0].lastTry?.retryAt, undefined)
    assert.equal(rows[0].claimedAt, undefined)
  })

  test("정리가 돌지 않으면 단계가 맞지 않아 안내와 함께 막는다", async () => {
    localEnv()
    const proj = projWithBoard({ id: "feature-a", status: "doing", pr: "#289" })
    stageLint([STAGE])
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /같은 항목의 정리\(finish\)가 끝났는지 확인한다/)
    assert.match(r.stderr, /보드 항목을 정하지 못한/)
    assert.equal(existsSync(join(proj, ".orch/queue/launch-wait.json")), false)
    assert.deepEqual(lines("make "), [])
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })

  test("다른 보드 발견이 있으면 정리가 돌아도 막는다", async () => {
    localEnv()
    const proj = projWithBoard({ id: "feature-a", status: "doing", pr: "#289" })
    finishPid(proj, "289", String(process.pid))
    stageLint([STAGE, { kind: "보드", blocking: true, file: "spec.md", line: 1, text: "붙일 보드 항목을 찾지 못했다" }])
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /붙일 보드 항목을 찾지 못했다/)
    assert.doesNotMatch(r.stdout, /LAUNCH-QUEUED/)
    assert.equal(existsSync(join(proj, ".orch/queue/launch-wait.json")), false)
    assert.deepEqual(lines("make "), [])
  })

  test("막지 않는 발견이 함께 있어도 정리가 끝나기를 기다린다", async () => {
    localEnv()
    const proj = projWithBoard({ id: "feature-a", status: "doing", pr: "#289" })
    finishPid(proj, "289", String(process.pid))
    stageLint([STAGE, { kind: "길이", blocking: false, file: "spec.md", line: 1, text: "지시서가 길다" }])
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^LAUNCH-QUEUED /m)
    assert.deepEqual(lines("make "), [])
  })

  test("독립 검증을 등록하지 못하면 정리가 돌아도 등록 없는 요청을 대기열에 넣지 않는다", async () => {
    localEnv()
    const proj = projWithBoard({ id: "feature-a", status: "doing", pr: "#289" })
    finishPid(proj, "289", String(process.pid))
    stageLint([STAGE])
    // 원격에 검증할 브랜치가 없다
    gitCommand(["init", "-q", "--bare", "-b", "main", join(tmp, "origin.git")])
    gitCommand(["-C", proj, "remote", "add", "origin", join(tmp, "origin.git")])
    writeFileSync(spec, verifySpec("target: feat/none").replace("board: {none: 테스트}", "board: { id: feature-a }"))
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", proj, "--name", "x"], false)
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: 독립 검증을 등록하지 못해 띄우지 않는다/)
    assert.doesNotMatch(r.stderr, /TypeError/)
    assert.doesNotMatch(r.stdout, /LAUNCH-QUEUED/)
    assert.deepEqual(launchWaits(proj), [])
  })

  test("클라우드에 맡길 수 있는 지시서를 정리 뒤로 미루면 클라우드 차례를 잃지 않게 표시한다", async () => {
    localEnv()
    const proj = projWithBoard({ id: "feature-a", status: "doing", pr: "#289" })
    writeFileSync(join(proj, ".orch/config.json"), JSON.stringify({ cloud: { enabled: true } }))
    finishPid(proj, "289", String(process.pid))
    stageLint([STAGE])
    cloudSpec(tmp, "spec", { lines: ["branch: feat/a", "cloud: true", "board: { id: feature-a }"] })
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", proj, "--name", "x"], false)
    assert.match(r.stdout, /^LAUNCH-QUEUED /m, both(r))
    assert.equal(launchWaits(proj)[0].cloudPending, true)
  })

  test("preflight 는 정리가 돌아도 대기열에 넣지 않고 막는다", async () => {
    localEnv()
    const proj = projWithBoard({ id: "feature-a", status: "doing", pr: "#289" })
    finishPid(proj, "289", String(process.pid))
    stageLint([STAGE])
    recordHistory(proj, {
      dispatch: "ctx_old",
      task: "task_1",
      terminal: "term_old",
      worktree,
      branch: "feat/a",
      run: null,
      at: "2026-11-05T00:00:00Z",
      title: "이전 작업",
      row: "impl-planned",
      agent: "claude",
      model: "m",
      effort: null,
      retry_of: null,
      spec,
    })
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", proj, "--task", "task_1", "--preflight", "--", ...CLAUDE])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /끝났는지 확인한다/)
    assert.doesNotMatch(r.stdout, /LAUNCH-QUEUED|PREFLIGHT-OK/)
    assert.equal(existsSync(join(proj, ".orch/queue/launch-wait.json")), false)
  })

  test("원격 띄우기는 정리가 돌아도 대기열에 넣지 않고 막는다", async () => {
    localEnv()
    const proj = projWithBoard({ id: "feature-a", status: "doing", pr: "#289" })
    finishPid(proj, "289", String(process.pid))
    stageLint([STAGE])
    state({ next_ids: ["ctx_1"] })
    const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE, "--environment", "other"])
    assert.equal(r.code, 5, both(r))
    assert.match(r.stderr, /끝났는지 확인한다/)
    assert.doesNotMatch(r.stdout, /LAUNCH-QUEUED/)
    assert.equal(existsSync(join(proj, ".orch/queue/launch-wait.json")), false)
  })

  test("정리 프로세스는 pr, merged-pr, worker 줄, PR 줄의 번호만 보고 줄 순번은 보지 않는다", async () => {
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    const specPath = join(tmp, "item-spec.md")
    writeFileSync(specPath, "보드 항목 id: feature-a\n")
    const board = join(proj, ".orch/board.json")
    mkdirSync(dirname(board), { recursive: true })
    const writeItem = (item: Record<string, unknown>) => writeFileSync(board, JSON.stringify({ items: [item] }))
    const mark = (number: string, pid: string) => {
      mkdirSync(join(proj, ".orch/queue"), { recursive: true })
      writeFileSync(join(proj, ".orch/queue", `finish-${number}.pid`), `${pid}\n`)
    }
    const clear = () => rmSync(join(proj, ".orch/queue"), { recursive: true, force: true })
    const alive = String(process.pid)
    const dead = "2147483647"

    writeItem({ id: "feature-a", pr: "#289" })
    mark("289", alive)
    assert.equal(itemFinishRunning(proj, specPath, ""), true)
    clear()
    mark("289", dead)
    assert.equal(itemFinishRunning(proj, specPath, ""), false)
    clear()
    mark("290", alive)
    assert.equal(itemFinishRunning(proj, specPath, ""), false)

    clear()
    writeItem({ id: "feature-a", "merged-pr": "머지 #301" })
    mark("301", alive)
    assert.equal(itemFinishRunning(proj, specPath, ""), true)

    clear()
    writeItem({
      id: "feature-a",
      workers: [
        { worktree: "wt", pr: 300 },
        { worktree: "other", pr: "nope" },
      ],
    })
    mark("300", alive)
    assert.equal(itemFinishRunning(proj, specPath, ""), true)

    clear()
    writeItem({ id: "feature-a", "pr-rows": [{ id: "r1", name: "화면", number: 7, prs: [{ repo: "", number: 289 }] }] })
    mark("7", alive)
    assert.equal(itemFinishRunning(proj, specPath, ""), false)
    mark("289", alive)
    assert.equal(itemFinishRunning(proj, specPath, ""), true)

    // 항목에서 제외한 PR 의 정리는 기다리지 않는다. 연결 기록이 깨져 모르면 기다린다
    clear()
    const follow = join(proj, ".orch/state/board-follow.json")
    mkdirSync(dirname(follow), { recursive: true })
    writeFileSync(follow, JSON.stringify({ prs: { "feature-a": { 289: { state: "ignored", mergedAt: "", stages: [], notified: null } } } }))
    writeItem({ id: "feature-a", pr: "#289, #290" })
    mark("289", alive)
    assert.equal(itemFinishRunning(proj, specPath, ""), false)
    mark("290", alive)
    assert.equal(itemFinishRunning(proj, specPath, ""), true)
    clear()
    mark("289", alive)
    writeFileSync(follow, "{")
    assert.equal(itemFinishRunning(proj, specPath, ""), true)
    rmSync(follow)

    clear()
    writeItem({ id: "other", pr: "#289" })
    mark("289", alive)
    assert.equal(itemFinishRunning(proj, specPath, ""), false)
    writeFileSync(board, "{")
    assert.equal(itemFinishRunning(proj, specPath, ""), false)
    rmSync(board)
    assert.equal(itemFinishRunning(proj, specPath, ""), false)
  })
})

describe("Codex worker 의 ssh-agent 설정", () => {
  let proj: string
  let wt: string

  const gitOut = (cwd: string, ...args: string[]) => gitCommand(["-C", cwd, ...args])

  // ssh-agent.spec.ts 가 설정 함수를 따로 본다. 여기서는 launch-worker 가 Codex 에만 부르는지 본다.
  beforeEach(() => {
    proj = join(tmp, "sshproj")
    wt = join(tmp, "sshwt")
    assert.equal(gitCommand(["init", "-q", "-b", "main", proj]).code, 0)
    assert.equal(gitOut(proj, "commit", "-q", "--allow-empty", "-m", "init").code, 0)
    assert.equal(gitOut(proj, "worktree", "add", "-q", "-b", "feature/ssh", wt).code, 0)
    env.FAKE_WT_DEFAULT = `${wt}`
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  })

  test("codex 면 그 워크트리에만 core.sshCommand 를 두고 공유 설정은 그대로다", async () => {
    env.SSH_AUTH_SOCK = "/tmp/agent.sock"
    const r = await launch(["--worktree", wt, "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, "config", "--worktree", "--get", "core.sshCommand").stdout.trim(), "ssh -o IdentityAgent=/tmp/agent.sock")
    assert.equal(gitOut(proj, "config", "--local", "--get", "core.sshCommand").code, 1)
    assert.equal(gitOut(proj, "config", "--get", "core.sshCommand").code, 1)
    assert.match(r.stdout, /SSH-AGENT/)
  })

  test("claude 면 설정하지 않는다", async () => {
    env.SSH_AUTH_SOCK = "/tmp/agent.sock"
    const r = await launch(["--worktree", wt, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, "config", "--get", "core.sshCommand").code, 1)
  })

  test("SSH_AUTH_SOCK 이 없으면 codex 여도 설정하지 않는다", async () => {
    delete env.SSH_AUTH_SOCK
    const r = await launch(["--worktree", wt, "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, "config", "--get", "core.sshCommand").code, 1)
  })

  test("사용자가 정한 core.sshCommand 는 덮지 않고 알린다", async () => {
    env.SSH_AUTH_SOCK = "/tmp/agent.sock"
    assert.equal(gitOut(proj, "config", "--local", "core.sshCommand", "ssh -i /my/key").code, 0)
    const r = await launch(["--worktree", wt, "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, "config", "--get", "core.sshCommand").stdout.trim(), "ssh -i /my/key")
    assert.match(r.stderr, /SSH-AGENT 건너뜀/)
  })
})

describe("한국어 커밋 검사 걸기", () => {
  let proj: string
  let wt: string

  const gitOut = (cwd: string, ...args: string[]) => gitCommand(["-C", cwd, ...args])
  const hooksPath = () => gitOut(wt, "config", "--worktree", "--get", "core.hooksPath").stdout.trim()

  // commit-check.spec.ts 가 설치와 훅 동작을 따로 본다. 여기서는 launch-worker 가 에이전트와 상관없이 부르고 결과 줄을 내는지 본다.
  beforeEach(() => {
    proj = join(tmp, "checkproj")
    wt = join(tmp, "checkwt")
    assert.equal(gitCommand(["init", "-q", "-b", "main", proj]).code, 0)
    assert.equal(gitOut(proj, "commit", "-q", "--allow-empty", "-m", "init").code, 0)
    assert.equal(gitOut(proj, "worktree", "add", "-q", "-b", "feature/check", wt).code, 0)
    env.FAKE_WT_DEFAULT = `${wt}`
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  })

  for (const [name, agent] of [
    ["claude", CLAUDE],
    ["codex", CODEX],
  ] as const) {
    test(`${name} 로 띄워도 그 워크트리에만 훅 폴더를 걸고 진행 줄을 낸다`, async () => {
      const r = await launch(["--worktree", wt, "--", ...agent])
      assert.equal(r.code, 0, both(r))
      assert.match(hooksPath(), /\/orch-hooks$/)
      assert.equal(gitOut(proj, "config", "--get", "core.hooksPath").code, 1)
      assert.match(r.stdout, /^한국어 커밋 검사를 걸었다: .*\/orch-hooks$/m)
      assert.doesNotMatch(r.stdout, /COMMIT-CHECK-/)
    })
  }

  test("짧은 출력에서는 걸었다는 진행 줄을 내지 않는다", async () => {
    env.ORCH_OUTPUT = "short"
    const r = await launch(["--worktree", wt, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(hooksPath(), /\/orch-hooks$/)
    assert.doesNotMatch(r.stdout, /한국어 커밋 검사|COMMIT-CHECK-/)
  })

  test("워크트리에 사용자가 둔 core.hooksPath 가 있으면 덮지 않고 판정 줄로 알리며 띄운다", async () => {
    assert.equal(gitOut(proj, "config", "--local", "extensions.worktreeConfig", "true").code, 0)
    assert.equal(gitOut(wt, "config", "--worktree", "core.hooksPath", "/elsewhere").code, 0)
    env.ORCH_OUTPUT = "short"
    const r = await launch(["--worktree", wt, "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(hooksPath(), "/elsewhere")
    assert.match(r.stdout, /^COMMIT-CHECK-SKIP 워크트리에 core\.hooksPath 가 이미 있다: \/elsewhere\. 다음: /m)
    assert.match(r.stdout, /^LAUNCHED ctx_1 /m)
  })

  test("저장소 설정 worker.commit_check 가 false 면 걸지 않고 진행 줄만 낸다", async () => {
    mkdirSync(join(proj, ".orch"), { recursive: true })
    writeFileSync(join(proj, ".orch", "config.json"), JSON.stringify({ worker: { commit_check: false } }))
    const r = await launch(["--worktree", wt, "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, "config", "--get", "core.hooksPath").code, 1)
    assert.match(r.stdout, /^한국어 커밋 검사를 걸지 않는다: 설정 worker\.commit_check 가 false 다$/m)
    assert.doesNotMatch(r.stdout, /COMMIT-CHECK-/)
  })

  test("켜진 채 띄운 워크트리를 끈 뒤 다시 띄우면 앞서 건 훅을 푼다", async () => {
    assert.equal((await launch(["--worktree", wt, "--", ...CLAUDE])).code, 0)
    const hooks = hooksPath()
    assert.match(hooks, /\/orch-hooks$/)
    mkdirSync(join(proj, ".orch"), { recursive: true })
    writeFileSync(join(proj, ".orch", "config.json"), JSON.stringify({ worker: { commit_check: false } }))
    state({ next_ids: ["ctx_2"], dispatches: { ctx_2: shown("input_accepted") } })
    const r = await launch(["--repo", proj, "--task", "task_1", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(wt, "config", "--get", "core.hooksPath").code, 1)
    assert.equal(existsSync(hooks), false)
    assert.match(r.stdout, /앞서 건 훅을 풀었다/)
  })

  test("worker.commit_check 가 true 나 false 가 아니면 설정 오류로 멈춘다", async () => {
    mkdirSync(join(proj, ".orch"), { recursive: true })
    writeFileSync(join(proj, ".orch", "config.json"), JSON.stringify({ worker: { commit_check: "no" } }))
    const r = await launch(["--worktree", wt, "--", ...CODEX])
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /worker\.commit_check 는 true 나 false 여야 한다/)
    assert.equal(lines("orca orchestration worker-start").length, 0)
  })

  test("설정 오류는 새 워크트리를 만들기 전에 멈춘다", async () => {
    mkdirSync(join(proj, ".orch"), { recursive: true })
    writeFileSync(join(proj, ".orch", "config.json"), JSON.stringify({ worker: { commit_check: "no" } }))
    const r = await launch(["--repo", proj, "--name", "fresh", "--", ...CODEX])
    assert.equal(r.code, 2, both(r))
    assert.doesNotMatch(both(r), /워크트리를 만들었다/)
    assert.equal(lines("make ").length, 0)
  })

  test("주 checkout 에 띄우면 걸지 않고 판정 줄로 알린다", async () => {
    env.FAKE_WT_DEFAULT = `${proj}`
    const r = await launch(["--worktree", proj, "--", ...CODEX])
    assert.equal(r.code, 0, both(r))
    assert.equal(gitOut(proj, "config", "--get", "core.hooksPath").code, 1)
    assert.match(r.stdout, /^COMMIT-CHECK-SKIP 주 checkout 이라 걸지 않는다$/m)
  })
})

describe("짧은 출력", () => {
  test("LAUNCHED 에 터미널을 넣고 worker-start JSON 대신 LAUNCH-EFFECTIVE 만 남기며 단계 줄을 내지 않는다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    env.ORCH_OUTPUT = "short"
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    const out = r.stdout
      .trim()
      .split("\n")
      .filter((line) => !line.startsWith("USAGE-UNKNOWN "))
    assert.equal(out.length, 2, r.stdout)
    assert.deepEqual(JSON.parse(out[0].slice("LAUNCH-EFFECTIVE ".length)), {
      candidateOverride: { row: "impl-planned", agent: "claude", model: "m", effort: "기본", reason: "실행 경로 테스트용 가짜 모델" },
    })
    assert.match(out[1], new RegExp(`^LAUNCHED ctx_1 \\S+ ${worktree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`))
  })

  test("시간 초과는 짧은 출력에도 STALLED-START 줄로 근거를 남긴다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("worktree_creating") } })
    env.ORCH_OUTPUT = "short"
    const r = await launch(["--worktree", worktree, "--watch", "2", "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STALLED-START ctx_1 worktree_creating watch=2s,no-signs-of-life terminal=- screen=unavailable\. 다음: .*사용자에게 묻는다/m)
    assert.deepEqual(lines("orca orchestration worker-abandon"), [])
    assert.equal(lines("orca orchestration worker-start").length, 1)
    assert.doesNotMatch(r.stdout, /LAUNCHED/)
  })

  test("단계가 없어도 시간 초과로 abandon 하거나 재시도하지 않는다", async () => {
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: { flat: "" } } })
    env.ORCH_OUTPUT = "short"
    const r = await launch(["--worktree", worktree, "--watch", "1", "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^STALLED-START ctx_1 - watch=1s,no-signs-of-life terminal=- screen=unavailable\. 다음: .*사용자에게 묻는다/m)
    assert.deepEqual(lines("orca orchestration worker-abandon"), [])
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("worker-start 가 실패하면 receipt 전체를 START-FAIL 한 줄로 남긴다", async () => {
    state({ start_fails: true })
    env.ORCH_OUTPUT = "short"
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    const line = r.stdout.split("\n").find((l) => l.startsWith("START-FAIL ")) ?? ""
    assert.deepEqual(JSON.parse(splitNext(line).head.slice("START-FAIL ".length)), { ok: false, result: { failedStage: "agent_readiness" } })
  })

  test("남은 터미널 거부는 REFUSED 한 줄이다", async () => {
    state({ next_ids: ["ctx_1"], terminals: [{ handle: "term_old", title: "claude 앞 세션", worktreePath: worktree }] })
    env.ORCH_OUTPUT = "short"
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout.replace(/^USAGE-UNKNOWN .*\n/m, ""), /^REFUSED 이 워크트리에 터미널이 남아 있다.*\n$/)
  })
})

// 진입점의 사용법과 거부 유형별 종료 코드를 확인한다.
describe("진입점 종료 코드", () => {
  for (const example of [
    { name: "성공", code: 0, values: { next_ids: ["ctx_cli"] } },
    { name: "실행 실패", code: 1, values: { next_ids: ["ctx_cli"], start_fails: true } },
    { name: "사용법 오류", code: 2, values: {}, extra: ["--unknown-option"] },
    { name: "이어 쓰기 실패", code: 3, values: { next_ids: ["ctx_cli"], start_errors: ["agent_unconfigured: missing"] }, terminal: true },
    { name: "모델 거부", code: 4, values: {}, models: true },
    { name: "lint 거부", code: 5, values: {}, lint: true },
  ]) {
    test(`${example.name} 의 종료 코드를 낸다`, async () => {
      if (example.models) env.CODEX_BIN = linkBin(tmp, "codex", `console.log(JSON.stringify({ models: [{ slug: 'allowed', supported_reasoning_levels: [] }] }))`)
      // 실제 진입점은 진짜 지시서 검사를 쓴다. 함수 진입점도 같은 검사를 쓰게 가짜를 빼고, 검사를 통과하거나(lint 밖) 루프 줄이 없어 막히는(lint) 지시서를 둔다
      delete env[FAKE_LINT_ENV]
      assert.equal(gitCommand(["init", "-q", "-b", "main", worktree]).code, 0)
      assert.equal(gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"]).code, 0)
      writeFileSync(spec, "# 일\n허락: push는 허락했다.\n브랜치: `feat/x`\n## 할 일\n" + (example.lint ? "화면에 취소 버튼을 더한다\n" : "루프 없이: 테스트 지시서다\n"))
      const args = ["--worktree", worktree, "--watch", "0", ...(example.extra ?? []), "--", ...(example.terminal ? ["--terminal", "term_cli"] : CODEX)]
      state(example.values)
      const real = await launch(args)
      assert.equal(real.code, example.code, both(real))
    })
  }
})

describe("진입점에서 실제 지시서 검사 결과를 받는다", () => {
  for (const example of [
    { name: "막음", code: 5 },
    { name: "경로 경고", code: 0 },
  ]) {
    test(`${example.name}의 출력과 종료 코드를 낸다`, async () => {
      assert.equal(gitCommand(["init", "-q", "-b", "main", worktree]).code, 0)
      assert.equal(gitCommand(["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"]).code, 0)
      delete env[FAKE_LINT_ENV]
      writeFileSync(
        spec,
        "# 일\n허락: push는 허락했다.\n브랜치: `feat/x`\n## 할 일\n" + (example.code === 5 ? "화면에 취소 버튼을 더한다\n" : "루프 없이: 테스트 지시서다\n`src/not-found.ts`를 만든다\n"),
      )
      const args = ["--worktree", worktree, "--watch", "0", "--", ...CLAUDE]
      const values = { next_ids: ["ctx_spec"], dispatches: { ctx_spec: shown("input_accepted") } }
      state(values)
      const real = await launch(args)
      assert.equal(real.code, example.code, both(real))
      assert.match(real.stderr, example.code === 5 ? /루프:/ : /경로:.*src\/not-found\.ts/)
    })
  }
})

// 차례 1-2. 지시서의 `번호 예약:` 줄마다 예약 명령을 부르고 받은 번호를 지시서 블록에 적는다(lib/spec/spec-reserve.ts)
describe("번호 미리 잡기", () => {
  function reserveFake(run: (args: string[]) => ReturnType<typeof result>): void {
    const file = join(tmp, "reserve.sh")
    shellScript(file, (args) => {
      appendFileSync(log, `reserve ${args.join(" ")}\n`)
      return run(args)
    })
    env.RESERVE_MIGRATION = file
  }
  const SPEC = "# 일\n\n브랜치: `feat/x`\n허락: push 는 허락했다.\n번호 예약: sql analysis-api care profile refresh\n번호 예약: adr analysis-api source tools\n"

  test("줄마다 브랜치와 함께 예약하고 지시서에 잡아 준 번호 블록을 적는다. 다시 띄우면 블록을 바꿔 쓴다", async () => {
    writeFileSync(spec, SPEC)
    reserveFake((args) => result(0, args.includes("adr") ? "RESERVED analysis-api ADR-105 docs/adr/105-source-tools.md\n" : "RESERVED analysis-api V157 db/V157__care_profile_refresh.sql reused\n"))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    const calls = lines("reserve ")
    assert.equal(calls.length, 2, calls.join("\n"))
    assert.match(calls[0], /--kind sql --module analysis-api --name care profile refresh --branch feat\/x$/)
    assert.match(calls[1], /--kind adr --module analysis-api --name source tools --branch feat\/x$/)
    assert.match(r.stdout, /^RESERVED-FOR-SPEC sql analysis-api V157 db\/V157__care_profile_refresh\.sql$/m)
    const text = readFileSync(spec, "utf8")
    assert.ok(text.includes("번호 예약: adr analysis-api source tools\n<!-- orch-reserved:"), text)
    assert.ok(text.includes("- sql analysis-api care profile refresh: V157 `db/V157__care_profile_refresh.sql`\n"), text)
    assert.ok(text.includes("- adr analysis-api source tools: ADR-105 `docs/adr/105-source-tools.md`\n<!-- /orch-reserved -->"), text)
    // 같은 지시서로 다시 띄워도 블록은 하나다
    state({ next_ids: ["ctx_2"], dispatches: { ctx_2: shown("input_accepted") } })
    assert.equal((await launch(["--worktree", worktree, "--", ...CLAUDE])).code, 0)
    assert.equal(readFileSync(spec, "utf8").split("orch-reserved:").length, 2)
  })

  test("예약이 조회 실패로 끝나면 경고하고 그 줄은 적지 않은 채 띄운다", async () => {
    writeFileSync(spec, SPEC)
    reserveFake(() => result(1, "LOOKUP-FAIL gh\n"))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stderr, /경고: 번호를 잡지 못했다\(sql analysis-api care profile refresh, 종료 코드 1\)/)
    assert.ok(!readFileSync(spec, "utf8").includes("orch-reserved"))
  })

  test("예약의 사용법 오류, 틀린 줄, 브랜치 줄 없음은 worker 를 띄우기 전에 2 다", async () => {
    state({})
    writeFileSync(spec, SPEC)
    reserveFake(() => result(2, "", "모르는 모듈\n"))
    assert.equal((await launch(["--worktree", worktree, "--", ...CLAUDE])).code, 2)
    writeFileSync(spec, "# 일\n\n브랜치: `feat/x`\n허락: push 는 허락했다.\n번호 예약: version analysis-api x\n")
    const bad = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(bad.code, 2, both(bad))
    assert.match(bad.stderr, /번호 예약 줄은/)
    writeFileSync(spec, "# 일\n\n허락: push 는 허락했다.\n번호 예약: sql analysis-api x\n")
    assert.equal((await launch(["--worktree", worktree, "--", ...CLAUDE])).code, 2)
    assert.equal(lines("orca orchestration worker-start").length, 0)
  })

  const RESERVED = "RESERVED analysis-api V157 db/V157__x.sql\n"
  const ONE = SPEC.replace(/번호 예약: adr.*\n/, "")

  test("브랜치 줄이 없는 지시서의 번호는 예약하지 않는다", async () => {
    writeFileSync(spec, ONE.replace("브랜치: `feat/x`\n", ""))
    reserveFake(() => result(0, RESERVED))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 2, both(r))
    assert.deepEqual([lines("reserve "), lines("orca orchestration worker-start")], [[], []])
  })

  test("--base 를 주면 그 기준 브랜치에서 다음 번호를 잡는다", async () => {
    writeFileSync(spec, ONE)
    reserveFake(() => result(0, RESERVED))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--base", "release/2", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(lines("reserve ")[0], / --branch feat\/x --base release\/2$/)
  })

  for (const [name, answer] of [
    ["실패로 끝난 예약이 번호를 출력해도", result(1, RESERVED)],
    ["성공으로 끝난 예약이 번호를 출력하지 않으면", result(0, "예약했다\n")],
  ] as const)
    test(`${name} 그 번호를 잡은 것으로 지시서에 적지 않는다`, async () => {
      writeFileSync(spec, ONE)
      reserveFake(() => answer)
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
      assert.equal(r.code, 0, both(r))
      assert.doesNotMatch(r.stdout, /RESERVED-FOR-SPEC/)
      assert.doesNotMatch(readFileSync(spec, "utf8"), /V157/)
    })

  test("번호를 잡는 동안 다른 쪽이 지시서를 고쳤으면 덮어쓰지 않고 멈춘다", async () => {
    writeFileSync(spec, ONE)
    let edited = ""
    reserveFake(() => {
      edited = readFileSync(spec, "utf8") + "사용자가 더한 줄\n"
      writeFileSync(spec, edited)
      return result(0, RESERVED)
    })
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", worktree, "--", ...CLAUDE])
    assert.equal(r.code, 2, both(r))
    assert.match(r.stderr, /번호를 잡는 동안 지시서가 바뀌었다/)
    assert.equal(readFileSync(spec, "utf8"), edited)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })
})

test("메인이 아닌 Run 의 이유 있는 띄우기는 알림 뒤 dispatch 기록에도 이유를 남긴다", async () => {
  const entries = join(worktree, ".orch", "state", "loop-runs")
  mkdirSync(entries, { recursive: true })
  writeFileSync(join(entries, "main.json"), JSON.stringify({ run: "main", registered_at: "2026-11-17T00:00:00Z", coordinator_terminal: "tm" }))
  state({ main_guard: true, terminals: [{ handle: "tm", agentIdentity: "codex" }], next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const done = await launch(["--worktree", worktree, "--run", "other", "--not-main", "승인받은 긴급 수정", "--", ...CODEX])
  assert.equal(done.code, 0, both(done))
  const record = JSON.parse(readFileSync(join(worktree, ".orch", "state", "launched-workers", "ctx_1.json"), "utf8"))
  assert.equal(record.not_main, "승인받은 긴급 수정")
  assert.equal(record.main_guard.main, "main")
  assert.equal(record.main_guard.target_repo, worktree)
  const called = readFileSync(log, "utf8")
  assert.ok(called.indexOf("orchestration send") < called.indexOf("orchestration worker-start"))
})

test("메인이 아닌 Run 이 이유 없이 띄우면 워크트리도 worker 도 만들지 않는다", async () => {
  const entries = join(worktree, ".orch", "state", "loop-runs")
  mkdirSync(entries, { recursive: true })
  writeFileSync(join(entries, "main.json"), JSON.stringify({ run: "main", registered_at: "2026-11-17T00:00:00Z", coordinator_terminal: "tm" }))
  state({ main_guard: true, terminals: [{ handle: "tm", agentIdentity: "codex" }], next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const done = await launch(["--worktree", worktree, "--run", "other", "--", ...CODEX])
  assert.equal(done.code, 1, both(done))
  assert.match(done.stderr, /^NOT-MAIN main=main caller=other /m)
  assert.deepEqual(lines("orca orchestration worker-start"), [])
})

test("--not-main 이유는 새 워크트리를 만드는 명령에도 넘긴다", async () => {
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const done = await launch(["--repo", tmp, "--name", "new", "--not-main", "승인받은 긴급 수정", "--", ...CODEX])
  assert.equal(done.code, 0, both(done))
  assert.match(lines("make ")[0], / --not-main 승인받은 긴급 수정$/)
})

test("옛 위치의 설정이 남은 저장소에서는 저장소 값 없이 띄우지 않고 2 로 멈춘다", async () => {
  mkdirSync(join(worktree, ".omc", "orch"), { recursive: true })
  writeFileSync(join(worktree, ".omc", "orch", "config.json"), "{}")
  state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  const done = await launch(["--worktree", worktree, "--", ...CODEX])
  assert.equal(done.code, 2, both(done))
  assert.match(done.stderr, /옛 위치가 남아 있다: \.omc\/orch/)
  assert.deepEqual(lines("orca orchestration worker-start"), [])
})

describe("함께 쓸 수 없는 인자", () => {
  const NEW = () => ["--repo", tmp, "--name", "new"]
  for (const [name, args, message] of [
    ["빈 --spec", () => ["--spec=", ...NEW()], /--spec 이 필요하다/],
    ["--task 없는 --retry-of", () => [...NEW(), "--retry-of", "ctx_1"], /--task 와 --retry-of 를 함께 준다/],
    ["모르는 --limited-provider", () => [...NEW(), "--limited-provider", "codex,gemini"], /--limited-provider 는 claude, codex, grok/],
    ["--task 없는 --preflight", () => [...NEW(), "--preflight"], /--preflight 는 --task 와 함께 준다/],
    ["--task 와 --worktree", () => ["--task", "task_1", "--worktree", worktree], /다시 띄우기의 워크트리는 이력에서 읽는다/],
    ["--task 와 --name", () => ["--task", "task_1", "--name", "new"], /다시 띄우기의 워크트리는 이력에서 읽는다/],
    ["--worktree 와 --resume-remote", () => ["--worktree", worktree, "--resume-remote"], /--worktree 와 --repo\/--name\/--resume-remote 은 함께 쓰지 않는다/],
    ["--name 없는 --repo", () => ["--repo", tmp], /새 워크트리는 --repo 와 --name/],
    ["--repo 없는 --name", () => ["--name", "new"], /새 워크트리는 --repo 와 --name/],
    ["-- 뒤의 --task", () => [...NEW(), "--", "--task", "task_1"], /--task 와 --retry-of 는 -- 앞에 준다/],
    ["-- 뒤의 --retry-of", () => [...NEW(), "--", "--retry-of", "ctx_1"], /--task 와 --retry-of 는 -- 앞에 준다/],
  ] as const)
    test(`${name} 는 사용법 오류 2 이고 아무것도 만들지 않는다`, async () => {
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const done = await launch(args(), false)
      assert.equal(done.code, 2, both(done))
      assert.match(done.stderr, message)
      assert.deepEqual([lines("make "), lines("orca orchestration worker-start")], [[], []])
    })

  for (const wrong of ["--task=task_1", "--retry-of=ctx_1", "--task="])
    test(`-- 뒤에 등호로 붙인 ${wrong} 도 worker-start 에 넘기지 않고 사용법 오류 2 다`, async () => {
      writeFileSync(spec, "# 일\n허락: push\nworker 선택: `claude` `m` effort `기본`. 행: impl-planned. 이유: 테스트. 후보 밖: 가짜 모델.\n")
      state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
      const done = await launch(["--worktree", worktree, "--", ...CLAUDE, wrong], false)
      assert.deepEqual(lines("orca orchestration worker-start"), [])
      assert.equal(done.code, 2, both(done))
      assert.match(done.stderr, /--task 와 --retry-of 는 -- 앞에 준다/)
    })
})

describe("독립 검증을 맡기는 띄우기", () => {
  // 원격에 검증할 브랜치 feat/x 가 있는 저장소. 워크트리는 앞 검증이 커밋을 직접 꺼낸 상태라 브랜치가 없다
  beforeEach(() => {
    gitRepo(worktree)
    const origin = join(tmp, "origin.git")
    for (const args of [
      ["init", "-q", "--bare", "-b", "main", origin],
      ["-C", worktree, "remote", "add", "origin", origin],
      ["-C", worktree, "commit", "-q", "--allow-empty", "-m", "init"],
      ["-C", worktree, "push", "-q", "origin", "main"],
      ["-C", worktree, "push", "-q", "origin", "HEAD:refs/heads/feat/x"],
      ["-C", worktree, "checkout", "-q", "--detach"],
    ])
      assert.equal(gitCommand(args).code, 0, args.join(" "))
  })
  const start = (...args: string[]) => launch(["--worktree", worktree, "--dirty-ack", "테스트", ...args], false)

  test("브랜치 없이 커밋을 꺼낸 검증 워크트리로 다시 띄우면 지시서의 브랜치를 기록해 같은 검증을 두 번 띄우지 않는다", async () => {
    writeFileSync(spec, verifySpec("target: feat/x"))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const first = await start()
    assert.equal(first.code, 0, both(first))
    assert.equal(withWorldGit(() => readLaunch(worktree, "ctx_1"))?.branch, "verify/x")
    state({ next_ids: ["ctx_2"], dispatches: { ctx_2: shown("input_accepted") } })
    const again = await start()
    assert.equal(again.code, 1, both(again))
    assert.equal(lines("orca orchestration worker-start").length, 1)
  })

  test("원격에 띄우는 검증도 기록이 깨져 등록하지 못하면 등록 없이 시작하지 않는다", async () => {
    writeFileSync(spec, verifySpec("target: feat/x"))
    const record = recordFile(join(worktree, ".orch"), "feat/x")
    mkdirSync(dirname(record), { recursive: true })
    writeFileSync(record, "{")
    state({ next_ids: ["ctx_1"], screen: remoteReady, dispatches: { ctx_1: shown("input_accepted") } })
    const r = await start("--", "--environment", "box")
    assert.equal(r.code, 1, both(r))
    assert.match(r.stderr, /거부: 독립 검증을 등록하지 못해 띄우지 않는다/)
    assert.deepEqual(lines("orca orchestration worker-start"), [])
  })
})

describe("grokRules", () => {
  test("AGENTS.md 가 있고 extra_rule_dirs 가 없으면 읽기 문장과 경고를 낸다", async () => {
    writeFileSync(join(worktree, "AGENTS.md"), "x")
    const home = join(tmp, "grok")
    mkdirSync(home)
    writeFileSync(join(home, "config.toml"), '[paths]\n# extra_rule_dirs = ["~/.agents"]\n')
    const rules = grokRules(worktree, home)
    assert.equal(rules.line, ` 일을 시작하기 전에 ${join(worktree, "AGENTS.md")} 를 읽고 따른다.`)
    assert.match(rules.warning ?? "", /extra_rule_dirs/)
  })

  test("AGENTS.md 가 없고 extra_rule_dirs 가 있으면 아무것도 붙이지 않는다", async () => {
    const home = join(tmp, "grok")
    mkdirSync(home)
    writeFileSync(join(home, "config.toml"), '[paths]\nextra_rule_dirs = ["~/.agents"]\n')
    assert.deepEqual(grokRules(worktree, home), { line: "", warning: null })
  })
})

describe("기능 이슈(docs/features/orch/issue-tracking)", () => {
  let f: IssueFixture
  let wt: string

  // 이슈 fixture 의 저장소에서 띄운다. GitHub 상태 파일, 머신 정책, 낱말 목록은 fixture 값을 쓰고 Orca 는 이 파일의 가짜다
  beforeEach(() => {
    f = issueFixture()
    useGit(f.git)
    assert.equal(gitCommand(["-C", f.repo, "commit", "-q", "--allow-empty", "-m", "init"]).code, 0)
    wt = join(tmp, "issuewt")
    for (const key of ["GH", "GITHUB_ISSUES_STATE", "ORCH_MULTI_MAC_POLICY", "ORCH_PRIVATE_WORDS", "ORCH_GH_CACHE"]) env[key] = f.env[key]
    env.MAKE_WORKTREE = join(tmp, "make-issue-worktree.sh")
    makeWorktree(wt, ["-C", f.repo, "worktree", "add", "-q", "-b", "feature/issue", wt])
    env.FAKE_WT_DEFAULT = `${wt}`
    env.GIT_CEILING_DIRECTORIES = tmp + delimiter + f.root
    // 설정을 켠 뒤 올린 항목이라 기존 항목 목록은 비어 있다
    mkdirSync(join(f.repo, ".orch", "state"), { recursive: true })
    writeFileSync(join(f.repo, ".orch", "state", "issues.json"), JSON.stringify({ baseline: { [realpathSync(f.repo)]: [] }, items: {} }))
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  })
  afterEach(() => rmSync(f.root, { recursive: true, force: true }))

  function issueSpec(head = ""): void {
    writeFileSync(spec, `# 기능 A 설계\n\n보드 항목 id: feat-a\n${head}허락: push 와 draft PR 생성은 사용자가 허락했다.\n\n## 할 일\n\n루프를 쓴다(스펙: docs/features/a/spec.md)\n`)
  }
  const launchIssue = () => launch(["--repo", f.repo, "--name", "issue", "--", ...CLAUDE])
  const startSpec = () => lines("orca orchestration worker-start").join("\n")

  test("설계부터 시작하는 첫 worker 의 지시서 줄에 이슈 안내가 있고 이슈는 worker 시작 전에 만들어져 보드에 연결된다", async () => {
    issueSpec()
    const r = await launchIssue()
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^ISSUE-CREATED feat-a https:\/\/github\.com\/jon890\/fos-skills\/issues\/1$/m)
    assert.match(startSpec(), /이슈: https:\/\/github\.com\/jon890\/fos-skills\/issues\/1\. PR 본문에 이 줄을 그대로 두고/)
    assert.equal(boardItems(f).find((row) => row.id === "feat-a")?.issue, "https://github.com/jon890/fos-skills/issues/1")
  })

  test("조건으로 닫기를 끈 저장소의 worker 가 받는 이슈 안내 글은 그대로다", async () => {
    const config = JSON.parse(readFileSync(f.config, "utf8"))
    const plain = "이슈: https://github.com/jon890/fos-skills/issues/1. PR 본문에 이 줄을 그대로 두고 closes, fixes, resolves 같은 닫는 낱말을 쓰지 않는다"
    issueSpec()
    writeFileSync(f.config, JSON.stringify({ ...config, issues: { ...config.issues, auto_close: true } }))
    assert.equal((await launchIssue()).code, 0)
    assert.ok(startSpec().includes(plain))
    assert.doesNotMatch(startSpec(), /board conditions|조건/)
  })

  test("조건으로 닫기를 켠 저장소의 worker 는 이슈 안내 뒤에 조건 명령을 받는다", async () => {
    const config = JSON.parse(readFileSync(f.config, "utf8"))
    issueSpec()
    writeFileSync(f.config, JSON.stringify({ ...config, issues: { ...config.issues, close_by_conditions: true } }))
    assert.equal((await launchIssue()).code, 0)
    assert.match(startSpec(), /닫는 낱말을 쓰지 않는다\. .*orch board conditions --pr-block https:\/\/github\.com\/jon890\/fos-skills\/issues\/1/)
  })

  test("전체 범위로 루프 없는 새 항목을 띄우면 worker 지시서에 이슈 주소가 먼저 들어간다", async () => {
    writeFileSync(f.config, JSON.stringify({ issues: { enabled: true, scope: "all" } }))
    writeFileSync(spec, "# 저장 오류를 고친다\n\n보드 항목 id: bug\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n\n## 배경\n저장이 끊긴다.\n\n## 할 일\n루프를 쓰지 않는다(기존 동작을 고친다).\n")
    const r = await launchIssue()
    assert.equal(r.code, 0, both(r))
    const url = "https://github.com/jon890/fos-skills/issues/1"
    assert.ok(r.stdout.includes(`ISSUE-CREATED bug ${url}`), both(r))
    assert.ok(startSpec().includes(`이슈: ${url}`))
    assert.equal(boardItems(f).find((row) => row.id === "bug")?.issue, url)
  })

  test("지시서의 이슈 줄이 가리키는 이슈를 다른 쪽이 맡았으면 worker 를 시작하지 않는다", async () => {
    patchGh(f, { issues: { "jon890/fos-skills#7": { title: "있던 이슈", comments: [{ id: 1, ...claimMarker("jon890", PEER) }], assignees: [], state: "open" } } })
    issueSpec("이슈: 7\n")
    const r = await launchIssue()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^CLAIM-REFUSED feat-a 이미 맡은 쪽이 있다/m)
    assert.equal(startSpec(), "")
    assert.equal(creates(f).length, 0)
  })

  test("닫힌 이슈를 적은 이슈 줄은 띄우기를 멈춘다", async () => {
    patchGh(f, { issues: { "jon890/fos-skills#7": { title: "닫힌 이슈", comments: [], assignees: [], state: "closed" } } })
    issueSpec("이슈: 7\n")
    const r = await launchIssue()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /ISSUE-ATTACH-REFUSED feat-a: .*닫혀 있다/)
    assert.equal(startSpec(), "")
  })

  test("지시서에 항목 id 가 없어도 같은 기능의 항목을 다른 맥이 맡았으면 worker 를 시작하지 않는다", async () => {
    const url = "https://github.com/jon890/fos-skills/issues/7"
    patchGh(f, { issues: { "jon890/fos-skills#7": { title: "이슈", comments: [{ id: 1, ...claimMarker("jon890", PEER) }], assignees: [], state: "open" } } })
    writeFileSync(f.board, JSON.stringify({ items: [{ ...boardItems(f)[0], issue: url }] }))
    writeFileSync(spec, "# 기능 A 설계\n\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n\n## 할 일\n\n루프를 쓴다(스펙: docs/features/a/spec.md)\n")
    const r = await launchIssue()
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /CLAIM-REFUSED feat-a 의 이슈/)
    assert.equal(startSpec(), "")
  })

  test("이미 이슈가 있는 항목에 뒤 단계 worker 를 띄우면 지시서 줄에 그 이슈 안내가 들어간다", async () => {
    const url = "https://github.com/jon890/fos-skills/issues/7"
    patchGh(f, { issues: { "jon890/fos-skills#7": { title: "이슈", comments: [{ id: 1, ...claimMarker("jon890", ME) }], assignees: [], state: "open" } } })
    writeFileSync(f.board, JSON.stringify({ items: [{ ...boardItems(f)[0], issue: url }] }))
    issueSpec()
    const r = await launchIssue()
    assert.equal(r.code, 0, both(r))
    assert.match(startSpec(), /이슈: https:\/\/github\.com\/jon890\/fos-skills\/issues\/7\./)
    assert.equal(creates(f).length, 0)
  })

  lockTest("대기열이 다시 부른 띄우기가 이슈를 맡은 쪽을 잠깐 읽지 못해 거절하면 다시 시도할 원인을 남긴다", async () => {
    const url = "https://github.com/jon890/fos-skills/issues/7"
    patchGh(f, { issues: { "jon890/fos-skills#7": { title: "이슈", comments: [{ id: 1, ...claimMarker("jon890", ME) }], assignees: [], state: "open" } } })
    writeFileSync(f.board, JSON.stringify({ items: [{ ...boardItems(f)[0], issue: url }] }))
    writeFileSync(f.config, "{}")
    issueSpec()
    env.ORCH_CAPACITY_FORCE = "memory"
    const queued = await launchIssue()
    assert.match(queued.stdout, /^LAUNCH-QUEUED /m, both(queued))
    env.ORCH_CAPACITY_FORCE = "open"
    env[REPLAY_ID] = launchWaits(f.repo)[0].id
    delete env.GITHUB_ISSUES_STATE
    env.GITHUB_MEMORY = join(tmp, "github.json")
    writeFileSync(env.GITHUB_MEMORY, JSON.stringify({ state: {}, failures: { "repos.currentUser": [{ kind: "exit", code: 1, stderr: "Could not resolve host: api.github.com" }] } }))
    const r = await launchIssue()
    delete env[REPLAY_ID]
    assert.equal(r.code, 1, both(r))
    assert.match(r.stdout, /^CLAIM-REFUSED feat-a 의 맡음을 확인하지 못해/m)
    assert.equal(readRetry(r.stderr)?.cause, "network", both(r))
    assert.deepEqual([startSpec(), lines("make ")], ["", []])
  })

  // 전체 범위로 켠 저장소에서 항목 id 를 적지 않은 지시서
  const plainSpec = (head = "") => {
    writeFileSync(f.config, JSON.stringify({ issues: { enabled: true, scope: "all" } }))
    writeFileSync(
      spec,
      `# 저장 오류를 고친다\n\n${head}브랜치: \`fix/save\`\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n\n## 배경\n저장이 끊긴다.\n\n## 할 일\n루프를 쓰지 않는다(기존 동작을 고친다).\n`,
    )
  }
  // 다른 맥이 맡은 이슈가 붙은 항목 하나만 있는 보드
  const heldItem = (item: Record<string, unknown>) => {
    patchGh(f, { issues: { "jon890/fos-skills#7": { title: "저장 오류", comments: [{ id: 1, ...claimMarker("jon890", PEER) }], assignees: [], state: "open" } } })
    writeFileSync(f.board, JSON.stringify({ items: [{ title: "저장 오류", status: "doing", issue: "https://github.com/jon890/fos-skills/issues/7", ...item }] }))
  }
  for (const [name, head, item] of [
    ["같은 브랜치의 항목", "", { id: "save", branch: "fix/save" }],
    ["보드 항목을 새로 만든다고 적었지만 같은 이름이 이미 있는 항목", "보드 항목: 새로\n", { id: "issue" }],
  ] as const)
    test(`지시서에 항목 id 가 없어도 ${name}을 다른 맥이 맡았으면 이슈를 새로 만들지 않고 시작하지 않는다`, async () => {
      plainSpec(head)
      heldItem(item)
      const r = await launchIssue()
      assert.equal(r.code, 1, both(r))
      assert.match(r.stdout, new RegExp(`^CLAIM-REFUSED ${item.id} `, "m"))
      assert.deepEqual([creates(f).length, startSpec()], [0, ""])
    })

  test("원격 환경에 띄우는 작업은 이 컴퓨터의 보드에 이슈를 새로 만들지 않는다", async () => {
    plainSpec()
    const r = await launch(["--repo", f.repo, "--name", "issue", "--", ...CLAUDE, "--environment", "box"])
    assert.doesNotMatch(both(r), /ISSUE-CREATED/)
    assert.equal(creates(f).length, 0, both(r))
  })

  for (const [name, head, code] of [
    ["지시서가 고른 이슈가 있으면 붙이지 못한 채 시작하지 않는다", "이슈: 7\n", 1],
    ["자동으로 만들 이슈면 알리고 띄운다", "", 0],
  ] as const)
    test(`이슈 기록이 깨져 이슈를 준비하지 못할 때 ${name}`, async () => {
      patchGh(f, { issues: { "jon890/fos-skills#7": { title: "이슈", comments: [], assignees: [], state: "open" } } })
      writeFileSync(join(f.repo, ".orch", "state", "issues.json"), "{")
      issueSpec(head)
      const r = await launchIssue()
      assert.equal(r.code, code, both(r))
      assert.equal(startSpec() === "", code === 1, both(r))
      if (code) assert.match(r.stdout, /^ISSUE-ATTACH-REFUSED feat-a: /m)
      else assert.match(r.stderr, /경고: 이슈를 준비하지 못했다: /)
    })
})

describe("--repo 를 저장소 루트로 풀기", () => {
  // 이름을 상대경로로 쓰면 지금 폴더 아래에 같은 이름의 orch 루트를 만든다(2026-12-12 `--repo fos-assistant`)
  const projectAt = (name: string) => {
    const proj = join(tmp, "repos", name)
    mkdirSync(proj, { recursive: true })
    gitCommand(["init", "-q", "-b", "main", proj])
    return proj
  }

  test("저장소 이름을 주면 Orca 에 등록된 그 이름의 저장소 경로로 풀어 워크트리를 만든다", async () => {
    const proj = projectAt("fos-assistant")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") }, repos: [{ path: proj, displayName: "fos-assistant" }] })
    const r = await launch(["--repo", "fos-assistant", "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.ok(
      lines("make ").some((line) => line.includes(`--repo ${proj} `)),
      lines("make ").join("\n"),
    )
    assert.equal(existsSync(join(process.cwd(), "fos-assistant")), false)
  })

  test("git 루트도 아니고 Orca 에 그 이름의 저장소도 없으면 아무것도 만들지 않고 2 로 거부한다", async () => {
    projectAt("other")
    state({ repos: [{ path: join(tmp, "repos", "other"), displayName: "other" }] })
    const r = await launch(["--repo", "no-such-repo", "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 2, both(r))
    assert.match(both(r), /--repo no-such-repo 는 git 저장소 루트가 아니고, Orca 에 그 이름으로 등록된 저장소도 없다/)
    assert.deepEqual(lines("make "), [])
    assert.deepEqual(lines("orca orchestration worker-start"), [])
    assert.equal(existsSync(join(process.cwd(), "no-such-repo")), false)
  })

  test("같은 이름의 Orca 저장소가 여럿이면 경로로 달라고 거부한다", async () => {
    const one = projectAt("dup")
    const two = join(tmp, "elsewhere", "dup")
    mkdirSync(two, { recursive: true })
    gitCommand(["init", "-q", "-b", "main", two])
    state({
      repos: [
        { path: one, displayName: "dup" },
        { path: two, displayName: "dup" },
      ],
    })
    const r = await launch(["--repo", "dup", "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 2, both(r))
    assert.match(both(r), /이름의 Orca 저장소가 여럿이다/)
    assert.deepEqual(lines("make "), [])
  })
})

describe("열린 PR 상한", () => {
  const prs = () => {
    env.GITHUB_MEMORY = join(tmp, "github.json")
    const row = { author: { login: "octo" }, url: "https://github.com/octo/app/pull/1", headRefName: "feat/x", state: "OPEN" }
    writeFileSync(env.GITHUB_MEMORY, JSON.stringify({ state: { user: "octo", prs: { 1: row } } }))
  }
  const project = (config: Record<string, unknown> = { pipeline: { max_open_prs: 1 } }): string => {
    const proj = join(tmp, "proj")
    gitCommand(["init", "-q", "-b", "main", proj])
    mkdirSync(join(proj, ".orch"), { recursive: true })
    writeFileSync(join(proj, ".orch/config.json"), JSON.stringify(config))
    prs()
    env.FAKE_WT_DEFAULT += `:${proj}`
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    return proj
  }
  const waited = (proj: string) => launchWaits(proj).map((row) => [row.newWork, row.prHold])
  afterEach(() => {
    delete env.GITHUB_MEMORY
  })

  test("상한이면 새 작업을 거절하지 않고 이유와 함께 대기 목록에 넣으며 워크트리를 만들지 않는다", async () => {
    const proj = project()
    const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^LAUNCH-QUEUED \S+ 열린 PR 1개, 상한 1개/m)
    assert.deepEqual([lines("make "), lines("orca orchestration worker-start"), waited(proj)], [[], [], [["pr", "열린 PR 1개, 상한 1개"]]])
  })

  test("새 워크트리에 --follows로 이전 작업을 연결해도 열린 PR 상한을 지킨다", async () => {
    const proj = project()
    const r = await launch(["--repo", proj, "--name", "x", "--follows", "ctx_prev", "--", ...CLAUDE])
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /^LAUNCH-QUEUED \S+ 열린 PR 1개, 상한 1개/m)
    assert.equal(launchWaits(proj)[0].folderNew, true)
    assert.deepEqual(lines("make "), [])
  })

  test("상한 설정이 없으면 열린 PR 이 있어도 지금처럼 바로 띄운다", async () => {
    const proj = project({})
    const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
    assert.match(r.stdout, /LAUNCHED ctx_1/, both(r))
    assert.deepEqual(waited(proj), [])
  })

  test("--open-pr-ack 은 상한을 이번 한 번만 넘기고 이유를 출력과 띄운 기록에 남긴다", async () => {
    const proj = project()
    const r = await launch(["--repo", proj, "--name", "x", "--open-pr-ack", "운영 장애 수정", "--", ...CLAUDE])
    assert.match(r.stdout, /^open-pr-ack: 운영 장애 수정$/m, both(r))
    assert.match(r.stdout, /LAUNCHED ctx_1/)
    const record = JSON.parse(readFileSync(join(proj, ".orch/state/launched-workers/ctx_1.json"), "utf8"))
    assert.deepEqual([record.open_pr_ack, record.opens_pr], ["운영 장애 수정", true])
  })

  test("이유가 빈 --open-pr-ack 은 사용법 오류다", async () => {
    const r = await launch(["--repo", project(), "--name", "x", "--open-pr-ack", " ", "--", ...CLAUDE])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /--open-pr-ack 에는 열린 PR 상한을 넘기는 이유를 적는다/)
  })

  test("원격 브랜치를 이어 받는 띄우기(--resume-remote)는 상한에서도 바로 시작한다", async () => {
    const proj = project()
    const r = await launch(["--repo", proj, "--name", "x", "--resume-remote", "--", ...CLAUDE])
    assert.match(r.stdout, /LAUNCHED ctx_1/, both(r))
    assert.deepEqual(waited(proj), [])
  })

  test("이미 있는 워크트리를 이어 고치는 띄우기(--worktree)는 상한에서도 바로 시작한다", async () => {
    const proj = project()
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
    const r = await launch(["--worktree", proj, "--dirty-ack", "이어 할 일의 변경", "--", ...CLAUDE])
    assert.match(r.stdout, /LAUNCHED ctx_1/, both(r))
    assert.deepEqual(waited(proj), [])
  })

  test("끊긴 worker 를 다시 띄우는 띄우기(--task, --retry-of)는 상한에서도 바로 시작한다", async () => {
    const proj = project()
    const at = "2026-11-05T00:00:00Z"
    recordHistory(proj, {
      dispatch: "ctx_old",
      task: "task_1",
      terminal: "term_old",
      worktree: proj,
      branch: "main",
      run: null,
      at,
      title: "이전 작업",
      row: "impl-planned",
      agent: "claude",
      model: "m",
      effort: null,
      retry_of: null,
    })
    const r = await launch(["--repo", proj, "--task", "task_1", "--retry-of", "ctx_old", "--", ...CLAUDE])
    assert.match(r.stdout, /LAUNCHED ctx_1/, both(r))
    assert.deepEqual(waited(proj), [])
  })

  for (const [name, line] of [
    ["리뷰", "리뷰 PR: #1"],
    ["검증", "worker 역할: 검증"],
  ])
    test(`${name} 지시서는 새 워크트리로 띄워도 상한에서 기다리지 않는다`, async () => {
      const proj = project()
      writeFileSync(spec, `# ${name}\n\n${line}\n브랜치: \`review/pr-1\`\n허락: 리뷰 회신까지 허락했다.\n`)
      const r = await launch(["--repo", proj, "--name", "x", "--", ...CLAUDE])
      assert.doesNotMatch(both(r), /LAUNCH-QUEUED/)
      assert.deepEqual(waited(proj), [])
    })
})
