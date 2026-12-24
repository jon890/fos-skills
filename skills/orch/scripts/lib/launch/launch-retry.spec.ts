// 시작 전 거절의 원인을 가리는 규칙과, 띄우기가 대기열이 다시 부른 실행에서만 결과 줄을 내는지 본다. 가짜 orca 와 메모리 git 을 쓴다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, mock, test } from "node:test"
import { FileIssuesGitHub } from "../../../tests/fixtures/issues-github.ts"
import { FAKE_LINT_ENV, fakeLintValue } from "../../../tests/fixtures/fake-spec-lint.ts"
import { claimMarker, PEER } from "../../../tests/helpers/claims-fixture.ts"
import { issueFixture, patchGh, type IssueFixture } from "../../../tests/helpers/issues-fixture.ts"
import { claudeProfile, codexUsage, CREATOR } from "../../../tests/fixtures/usage-limits.ts"
import {
  both,
  CLAUDE,
  command,
  env,
  gitCommand,
  launch,
  lines,
  makeWorktree,
  result,
  shown,
  spec,
  state,
  tmp,
  useGit,
  useLaunchWorld,
  withWorldGit,
  type Launch,
} from "../../../tests/helpers/launch-worker-world.ts"
import { launchWaits, REPLAY_ID } from "./launch-queue.ts"
import { ghTransient, gitTransient, LAUNCH_RETRY, LIMIT_RECHECK_MS, nextRetry, readRetry, RETRY_DELAYS_MS, retryLine, transientOf } from "./launch-retry.ts"

const NOW = Date.parse("2026-01-01T00:00:00Z")

describe("원인 가리기", () => {
  for (const [text, cause] of [
    ["fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com", "network"],
    ["ssh: connect to host github.com port 22: Connection refused", "network"],
    ["ssh: connect to host github.com port 22: Operation timed out", "network"],
    ["Connection closed by 140.82.112.3 port 22", "network"],
    ["Connection reset by 140.82.112.3 port 22", "network"],
    ["kex_exchange_identification: Connection closed by remote host", "network"],
    ["fatal: unable to access 'https://github.com/a/b/': OpenSSL SSL_connect: SSL_ERROR_SYSCALL in connection to github.com:443", "network"],
    ["fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 502", "network"],
    ["gh: Bad Gateway (HTTP 502)", "network"],
    ["fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 429", "busy"],
    ["fatal: couldn't find remote ref refs/pull/5/head", null],
    ["fatal: Authentication failed for 'https://github.com/a/b/'", null],
    ["git@github.com: Permission denied (publickey).\nConnection closed by 140.82.112.3 port 22", null],
    ["gh: Not Found (HTTP 404)", null],
    ["", null],
  ] as const) {
    test(`${text || "빈 출력"} 은 ${cause ?? "구분하지 못한 실패"} 다`, () => assert.equal(transientOf(text, NOW)?.cause ?? null, cause))
  }

  test("git 이 답 없이 시간을 넘기면 잠깐의 문제다", () => {
    assert.equal(gitTransient({ code: 124, stdout: "", stderr: "", timedOut: true })?.cause, "network")
    assert.equal(gitTransient({ code: 0, stdout: "", stderr: "Connection refused", timedOut: false }), null)
  })
})

describe("gh 실패 종류로 가리기", () => {
  test("시간 초과는 글에 원인이 없어도 네트워크 문제이고, 한도를 적었으면 한도가 앞선다", () => {
    assert.deepEqual(ghTransient("이슈를 읽지 못했다\n", "timeout"), { cause: "network", reason: "이슈를 읽지 못했다" })
    assert.equal(ghTransient("API rate limit exceeded", "timeout")?.cause, "busy")
  })

  test("다른 실패 종류는 글로만 가리고, 원인이 없으면 구분하지 못한 실패다", () => {
    assert.equal(ghTransient("gh: Bad Gateway (HTTP 502)", "exit")?.cause, "network")
    for (const failure of ["exit", "parse", undefined] as const) assert.equal(ghTransient("이슈를 읽지 못했다", failure), null)
  })
})

describe("다음 시각", () => {
  const lost = { cause: "network", reason: "끊김" } as const

  test("간격을 늘려 다섯 번까지 잡고 그 뒤에는 null 이다", () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4].map((count) => nextRetry({ count, at: 0, reason: "" }, lost, NOW)),
      RETRY_DELAYS_MS.map((delay, count) => ({ count: count + 1, at: NOW + delay, reason: "끊김" })),
    )
    assert.equal(nextRetry({ count: 5, at: 0, reason: "" }, lost, NOW), null)
  })

  test("맥의 사용 한도는 초기화 시각과 15분 뒤 가운데 이른 쪽에 다시 보고, GitHub 한도는 초기화 시각까지 기다린다", () => {
    const later = NOW + 5 * 86_400_000
    const soon = NOW + 60_000
    const wait = (cause: "limit" | "busy", resetAt: number) => nextRetry(undefined, { cause, reason: "한도", resetAt }, NOW)
    assert.deepEqual(wait("limit", later), { count: 0, at: NOW + LIMIT_RECHECK_MS, reason: "한도", reset: true, limitResetAt: later })
    assert.deepEqual(wait("limit", soon), { count: 0, at: soon, reason: "한도", reset: true, limitResetAt: soon })
    assert.deepEqual(wait("busy", later), { count: 0, at: later, reason: "한도", reset: true })
  })

  test("초기화 시각을 알면 횟수를 다 썼어도 그때까지 기다리고, 이미 지난 시각은 횟수로 센다", () => {
    assert.deepEqual(nextRetry({ count: 5, at: 0, reason: "" }, { ...lost, resetAt: NOW + 1 }, NOW), { count: 5, at: NOW + 1, reason: "끊김", reset: true })
    assert.deepEqual(nextRetry(undefined, { ...lost, resetAt: NOW }, NOW), { count: 1, at: NOW + RETRY_DELAYS_MS[0], reason: "끊김" })
  })
})

test("결과 줄은 쓴 그대로 읽고, 없거나 꼴이 틀리면 구분하지 못한 실패다", () => {
  const retry = { cause: "network" as const, reason: "끊김", args: ["--worktree", "/w"], worktree: "/w" }
  assert.deepEqual(readRetry(`경고: 앞 줄\n${retryLine(retry)}\n뒤 줄`), retry)
  for (const text of ["Could not resolve host", `${LAUNCH_RETRY} {`, `${LAUNCH_RETRY} {"cause":"other","reason":"x"}`, `${LAUNCH_RETRY} {"cause":"limit","reason":"x"}`]) {
    assert.equal(readRetry(text), null, text)
  }
})

describe("띄우기가 내는 결과 줄", () => {
  useLaunchWorld()

  const LOST = "fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com\n"
  // 실패할 fetch 를 고른다. 나머지 git 은 메모리 저장소가 답한다
  const failFetch = (picks: (argv: string[]) => boolean, stderr = LOST) =>
    command("git", (argv, opts) => (argv.includes("fetch") && picks(argv) ? result(128, "", stderr) : gitCommand(argv.slice(1), opts)))
  const git = (...args: string[]) => {
    const done = gitCommand(args)
    assert.equal(done.code, 0, `${args.join(" ")}: ${done.stderr}`)
  }
  let proj: string
  let made: string

  beforeEach(() => {
    const origin = join(tmp, "origin.git")
    proj = join(tmp, "proj")
    made = join(tmp, "hookwt")
    git("init", "-q", "--bare", "-b", "main", origin)
    git("clone", "-q", origin, proj)
    git("-C", proj, "commit", "-q", "--allow-empty", "-m", "init")
    git("-C", proj, "push", "-q", "origin", "main")
    git("-C", proj, "push", "-q", "origin", "HEAD:refs/pull/5/head")
    makeWorktree(made, ["-C", proj, "worktree", "add", "-q", "-b", "review/pr-5", made, "origin/main"])
    mkdirSync(join(proj, ".orch"), { recursive: true })
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  })

  const args = (...extra: string[]) => ["--repo", proj, "--name", "a", "--base", "origin/main", ...extra, "--", ...CLAUDE]
  // 대기열에 넣은 뒤 루프가 다시 부른 것처럼 돈다
  async function replay(extra: string[] = []): Promise<Launch> {
    env.ORCH_CAPACITY_FORCE = "memory"
    const queued = await launch(args(...extra))
    assert.match(queued.stdout, /^LAUNCH-QUEUED /m, both(queued))
    env.ORCH_CAPACITY_FORCE = "open"
    env[REPLAY_ID] = withWorldGit(() => launchWaits(proj))[0].id
    const done = await launch(args(...extra))
    delete env[REPLAY_ID]
    return done
  }

  test("origin 을 받지 못하면 워크트리를 만들기 전에 멈추고 원인을 낸다", async () => {
    failFetch(() => true)
    const done = await replay()
    assert.equal(done.code, 1, both(done))
    assert.deepEqual(readRetry(done.stderr), { cause: "network", reason: LOST.trim() })
    assert.doesNotMatch(done.stdout, /LAUNCH-START-CALL/)
    assert.deepEqual(lines("make "), [])
  })

  test("구분하지 못한 fetch 실패는 줄을 내지 않고 지금처럼 진행한다", async () => {
    failFetch(() => true, "fatal: Authentication failed\n")
    const done = await replay()
    assert.equal(done.code, 0, both(done))
    assert.equal(readRetry(done.stderr), null)
  })

  test("리뷰 PR head 를 받지 못하면 만든 워크트리로 이어 띄우는 인자를 함께 낸다", async () => {
    writeFileSync(spec, "# PR #5 리뷰\n\n리뷰 PR: #5\n브랜치: `review/pr-5`\n허락: 리뷰 회신까지 허락했다.\n")
    failFetch((argv) => argv.some((arg) => arg.includes("refs/pull/5/head")))
    const done = await replay(["--dirty-ack", "테스트"])
    assert.equal(done.code, 1, both(done))
    const retry = readRetry(done.stderr)
    assert.equal(retry?.worktree, made)
    assert.deepEqual(retry?.args?.slice(0, 4), ["--spec", spec, "--worktree", made])
    assert.ok(retry?.args?.includes("--dirty-ack=테스트"))
    assert.deepEqual(retry?.args?.slice(-5), ["--", ...CLAUDE])
    assert.ok(!retry?.args?.includes("--name"))
  })

  test("초기화 시각을 아는 사용 한도로 거절하면 그 시각을 내고, 직접 부른 띄우기는 줄을 내지 않는다", async () => {
    writeFileSync(spec, "# 일\n\n브랜치: `feat/a`\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n")
    env.ORCH_CAPACITY_FORCE = "memory"
    await launch(args())
    env.ORCH_CAPACITY_FORCE = "open"
    state({ next_ids: [], dispatches: {}, accounts: { claude: claudeProfile(join(tmp, "profiles"), 100) } })
    const before = withWorldGit(() => launchWaits(proj))
    env[REPLAY_ID] = before[0].id
    // 15분마다 다시 부르는 실행이라 거절될 때 원격을 읽거나 무엇을 만들지 않아야 한다
    const remote: string[] = []
    command("git", (argv, opts) => {
      if (["fetch", "ls-remote", "push"].some((name) => argv.includes(name))) remote.push(argv.join(" "))
      return gitCommand(argv.slice(1), opts)
    })
    const done = await launch(args())
    delete env[REPLAY_ID]
    assert.equal(done.code, 1, both(done))
    assert.match(both(done), /USAGE-LIMIT /)
    assert.deepEqual([remote, lines("make "), withWorldGit(() => launchWaits(proj)), existsSync(join(proj, ".orch", "board.json"))], [[], [], before, false])
    const retry = readRetry(done.stderr)
    assert.equal(retry?.cause, "limit")
    assert.ok(retry!.resetAt! > Date.now())
    const direct = await launch(args())
    assert.ok(
      remote.some((call) => call.includes("ls-remote")),
      "직접 부르면 대기열에 넣기 전에 원격 브랜치를 본다",
    )
    assert.match(both(direct), /USAGE-LIMIT /)
    assert.equal(readRetry(direct.stderr), null)
  })

  test("추첨할 항목도 다시 불렀을 때 한도가 모두 찼으면 지시서 검사와 원격 읽기 전에 거절한다", async () => {
    const sol = { agent: "codex", model: "gpt-6.2-sol", effort: "medium" }
    const opus = { agent: "claude", model: "claude-opus-5-6", effort: "medium" }
    const candidates = [
      { ...sol, rank: 1, ratio: 0.95 },
      { ...opus, rank: null, ratio: 0.05 },
    ]
    mkdirSync(env.ORCH_MACHINE_DIR!, { recursive: true })
    writeFileSync(
      join(env.ORCH_MACHINE_DIR!, "routing-policy.json"),
      JSON.stringify({ recalculated_at: 1, catalog: [sol, opus], rows: [{ id: "design", default_candidate: sol, distribution: "ready", policy_version: "design", candidates }] }),
    )
    writeFileSync(spec, "# 일\n허락: push\nworker 선택: `codex` `gpt-6.2-sol` effort `medium`. 행: design. 이유: 테스트.\n브랜치: `feat/a`\n")
    env[FAKE_LINT_ENV] = fakeLintValue([], { log: true })
    const plain = ["--repo", proj, "--name", "a", "--base", "origin/main"]
    env.ORCH_CAPACITY_FORCE = "memory"
    const queued = await launch(plain, false)
    assert.match(queued.stdout, /^LAUNCH-QUEUED /m, both(queued))
    assert.equal(lines("lint ").length, 1)
    env.ORCH_CAPACITY_FORCE = "open"
    env.GROK_BIN = "fake-grok"
    command("fake-grok", () => result(0, JSON.stringify({ status: "ok", period: "weekly", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() })))
    env.ORCH_SYSTEM_CODEX_HOME = join(tmp, "codex-home")
    codexUsage(env.ORCH_SYSTEM_CODEX_HOME, 100)
    state({ next_ids: [], dispatches: {}, accounts: { codex: { activeAccountId: null, systemDefault: { providerAccountId: CREATOR } }, claude: claudeProfile(join(tmp, "profiles"), 100) } })
    env[REPLAY_ID] = withWorldGit(() => launchWaits(proj))[0].id
    failFetch(() => assert.fail("한도로 거절할 때 원격을 읽지 않는다"))
    const done = await launch(plain, false)
    delete env[REPLAY_ID]
    assert.equal(done.code, 1, both(done))
    assert.equal(readRetry(done.stderr)?.cause, "limit", both(done))
    assert.deepEqual([lines("lint ").length, lines("make ")], [1, []])
  })
})

describe("지시서의 이슈를 붙이지 못한 띄우기의 결과 줄", () => {
  useLaunchWorld()

  let f: IssueFixture

  beforeEach(() => {
    f = issueFixture()
    useGit(f.git)
    assert.equal(gitCommand(["-C", f.repo, "commit", "-q", "--allow-empty", "-m", "init"]).code, 0)
    for (const key of ["GH", "GITHUB_ISSUES_STATE", "ORCH_MULTI_MAC_POLICY", "ORCH_PRIVATE_WORDS", "ORCH_GH_CACHE"]) env[key] = f.env[key]
    writeFileSync(spec, "# 기능 A 설계\n\n보드 항목 id: feat-a\n이슈: 7\n허락: push 와 draft PR 생성은 사용자가 허락했다.\n")
    state({ next_ids: ["ctx_1"], dispatches: { ctx_1: shown("input_accepted") } })
  })
  afterEach(() => {
    mock.restoreAll()
    rmSync(f.root, { recursive: true, force: true })
  })

  const seven = (comments: object[] = []) => patchGh(f, { issues: { "jon890/fos-skills#7": { title: "있던 이슈", comments, assignees: [], state: "open" } } })
  // 대기열에 넣은 뒤 change 로 GitHub 쪽 상황을 바꾸고 루프가 다시 부른 것처럼 돈다
  async function replay(change: () => void): Promise<Launch> {
    seven()
    const args = ["--repo", f.repo, "--name", "issue", "--", ...CLAUDE]
    env.ORCH_CAPACITY_FORCE = "memory"
    const queued = await launch(args)
    assert.match(queued.stdout, /^LAUNCH-QUEUED /m, both(queued))
    env.ORCH_CAPACITY_FORCE = "open"
    env[REPLAY_ID] = withWorldGit(() => launchWaits(f.repo))[0].id
    change()
    const done = await launch(args)
    delete env[REPLAY_ID]
    assert.equal(done.code, 1, both(done))
    assert.match(done.stdout, /^CLAIM-REFUSED /m)
    return done
  }

  test("맡음을 확인하다 시간을 넘기면 다시 시도할 원인을 낸다", async () => {
    // 상태 파일의 fail 은 종료 코드 실패만 꾸민다. 댓글 조회만 시간 초과로 바꾼다
    const memory = FileIssuesGitHub.prototype as unknown as { failureOf: (method: string) => unknown }
    const done = await replay(() => void mock.method(memory, "failureOf", (method: string) => (method === "issues.comments" ? { kind: "timeout" } : undefined)))
    const retry = readRetry(done.stderr)
    assert.equal(retry?.cause, "network")
    assert.match(retry?.reason ?? "", /제한 시간 안에 답하지 않았다/)
  })

  test("다른 쪽이 맡은 이슈면 원인을 내지 않는다", async () => {
    const done = await replay(() => seven([{ id: 1, ...claimMarker("jon890", PEER) }]))
    assert.equal(readRetry(done.stderr), null)
  })
})
