// 시작 전 거절의 원인을 가리는 규칙과, 띄우기가 대기열이 다시 부른 실행에서만 결과 줄을 내는지 본다. 가짜 orca 와 메모리 git 을 쓴다.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import { claudeProfile } from "../../../tests/fixtures/usage-limits.ts"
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
  useLaunchWorld,
  withWorldGit,
  type Launch,
} from "../../../tests/helpers/launch-worker-world.ts"
import { launchWaits, REPLAY_ID } from "./launch-queue.ts"
import { gitTransient, LAUNCH_RETRY, nextRetry, readRetry, RETRY_DELAYS_MS, retryLine, transientOf } from "./launch-retry.ts"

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

describe("다음 시각", () => {
  const lost = { cause: "network", reason: "끊김" } as const

  test("간격을 늘려 다섯 번까지 잡고 그 뒤에는 null 이다", () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4].map((count) => nextRetry({ count, at: 0, reason: "" }, lost, NOW)),
      RETRY_DELAYS_MS.map((delay, count) => ({ count: count + 1, at: NOW + delay, reason: "끊김" })),
    )
    assert.equal(nextRetry({ count: 5, at: 0, reason: "" }, lost, NOW), null)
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
    env.ORCH_CAPACITY_FORCE = "memory"
    await launch(args())
    env.ORCH_CAPACITY_FORCE = "open"
    state({ next_ids: [], dispatches: {}, accounts: { claude: claudeProfile(join(tmp, "profiles"), 100) } })
    env[REPLAY_ID] = withWorldGit(() => launchWaits(proj))[0].id
    const done = await launch(args())
    delete env[REPLAY_ID]
    assert.equal(done.code, 1, both(done))
    assert.match(both(done), /USAGE-LIMIT /)
    const retry = readRetry(done.stderr)
    assert.equal(retry?.cause, "limit")
    assert.ok(retry!.resetAt! > Date.now())
    const direct = await launch(args())
    assert.match(both(direct), /USAGE-LIMIT /)
    assert.equal(readRetry(direct.stderr), null)
  })
})
