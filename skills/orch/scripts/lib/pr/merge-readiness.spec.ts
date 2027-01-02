// lib/pr/merge-readiness.ts 의 값 읽기만 본다. 조건의 뜻은 core/merge-readiness.spec.ts 가 본다
import assert from "node:assert/strict"
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fakeRun } from "../../../../../modules/testkit/fake-run.ts"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import {
  checkReadiness,
  declinedAnswer,
  defaultThreadsCmd,
  forgetRunMemo,
  quotaStillActive,
  readinessPolicy,
  readReadinessBoard,
  readReviewQuotaDetail,
  readVacatedPaths,
  retryRefLock,
  ruleRequiredChecks,
} from "./merge-readiness.ts"
import type { PrTarget, ReadOptions } from "./merge-readiness.ts"
import { reviewCapConfirmMarker } from "../review/review-bot.ts"
import { withGitHub } from "../github/port.ts"
import { ghPort, withGhCall } from "../github/gh-port.ts"
import { emptyMemoryState, MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import type { PrFacts } from "../github/port.ts"
import { withRun } from "../proc.ts"
import type { Runner, RunResult } from "../proc.ts"
import { assign, choice, pass, putRecord, recordFile, request } from "../../../tests/fixtures/verification-events.ts"
import { BOT_SETTING, receipt } from "../../../tests/fixtures/codex-review.ts"
import { diffNameStatusArgs, GITHUB_PR_FILES_MAX, parseDiffNameStatus } from "./pr-files.ts"
import { fakeWaits } from "../../../tests/helpers/fake-waits.ts"

const HEAD = "a".repeat(40)
process.env.ORCH_GH_CACHE = "0"

test("날짜 없는 해제 시각이 기록 당일에 남아 있으면 리뷰 한도를 이어받는다", () => {
  assert.equal(quotaStillActive("5pm (Asia/Seoul)", "2026-12-13T07:00:00Z", Date.parse("2026-12-13T07:59:59Z")), true)
})

test("연말 자정이 지나면 날짜 없는 해제 시각을 새해 첫날로 잡는다", () => {
  assert.equal(quotaStillActive("12:15am (Asia/Seoul)", "2026-12-31T14:55:00Z", Date.parse("2026-12-31T15:14:59Z")), true)
})

test("날짜 없는 해제 시각에 도달했거나 지나면 리뷰 한도를 이어받지 않는다", () => {
  const recorded = "2026-12-13T07:00:00Z"
  assert.equal(quotaStillActive("5pm (Asia/Seoul)", recorded, Date.parse("2026-12-13T08:00:00Z")), false)
  assert.equal(quotaStillActive("5pm (Asia/Seoul)", recorded, Date.parse("2026-12-13T08:01:00Z")), false)
})

test("월과 일이 있는 해제 시각은 해당 날짜까지 리뷰 한도를 이어받는다", () => {
  const recorded = "2026-12-13T08:23:56Z"
  assert.equal(quotaStillActive("Dec 17, 5pm (Asia/Seoul)", recorded, Date.parse("2026-12-17T07:59:59Z")), true)
  assert.equal(quotaStillActive("Dec 17, 5pm (Asia/Seoul)", recorded, Date.parse("2026-12-17T08:00:00Z")), false)
})

function target(repo: string, over: Partial<PrTarget> = {}): PrTarget {
  return { repo, number: 7, head: HEAD, base: "main", branch: "feat/x", host: "github.com", slug: "o/r", draft: false, ...over }
}

function setup(t: Parameters<typeof tempDir>[1]) {
  const repo = tempDir("readiness-", t)
  process.env.ORCH_PRIVATE_WORDS = join(repo, "no-words.txt")
  // git 밖 폴더의 보드는 홈 보드로 간다(modules/work-board/path.ts 의 boardRoot). 실행기 밖에서 돌려도 실제 홈 보드를 읽지 않게 홈을 임시 폴더로 둔다
  process.env.HOME = join(repo, "home")
  return repo
}

// PR 7 의 사실을 가진 GitHub 메모리 모델. files 는 REST 의 PR 파일 줄(filename, status)이다
function github(pr: PrFacts = {}, files?: unknown[]): MemoryGitHub {
  const state = emptyMemoryState()
  state.prs["7"] = { headRefOid: HEAD, body: "", ...pr }
  state.threads["7"] = "0"
  if (files) state.files["7"] = files
  return new MemoryGitHub(state)
}

// GitHub 은 메모리 모델로, git 은 함수 가짜로 돌린다. gh 실행 파일은 띄우지 않는다
function readiness<T>(memory: MemoryGitHub, git: ReturnType<typeof fakeRun>, action: () => T): T {
  return withGitHub(memory, () => withRun(git.run, action))
}

// 메모리 모델이 받은 호출. PR 조회는 읽은 필드를 붙인다
const portCalls = (memory: MemoryGitHub) => memory.calls.map((c) => (c.method === "pulls.view" ? `pulls.view ${String(c.args[1])}` : c.method))

// git 만 받는 함수 가짜. gh 실행 파일을 띄우려 하면 테스트가 실패한다
function gitOnly(rules: Parameters<typeof fakeRun>[0][string] = [{ code: 1 }]): ReturnType<typeof fakeRun> {
  const fake = fakeRun({ git: rules })
  return {
    ...fake,
    run: (argv, opts) => {
      if (argv[0].endsWith("gh")) throw new Error(`gh 실행 파일을 띄우려 했다: ${argv.join(" ")}`)
      return fake.run(argv, opts)
    },
  }
}

test("Draft 여부만 확인할 때는 본문이나 보류 지시서를 조회하지 않는다", async (t) => {
  const repo = setup(t)
  const memory = github({ body: "머지 보류: 배포 대기" })
  const got = await readiness(memory, gitOnly(), () => checkReadiness({ ...target(repo), draft: true }, { scope: "full", only: ["draft"] }))
  assert.deepEqual(
    got.reasons.map((r) => [r.kind, r.stage]),
    [["draft", "merge"]],
  )
  assert.deepEqual(portCalls(memory), [])
  assert.deepEqual(got.snapshot.facts, {})
})

test("HEAD 가 다른 값을 읽으면 뒤 값은 읽지 않는다", async (t) => {
  const repo = setup(t)
  const other = "b".repeat(40)
  // 두 번째 PR 조회(본문) 직전에 HEAD 가 바뀐다
  const memory = github({ statusCheckRollup: [], mergeable: "MERGEABLE" }).onCall("pulls.view", 2, (state) => {
    state.prs["7"].headRefOid = other
  })
  const got = await readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "full", skip: ["hold"] }, { threadsCmd: "echo 0", retries: 1, allowNoChecks: true }))
  assert.deepEqual(
    got.reasons.map((r) => r.kind),
    ["head"],
  )
  assert.equal(got.reasons[0].text, `검사 중 HEAD 가 바뀌었다 checked=${HEAD.slice(0, 8)} now=${other.slice(0, 8)}`)
  // 체크, 스레드, mergeable, 본문 순서로 읽고 본문 뒤에서 멈춘다
  assert.deepEqual(portCalls(memory), ["checks.rollup", "pulls.unresolvedThreads", "pulls.view mergeable", "pulls.view body,headRefOid"])
})

test("fresh 로 물으면 체크를 캐시 없이 읽는다", async (t) => {
  const repo = setup(t)
  const memory = github({ statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }] })
  const ask = async (fresh: boolean) => readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "full", only: ["ci"], fresh }, { required: ["Tests"], retries: 1 }))
  await ask(false)
  await ask(true)
  // 캐시를 건너뛰는지는 포트에 넘긴 refresh 로 본다. 같은 HEAD 의 캐시 재사용 자체는 gh-port.spec.ts 의 checkSnapshot 사례가 본다
  const refresh = memory.calls.filter((c) => c.method === "checks.rollup").map((c) => (c.args[2] as { refresh?: boolean }).refresh)
  assert.deepEqual(refresh, [false, true])
})

test("known 으로 준 읽기 함수는 그 값이 필요할 때 한 번만 불리고 gh 를 부르지 않는다", async (t) => {
  const repo = setup(t)
  const memory = github()
  let called = 0
  const got = await readiness(memory, gitOnly(), () =>
    checkReadiness(
      target(repo),
      { scope: "light", only: ["threads"] },
      {
        known: { threads: () => (called++, { ok: true, value: "2" }) },
      },
    ),
  )
  assert.equal(called, 1)
  assert.deepEqual(
    got.reasons.map((r) => r.text),
    ["미해결 리뷰 스레드 2 개"],
  )
  assert.deepEqual(portCalls(memory), [])
})

test("스레드 기본 명령은 진입 폴더에서 review_threads.ts 로 정규화하지 않고 잇는다(옛 명령과 같은 글자)", () => {
  assert.equal(defaultThreadsCmd("/x/scripts/loop"), `node '/x/scripts/loop/../../../pr-review/scripts/review_threads.ts' list --count "$OWNER" "$REPO" "$PR"`)
})

function migrationRepo(t: Parameters<typeof tempDir>[1]): string {
  const repo = setup(t)
  // 앞 테스트가 ORCH_DIR 을 남기면 이 임시 저장소의 설정을 읽지 않는다
  const previous = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = previous
  })
  mkdirSync(join(repo, ".orch"))
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api" } } }))
  return repo
}

function noteFiles(count: number): { path: string; changeType: string }[] {
  return Array.from({ length: count }, (_, i) => ({ path: `notes/${i}.md`, changeType: "ADDED" }))
}

test("PR 파일이 100개로 잘리면 101번째 마이그레이션을 다시 읽어 판정에 넣는다", async (t) => {
  const repo = migrationRepo(t)
  const capped = noteFiles(100)
  const rest = [...capped.map((file) => ({ filename: file.path, status: "added" })), { filename: "db/api/V9__hidden.sql", status: "added" }]
  const memory = github({ files: capped }, rest)
  const fake = gitOnly([
    { args: ["fetch"], code: 0 },
    { args: ["ls-tree"], stdout: "db/api/V2__a.sql\0" },
  ])
  const got = await readiness(memory, fake, () => checkReadiness(target(repo), { scope: "light", only: ["migration"] }))
  const files = got.snapshot.facts.files
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes("db/api/V9__hidden.sql"), true)
  assert.equal(got.snapshot.facts.baseMigrations?.ok, true)
  assert.deepEqual(got.reasons, [])
  assert.equal(portCalls(memory).includes("pulls.files"), true)
})

test("PR 파일이 99개면 마이그레이션 파일 목록을 다시 읽지 않는다", async (t) => {
  const repo = migrationRepo(t)
  const capped = noteFiles(99)
  const memory = github({ files: capped })
  const got = await readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "light", only: ["migration"] }))
  const files = got.snapshot.facts.files
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.length, 99)
  assert.equal(got.snapshot.facts.baseMigrations, undefined)
  assert.deepEqual(got.reasons, [])
  assert.equal(portCalls(memory).includes("pulls.files"), false)
})

// 실제 git(2.43)이 임시 저장소에서 낸 답을 옮긴 것이다. 메모리 git 은 태그를 받는 fetch 와 -z 를 붙인 이름 목록을 모른다
const answer = (code = 0, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr, timedOut: false })
const LOCK_LOST = `error: cannot lock ref 'refs/remotes/origin/main': is at ${"1".repeat(40)} but expected ${"2".repeat(40)}\n`

async function migrationReasons(repo: string, git: Runner): Promise<string[]> {
  const file = "db/api/V7__order.sql"
  const memory = github({ files: [{ path: file, changeType: "ADDED" }] }, [{ filename: file, previous_filename: null, status: "added" }])
  const got = await withGitHub(memory, () => withRun(git, () => checkReadiness(target(repo), { scope: "light", only: ["migration"] })))
  return got.reasons.map((reason) => reason.text)
}

// 기준 브랜치에 V7__주문.sql 이 있는 저장소. sub 이면 하위 폴더에서 부른 것이다
const koreanTree =
  (sub: boolean): Runner =>
  (argv) => {
    if (!argv.includes("ls-tree")) return answer()
    if (sub && !argv.includes("--full-tree")) return answer()
    return answer(0, argv.includes("-z") ? "db/api/V7__주문.sql\0" : '"db/api/V7__\\354\\243\\274\\353\\254\\270.sql"\n')
  }

test("기준 브랜치의 한글 이름 마이그레이션과 같은 번호의 PR 은 막는다. --repo 가 하위 폴더여도 같다", async (t) => {
  const repo = migrationRepo(t)
  for (const sub of [false, true]) assert.match((await migrationReasons(repo, koreanTree(sub))).join(), /api V7: base 최고 V7 이하/, `하위 폴더 ${sub}`)
})

test("migrations.out_of_order 가 true 면 base 최고보다 낮은 번호는 통과하고 같은 번호만 막는다", async (t) => {
  const repo = migrationRepo(t)
  const base =
    (...files: string[]): Runner =>
    (argv) =>
      argv.includes("ls-tree") ? answer(0, files.map((file) => `${file}\0`).join("")) : answer()
  const lower = base("db/api/V6__a.sql", "db/api/V8__b.sql")
  assert.match((await migrationReasons(repo, lower)).join(), /api V7: base 최고 V8 이하/)
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ migrations: { dirs: { api: "db/api" }, out_of_order: true } }))
  assert.deepEqual(await migrationReasons(repo, lower), [])
  assert.match((await migrationReasons(repo, base("db/api/V7.0__a.sql", "db/api/V8__b.sql"))).join(), /api V7: base 의 V7\.0 과 같은 번호/)
})

test("기준 브랜치와 이름이 같은 태그가 있어도 브랜치를 받아 번호를 본다", async (t) => {
  const repo = migrationRepo(t)
  let fresh = false
  const git: Runner = (argv) => {
    // 이름만 적은 fetch 는 태그를 받고 0 으로 끝나 origin/main 을 옛 커밋에 둔다
    if (argv.includes("fetch")) fresh ||= argv.at(-1)?.startsWith("+refs/heads/main:") === true
    return argv.includes("ls-tree") ? answer(0, fresh ? "db/api/V7__a.sql\0" : "db/api/V6__a.sql\0") : answer()
  }
  assert.match((await migrationReasons(repo, git)).join(), /api V7: base 최고 V7 이하/)
})

test("번호 검사의 fetch 가 ref 잠금 충돌로 실패하면 다시 받아 판정하고, 끝까지 실패하면 그 이유로 막는다", async (t) => {
  const repo = migrationRepo(t)
  let fetches = 0
  const losing =
    (times: number): Runner =>
    (argv) => {
      if (argv.includes("fetch")) return ++fetches <= times ? answer(1, "", LOCK_LOST) : answer()
      return argv.includes("ls-tree") ? answer(0, "db/api/V6__a.sql\0") : answer()
    }
  const waits = fakeWaits(t)
  assert.deepEqual([await migrationReasons(repo, losing(2)), fetches], [[], 3])
  assert.deepEqual(waits.splice(0), [100, 200])
  fetches = 0
  assert.match((await migrationReasons(repo, losing(Infinity))).join(), /origin\/main fetch 실패: error: cannot lock ref 'refs\/remotes\/origin\/main': is at/)
  assert.equal(fetches, 4)
  assert.deepEqual(waits, [100, 200, 300])
})

test("ref 잠금 충돌만 되풀이하고 인증, 없는 브랜치, 네트워크, 이름이 겹치는 ref 의 실패는 한 번에 돌려준다", (t) => {
  const waits = fakeWaits(t)
  const calls = (stderr: string): number => {
    let count = 0
    const failed = answer(1, "", stderr)
    assert.equal(
      retryRefLock(() => (count++, failed)),
      failed,
    )
    return count
  }
  const once = [
    "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n",
    "fatal: couldn't find remote ref refs/heads/nope\n",
    "fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com\n",
    "error: cannot lock ref 'refs/remotes/origin/x': 'refs/remotes/origin/x/y' exists; cannot create 'refs/remotes/origin/x'\n",
    "",
  ]
  assert.deepEqual(
    once.map(calls),
    once.map(() => 1),
  )
  assert.deepEqual(waits, [])
  assert.equal(calls(LOCK_LOST), 4)
  assert.equal(calls("error: cannot lock ref 'refs/remotes/origin/main': Unable to create '/r/.git/refs/remotes/origin/main.lock': File exists.\n"), 4)
  assert.deepEqual(waits, [100, 200, 300, 100, 200, 300])
})

const PLAN_FILES_ERROR = "계획 폴더 검사에 필요한 전체 PR 파일 목록을 읽지 못했다"
const MIGRATION_FILES_ERROR = "마이그레이션 검사에 필요한 전체 PR 파일 목록을 읽지 못했다"
const DIFF_ARG = `origin/main...${HEAD}`

function capRepo(t: Parameters<typeof tempDir>[1]): string {
  const repo = setup(t)
  const previous = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = previous
  })
  mkdirSync(join(repo, ".orch"))
  writeFileSync(
    join(repo, ".orch", "config.json"),
    JSON.stringify({
      queue: { integration_tests: [{ paths: "src/<모듈>/**", command: "./gradlew :<모듈>:integrationTest" }] },
    }),
  )
  return repo
}

// REST 의 PR 파일 줄
function apiRows(count: number): { filename: string; previous_filename: null; status: string }[] {
  return Array.from({ length: count }, (_, i) => ({ filename: `notes/${i}.md`, previous_filename: null, status: "modified" }))
}

function nameStatus(count: number, extra: string[] = []): string {
  return [...Array.from({ length: count }, (_, i) => `M\tnotes/${i}.md`), ...extra].join("\n") + "\n"
}

function verifiedBody(): string {
  return `## 검증\n- 통합 테스트 통과: billing | ./gradlew :billing:integrationTest | ${HEAD}\n`
}

function gitDiffs(fake: ReturnType<typeof fakeRun>): string[][] {
  return fake
    .calls()
    .filter((call) => call.argv.includes("diff"))
    .map((call) => call.argv)
}

async function planLookup(repo: string, memory: MemoryGitHub, options: { retries?: number; retrySeconds?: number } = {}) {
  const waits: number[] = []
  const nap = async (seconds: number) => {
    waits.push(seconds)
    assert.ok(waits.length <= 2)
  }
  const got = await readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "full", only: ["plan"] }, { ...options, nap }))
  return { calls: portCalls(memory).filter((method) => method === "pulls.files").length, waits, reasons: got.reasons.map((reason) => reason.text) }
}

test("PR 파일 조회가 시간 초과되면 설정한 간격 뒤에 전체 목록을 다시 읽는다", async (t) => {
  const memory = github({}, apiRows(1)).failNext("pulls.files", { kind: "timeout" })
  assert.deepEqual(await planLookup(setup(t), memory, { retries: 2, retrySeconds: 5 }), { calls: 2, waits: [5], reasons: [] })
})

test("PR 파일 조회가 계속 실패하면 기본 세 번만 호출하고 총 20초 대기한 뒤 머지를 막는다", async (t) => {
  const memory = github({}, apiRows(1))
  for (let i = 0; i < 3; i++) memory.failNext("pulls.files", { kind: "exit", stderr: "gh: Bad Gateway (HTTP 502)" })
  assert.deepEqual(await planLookup(setup(t), memory), { calls: 3, waits: [10, 10], reasons: [PLAN_FILES_ERROR] })
})

test("PR 파일 조회 횟수를 한 번으로 정하면 연결 실패 뒤 기다리지 않고 머지를 막는다", async (t) => {
  const memory = github({}, apiRows(1)).failNext("pulls.files", { kind: "offline" })
  assert.deepEqual(await planLookup(setup(t), memory, { retries: 1 }), { calls: 1, waits: [], reasons: [PLAN_FILES_ERROR] })
})

test("PR 파일 조회 권한이 없거나 일부만 출력하고 실패하거나 행이 잘못되면 그 목록으로 통과시키지 않는다", async (t) => {
  const repo = setup(t)
  for (const memory of [
    github({}, apiRows(1)).failNext("pulls.files", { kind: "exit", stderr: "HTTP 403: Forbidden" }),
    github({}, apiRows(1)).failNext("pulls.files", { kind: "exit", stdout: JSON.stringify(apiRows(1)[0]), stderr: "HTTP 502" }),
    github({}, [...apiRows(1), { filename: null }]),
  ]) {
    assert.deepEqual(await planLookup(repo, memory), { calls: 1, waits: [], reasons: [PLAN_FILES_ERROR] })
  }
})

test("PR 파일이 3000개에 닿으면 git diff 의 전체 목록으로 계획 폴더와 통합 테스트 대상을 본다", async (t) => {
  const repo = capRepo(t)
  const fake = gitOnly([{ args: ["diff", "--name-status", "-M", DIFF_ARG], stdout: nameStatus(GITHUB_PR_FILES_MAX, ["R100\tsrc/billing/Old.ts\tsrc/billing/Extra.ts"]) }])
  const got = await readiness(github({ body: verifiedBody() }, apiRows(GITHUB_PR_FILES_MAX)), fake, () =>
    checkReadiness(target(repo), { scope: "full", only: ["plan", "evidence"] }, { retries: 1, nap: async () => {} }),
  )
  const files = got.snapshot.facts.integrationFiles
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes("src/billing/Extra.ts"), true)
  assert.equal(files?.ok && files.value.includes("src/billing/Old.ts"), true)
  assert.equal(files?.ok && files.value.length, GITHUB_PR_FILES_MAX + 2)
  assert.deepEqual(got.reasons, [])
  assert.deepEqual(
    gitDiffs(fake).map((argv) => argv.filter((arg) => arg === DIFF_ARG)),
    [[DIFF_ARG]],
  )
})

test("git diff 에만 있는 새 계획 폴더는 3000개 목록으로 막지 않고 알린다", async (t) => {
  const repo = capRepo(t)
  const fake = gitOnly([{ args: ["diff", "--name-status", "-M", DIFF_ARG], stdout: nameStatus(GITHUB_PR_FILES_MAX, ["A\ttasks/hidden-plan/note.md"]) }])
  const got = await readiness(github({ body: "" }, apiRows(GITHUB_PR_FILES_MAX)), fake, () => checkReadiness(target(repo), { scope: "full", only: ["plan"] }, { retries: 1, nap: async () => {} }))
  assert.deepEqual(
    got.reasons.map((reason) => reason.text),
    ["tasks/hidden-plan: 계획 폴더는 PR 에 넣지 않는다"],
  )
})

test("3000개에서 git diff 를 구하지 못하면 잘린 목록으로 통합 테스트 기록을 통과시키지 않는다", async (t) => {
  const repo = capRepo(t)
  const fake = gitOnly([{ args: ["diff", "--name-status", "-M", DIFF_ARG], code: 1 }])
  const got = await readiness(github({ body: verifiedBody() }, apiRows(GITHUB_PR_FILES_MAX)), fake, () =>
    checkReadiness(target(repo), { scope: "full", only: ["plan", "evidence"] }, { retries: 1, nap: async () => {} }),
  )
  assert.equal(got.snapshot.facts.integrationFiles?.ok, false)
  assert.equal(got.snapshot.facts.newPlanDirs?.ok, true)
  assert.deepEqual(
    got.reasons.map((reason) => [reason.kind, reason.text]),
    [["lookup", PLAN_FILES_ERROR]],
  )
})

test("3000개보다 짧은 git diff 도 전체 목록을 구하지 못한 것으로 본다", async (t) => {
  const repo = capRepo(t)
  const fake = gitOnly([{ args: ["diff", "--name-status", "-M", DIFF_ARG], stdout: "M\tnotes/0.md\n" }])
  const got = await readiness(github({}, apiRows(GITHUB_PR_FILES_MAX)), fake, () => checkReadiness(target(repo), { scope: "full", only: ["plan"] }, { retries: 1, nap: async () => {} }))
  assert.deepEqual(
    got.reasons.map((reason) => reason.text),
    [PLAN_FILES_ERROR],
  )
})

test("git diff 의 한글 경로도 통합 테스트 대상에 넣는다", async (t) => {
  const repo = capRepo(t)
  const fake = gitOnly([{ args: ["diff", "--name-status", "-M", DIFF_ARG], stdout: nameStatus(GITHUB_PR_FILES_MAX, ["M\t문서/안내.md"]) }])
  const got = await readiness(github({ body: verifiedBody() }, apiRows(GITHUB_PR_FILES_MAX)), fake, () =>
    checkReadiness(target(repo), { scope: "full", only: ["plan", "evidence"] }, { retries: 1, nap: async () => {} }),
  )
  const files = got.snapshot.facts.integrationFiles
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes("문서/안내.md"), true)
  assert.equal(
    gitDiffs(fake).some((argv) => argv.includes("-c") && argv.includes("core.quotepath=off")),
    true,
  )
})

test("PR 파일이 2999개면 git diff 로 다시 읽지 않는다", async (t) => {
  const repo = capRepo(t)
  const rows = [...apiRows(GITHUB_PR_FILES_MAX - 2), { filename: "src/billing/Extra.ts", previous_filename: null, status: "modified" }]
  const fake = gitOnly()
  const got = await readiness(github({ body: verifiedBody() }, rows), fake, () => checkReadiness(target(repo), { scope: "full", only: ["plan", "evidence"] }, { retries: 1, nap: async () => {} }))
  const files = got.snapshot.facts.integrationFiles
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes("src/billing/Extra.ts"), true)
  assert.deepEqual(got.reasons, [])
  assert.deepEqual(gitDiffs(fake), [])
})

test("PR 파일이 3000개에 닿으면 git diff 에만 있는 마이그레이션을 판정에 넣는다", async (t) => {
  const repo = migrationRepo(t)
  const fake = gitOnly([
    { args: ["fetch"], code: 0 },
    { args: ["diff", "--name-status", "-M", DIFF_ARG], stdout: nameStatus(GITHUB_PR_FILES_MAX, ["A\tdb/api/V1__late.sql"]) },
    { args: ["ls-tree"], stdout: "db/api/V2__a.sql\0" },
  ])
  const got = await readiness(github({ files: noteFiles(100) }, apiRows(GITHUB_PR_FILES_MAX)), fake, () =>
    checkReadiness(target(repo), { scope: "light", only: ["migration"] }, { retries: 1, nap: async () => {} }),
  )
  const files = got.snapshot.facts.files
  assert.equal(files?.ok, true)
  assert.equal(files?.ok && files.value.includes("db/api/V1__late.sql"), true)
  assert.equal(
    got.reasons.some((reason) => reason.text.includes("api V1: base 최고 V2 이하")),
    true,
  )
  assert.deepEqual(
    gitDiffs(fake).map((argv) => argv.filter((arg) => arg === DIFF_ARG)),
    [[DIFF_ARG]],
  )
})

test("3000개에서 git diff 를 구하지 못하면 잘린 목록으로 마이그레이션 검사를 통과시키지 않는다", async (t) => {
  const repo = migrationRepo(t)
  const fake = gitOnly([
    { args: ["fetch"], code: 0 },
    { args: ["diff", "--name-status", "-M", DIFF_ARG], code: 1 },
  ])
  const got = await readiness(github({ files: noteFiles(100) }, apiRows(GITHUB_PR_FILES_MAX)), fake, () =>
    checkReadiness(target(repo), { scope: "light", only: ["migration"] }, { retries: 1, nap: async () => {} }),
  )
  assert.equal(got.snapshot.facts.files?.ok, false)
  assert.deepEqual(
    got.reasons.map((reason) => reason.text),
    [MIGRATION_FILES_ERROR],
  )
})

test("git diff --name-status 는 이름 변경과 복사만 옛 경로를 남기고, 깨진 줄은 목록 전체를 거절한다", () => {
  assert.deepEqual(parseDiffNameStatus("A\tsrc/a.ts\nD\told.ts\r\nM\tsrc/b.ts\nT\tsrc/c.ts\nR100\told/a.ts\tnew/a.ts\nC90\told/b.ts\tnew/b.ts\n"), [
    { filename: "src/a.ts", previous_filename: null, status: "added" },
    { filename: "old.ts", previous_filename: null, status: "removed" },
    { filename: "src/b.ts", previous_filename: null, status: "modified" },
    { filename: "src/c.ts", previous_filename: null, status: "changed" },
    { filename: "new/a.ts", previous_filename: "old/a.ts", status: "renamed" },
    { filename: "new/b.ts", previous_filename: "old/b.ts", status: "copied" },
  ])
  assert.deepEqual(parseDiffNameStatus(""), [])
  assert.equal(parseDiffNameStatus('M\t"notes/a.md"\n'), null)
  assert.equal(parseDiffNameStatus("M\tnotes/a.md\nX\tnope\n"), null)
  assert.equal(parseDiffNameStatus("R100\tonly-one\n"), null)
  assert.deepEqual(parseDiffNameStatus("M\t문서/안내.md\n"), [{ filename: "문서/안내.md", previous_filename: null, status: "modified" }])
  assert.deepEqual(diffNameStatusArgs("main", HEAD), ["-c", "core.quotepath=off", "diff", "--name-status", "-M", DIFF_ARG])
})

// 기능 이슈 참조의 값 읽기(docs/features/orch/issue-tracking/design.md 의 "PR 본문의 이슈 참조")
function issueRepo(t: Parameters<typeof tempDir>[1], linkedAt: string | null): string {
  const repo = setup(t)
  // 앞 테스트가 남긴 ORCH_DIR 이 있으면 이 임시 저장소의 설정과 이슈 기록을 읽지 않는다
  const previous = process.env.ORCH_DIR
  delete process.env.ORCH_DIR
  t.after(() => {
    if (previous !== undefined) process.env.ORCH_DIR = previous
  })
  const board = join(repo, "board.json")
  mkdirSync(join(repo, ".orch", "state"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { board } }))
  writeFileSync(board, JSON.stringify({ items: [{ id: "feat-a", status: "doing", pr: "7", issue: "https://github.com/o/r/issues/3" }] }))
  if (linkedAt) writeFileSync(join(repo, ".orch", "state", "issues.json"), JSON.stringify({ baseline: {}, items: { "feat-a": { issue: "https://github.com/o/r/issues/3", linkedAt } } }))
  return repo
}

test("이슈 참조 값은 보드 항목의 이슈, 이슈 기록의 연결 시각, PR 을 만든 시각을 읽는다", async (t) => {
  const repo = issueRepo(t, "2026-12-07T00:00:00Z")
  const got = await readiness(github({ createdAt: "2026-12-06T00:00:00Z", body: "본문" }), gitOnly(), () => checkReadiness(target(repo), { scope: "light", only: ["issue"] }))
  assert.deepEqual(got.snapshot.facts.issueLink, { ok: true, value: { issue: "https://github.com/o/r/issues/3", linkedAt: "2026-12-07T00:00:00Z", prCreatedAt: "2026-12-06T00:00:00Z" } })
  assert.deepEqual(got.reasons, [], "이슈보다 먼저 연 PR 은 링크가 없어도 통과한다")
})

test("PR 을 만든 시각을 읽지 못하면 이슈 참조를 조회 실패로 막는다", async (t) => {
  const repo = issueRepo(t, null)
  // PR 을 만든 시각 조회만 실패한다
  const memory = github({ body: "이슈: https://github.com/o/r/issues/3" })
  memory.onEveryCall((method, args) => {
    if (method === "pulls.view" && args[1] === "createdAt") memory.failNext(method, { kind: "exit", stderr: "boom" })
  })
  const got = await readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "light", only: ["issue"] }))
  assert.deepEqual(
    got.reasons.map((r) => [r.kind, r.text]),
    [["lookup", "PR 을 만든 시각을 읽지 못했다"]],
  )
})

test("이슈 기록이 없으면 연결 시각이 없어 링크가 빠진 본문을 막는다", async (t) => {
  const repo = issueRepo(t, null)
  const got = await readiness(github({ createdAt: "2026-12-06T00:00:00Z", body: "본문" }), gitOnly(), () => checkReadiness(target(repo), { scope: "light", only: ["issue"] }))
  assert.equal(got.reasons.length, 1)
  assert.match(got.reasons[0].text, /이슈 링크가 없다/)
})

const ignoreRecord = (item: string, pr: string) => JSON.stringify({ prs: { [item]: { [pr]: { state: "ignored", mergedAt: "", stages: [], notified: null } } } })
type Known = NonNullable<Parameters<typeof checkReadiness>[2]>["known"]

const issueOf = (repo: string, known?: Known) =>
  readiness(github({ createdAt: "2026-12-08T00:00:00Z", body: "본문" }), gitOnly(), () => checkReadiness(target(repo), { scope: "light", only: ["issue"] }, { known }))

test("항목이 제외한 PR 은 그 항목의 이슈 링크가 없어도 통과하고, 다른 PR 을 제외했으면 막는다", async (t) => {
  const repo = issueRepo(t, "2026-12-07T00:00:00Z")
  const follow = join(repo, ".orch", "state", "board-follow.json")
  // 자동 머지는 보드를 읽어 known 으로 넘긴다
  const given: Known = { boardItems: () => readReadinessBoard(repo) }
  for (const known of [undefined, given]) {
    writeFileSync(follow, ignoreRecord("feat-a", "8"))
    assert.match((await issueOf(repo, known)).reasons.map((r) => r.text).join("\n"), /이슈 링크가 없다/)
    writeFileSync(follow, ignoreRecord("feat-a", "7"))
    assert.deepEqual((await issueOf(repo, known)).reasons, [])
  }
})

test("연결 기록이 깨져 제외했는지 모르면 이슈 링크가 없는 본문을 막는다", async (t) => {
  const repo = issueRepo(t, "2026-12-07T00:00:00Z")
  writeFileSync(join(repo, ".orch", "state", "board-follow.json"), "{")
  assert.match((await issueOf(repo)).reasons.map((r) => r.text).join("\n"), /이슈 링크가 없다/)
})

// 독립 검증 기록 읽기. 커밋 판정의 규칙은 lib/verification/commit.spec.ts 가 본다
const verificationOf = (repo: string, memory: MemoryGitHub, git: ReturnType<typeof fakeRun>) => readiness(memory, git, () => checkReadiness(target(repo), { scope: "full", only: ["verification"] }))

const judging = (git: ReturnType<typeof fakeRun>) =>
  git
    .calls()
    .map(({ argv }) => argv.join(" "))
    .filter((line) => /fetch|merge-base|rev-list|diff/.test(line))

test("독립 검증 기록이 없는 PR 은 GitHub 도, 커밋을 판정하는 git 도 부르지 않고 막지 않는다", async (t) => {
  const repo = setup(t)
  const [memory, git] = [github(), gitOnly()]
  const got = await verificationOf(repo, memory, git)
  assert.deepEqual([got.reasons, portCalls(memory), judging(git)], [[], [], []])
  assert.deepEqual(got.snapshot.facts, { verification: { ok: true, value: null } })
})

test("통과한 PR 은 base 와 HEAD 를 받아 로컬 git 으로만 판정하고 GitHub 를 부르지 않는다", async (t) => {
  const repo = setup(t)
  putRecord(join(repo, ".orch"), "feat/x", [request(7), assign(7), pass(7, HEAD)])
  const memory = github()
  const git = gitOnly([{ args: ["--git-common-dir"], code: 1 }, { args: ["--all"], stdout: "base\n" }, { args: ["merge-tree"], stdout: `${"e".repeat(40)}\n` }, { code: 0 }])
  const got = await verificationOf(repo, memory, git)
  assert.deepEqual([got.reasons, portCalls(memory)], [[], []])
  assert.ok(judging(git).some((line) => line.includes("fetch")))
})

test("원격에 PR 브랜치와 이름이 같은 태그가 있어도 브랜치를 받아 유효한 통과를 보류하지 않는다", async (t) => {
  const repo = setup(t)
  putRecord(join(repo, ".orch"), "feat/x", [request(7), assign(7), pass(7, HEAD)])
  let hasHead = false
  const run: Runner = (argv) => {
    if (argv.includes("--git-common-dir")) return answer(1)
    // 이름만 적은 fetch 는 태그를 받고 0 으로 끝나 HEAD 가 오지 않는다
    if (argv.includes("fetch")) hasHead ||= argv.at(-1) === "refs/heads/feat/x"
    if (argv.includes("cat-file")) return answer(hasHead ? 0 : 128)
    if (argv.includes("--all")) return answer(0, "base\n")
    return answer(0, argv.includes("merge-tree") ? `${"e".repeat(40)}\n` : "")
  }
  const got = await withGitHub(github(), () => withRun(run, () => checkReadiness(target(repo), { scope: "full", only: ["verification"] })))
  assert.deepEqual(got.reasons, [])
})

test("통과한 PR 의 base 를 받지 못하거나 기록이 깨졌으면 머지를 막는다", async (t) => {
  const repo = setup(t)
  putRecord(join(repo, ".orch"), "feat/x", [request(7), assign(7), pass(7, HEAD)])
  const failed = await verificationOf(repo, github(), gitOnly())
  assert.match(failed.reasons[0].text, /base 나 HEAD 를 받지 못했다/)
  writeFileSync(recordFile(join(repo, ".orch"), "feat/x"), "{")
  const broken = await verificationOf(repo, github(), gitOnly())
  assert.deepEqual([broken.reasons[0].kind, broken.reasons[0].stage], ["verification", "merge"])
})

test("브랜치만 적은 검증은 그 브랜치에서 처음 연 PR 을 막고, PR 목록은 연결할 때 한 번만 읽는다", async (t) => {
  const repo = setup(t)
  putRecord(join(repo, ".orch"), "feat/x", [request(null)])
  const memory = github({ headRefName: "feat/x", state: "OPEN", closedAt: null, isCrossRepository: false })
  const first = await verificationOf(repo, memory, gitOnly())
  assert.equal(first.reasons[0].code, "verification-waiting")
  await verificationOf(repo, memory, gitOnly())
  assert.deepEqual(portCalls(memory), ["pulls.list"])
})

test("닫힌 PR 의 검증은 같은 브랜치 이름으로 새로 연 PR 을 막지 않는다", async (t) => {
  const repo = setup(t)
  putRecord(join(repo, ".orch"), "feat/x", [request(null)])
  const memory = github({ headRefName: "feat/x", state: "OPEN", closedAt: null, isCrossRepository: false })
  memory.state.prs["3"] = { headRefName: "feat/x", state: "CLOSED", closedAt: "2026-12-02T00:00:00Z", isCrossRepository: false }
  const got = await verificationOf(repo, memory, gitOnly())
  assert.deepEqual(got.reasons, [])
})

test("연결할 PR 을 조회하지 못하면 통과로 보지 않고 막는다", async (t) => {
  const repo = setup(t)
  putRecord(join(repo, ".orch"), "feat/x", [request(null)])
  // 닫힌 시각이 없는 닫힌 PR 이라 처음 연 PR 을 정할 수 없다
  const memory = github({ headRefName: "feat/x", state: "CLOSED", isCrossRepository: false })
  const got = await verificationOf(repo, memory, gitOnly())
  assert.deepEqual([got.reasons[0].code, got.reasons[0].stage], ["verification-lookup", "merge"])
})

// 앞 통과를 이어 쓰는 설정(queue.verification_carry_over)이 판정까지 이어지는지 git 메모리 가짜로 본다. 규칙은 commit.spec.ts 와 core/merge-readiness.spec.ts 가 본다
function overlapped(t: Parameters<typeof tempDir>[1], config: unknown) {
  const root = realpathSync(setup(t))
  const [origin, repo] = [join(root, "origin.git"), join(root, "a")]
  const memory = new MemoryGit()
  const git = (...args: string[]): string => {
    const done = memory.run(args, { cwd: existsSync(repo) ? repo : root })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
    return done.stdout.trim()
  }
  const commit = (text: string) => {
    writeFileSync(join(repo, "a.ts"), text)
    git("add", "a.ts")
    git("commit", "-q", "-m", "작업")
  }
  git("init", "-q", "--bare", "-b", "main", origin)
  git("init", "-q", "-b", "main", repo)
  git("remote", "add", "origin", origin)
  commit("1\n2\n3\n")
  git("checkout", "-q", "-b", "feat/x")
  commit("a\n2\n3\n")
  const head = git("rev-parse", "HEAD")
  git("push", "-q", "origin", "feat/x")
  git("checkout", "-q", "main")
  commit("1\n2\nc\n")
  git("push", "-q", "origin", "main")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  if (config !== undefined) writeFileSync(join(repo, ".orch/config.json"), JSON.stringify({ queue: { verification_carry_over: config } }))
  putRecord(join(repo, ".orch"), "feat/x", [request(7), assign(7), pass(7, head)])
  const ask = (pr: PrFacts) => {
    const hub = github({ headRefOid: head, statusCheckRollup: [{ name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }], ...pr })
    const run: Runner = (argv, opts = {}) => {
      assert.equal(argv[0], "git")
      return memory.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
    }
    return withGitHub(hub, () => withRun(run, () => checkReadiness(target(repo, { head }), { scope: "full", only: ["verification"] }, { retries: 1 }))).then((got) => ({
      codes: got.reasons.map((r) => r.code),
      calls: portCalls(hub),
    }))
  }
  return ask
}

const ON = { enabled: true, reverify_paths: ["src/auth/**"], reverify_labels: ["security"] }

test("설정을 적지 않았거나 끈 저장소는 겹친 PR 을 지금처럼 다시 검증으로 막고 GitHub 를 부르지 않는다", async (t) => {
  for (const config of [undefined, { enabled: false }]) assert.deepEqual(await overlapped(t, config)({}), { codes: ["verification-stale"], calls: [] })
})

test("설정을 켠 저장소는 겹친 PR 을 기준 브랜치만 합치면 되는 것으로 보고, 설정의 라벨과 경로가 있으면 다시 검증으로 막는다", async (t) => {
  assert.deepEqual((await overlapped(t, ON)({ labels: [] })).codes, ["verification-update"])
  assert.deepEqual((await overlapped(t, ON)({ labels: [{ name: "Security" }] })).codes, ["verification-stale"])
  assert.deepEqual((await overlapped(t, { ...ON, reverify_paths: ["*.ts"] })({ labels: [] })).codes, ["verification-stale"])
})

test("라벨을 읽지 못하면 이어 쓰지 않고 막는다", async (t) => {
  assert.deepEqual((await overlapped(t, ON)({ labels: null as never })).codes, ["verification-lookup"])
})

test("경로 없이 켠 설정은 이어 쓰지 않고 설정 오류로 멈춘다", async (t) => {
  await assert.rejects(async () => overlapped(t, { enabled: true })({}), /reverify_paths/)
})

// queue.auto_review.skip_authors: 봇 PR 을 리뷰 workflow 가 건너뛰는 저장소. gh 가 준 작성자로 직접 머지와 상주 루프의 물음을 함께 본다
function skipRepo(t: Parameters<typeof tempDir>[1], authors: string[]): string {
  const repo = migrationRepo(t)
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"], skip_authors: authors } } }))
  return repo
}

// 그 HEAD 의 커밋을 만든 계정. GitHub 가 커밋에 연결한 author 와 committer 다
const BOT_USER = { login: "release-bot[bot]", type: "Bot" }
const WORKER = { login: "worker", type: "User" }
const commitRow = (sha: string, user: object | null, parents: string[] = ["0".repeat(40)]) => ({ sha, author: user, committer: user, parents: parents.map((one) => ({ sha: one })) })
const COMMITS = "repos/o/r/pulls/7/commits?per_page=100"

function withCommits(memory: MemoryGitHub, rows: unknown[]): MemoryGitHub {
  memory.state.rest[COMMITS] = [rows]
  return memory
}

const skippedPr = (author: Record<string, unknown>, conclusion = "SKIPPED"): PrFacts => ({ author, statusCheckRollup: [{ name: "claude-review", status: "COMPLETED", conclusion }] })

test("직접 거는 머지와 상주 루프는 건너뛴 리뷰 체크를 작성자에 따라 같은 결과로 판정한다", async (t) => {
  const bot = { login: "app/release-bot", is_bot: true }
  const cases: [string, string[], PrFacts, string[]][] = [
    ["app/ 꼴 설정", ["app/release-bot"], skippedPr(bot), []],
    ["[bot] 꼴 설정", ["release-bot[bot]"], skippedPr(bot), []],
    ["이름만 적은 설정", ["release-bot"], skippedPr(bot), []],
    ["목록에 없는 봇", ["other-bot"], skippedPr(bot), ["review-missing"]],
    ["같은 이름의 사람", ["release-bot"], skippedPr({ login: "release-bot", is_bot: false }), ["review-missing"]],
    ["계정 종류를 모르는 작성자", ["release-bot"], skippedPr({ login: "release-bot" }), ["review-missing"]],
    ["목록에 있는 봇의 실패한 리뷰", ["release-bot"], skippedPr(bot, "FAILURE"), ["review-missing"]],
    ["작성자를 읽지 못함", ["release-bot"], skippedPr({}), ["lookup"]],
  ]
  for (const [name, authors, facts, expected] of cases) {
    const repo = skipRepo(t, authors)
    const ask = (over: Parameters<typeof checkReadiness>[1]) =>
      readiness(withCommits(github(facts), [commitRow(HEAD, BOT_USER)]), gitOnly(), () => checkReadiness(target(repo), { ...over, only: ["review"] }))
    const direct = await ask({ scope: "full", requireQuotaConfirmation: true })
    const auto = await ask({ scope: "light", auto: { attempted: false }, stopAtFirst: true })
    assert.deepEqual(
      [direct, auto].map((got) => got.reasons.map((r) => r.code)),
      [expected, expected],
      name,
    )
    assert.equal(direct.basis, auto.basis, name)
  }
})

// 직접 건 큐, 상주 루프의 자동 머지, 봇 PR 단계의 물음
const REVIEW_ASKS: Parameters<typeof checkReadiness>[1][] = [
  { scope: "full", only: ["review"], requireQuotaConfirmation: true },
  { scope: "light", only: ["review"], auto: { attempted: false }, stopAtFirst: true },
  { scope: "light", only: ["review"], requireQuotaConfirmation: true, stopAtFirst: true },
]

// 봇이 연 PR 의 저장소. feat/x 는 봇의 커밋 하나고 main 은 그 뒤에 앞섰다
function botRepo(t: Parameters<typeof tempDir>[1], review: Record<string, unknown> = {}) {
  forgetRunMemo()
  const root = realpathSync(setup(t))
  const [origin, repo] = [join(root, "origin.git"), join(root, "a")]
  const model = new MemoryGit()
  const git = (...args: string[]): string => {
    const done = model.run(args, { cwd: existsSync(repo) ? repo : root })
    if (done.code !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`)
    return done.stdout.trim()
  }
  const commit = (file: string) => {
    writeFileSync(join(repo, file), file)
    git("add", file)
    git("commit", "-q", "-m", file)
    return git("rev-parse", "HEAD")
  }
  // 기준 브랜치를 합친다. edited 면 합치면서 다른 내용을 넣는다
  const merge = (edited = false) => {
    const [head, main] = [git("rev-parse", "HEAD"), git("rev-parse", "main")]
    git("merge", "-q", "main")
    if (edited) {
      commit("edited.txt")
      git("reset", "-q", "--hard", git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-p", head, "-p", main, "-m", "Merge"))
    }
    return { sha: git("rev-parse", "HEAD"), parents: [head, main] }
  }
  git("init", "-q", "--bare", "-b", "main", origin)
  git("init", "-q", "-b", "main", repo)
  git("remote", "add", "origin", origin)
  commit("base.txt")
  git("checkout", "-q", "-b", "feat/x")
  const first = commit("bot.txt")
  git("checkout", "-q", "main")
  commit("main.txt")
  git("push", "-q", "origin", "main")
  git("checkout", "-q", "feat/x")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"], skip_authors: ["release-bot"], ...review } } }))
  const run: Runner = (argv, opts = {}) => {
    assert.equal(argv[0], "git")
    return model.run(argv.slice(1), { cwd: opts.cwd, env: opts.env })
  }
  const memoryAt = (head: string, rows: unknown[]) => withCommits(github({ headRefOid: head, ...skippedPr({ login: "app/release-bot", is_bot: true }) }), rows)
  const judge = (memory: MemoryGitHub, head: string, ask = REVIEW_ASKS[0]) => withGitHub(memory, () => withRun(run, () => checkReadiness(target(repo, { head }), ask)))
  return { first, commit, merge, memoryAt, judge }
}

const commitReads = (memory: MemoryGitHub) => memory.calls.filter((call) => call.method === "repos.rest").length

test("건너뛴 리뷰는 봇의 커밋과 기준 브랜치 합치기만 있을 때 인정하고, 자동 머지와 직접 건 큐와 봇 PR 단계가 같은 결과를 낸다", async (t) => {
  const NOTE = "리뷰 체크 claude-review 건너뜀 인정(작성자 app/release-bot, queue.auto_review.skip_authors)"
  type Made = { head: string; rows: unknown[] }
  const cases: [string, (r: ReturnType<typeof botRepo>) => Made, RegExp | null][] = [
    ["봇 커밋만", ({ first }) => ({ head: first, rows: [commitRow(first, BOT_USER)] }), null],
    [
      "worker 커밋이 섞임",
      ({ first, commit }) => {
        const head = commit("worker.txt")
        return { head, rows: [commitRow(first, BOT_USER), commitRow(head, WORKER, [first])] }
      },
      /^봇이 아닌 커밋이 있어 리뷰가 필요하다\(다른 작성자\(worker\)의 커밋 [0-9a-f]{8} 이 섞였다\)\. HEAD [0-9a-f]{8} 에 리뷰 체크\(claude-review\) 성공이 없다$/,
    ],
    [
      "계정이 연결되지 않은 커밋이 섞임",
      ({ first, commit }) => {
        const head = commit("worker.txt")
        return { head, rows: [commitRow(first, BOT_USER), commitRow(head, null, [first])] }
      },
      /^봇의 것인지 확인하지 못한 커밋이 있어 리뷰가 필요하다\(.*커밋 [0-9a-f]{8} 의 author 에 연결된 GitHub 계정이 없다\)/,
    ],
    [
      "기준 브랜치 합치기만 섞임",
      ({ first, merge }) => {
        const { sha, parents } = merge()
        return { head: sha, rows: [commitRow(first, BOT_USER), commitRow(sha, WORKER, parents)] }
      },
      null,
    ],
    [
      "합치면서 내용을 바꿈",
      ({ first, merge }) => {
        const { sha, parents } = merge(true)
        return { head: sha, rows: [commitRow(first, BOT_USER), commitRow(sha, WORKER, parents)] }
      },
      /^봇이 아닌 커밋이 있어 리뷰가 필요하다\(다른 작성자\(worker\)의 커밋/,
    ],
  ]
  for (const [name, make, expected] of cases) {
    const repo = botRepo(t)
    const { head, rows } = make(repo)
    for (const ask of REVIEW_ASKS) {
      const got = await repo.judge(repo.memoryAt(head, rows), head, ask)
      if (expected === null) assert.deepEqual([got.reasons, got.basis, got.notes], [[], NOTE, [NOTE]], name)
      else {
        assert.deepEqual(
          got.reasons.map((r) => r.code),
          ["review-missing"],
          name,
        )
        assert.match(got.reasons[0].text, expected, name)
      }
    }
  }
})

test("봇 PR 의 커밋 목록을 읽지 못하면 막고 다음 확인에서 다시 읽으며, 읽은 결과는 같은 HEAD 에서 다시 쓴다", async (t) => {
  const repo = botRepo(t)
  const { first: head } = repo
  for (const ask of REVIEW_ASKS) {
    const broken = repo.memoryAt(head, [])
    delete broken.state.rest[COMMITS]
    const failed = await repo.judge(broken, head, ask)
    assert.deepEqual(
      failed.reasons.map((r) => r.code),
      ["lookup"],
    )
    assert.match(failed.reasons[0].text, /^#7 의 커밋 작성자를 확인하지 못했다: /)
    assert.equal(commitReads(broken), 1)
  }
  const memory = repo.memoryAt(head, [commitRow(head, BOT_USER)])
  for (const ask of REVIEW_ASKS) assert.deepEqual((await repo.judge(memory, head, ask)).reasons, [])
  assert.equal(commitReads(memory), 1)
  // 새 HEAD 는 다시 읽는다
  const next = repo.commit("worker.txt")
  const moved = repo.memoryAt(next, [commitRow(head, BOT_USER), commitRow(next, WORKER, [head])])
  for (const ask of REVIEW_ASKS) assert.equal((await repo.judge(moved, next, ask)).reasons.length, 1)
  assert.equal(commitReads(moved), 1)
})

test("worker 커밋이 섞인 봇 PR 은 그 커밋까지 확인한 봇 영수증이 있으면 통과하고, 앞 커밋의 영수증으로는 통과하지 않는다", async (t) => {
  const repo = botRepo(t, { trusted_bots: [BOT_SETTING] })
  const { first } = repo
  const worker = repo.commit("worker.txt")
  const merged = repo.merge()
  const rows = [commitRow(first, BOT_USER), commitRow(worker, WORKER, [first]), commitRow(merged.sha, WORKER, merged.parents)]
  const codes = async (reviewed: string) => {
    const memory = repo.memoryAt(merged.sha, rows)
    memory.state.reviews["7"] = {
      pr: { state: "OPEN", isDraft: false, headRefOid: merged.sha, commits: { nodes: [first, worker, merged.sha].map((oid) => ({ commit: { oid } })) } },
      comments: [receipt(reviewed)],
    }
    return (await repo.judge(memory, merged.sha)).reasons.map((r) => r.code)
  }
  assert.deepEqual(await codes(merged.sha), [])
  assert.deepEqual(await codes(worker), [])
  assert.deepEqual(await codes(first), ["review-missing"])
})

test("리뷰 체크가 성공했거나 skip_authors 가 없으면 작성자와 커밋을 조회하지 않는다", async (t) => {
  const bot = { login: "app/release-bot", is_bot: true }
  const reads = async (repo: string, facts: PrFacts) => {
    forgetRunMemo()
    const memory = withCommits(github(facts), [commitRow(HEAD, BOT_USER)])
    await readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "full", only: ["review"] }))
    const author = portCalls(memory).includes("pulls.view author")
    assert.equal(commitReads(memory), author ? 1 : 0)
    return author
  }
  assert.equal(await reads(skipRepo(t, ["release-bot"]), skippedPr(bot, "SUCCESS")), false)
  assert.equal(await reads(skipRepo(t, ["release-bot"]), skippedPr(bot)), true)
  const repo = skipRepo(t, ["release-bot"])
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["claude-review"] } } }))
  assert.equal(await reads(repo, skippedPr(bot)), false)
})

// 이전 커밋 mid 의 리뷰 상태는 커밋 상태 31번째라 첫 쪽(30개)에 없고, 그보다 옛 커밋 old 의 리뷰 상태는 아직 풀리지 않은 한도 실패다
test("이전 커밋의 상태가 30개를 넘어도 가장 가까운 커밋의 리뷰 상태로 한도를 판정한다", async (t) => {
  const repo = skipRepo(t, ["release-bot"])
  const [mid, old] = ["b".repeat(40), "c".repeat(40)]
  const quota = {
    context: "claude-review",
    state: "failure",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    target_url: "https://github.com/o/r/actions/runs/10/job/20",
  }
  const resets = `${((new Date(Date.now() + 2 * 3_600_000).getUTCHours() + 11) % 12) + 1}${new Date(Date.now() + 2 * 3_600_000).getUTCHours() < 12 ? "am" : "pm"} (UTC)`
  const statuses: Record<string, unknown[]> = {
    [mid]: [...Array.from({ length: 30 }, (_, i) => ({ context: `check-${i}`, state: "success" })), { context: "claude-review", state: "success", created_at: quota.created_at }],
    [old]: [quota],
  }
  const judge = (order: string[]) => {
    const memory = github({ statusCheckRollup: [], commits: order.map((oid) => ({ oid })) })
    memory.state.checkRuns["20"] = { output: { title: `You've hit your weekly limit · resets ${resets}` } }
    memory.checks = { ...memory.checks, commitStatuses: ghPort.checks.commitStatuses }
    return withGhCall(
      (args) => {
        const url = new URL(args.at(-1) ?? "", "https://api.github.com/")
        const all = statuses[url.pathname.split("/")[5]]
        const [size, page] = [Number(url.searchParams.get("per_page") ?? 30), Number(url.searchParams.get("page") ?? 1)]
        return { code: 0, stdout: JSON.stringify({ total_count: all.length, statuses: all.slice((page - 1) * size, page * size) }), stderr: "", timedOut: false }
      },
      () => readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "full", only: ["review"] }, { known: { quotaCodexReview: { ok: true, value: true, head: HEAD } } })),
    )
  }
  const inherited = await judge([old, HEAD])
  assert.equal(inherited.basis, "review-quota claude-review")
  const nearer = await judge([old, mid, HEAD])
  assert.deepEqual(
    nearer.reasons.map((r) => r.code),
    ["review-missing"],
  )
})

// quotaStillActive 의 경계. 기록 시각은 서울 2026-12-13 16:00 이다
const RECORDED = "2026-12-13T07:00:00Z"
const activeAt = (reset: string, now: string, recorded = RECORDED) => quotaStillActive(reset, recorded, Date.parse(now))

test("해제 시각의 꼴, 시간대, 기록 시각을 읽지 못하면 앞 커밋의 리뷰 한도를 이어받지 않는다", () => {
  const now = "2026-12-13T07:00:01Z"
  assert.equal(activeAt("5pm (Asia/Seoul)", now), true)
  for (const reset of ["soon", "5pm", "at 5pm (Asia/Seoul)", "5pm (Asia/Seoul) or later", "5pm (Asia/Nowhere)"]) assert.equal(activeAt(reset, now), false, reset)
  assert.equal(activeAt("5pm (Asia/Seoul)", now, "모름"), false)
  assert.equal(activeAt("5pm (Asia/Seoul)", "2026-12-13T06:59:59Z"), false, "지금보다 뒤에 기록한 한도다")
})

test("12시간 표기에 없는 시각이면 리뷰 한도를 이어받지 않고, 정오와 대문자 표기는 그 시각으로 읽는다", () => {
  const now = "2026-12-13T07:00:01Z"
  for (const reset of ["0pm", "13pm", "5:60pm"]) assert.equal(activeAt(`${reset} (Asia/Seoul)`, now), false, reset)
  assert.equal(activeAt("5:59pm (Asia/Seoul)", "2026-12-13T08:58:59Z"), true)
  const morning = "2026-12-13T02:00:00Z"
  assert.deepEqual(
    ["2026-12-13T02:59:59Z", "2026-12-13T03:00:00Z"].map((at) => activeAt("12pm (Asia/Seoul)", at, morning)),
    [true, false],
  )
  assert.deepEqual(
    ["2026-12-13T07:59:59Z", "2026-12-13T08:00:00Z"].map((at) => activeAt("5PM (Asia/Seoul)", at)),
    [true, false],
  )
})

test("날짜 없는 해제 시각이 기록 시각보다 이르면 다음 날 그 시각까지만 리뷰 한도를 이어받는다", () => {
  assert.equal(activeAt("9am (Asia/Seoul)", "2026-12-13T23:59:59Z"), true)
  assert.equal(activeAt("9am (Asia/Seoul)", "2026-12-14T00:00:00Z"), false)
})

test("날짜가 있는 해제 시각은 기록부터 7일 안일 때만 이어받고, 없는 날짜는 이어받지 않는다", () => {
  const now = "2026-12-13T07:00:01Z"
  assert.equal(activeAt("Dec 20, 4pm (Asia/Seoul)", now), true)
  assert.equal(activeAt("Dec 20, 4:01pm (Asia/Seoul)", now), false)
  for (const reset of ["Foo 14, 5pm (Asia/Seoul)", "Dec 0, 5pm (Asia/Seoul)", "Dec 32, 5pm (Asia/Seoul)"]) assert.equal(activeAt(reset, now), false, reset)
  // 2027년 2월에는 30일이 없다. 3월 2일로 넘겨 읽으면 안 된다
  assert.equal(activeAt("Feb 30, 5pm (Asia/Seoul)", "2027-02-27T07:00:01Z", "2027-02-27T07:00:00Z"), false)
})

test("연말에 기록한 1월 해제 시각은 이듬해 그 날짜까지 리뷰 한도를 이어받는다", () => {
  const recorded = "2026-12-30T07:00:00Z"
  assert.equal(activeAt("Dec 31, 5pm (Asia/Seoul)", "2026-12-31T07:59:59Z", recorded), true)
  assert.equal(activeAt("Jan 1, 5pm (Asia/Seoul)", "2027-01-01T07:59:59Z", recorded), true)
  assert.equal(activeAt("Jan 1, 5pm (Asia/Seoul)", "2027-01-01T08:00:00Z", recorded), false)
})

// 반영하지 않은 봇 지적의 회신(declinedAnswer). 회신 본문은 merge-readiness-declined-answer.spec.ts 가, 큐까지의 흐름은 queue-gate.spec.ts 가 본다
test("반영하지 않음 회신은 그 지적을 물은 worker 의 질문에 코디네이터가 나중에 답한 것만 인정한다", () => {
  const [url, coordinator] = ["https://github.com/o/r/pull/7", "term_coordinator"]
  const decision = { finding: "PRRT_1", run: "run_1", question: "msg_q" }
  const asked = {
    id: "msg_q",
    thread_id: "msg_q",
    run_id: "run_1",
    sequence: 10,
    type: "question",
    from_handle: "dispatch:ctx_1",
    to_handle: "run:run_1",
    body: `결정: ${url} 봇 지적 PRRT_1 처리\n선택지:\n- 반영: 고친다\n- 반영하지 않음: 그대로 둔다`,
  }
  const reply = { id: "msg_a", thread_id: "msg_q", run_id: "run_1", sequence: 11, type: "status", from_handle: "run:run_1", to_handle: "dispatch:ctx_1", body: "반영하지 않음" }
  const judge = (question: object = {}, answer: object = {}, ...more: object[]) =>
    declinedAnswer([{ ...asked, ...question }, { ...reply, ...answer }, ...more.map((one) => ({ ...reply, ...one }))], coordinator, url, decision)
  assert.equal(judge(), "msg_a")
  const questions: [string, object][] = [
    ["질문이 아닌 메시지", { type: "status" }],
    ["다른 Run 의 질문", { run_id: "run_2" }],
    ["코디네이터가 아닌 곳에 보낸 질문", { to_handle: "dispatch:ctx_2" }],
    ["다른 스레드에 이어 단 질문", { thread_id: "msg_other" }],
    ["반영하지 않음을 고를 수 없는 질문", { body: asked.body.replace("- 반영하지 않음: 그대로 둔다", "- 나중에: 미룬다") }],
    ["순서를 모르는 질문", { sequence: null }],
  ]
  for (const [name, over] of questions) assert.equal(judge(over), null, name)
  // 코디네이터가 스스로 묻고 답한 것은 worker 의 판단을 거치지 않았다
  for (const from_handle of ["run:run_1", coordinator, ""]) assert.equal(judge({ from_handle }, { to_handle: from_handle }), null, `물은 쪽 ${from_handle}`)
  const answers: [string, object][] = [
    ["다른 Run 의 회신", { run_id: "run_2" }],
    ["상태 보고가 아닌 메시지", { type: "question" }],
    ["질문보다 앞선 회신", { sequence: 9 }],
    ["순서를 모르는 회신", { sequence: "11" }],
    ["번호 꼴이 다른 회신", { id: "msg_a\nBOT-FINDING-DECLINED" }],
  ]
  for (const [name, over] of answers) assert.equal(judge({}, over), null, name)
  // 읽은 순서와 상관없이 가장 늦은 회신을 따른다
  assert.equal(judge({}, { id: "msg_new", sequence: 12, body: "반영" }, {}), null)
  assert.equal(judge({}, {}, { id: "msg_new", sequence: 12, body: "반영" }), null)
})

// 공개 지식 경로(docs/knowledge/public/)의 검사. 합친 결과의 규칙은 lib/records/knowledge-public-merge.spec.ts 가 본다
test("공개 지식을 받거나 공개 경로가 있거나 설정을 읽지 못하는 저장소만 공개 지식 검사를 켠다", (t) => {
  const repo = migrationRepo(t)
  const on = (config: unknown) => {
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify(config))
    return readiness(github(), gitOnly(), () => readinessPolicy(repo, {}).publicKnowledge)
  }
  assert.equal(on({}), false)
  assert.equal(on({ knowledge: { public_sources: [] } }), false)
  assert.equal(on({ knowledge: { public_sources: ["o/r"] } }), true)
  assert.equal(on({ knowledge: { public_source: ["o/r"] } }), true, "모르는 키가 있어 절을 읽지 못했다")
  mkdirSync(join(repo, "docs", "knowledge", "public"), { recursive: true })
  assert.equal(on({}), true)
})

test("공개 지식 경로를 바꾼 PR 은 base 나 HEAD 를 받지 못하거나 base 커밋을 읽지 못하면 통과하지 않는다", async (t) => {
  const repo = migrationRepo(t)
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ knowledge: { public_sources: ["o/r"] } }))
  const judge = async (rules: Parameters<typeof gitOnly>[0]) => {
    const memory = github({}, [{ filename: "docs/knowledge/public/a.md", previous_filename: null, status: "modified" }])
    const got = await readiness(memory, gitOnly(rules), () => checkReadiness(target(repo), { scope: "light", only: ["public"] }))
    return got.reasons.map((r) => [r.kind, r.text])
  }
  assert.deepEqual(await judge([{ args: ["fetch"], code: 128, stderr: "fatal: 접속하지 못했다" }, { code: 0 }]), [
    ["lookup", "공개 지식 검사에 필요한 base 나 HEAD 를 받지 못했다: fatal: 접속하지 못했다"],
  ])
  assert.deepEqual(await judge([{ args: ["rev-parse"], code: 1 }, { code: 0 }]), [["lookup", "공개 지식 검사에 필요한 base 커밋을 읽지 못했다"]])
})

test("이유와 알림 줄에 옮긴 글의 비공개 낱말은 가려서 돌려준다", async (t) => {
  const repo = setup(t)
  const words = join(repo, "words.txt")
  writeFileSync(words, "secretbox\n")
  process.env.ORCH_PRIVATE_WORDS = words
  const known: Known = { localWork: { ok: true, value: { path: "/work/secretbox/wt", state: "abc", ahead: 1, files: 0 } } }
  const ask = (over: Partial<Parameters<typeof checkReadiness>[1]> = {}) => readiness(github(), gitOnly(), () => checkReadiness(target(repo), { scope: "light", only: ["local"], ...over }, { known }))
  const [reason] = (await ask()).reasons
  assert.match(reason.text, /\/work\/\*\*\*\/wt/)
  const { notes } = await ask({ allowLocal: [{ state: "abc", reason: "secretbox 메모만 고쳤다" }] })
  assert.deepEqual(notes, ["LOCAL-WORK-ACK #7 abc *** 메모만 고쳤다"])
})

// 낱말 목록만 바꿔 같은 물음을 두 번 판정한다. plain 은 목록이 없을 때, masked 는 words 를 적었을 때다
async function withAndWithoutWords(t: Parameters<typeof tempDir>[1], words: string[], ask: Parameters<typeof checkReadiness>[1], known: Known, config: object = {}) {
  const repo = migrationRepo(t)
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify(config))
  const judge = () => readiness(github(), gitOnly(), () => checkReadiness(target(repo), ask, { known }))
  const plain = await judge()
  process.env.ORCH_PRIVATE_WORDS = join(repo, "words.txt")
  writeFileSync(process.env.ORCH_PRIVATE_WORDS, words.map((word) => `${word}\n`).join(""))
  return { plain, masked: await judge() }
}

test("자동 머지가 기다리는 문구에서도 비공개 낱말을 가리고, 낱말이 없으면 문구를 그대로 둔다", async (t) => {
  const known: Known = { verification: { ok: true, value: [choice(7)] }, localWork: { ok: true, value: { path: "/work/secretbox/wt", state: "abc", ahead: 1, files: 0 } } }
  const ask = { scope: "light", auto: { attempted: false }, only: ["local"] } as const
  const { plain, masked } = await withAndWithoutWords(t, ["secretbox"], { ...ask, only: [...ask.only] }, known)
  const text = "PR #7 의 로컬 워크트리에 PR 에 없는 커밋 1개가 있다(상태 abc, /work/secretbox/wt)"
  assert.deepEqual(plain.reasons, [{ code: "local-work", kind: "local", stage: "ready", text, wait: text }])
  const shown = text.replace("secretbox", "***")
  assert.deepEqual(masked.reasons, [{ code: "local-work", kind: "local", stage: "ready", text: shown, wait: shown }])
})

test("이유의 할 일에서도 비공개 낱말을 가리되 코드가 비교하는 code, kind, stage 는 그대로 둔다", async (t) => {
  const known: Known = { verification: { ok: false, error: "/work/secretbox/7.json 을 읽지 못했다" } }
  const { plain, masked } = await withAndWithoutWords(t, ["secretbox", "verification"], { scope: "light", only: ["verification"] }, known)
  const [before, after] = [plain.reasons[0], masked.reasons[0]]
  assert.equal(before.next, "`orch verification status 7`")
  assert.deepEqual(after, {
    code: "verification-lookup",
    kind: "verification",
    stage: "merge",
    text: "/work/***/7.json 을 읽지 못했다",
    wait: "/work/***/7.json 을 읽지 못했다",
    next: "`orch *** status 7`",
  })
  assert.deepEqual([after.code, after.kind, after.stage], [before.code, before.kind, before.stage])
})

test("루프가 로그에 적는 리뷰 통과 근거에서도 비공개 낱말을 가린다", async (t) => {
  const known: Known = { reviewRollup: { ok: true, value: [{ __typename: "CheckRun", name: "secretbox-review", status: "COMPLETED", conclusion: "SUCCESS" }] } }
  const { plain, masked } = await withAndWithoutWords(t, ["secretbox"], { scope: "light", only: ["review"] }, known, { queue: { auto_review: { review_checks: ["secretbox-review"] } } })
  assert.match(String(plain.basis), /secretbox-review/)
  assert.deepEqual([masked.reasons, masked.basis], [[], plain.basis?.replaceAll("secretbox", "***")])
})

test("규칙이 더할 필수 체크는 라벨이나 바뀐 파일을 읽지 못하면 빈 목록이 아니라 실패로 알린다", async (t) => {
  const repo = setup(t)
  const rules: Parameters<typeof ruleRequiredChecks>[1] = [
    { label: "full", paths: null, require: ["e2e"] },
    { label: "db", paths: [/^db\//], require: ["migration"] },
    { label: null, paths: [/^web\//], require: ["web"] },
  ]
  const read = (pr: PrFacts, files: unknown[] | undefined, only = rules) => {
    const memory = github(pr, files)
    return readiness(memory, gitOnly(), () => ruleRequiredChecks(target(repo), only)).then((got) => ({ got, calls: portCalls(memory) }))
  }
  const file = (filename: string) => ({ filename, previous_filename: null, status: "modified" })
  const labels = (...names: string[]) => ({ labels: names.map((name) => ({ name })) }) as PrFacts
  assert.deepEqual((await read(labels("full"), [file("web/a.ts")])).got, { ok: true, value: ["e2e", "web"], head: HEAD })
  assert.deepEqual((await read(labels("db"), [file("db/V1__a.sql")])).got, { ok: true, value: ["migration"], head: HEAD })
  assert.deepEqual((await read({ labels: null } as never, [])).got, { ok: false, error: "PR 라벨 조회 실패" })
  assert.deepEqual((await read(labels("full"), [{ filename: 3 }])).got, { ok: false, error: "통합 테스트 대상 파일 조회 실패" })
  // 경로 규칙의 라벨이 없으면 파일을 읽지 않고, 규칙이 없으면 아무것도 읽지 않는다
  const [byLabel, byPath] = [rules.slice(0, 2), rules.slice(2)]
  assert.deepEqual((await read(labels("full"), undefined, byLabel)).calls, ["pulls.view labels,headRefOid"])
  assert.deepEqual((await read({}, [file("web/a.ts")], byPath)).calls, ["pulls.files"])
  assert.deepEqual(await read({}, undefined, []), { got: { ok: true, value: [] }, calls: [] })
})

// 실패한 리뷰 체크를 한도로 잘못 보면 리뷰 없이 머지할 수 있다. 큐까지의 흐름은 queue/review-bot-quota.spec.ts 가 본다
const LIMIT = { output: { title: "You've hit your weekly limit · resets 5pm (UTC)" } }
const jobUrl = (run: number, job: number, slug = "o/r") => `https://github.com/${slug}/actions/runs/${run}/job/${job}`
const statusRow = { context: "claude-review", state: "FAILURE", targetUrl: "https://github.com/o/r/actions/runs/10" }
const jobRow = (name: string, run: number, job: number, slug?: string) => ({ name, conclusion: "FAILURE", detailsUrl: jobUrl(run, job, slug) })

function quotaNames(rows: Record<string, unknown>[], change: (state: MemoryGitHub["state"]) => void = () => {}): string[] {
  forgetRunMemo()
  const memory = github()
  memory.state.checkRuns["20"] = LIMIT
  change(memory.state)
  return withGitHub(memory, () => readReviewQuotaDetail("/repo", "github.com", "o/r", rows)).names
}

test("커밋 상태로 남은 리뷰 실패는 같은 저장소와 같은 실행의 그 리뷰 job 이 한도로 실패했을 때만 한도로 본다", () => {
  assert.deepEqual(quotaNames([statusRow, jobRow("claude-review-run", 10, 20)]), ["claude-review", "claude-review-run"])
  // 같은 실행의 다른 job 이 한도로 실패해도 이 리뷰의 근거가 아니다
  assert.deepEqual(quotaNames([statusRow, jobRow("summary", 10, 20)]), ["summary"])
  assert.deepEqual(quotaNames([{ ...statusRow, targetUrl: "https://github.com/fork/r/actions/runs/10" }, jobRow("claude-review-run", 10, 20)]), ["claude-review-run"])
  const job = { name: "claude-review", conclusion: "failure", html_url: jobUrl(10, 20) }
  const listed = (jobs: object[], total = jobs.length) => quotaNames([statusRow], (state) => (state.runJobs["10"] = { jobs, total_count: total }))
  assert.deepEqual(listed([job]), ["claude-review"])
  assert.deepEqual(listed([{ ...job, name: "summary" }]), [])
  assert.deepEqual(listed([{ ...job, conclusion: "success" }]), [])
  assert.deepEqual(listed([{ ...job, html_url: jobUrl(11, 20) }]), [])
  assert.deepEqual(listed([job], 2), [], "job 목록이 잘렸다")
})

test("앞 실행의 리뷰 job 실패는 같은 workflow 의 더 새 실행이 한도로 실패했을 때만 한도로 본다", () => {
  const rerun = (over: { run?: number; workflow?: number; second?: object } = {}) =>
    quotaNames([{ ...statusRow, targetUrl: `https://github.com/o/r/actions/runs/${over.run ?? 10}` }, jobRow("claude-review-run", 9, 19)], (state) => {
      const run = over.run ?? 10
      state.checkRuns["19"] = { output: { title: "Review found problems" } }
      state.jobLogs["19"] = "review failed"
      state.checkRuns["21"] = { output: { title: "Review found problems" } }
      state.jobLogs["21"] = "review failed"
      const job = { name: "claude-review", conclusion: "failure", html_url: jobUrl(run, 20) }
      const jobs = over.second ? [job, over.second] : [job]
      state.runJobs[String(run)] = { jobs, total_count: jobs.length }
      state.runs["9"] = { workflow_id: 1 }
      state.runs[String(run)] = { workflow_id: over.workflow ?? 1 }
    })
  assert.deepEqual(rerun(), ["claude-review", "claude-review-run"])
  assert.deepEqual(rerun({ run: 8 }), ["claude-review"], "더 오래된 실행이다")
  assert.deepEqual(rerun({ workflow: 2 }), ["claude-review"], "다른 workflow 의 실행이다")
  assert.deepEqual(rerun({ second: { name: "claude-review-run", conclusion: "failure", html_url: jobUrl(10, 21) } }), [], "새 실행의 다른 리뷰 job 은 한도가 아닌 이유로 실패했다")
})

test("이전 커밋의 리뷰 한도는 지금 HEAD 바로 앞에서부터 읽히는 실패 상태이고 해제 전일 때만 이어받는다", async (t) => {
  const repo = skipRepo(t, ["release-bot"])
  const [mid, old] = ["b".repeat(40), "c".repeat(40)]
  const [ago, soon] = [new Date(Date.now() - 60_000), new Date(Date.now() + 2 * 3_600_000).getUTCHours()]
  const LIMITED = { context: "claude-review", state: "failure", created_at: ago.toISOString(), target_url: jobUrl(10, 20) }
  const judge = async (over: object = {}, commits: unknown[] = [{ oid: old }, { oid: HEAD }]) => {
    forgetRunMemo()
    const memory = github({ statusCheckRollup: [], commits })
    memory.state.checkRuns["20"] = { output: { title: `You've hit your weekly limit · resets ${((soon + 11) % 12) + 1}${soon < 12 ? "am" : "pm"} (UTC)` } }
    memory.state.commitStatuses[old] = { statuses: [{ ...LIMITED, ...over }] }
    const got = await readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "full", only: ["review"] }, { known: { quotaCodexReview: { ok: true, value: true, head: HEAD } } }))
    return got.basis ?? got.reasons.map((r) => r.code).join()
  }
  assert.equal(await judge(), "review-quota claude-review")
  assert.equal(await judge({ state: "success" }), "review-missing")
  assert.equal(await judge({ created_at: null }), "review-missing")
  assert.equal(await judge({ created_at: new Date(Date.now() - 48 * 3_600_000).toISOString() }), "review-missing", "한도가 풀렸다")
  // 사이 커밋을 읽지 못하면 그 커밋의 리뷰가 있었는지 모른다
  assert.equal(await judge({}, [{ oid: old }, { oid: mid }, { oid: HEAD }]), "review-missing")
  assert.equal(await judge({}, [{ oid: old }, { oid: "abc" }, { oid: HEAD }]), "review-missing")
  assert.equal(await judge({}, [{ oid: HEAD }, { oid: old }, { oid: mid }]), "review-missing", "목록의 마지막 커밋이 지금 HEAD 가 아니다")
})

test("PR 이 비우는 경로는 지운 파일과 옮긴 파일의 옛 경로뿐이고, 상태나 옛 경로가 빠진 행이 있으면 모른다고 답한다", (t) => {
  const repo = setup(t)
  const row = (filename: string, status: string | null, previous_filename: string | null = null) => ({ filename, status, previous_filename })
  const vacated = (rows?: unknown[]) => readiness(github({}, rows), gitOnly(), () => readVacatedPaths(target(repo)))
  assert.deepEqual(vacated([row("a.sql", "removed"), row("b2.sql", "renamed", "b.sql"), row("c2.sql", "copied", "c.sql"), row("d.sql", "added"), row("e.sql", "modified")]), ["a.sql", "b.sql"])
  assert.equal(vacated([row("a.sql", "removed"), row("b.sql", null)]), null)
  assert.equal(vacated([row("a.sql", "removed"), row("b2.sql", "renamed")]), null)
  assert.equal(vacated(), null)
})

test("마이그레이션 번호 검사는 PR 파일을 읽지 못하면 막는다", async (t) => {
  const repo = migrationRepo(t)
  const memory = github().failNext("pulls.view", { kind: "exit", code: 1, stderr: "HTTP 502" })
  const got = await withGitHub(memory, () =>
    withRun(
      () => answer(),
      () => checkReadiness(target(repo), { scope: "light", only: ["migration"] }),
    ),
  )
  assert.deepEqual(
    got.reasons.map((reason) => reason.text),
    ["마이그레이션 파일 조회 실패"],
  )
})

test("HEAD 커밋이 로컬에 없으면 PR 의 출처에 맞는 ref 로 받고, 받은 뒤에도 없으면 검사를 통과시키지 않는다", async (t) => {
  const repo = setup(t)
  const judge = async (cross: boolean, found: boolean, fetchHead = 0) => {
    const asked: string[] = []
    let fetched = false
    const git: Runner = (argv) => {
      const ref = argv.at(-1) ?? ""
      if (argv.includes("cat-file")) return answer(found && fetched ? 0 : 1)
      if (!argv.includes("fetch") || !/^refs\/(pull|heads)\/[^:]*$/.test(ref)) return answer(argv.includes("fetch") ? 0 : 1)
      asked.push(ref)
      fetched = true
      return answer(fetchHead, "", fetchHead === 0 ? "" : "fatal: 접속하지 못했다")
    }
    const memory = github({}, [{ filename: "docs/knowledge/public/a.md", previous_filename: null, status: "modified" }])
    mkdirSync(join(repo, "docs", "knowledge", "public"), { recursive: true })
    const got = await withGitHub(memory, () => withRun(git, () => checkReadiness(target(repo, { cross }), { scope: "light", only: ["public"] })))
    return [asked, got.reasons.map((r) => r.text)]
  }
  assert.deepEqual(await judge(false, true), [["refs/heads/feat/x"], ["공개 지식 검사에 필요한 base 커밋을 읽지 못했다"]])
  assert.deepEqual(await judge(true, true), [["refs/pull/7/head"], ["공개 지식 검사에 필요한 base 커밋을 읽지 못했다"]])
  assert.deepEqual(await judge(false, false), [["refs/heads/feat/x"], ["공개 지식 검사에 필요한 base 나 HEAD 를 받지 못했다: HEAD 커밋을 찾지 못했다"]])
  assert.deepEqual(await judge(false, true, 128), [["refs/heads/feat/x"], ["공개 지식 검사에 필요한 base 나 HEAD 를 받지 못했다: fatal: 접속하지 못했다"]])
})

test("PR 을 만든 시각이 시각 꼴이 아니면 이슈 연결보다 먼저 연 PR 로 보지 않는다", async (t) => {
  const repo = issueRepo(t, "2026-12-07T00:00:00Z")
  const judge = async (createdAt: string, byRest?: string) => {
    const rest = byRest === undefined ? {} : { rest: { createdAt: () => byRest } as unknown as NonNullable<ReadOptions["rest"]> }
    const got = await readiness(github({ createdAt, body: "본문" }), gitOnly(), () => checkReadiness(target(repo), { scope: "light", only: ["issue"] }, rest))
    return got.reasons.map((r) => r.kind)
  }
  assert.deepEqual(await judge(""), ["lookup"])
  assert.deepEqual(await judge("2026-12-06T00:00:00Z", "2026-12-06T00:00:00Z"), [])
  // REST 로 읽은 시각이 깨졌으면 gh 로 다시 읽는다
  assert.equal((await judge("2026-12-08T00:00:00Z", "어제")).length, 1)
  assert.deepEqual(await judge("2026-12-06T00:00:00Z", "어제"), [])
})

test("보드 파일이 없으면 빈 보드이지만 읽지 못하면 이슈 연결을 확인할 수 없다고 알린다", (t) => {
  const repo = issueRepo(t, null)
  writeFileSync(join(repo, "board.json"), "{")
  const read = () => readiness(github(), gitOnly(), () => readReadinessBoard(repo))
  const broken = read()
  assert.equal(broken.ok, false)
  assert.match(broken.ok ? "" : broken.error, /^보드를 읽지 못했다: /)
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { board: join(repo, "none.json") } }))
  assert.deepEqual(read(), { ok: true, value: [] })
})

test("리뷰 한도의 확인 댓글은 쓰기 권한이 있는 사람이 지금 HEAD 에 남긴 것만 인정한다", async (t) => {
  const repo = skipRepo(t, ["release-bot"])
  const judge = async (body: string, author: object = { __typename: "User", login: "me" }, permission = "write") => {
    const memory = github()
    const comment = { id: "c", author, createdAt: "2026-01-02T00:00:00Z", body }
    const pr = { headRefOid: HEAD, state: "OPEN", isDraft: false, commits: { nodes: [{ commit: { oid: HEAD } }] } }
    memory.state.reviews["7"] = { pr, comments: [comment] }
    memory.state.permissions = { me: permission, "helper-bot": "write" }
    const rows = [{ name: "claude-review", status: "COMPLETED", conclusion: "FAILURE" }]
    const known: Known = { quotaCodexReview: { ok: true, value: true, head: HEAD }, reviewRollup: { ok: true, value: rows, head: HEAD }, reviewQuota: { ok: true, value: ["claude-review"] } }
    return (await readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "light", only: ["review"], requireQuotaConfirmation: true }, { known }))).reasons.map((r) => r.code)
  }
  const confirmed = `${reviewCapConfirmMarker(HEAD)} diff 를 확인했다`
  assert.deepEqual(await judge(confirmed), [])
  assert.deepEqual(await judge("diff 를 확인했다"), ["review-quota-unconfirmed"])
  assert.deepEqual(await judge(`${reviewCapConfirmMarker("b".repeat(40))} 앞 커밋을 확인했다`), ["review-quota-unconfirmed"])
  assert.deepEqual(await judge(confirmed, undefined, "read"), ["review-quota-unconfirmed"])
  assert.deepEqual(await judge(confirmed, { __typename: "Bot", login: "helper-bot" }), ["review-quota-unconfirmed"], "봇이 옮겨 적은 표지다")
})

test("체크와 충돌 여부 조회는 정한 횟수만큼만 되풀이하고, 충돌 계산이 끝나지 않았으면 다시 읽은 값으로 판정한다", async (t) => {
  const repo = setup(t)
  const judge = async (only: "ci" | "conflict", change: (memory: MemoryGitHub) => void) => {
    const memory = github({ mergeable: "UNKNOWN", statusCheckRollup: [{ name: "Build", status: "COMPLETED", conclusion: "SUCCESS" }] })
    change(memory)
    const naps: number[] = []
    const nap = async (seconds: number) => {
      // 끝없이 되풀이하면 여기서 끊는다
      if (naps.push(seconds) > 9) throw new Error("조회를 끝없이 되풀이한다")
    }
    const got = await readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "full", only: [only] }, { retries: 2, retrySeconds: 5, nap }))
    return [got.reasons.map((r) => r.kind), naps]
  }
  const failing = (method: "pulls.view" | "checks.rollup") => (memory: MemoryGitHub) => {
    for (let i = 0; i < 20; i++) memory.failNext(method, { kind: "exit", code: 1, stderr: "HTTP 502" })
  }
  assert.deepEqual(await judge("conflict", failing("pulls.view")), [["mergeable"], [5]])
  assert.deepEqual(await judge("ci", failing("checks.rollup")), [["lookup", "ci"], [5]])
  assert.deepEqual(await judge("conflict", (memory) => memory.onCall("pulls.view", 3, (state) => (state.prs["7"].mergeable = "MERGEABLE"))), [[], [20, 20]])
  assert.deepEqual(await judge("ci", (memory) => memory.failNext("checks.rollup", { kind: "exit", code: 1, stderr: "HTTP 502" })), [[], [5]])
})

test("성공한 Claude 게시 체크의 소진 경고는 같은 PR과 커밋의 Codex 검토가 있어야 통과한다", async (t) => {
  const repo = skipRepo(t, ["release-bot"])
  const name = "claude-review"
  const detailsUrl = jobUrl(10, 20)
  const warning = `Claude 사용량 소진 · PR #7 · ${HEAD} · 대체 요청 미발송`
  const judge = async (summary: string | null, reviewed = false, change: object = {}, log = "", manual = false, attempt: number | null = 2, conclusion = "success") => {
    const rows = ["Tests", "claude-review-prepare", name].map((name) => ({ name, status: "COMPLETED", conclusion: "SUCCESS", detailsUrl }))
    const memory = github({ statusCheckRollup: rows })
    const run = { id: 20, name, head_sha: HEAD, status: "completed", conclusion: "success", details_url: detailsUrl, app: { slug: "github-actions" }, output: { summary }, ...change }
    memory.state.checkRuns["20"] = run
    memory.state.jobs["20"] = { run_id: 10, run_attempt: attempt, name, head_sha: HEAD, conclusion: "success" }
    memory.state.runs["10"] = { path: ".github/workflows/claude-review.yml", run_attempt: 2, status: "completed", conclusion, head_sha: HEAD, event: "pull_request" }
    if (manual) {
      const base = "b".repeat(40)
      memory.state.runs["10"] = { path: ".github/workflows/claude-review.yml", run_attempt: 2, status: "completed", conclusion, head_sha: base, event: "workflow_dispatch" }
      memory.state.jobs["20"] = { run_id: 10, run_attempt: attempt, name, head_sha: base, conclusion: "success" }
      memory.state.rest[`repos/o/r/commits/${HEAD}/check-runs?check_name=claude-review&filter=all&per_page=100`] = { total_count: 1, check_runs: [{ ...run, id: 21 }] }
    }
    memory.state.jobLogs["20"] = `##[group]Run node scripts/pr/claude-review.ts publish .claude-review/result
  PR_NUMBER: 7
  REVIEW_HEAD: ${HEAD}
##[endgroup]
${log}
Post job cleanup.`
    const known: Known = { quotaCodexReview: { ok: true, value: reviewed, head: HEAD }, checks: { ok: true, value: rows, head: HEAD } }
    const result = await readiness(memory, gitOnly(), () => checkReadiness(target(repo), { scope: "full", only: ["ci", "review", "threads"] }, { known }))
    return result.reasons.map((r) => r.code)
  }
  assert.deepEqual(await judge(warning), ["review-blocked"])
  assert.deepEqual(await judge(warning, true), [])
  assert.deepEqual(await judge(warning.replace("미발송", "기존 기록 확인")), ["review-blocked"])
  assert.deepEqual(await judge("Claude 리뷰를 마쳤다"), [])
  assert.deepEqual(await judge(null, false, {}, "리뷰를 게시했다: https://github.com/o/r/pull/7#pullrequestreview-123"), [])
  const posted = "리뷰를 게시했다: https://github.com/o/r/pull/7#pullrequestreview-123"
  assert.deepEqual(await judge("실행 로그를 본다", false, {}, posted, true, 1, "failure"), ["lookup"], "재실행 준비 실패 뒤 이전 성공이 남았다")
  assert.deepEqual(await judge("실행 로그를 본다", false, {}, posted, true, 1), ["lookup"], "다른 시도에서 게시했다")
  assert.deepEqual(await judge("실행 로그를 본다", false, {}, posted, true, null), ["lookup"], "게시 시도를 모른다")
  assert.deepEqual(await judge("실행 로그를 본다", false, {}, posted, true, 2), [], "최신 시도에서 정상 게시했다")
  const marker = `orch-claude-review:v1 ${warning}`
  assert.deepEqual(await judge("Claude 리뷰를 마쳤다", false, {}, marker), ["review-blocked"])
  assert.deepEqual(await judge(null, true, {}, marker), [])
  assert.deepEqual(await judge("실행 로그를 본다", false, {}, marker, true), ["review-blocked"])
  assert.deepEqual(await judge(null, true, {}, marker + "\n인증 실패"), ["lookup"])
  assert.deepEqual(await judge(null, false, {}, "이미 리뷰한 커밋 뒤로 새로 볼 변경이 없어 모델을 부르지 않는다. 머지를 막는 앞 지적도 없다."), [])
  assert.deepEqual(await judge(null, true, {}, marker.replace("v1", "v2")), ["lookup"])
  assert.deepEqual(await judge(null, true, {}, "Post job cleanup.\n" + marker), ["lookup"])
  for (const bad of [null, "", "Claude 사용량 소진", warning.replace("#7", "#8"), warning.replace(HEAD, "b".repeat(40)), warning + "\n인증 실패", "알 수 없는 경고"]) {
    assert.deepEqual(await judge(bad, true), ["lookup"], String(bad))
  }
  for (const change of [{ app: { slug: "other" } }, { head_sha: "b".repeat(40) }, { conclusion: "failure" }, { output: null }, { details_url: jobUrl(11, 20) }]) {
    assert.deepEqual(await judge(warning, true, change), ["lookup"])
  }
})
