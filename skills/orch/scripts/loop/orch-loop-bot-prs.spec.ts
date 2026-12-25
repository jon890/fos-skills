// orch-loop.ts 의 봇 PR 단계(loop/steps/bot-prs.ts 머리 주석의 「봇 PR」)를 가짜 orca, ps, git, 머지 큐로 본다. GitHub 와 Orca 에는 닿지 않는다.
// 루프 main 과 틱은 테스트 프로세스에서 돈다(tests/helpers/loop-inproc.ts). 자식 프로세스를 띄우지 않는다(test-speed 스펙 DECISION20).
// 가짜 머지 큐는 lib/proc.ts 의 withDetached 로 넣는다. 받은 인자를 적고 FAKE_QUEUE_SAY 를 끝 줄로 로그에 쓴 뒤 바로 끝난 것으로 본다.
// 저장소는 .git 폴더 하나다(tests/helpers/repo-git.ts). 루프가 묻는 기본 브랜치, 워크트리 목록, 추적 여부만 이 파일의 gitParts 가 더 답한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { withLocker } from "../lib/flock.ts"
import { withDetached } from "../lib/proc.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { memoryCalls, prsState, withMemorySpec, writeMemorySpec } from "../../tests/fixtures/github-spec.ts"
import type { MemorySpec } from "../../tests/fixtures/github-spec.ts"
import { BOT_SETTING } from "../../tests/fixtures/codex-review.ts"
import { POLICY, REPO_CONFIG } from "../../tests/fixtures/multi-mac.ts"
import { queuedNotices } from "../../tests/fixtures/queued-notices.ts"
import { chain, fakeOrca, inProcessTick, loopCall } from "../../tests/helpers/loop-inproc.ts"
import type { FakeOrca } from "../../tests/helpers/loop-inproc.ts"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { noticeHead } from "../../tests/helpers/notice-head.ts"

const RUN = "run_t"
const HEAD_A = "a".repeat(40)
const HEAD_B = "b".repeat(40)
const BOT = "app/release-bot"

type Json = Record<string, unknown>

let tmp: string
let repo: string
let env: Record<string, string | undefined>
let orca: FakeOrca
let queues: { pid: number; args: string[] }[]

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-loop-bot-prs-")))
  repo = join(tmp, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  writeFileSync(join(tmp, "noop.ts"), "")
  orca = fakeOrca()
  queues = []
  env = {
    HOME: join(tmp, "home"),
    ORCA: "orca",
    PS: "ps",
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    MERGE_WITH_FINISH: join(tmp, "fake-merge-with-finish.ts"),
    CLEANUP_SWEEP: join(tmp, "noop.ts"),
    BOARD_SYNC: join(tmp, "noop.ts"),
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    ORCH_PRIVATE_WORDS: join(tmp, "no-private-words.txt"),
    CODEX_BIN: join(tmp, "no-codex"),
    ORCH_PLUGIN_UPDATE_HOME: join(tmp, "claude"),
    ORCA_CLAUDE_PROFILES: join(tmp, "profiles"),
    ORCH_PLUGIN_UPDATE_STATE_DIR: join(tmp, "plugin-update-state"),
    ORCH_DIR: undefined,
    ORCH_LOOP_ALIVE_SEC: undefined,
    ORCA_TERMINAL_HANDLE: undefined,
    ORCA_PANE_KEY: undefined,
    FAKE_QUEUE_SAY: undefined,
  }
  config()
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function orchFile(...parts: string[]): string {
  return join(repo, ".orch", ...parts)
}

const BOT_RULES = [{ author: "release-bot", head: "release-please--*", after_min: 60 }]

function config(queue: Json = { bot_prs: BOT_RULES, auto_review: { review_checks: ["test"] } }): void {
  write(orchFile("config.json"), JSON.stringify({ finish: { run: RUN, specs_dir: "specs" }, queue }))
}

function minutesAgo(n: number): string {
  return new Date(Date.now() - n * 60_000).toISOString()
}

function pr(number: number, extra: Json = {}): Json {
  return {
    number,
    author: { login: BOT },
    url: `https://github.com/o/r/pull/${number}`,
    title: `chore: release ${number}`,
    headRefName: "release-please--main",
    headRefOid: HEAD_A,
    isDraft: false,
    baseRefName: "main",
    statusCheckRollup: [],
    createdAt: minutesAgo(120),
    ...extra,
  }
}

function github(rows: Json[], failures: MemorySpec["failures"] = {}, state: MemorySpec["state"] = {}): void {
  // pr view 는 빈 리뷰와 댓글, 파일을 낸다. 필수 체크 규칙은 비었다
  const views = rows.map((row) => ({ ...row, reviews: [], comments: [], files: [] }))
  writeMemorySpec(env.GITHUB_MEMORY!, { state: { user: "me", prs: prsState(views), requiredChecks: { main: [] }, ...state }, lists: [{ query: {}, rows }], failures })
}

// 루프가 묻는 그 밖의 명령. ps 는 ps-lines.txt 의 줄을 낸다(가짜 머지 큐는 띄우자마자 끝나 목록에 없다).
// 정리와 보드 동기화 자리의 빈 스크립트와 설정 참고 파일 생성기는 0 으로 끝난다
function others(refuse: Runner): Runner {
  return (argv: string[], opts: RunOptions = {}) => {
    const name = basename(argv[0])
    if (name === "ps") return ok(existsSync(join(tmp, "ps-lines.txt")) ? readFileSync(join(tmp, "ps-lines.txt"), "utf8") : "")
    if (argv[0] === process.execPath && argv.some((arg) => arg === env.CLEANUP_SWEEP || arg.endsWith("config-reference.ts"))) return ok()
    if (name !== "git") return refuse(argv, opts)
    const args = argv.includes("-C") ? argv.slice(argv.indexOf("-C") + 2) : argv.slice(1)
    if (args[0] === "symbolic-ref") return ok("origin/main\n")
    if (args[0] === "worktree" && args[1] === "list") return ok(`worktree ${repo}\nHEAD ${"c".repeat(40)}\nbranch refs/heads/main\n\n`)
    if (args.join(" ") === "remote get-url origin") return ok("https://github.com/o/r.git\n")
    if (args[0] === "ls-files") return { code: 1, stdout: "", stderr: "", timedOut: false }
    return repoGit(refuse)(argv, opts)
  }
}

// 가짜 머지 큐. 받은 인자(스크립트 뒤)와 차례 pid 를 남기고 로그에 끝 줄을 쓴다
async function fakeQueue(argv: string[], _cwd: string, fd: number) {
  const pid = 900_000 + queues.length
  queues.push({ pid, args: argv.slice(argv.indexOf(env.MERGE_WITH_FINISH!) + 1) })
  writeSync(fd, `${process.env.FAKE_QUEUE_SAY || "QUEUE-DONE"}\n정리: 끝\n`)
  return { ok: true as const, pid }
}

async function once(extra: Record<string, string> = {}): Promise<string> {
  const given = { ...env, ...extra }
  const r = await withMemorySpec(given, () =>
    withDetached(fakeQueue, () => loopCall(["--repo", repo, "--foreground", "--once"], { env: given, cwd: tmp, runner: chain(orca.runner, others), tick: inProcessTick })),
  )
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.deepEqual(r.spawned, [], "모르는 명령을 띄우려 했다")
  return r.stdout + r.stderr
}

function events(kind: string): Json[] {
  const rows = orca.calls.flatMap((args) =>
    args[1] === "send" && args.includes("--payload") ? [{ ...(JSON.parse(args[args.indexOf("--payload") + 1]) as Json), text: noticeHead(args[args.indexOf("--body") + 1]) }] : [],
  )
  return [...rows, ...queuedNotices(orchFile())].filter((row) => row.kind === kind)
}

function queueCalls(): { pid: number; args: string[] }[] {
  return queues
}

// n 번째 큐의 인자. 가짜 큐는 띄우자마자 끝난다
function finished(n = 1): string[] {
  assert.ok(queues.length >= n, `가짜 큐 호출이 ${n} 번이 되지 않았다`)
  return queues[n - 1].args
}

describe("봇 PR 을 머지 큐에 넣기", () => {
  test("after_min 을 넘긴 봇 PR 만 머지 큐에 넣고 코디네이터에게 한 번 알린다. 덜 오래된 PR, draft, 다른 작성자, 다른 브랜치는 넣지 않는다", async () => {
    github([pr(7), pr(8, { createdAt: minutesAgo(10) }), pr(9, { isDraft: true }), pr(10, { author: { login: "someone" } }), pr(11, { headRefName: "feat-x" })])
    const output = await once()
    const args = finished()
    assert.deepEqual(args, ["--repo", repo, "--run", RUN, "--continue-on-hold", "--read-head", `7:${HEAD_A}`, "7~"], output)
    const queued = events("BOT-PR-QUEUED")
    assert.equal(queued.length, 1)
    assert.match(String(queued[0].text), /^#7\(app\/release-bot, 열린 지 1[12]\d분\) 를 머지 큐에 넣었다\. log=.*bot-prs\/\d{8}T\d{6}Z\.log$/)

    // 큐가 머지하고 끝났으면 같은 HEAD 를 다시 넣지 않고 보류 알림도 없다
    await once()
    assert.equal(queueCalls().length, 1)
    assert.equal(events("BOT-PR-QUEUED").length, 1)
    assert.deepEqual(events("BOT-PR-HELD"), [])
  })

  test("머지 전 검사가 막으면 이유와 함께 한 번만 알리고 같은 HEAD 는 다시 넣지 않는다. 봇이 새 HEAD 를 push 하면 다시 넣는다", async () => {
    github([pr(7)])
    await once({ FAKE_QUEUE_SAY: "STOP 7 리뷰 봇 영수증이 없다\nQUEUE-HELD 7" })
    finished()

    await once()
    const held = events("BOT-PR-HELD")
    assert.equal(held.length, 1)
    assert.equal(held[0].pr, 7)
    assert.match(String(held[0].text), /^STOP 7 리뷰 봇 영수증이 없다 log=/)

    await once()
    assert.equal(queueCalls().length, 1, "같은 HEAD 를 다시 넣었다")
    assert.equal(events("BOT-PR-HELD").length, 1, "같은 보류를 다시 알렸다")

    github([pr(7, { headRefOid: HEAD_B })])
    await once()
    assert.deepEqual(finished(2), ["--repo", repo, "--run", RUN, "--continue-on-hold", "--read-head", `7:${HEAD_B}`, "7~"])
  })

  test("이 저장소의 다른 머지 큐가 돌면 이번 틱에는 넣지 않고 기다린다", async () => {
    writeFileSync(join(tmp, "ps-lines.txt"), `99999 node merge_queue.ts --repo ${repo} 9\n`)
    github([pr(7)])
    assert.match(await once(), /BOT-PR-WAIT #7 도는 머지 큐가 끝나기를 기다린다/)
    assert.deepEqual(queueCalls(), [])
    assert.deepEqual(events("BOT-PR-QUEUED"), [])
  })

  test("queue.auto_review 가 없으면 리뷰 없이 머지되지 않게 봇 PR 을 넣지 않고 설정 오류를 알린다", async () => {
    config({ bot_prs: BOT_RULES })
    github([pr(7)])
    assert.match(await once(), /BOT-PR-WAIT #7 queue\.auto_review 가 없어 넣지 않는다/)
    assert.deepEqual(queueCalls(), [])
    const errors = events("WATCH-ERROR").map((row) => String(row.text))
    assert.ok(
      errors.some((text) => text.includes("queue.bot_prs 를 쓰려면 queue.auto_review 가 있어야 한다")),
      JSON.stringify(errors),
    )
  })

  test("담당 범위를 읽지 못한 봇 PR 이 있어도 다른 봇 PR 은 넣고, 읽지 못한 PR 의 넣은 기록은 남겨 다시 넣지 않는다", async () => {
    const boundary = orchFile("peer-boundary.json")
    const policy = join(tmp, "machine-policy.json")
    write(policy, JSON.stringify({ ...POLICY, self: { id: "local", name: "local-mac" } }))
    const local = { ORCH_MULTI_MAC_POLICY: policy, BOARD_FOLLOW: join(tmp, "noop.ts") }
    // 정책에 self 가 있으면 인계 단계가 파일 잠금을 잡는다. 테스트는 프로세스를 띄우지 않으므로 잠금 없이 부른다
    const tick = () =>
      withLocker(
        async (_file, action) => action(),
        () => once(local),
      )
    github([pr(7)])
    await tick()
    assert.equal(queueCalls().length, 1)

    // 7 의 브랜치에 연결된 이슈가 지워졌고 8 은 이 인스턴스가 띄웠다
    const other = pr(8, { headRefName: "release-please--other" })
    write(boundary, JSON.stringify(REPO_CONFIG))
    write(orchFile("state", "launched-workers", "d8.json"), JSON.stringify({ dispatch: "d8", worktree: join(tmp, "wt-8"), branch: "release-please--other" }))
    write(orchFile("board.json"), JSON.stringify({ items: [{ id: "x", status: "doing", branch: "release-please--main", issue: "https://github.com/o/r/issues/15" }] }))
    github([pr(7), other], { "issues.comments": Array(9).fill({ kind: "exit", code: 1, stderr: "HTTP 410: This issue was deleted" }) })
    const output = await tick()
    assert.equal(queueCalls().length, 2, output)
    assert.equal(finished(2).at(-1), "8~")
    assert.ok(
      events("WATCH-ERROR").some((row) => String(row.text).startsWith("bot-prs: #7 의 담당 범위를 읽지 못했다")),
      output,
    )

    rmSync(boundary)
    github([pr(7), other])
    await tick()
    assert.equal(queueCalls().length, 2, "이미 넣은 HEAD 를 다시 넣었다")
  })

  // 머지 큐가 읽지 않은 커밋(HEAD_B)으로 보류한 PR 이다. authors 와 committers 는 HEAD_A, HEAD_B 커밋에 GitHub 가 연결한 계정이다
  const BOT_USER = { login: "release-bot[bot]", type: "Bot" }
  function heldPr(...args: Parameters<typeof botPr>): void {
    write(orchFile("state", "unread-holds.json"), JSON.stringify({ 7: { checked: HEAD_A, head: HEAD_B, at: "2026-12-24T00:00:00Z" } }))
    botPr(...args)
  }
  function botPr(authors: [unknown, unknown], extra: Json = {}, failures: MemorySpec["failures"] = {}, committers: unknown[] = authors): void {
    const commits = [HEAD_A, HEAD_B].map((sha, i) => ({
      sha,
      author: authors[i],
      committer: committers[i],
      commit: { author: { name: "release-bot[bot]", email: "bot@example.com" } },
      parents: [{ sha: "0".repeat(40) }],
    }))
    const reviews = { "7": { pr: { state: "OPEN", isDraft: false, headRefOid: HEAD_B, commits: { nodes: [HEAD_A, HEAD_B].map((oid) => ({ commit: { oid } })) } }, comments: [] } }
    github([pr(7, { headRefOid: HEAD_B, ...extra })], failures, { rest: { "repos/o/r/pulls/7/commits?per_page=100": [commits] }, reviews })
  }

  const commitReads = () => memoryCalls(env.GITHUB_MEMORY_CALLS!).filter((call) => call.method === "repos.rest" && String(call.args[1]).includes("/pulls/7/commits")).length

  test("큐가 읽지 않은 커밋으로 보류한 봇 PR 은 새 커밋이 모두 그 봇의 것이면 다시 넣는다", async () => {
    heldPr([BOT_USER, BOT_USER])
    const output = await once()
    assert.deepEqual(finished().slice(-3), ["--read-head", `7:${HEAD_B}`, "7~"], output)
  })

  for (const [who, author, reason] of [
    ["다른 작성자의 커밋이 섞였으면", { login: "worker", type: "User" }, /다른 작성자\(worker\)의 커밋 bbbbbbbb 이 섞였다/],
    ["이름이 같은 사람 계정이면", { login: "release-bot", type: "User" }, /다른 작성자\(release-bot\)의 커밋/],
    ["git 이름과 메일만 봇이고 GitHub 계정이 없으면", null, /커밋 작성자를 확인하지 못했다: 커밋 bbbbbbbb 의 author 에 연결된 GitHub 계정이 없다/],
  ] as const) {
    test(`큐가 보류한 봇 PR 에 ${who} 넣지 않고 한 번 알린다`, async () => {
      heldPr([BOT_USER, author])
      await once()
      assert.match(await once(), /BOT-PR-WAIT #7 큐가 읽지 않은 커밋으로 보류했다/)
      assert.deepEqual(queueCalls(), [])
      const held = events("BOT-PR-HELD")
      assert.equal(held.length, 1)
      assert.match(String(held[0].text), reason)
    })
  }

  // 봇의 커밋을 고쳐 쓰면 author 는 봇으로 남고 committer 만 바뀐다. amend 는 끝 커밋만, rebase 는 모든 커밋을 다시 만든다
  const WORKER = { login: "worker", type: "User" }
  for (const [who, committers, reason] of [
    ["worker 가 끝 커밋을 amend 했으면", [BOT_USER, WORKER], /봇의 커밋을 다른 계정\(worker\)이 고쳐 쓴 커밋 bbbbbbbb 이 섞였다/],
    ["worker 가 모든 커밋을 rebase 했으면", [WORKER, WORKER], /봇의 커밋을 다른 계정\(worker\)이 고쳐 쓴 커밋 aaaaaaaa 이 섞였다/],
    ["committer 에 연결된 계정이 없으면", [BOT_USER, null], /커밋 bbbbbbbb 의 committer 에 연결된 GitHub 계정이 없다/],
  ] as const) {
    test(`큐가 보류한 봇 PR 을 ${who} 넣지 않고 알린다. 같은 HEAD 의 커밋 목록은 한 번만 읽는다`, async () => {
      heldPr([BOT_USER, BOT_USER], {}, {}, [...committers])
      await once()
      const output = await once()
      assert.match(output, reason)
      assert.deepEqual(queueCalls(), [])
      const held = events("BOT-PR-HELD")
      assert.equal(held.length, 1)
      assert.match(String(held[0].text), reason)
      assert.equal(commitReads(), 1, output)
    })
  }

  test("GitHub 웹에서 만든 봇 커밋(committer 가 web-flow)은 그 봇의 것으로 본다", async () => {
    heldPr([BOT_USER, BOT_USER], {}, {}, [BOT_USER, { login: "web-flow", type: "User" }])
    const output = await once()
    assert.equal(finished().at(-1), "7~", output)
  })

  test("큐가 보류한 봇 PR 의 커밋 작성자 조회가 실패하면 넣지 않고 오류로만 알린다", async () => {
    heldPr([BOT_USER, BOT_USER], {}, { "repos.rest": Array(9).fill({ kind: "exit", code: 1, stderr: "HTTP 502" }) })
    const output = await once()
    assert.deepEqual(queueCalls(), [], output)
    assert.deepEqual(events("BOT-PR-HELD"), [])
    assert.match(output, /BOT-PR-WAIT #7 큐가 읽지 않은 커밋으로 보류했다\. 커밋 작성자를 확인하지 못했다: .*HTTP 502/)
    assert.ok(
      events("WATCH-ERROR").some((row) => String(row.text).includes("#7 의 커밋 작성자를 확인하지 못했다")),
      output,
    )
    // 조회 실패는 적어 두지 않는다. 다음 틱에 다시 읽어 봇의 커밋뿐이면 넣는다
    heldPr([BOT_USER, BOT_USER])
    const again = await once()
    assert.equal(finished().at(-1), "7~", again)
  })

  test("큐가 보류한 봇 PR 은 건너뛴 리뷰로는 넣지 않고, 그 HEAD 의 리뷰 체크가 성공하면 넣는다", async () => {
    config({ bot_prs: BOT_RULES, auto_review: { review_checks: ["test"], skip_authors: ["release-bot"] } })
    const review = (conclusion: string) => ({ author: { login: BOT, is_bot: true }, statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion }] })
    const worker = { login: "worker", type: "User" }
    heldPr([BOT_USER, worker], review("SKIPPED"))
    await once()
    assert.deepEqual(queueCalls(), [])
    heldPr([BOT_USER, worker], review("SUCCESS"))
    const output = await once()
    assert.equal(finished().at(-1), "7~", output)
  })

  // 큐가 보류한 적 없는 봇 PR. 큐가 돌지 않는 사이 worker 가 커밋을 올렸다
  const REVIEW = { review_checks: ["test"], skip_authors: ["release-bot"] }
  const reviewed = (conclusion: string) => ({ author: { login: BOT, is_bot: true }, statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion }] })

  test("건너뛴 리뷰로 통과할 봇 PR 은 커밋이 모두 그 봇의 것이면 넣는다", async () => {
    config({ bot_prs: BOT_RULES, auto_review: REVIEW })
    botPr([BOT_USER, BOT_USER], reviewed("SKIPPED"))
    const output = await once()
    assert.equal(finished().at(-1), "7~", output)
    assert.deepEqual(events("BOT-PR-HELD"), [])
  })

  test("건너뛴 리뷰로 통과할 봇 PR 에 worker 커밋이 섞였으면 넣지 않고 한 번 알리며, 그 HEAD 의 리뷰 체크가 성공하면 넣는다", async () => {
    config({ bot_prs: BOT_RULES, auto_review: REVIEW })
    botPr([BOT_USER, WORKER], reviewed("SKIPPED"))
    await once()
    assert.match(await once(), /BOT-PR-WAIT #7 봇이 아닌 커밋이 있어 리뷰가 필요하다\(다른 작성자\(worker\)의 커밋 bbbbbbbb 이 섞였다\)/)
    assert.deepEqual(queueCalls(), [])
    assert.equal(events("BOT-PR-HELD").length, 1)
    assert.match(String(events("BOT-PR-HELD")[0].text), /^봇이 아닌 커밋이 있어 리뷰가 필요하다/)
    botPr([BOT_USER, WORKER], reviewed("SUCCESS"))
    const output = await once()
    assert.equal(finished().at(-1), "7~", output)
  })

  test("건너뛴 리뷰로 통과할 봇 PR 의 커밋을 읽지 못하면 넣지 않고 오류로만 알리며 다음 틱에 다시 읽는다", async () => {
    config({ bot_prs: BOT_RULES, auto_review: REVIEW })
    botPr([BOT_USER, BOT_USER], reviewed("SKIPPED"), { "repos.rest": Array(9).fill({ kind: "exit", code: 1, stderr: "HTTP 502" }) })
    const output = await once()
    assert.deepEqual(queueCalls(), [], output)
    assert.ok(
      events("WATCH-ERROR").some((row) => String(row.text).includes("#7 의 커밋 작성자를 확인하지 못했다")),
      output,
    )
    botPr([BOT_USER, BOT_USER], reviewed("SKIPPED"))
    const again = await once()
    assert.equal(finished().at(-1), "7~", again)
  })

  for (const held of [false, true]) {
    test(`${held ? "큐가 보류한" : "건너뛴 리뷰로 통과할"} 봇 PR 의 커밋을 첫 틱에 읽지 못해도, 다음 틱에 섞인 것을 확인하면 한 번 알린다`, async () => {
      config({ bot_prs: BOT_RULES, auto_review: REVIEW })
      const put = held ? heldPr : botPr
      put([BOT_USER, WORKER], reviewed("SKIPPED"), { "repos.rest": Array(9).fill({ kind: "exit", code: 1, stderr: "HTTP 502" }) })
      await once()
      assert.deepEqual(events("BOT-PR-HELD"), [])
      put([BOT_USER, WORKER], reviewed("SKIPPED"))
      await once()
      await once()
      assert.equal(events("BOT-PR-HELD").length, 1)
      assert.match(String(events("BOT-PR-HELD")[0].text), /다른 작성자\(worker\)의 커밋 bbbbbbbb 이 섞였다/)
      assert.deepEqual(queueCalls(), [])
    })
  }

  test("worker 커밋이 섞여 보류한 봇 PR 은 같은 HEAD 에서 커밋 목록과 작성자를 다시 읽지 않고 리뷰 체크만 다시 읽는다", async () => {
    config({ bot_prs: BOT_RULES, auto_review: REVIEW })
    botPr([BOT_USER, WORKER], reviewed("SKIPPED"))
    const views = () =>
      memoryCalls(env.GITHUB_MEMORY_CALLS!)
        .filter((call) => call.method === "pulls.view")
        .map((call) => String(call.args[1]))
    await once()
    const first = views().length
    const output = await once()
    assert.equal(commitReads(), 1, output)
    assert.deepEqual(views().slice(first), ["statusCheckRollup,headRefOid"], output)
    assert.match(output, /BOT-PR-WAIT #7 봇이 아닌 커밋이 있어 리뷰가 필요하다/)
    assert.deepEqual(queueCalls(), [])
  })

  test("worker 커밋이 섞여도 리뷰를 요청할 믿는 봇이 있으면 넣는다. 큐가 리뷰를 요청하고 기다린다", async () => {
    config({ bot_prs: BOT_RULES, auto_review: { ...REVIEW, trusted_bots: [{ ...BOT_SETTING, request_comment: "@codex review" }] } })
    botPr([BOT_USER, WORKER], reviewed("SKIPPED"))
    const output = await once()
    assert.equal(finished().at(-1), "7~", output)
  })

  test("skip_authors 가 없으면 봇 PR 을 넣기 전에 커밋도 리뷰 체크도 읽지 않는다", async () => {
    config({ bot_prs: BOT_RULES, auto_review: { review_checks: ["test"] } })
    botPr([BOT_USER, WORKER], reviewed("SKIPPED"))
    const output = await once()
    assert.equal(finished().at(-1), "7~", output)
    assert.equal(commitReads(), 0)
    assert.equal(memoryCalls(env.GITHUB_MEMORY_CALLS!).filter((call) => call.method === "pulls.view").length, 0)
  })

  test("queue.bot_prs 가 없으면 오래 열린 봇 PR 도 넣지 않는다", async () => {
    config({})
    github([pr(7)])
    await once()
    assert.deepEqual(queueCalls(), [])
    assert.equal(existsSync(orchFile("state", "bot-prs.json")), false)
  })
})
