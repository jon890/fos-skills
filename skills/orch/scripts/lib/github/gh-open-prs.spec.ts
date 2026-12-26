// 열린 PR 목록 한 벌을 여러 조회가 나눠 쓰는지 본다. gh 와 git 은 가짜로 답하고 프로세스를 띄우지 않는다.
// 여러 프로세스가 동시에 부를 때 하나만 gh 를 실행하는 것은 잠금(운영체제의 mkdir)으로 본다. 여기서는 같은 프로세스에서 차례로 부른다

import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { openPrSelection, openPrSnapshotArgs, openPrSnapshotUse } from "./gh-open-prs.ts"
import { entryUsable } from "./gh-budget.ts"
import { withGhTick } from "./gh-tick.ts"
import { ghJson } from "./gh.ts"
import { PR_FIELDS as LOOP_PR_FIELDS } from "../../loop/steps/prs.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"

const row = (number: number, headRefName: string, baseRefName: string) => ({
  number,
  headRefName,
  baseRefName,
  title: `PR ${number}`,
  url: `https://github.com/o/r/pull/${number}`,
})

// gh 가짜. 받은 인자(gh 뒤)로 출력을 정한다. git 은 mem 이 있으면 그 가짜가, 없으면 저장소 밖으로 답한다
type Fake = { calls: string[][]; answer: (args: string[]) => string; mem?: MemoryGit; viewError?: string }

function runnerOf(fake: Fake) {
  return (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] === "git") {
      if (fake.mem) return fake.mem.run(argv.slice(1), { cwd: opts.cwd })
      return { code: 128, stdout: "", stderr: "fatal: not a git repository (or any of the parent directories): .git\n", timedOut: false }
    }
    if (argv[0] !== "gh") return refuse(argv, opts)
    fake.calls.push(argv.slice(1))
    if (fake.viewError && argv[2] === "view") return { code: 1, stdout: "", stderr: fake.viewError, timedOut: false }
    return { code: 0, stdout: fake.answer(argv.slice(1)), stderr: "", timedOut: false }
  }
}

async function invoke(fake: Fake, cwd: string, env: Record<string, string | undefined>, args: string[], fresh = false, inTick = false): Promise<unknown> {
  let got: unknown
  const read = () => {
    got = ghJson(args, { cwd, cache: !fresh })
    return 0
  }
  const result = await inProcess(() => (inTick ? withGhTick(async () => read()) : read()), { runner: runnerOf(fake), env: { GH: "gh", ...env } })
  assert.equal(result.code, 0, result.stderr)
  return got
}

test("서로 다른 워크트리에서 일반 목록과 head 및 base 조회를 해도 gh 는 한 번만 실행한다", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "orch-open-prs-")))
  const worktree = join(repo, "other")
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const mem = new MemoryGit()
  for (const args of [
    ["init", "-q"],
    ["commit", "-q", "-m", "initial", "--allow-empty"],
    ["worktree", "add", "-q", "--detach", worktree],
  ]) {
    const done = mem.run(["-C", repo, ...args])
    assert.equal(done.code, 0, done.stderr)
  }
  const fake: Fake = { calls: [], mem, answer: () => JSON.stringify([row(3, "fix", "main"), row(2, "feature", "release"), row(1, "feature", "main")]) }
  const env = { ORCH_DIR: undefined, ORCH_MACHINE_DIR: join(repo, "machine"), ORCH_GH_CACHE: "1", ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const actual = [
    await invoke(fake, repo, env, ["pr", "list", "--state", "open", "--limit", "2", "--json", "number,title"]),
    await invoke(fake, worktree, env, ["pr", "list", "--head", "feature", "--limit", "1", "--json", "number"]),
    await invoke(fake, worktree, env, ["pr", "list", "--base", "main", "--json", "number,baseRefName"]),
  ]
  assert.deepEqual(actual, [
    {
      ok: true,
      data: [
        { number: 3, title: "PR 3" },
        { number: 2, title: "PR 2" },
      ],
    },
    { ok: true, data: [{ number: 2 }] },
    {
      ok: true,
      data: [
        { number: 3, baseRefName: "main" },
        { number: 1, baseRefName: "main" },
      ],
    },
  ])
  assert.deepEqual(fake.calls, [openPrSnapshotArgs])
})

test("열린 PR 목록 한도 밖의 head 는 직접 찾고 판정 조회는 공유 목록을 건너뛴다", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "orch-open-prs-limit-")))
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const limit = Number(openPrSnapshotArgs[openPrSnapshotArgs.indexOf("--limit") + 1])
  const fields = openPrSnapshotArgs.at(-1)!
  let plainAnswer = '[{"number":42}]'
  const fake: Fake = {
    calls: [],
    answer: (args) => {
      if (args.includes(fields)) return JSON.stringify(Array.from({ length: limit }, (_, i) => row(i + 1, "other", "main")))
      if (args.includes("--head") && args.includes("feature")) return '[{"number":41}]'
      return plainAnswer
    },
  }
  const env = { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(repo, "machine"), ORCH_GH_CACHE: "1", ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const filtered = ["pr", "list", "--head", "feature", "--json", "number"]
  const plain = ["pr", "list", "--json", "number"]
  assert.deepEqual(await invoke(fake, repo, env, filtered), { ok: true, data: [{ number: 41 }] })
  assert.deepEqual(await invoke(fake, repo, env, plain, true), { ok: true, data: [{ number: 42 }] })
  plainAnswer = '[{"number":43}]'
  assert.deepEqual(await invoke(fake, repo, { ...env, ORCH_GH_CACHE: "0" }, plain), { ok: true, data: [{ number: 43 }] })
  assert.deepEqual(fake.calls, [openPrSnapshotArgs, filtered, plain, plain])
})

test("상주 루프의 열린 PR 조회는 공유 목록에서 고를 수 있는 필드만 써서 따로 gh 를 부르지 않는다", () => {
  assert.notEqual(openPrSelection(["pr", "list", "--state", "open", "--limit", "200", "--json", LOOP_PR_FIELDS]), null)
})

test("공유 목록 사용 방식: 캐시를 끈 열린 PR 조회는 틱 안에서만 그 틱 뒤에 받은 목록을 쓰고 틱 밖이나 캐시 옵션을 준 조회는 원래 인자로 조회한다", () => {
  const open = ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,headRefName"]
  assert.deepEqual(openPrSnapshotUse(open, {}, 60, undefined), { kind: "shared" })
  assert.deepEqual(openPrSnapshotUse(open, { cache: false }, 60, 1000), { kind: "tick", freshSince: 1000 })
  assert.equal(openPrSnapshotUse(open, { cache: false }, 60, undefined), null, "틱 밖의 캐시를 끈 조회는 새로 읽어야 한다")
  assert.equal(openPrSnapshotUse(open, { cache: false }, 0, 1000), null, "캐시를 끈 실행(ORCH_GH_CACHE=0)은 공유 목록을 쓰지 않는다")
  assert.equal(openPrSnapshotUse(open, { refresh: true }, 60, 1000), null)
  assert.equal(openPrSnapshotUse(["pr", "list", "--state", "merged", "--json", "number"], { cache: false }, 60, 1000), null, "종료 PR 목록은 공유 목록에서 고르지 않는다")
  assert.equal(openPrSnapshotUse(["pr", "list", "--base", "main", "--json", "number", "--jq", "length"], { cache: false }, 60, 1000), null, "공유 목록에서 고를 수 없는 인자(--jq)는 원래 조회한다")
})

test("캐시 파일 사용 판정: freshSince 를 주면 그 시각 뒤에 실행을 시작한 응답만 쓰고 받은 시각이 없는 옛 파일은 쓰지 않는다", () => {
  const result = { code: 0, stdout: "[]", stderr: "", timedOut: false }
  const entry = { expires: 2_000, fetched: 1_000, generation: "g", result }
  assert.equal(entryUsable(entry, "g", 1_500), true)
  assert.equal(entryUsable(entry, "g", 1_500, 1_000), true, "틱 시작과 같은 시각에 받은 응답은 쓴다")
  assert.equal(entryUsable(entry, "g", 1_500, 1_001), false, "틱 시작 전에 받은 응답은 쓰지 않는다")
  assert.equal(entryUsable({ expires: 2_000, generation: "g", result }, "g", 1_500, 1), false)
  assert.equal(entryUsable(entry, "h", 1_500), false, "쓰기로 세대가 바뀌면 쓰지 않는다")
  assert.equal(entryUsable(entry, "g", 2_000), false, "만료된 응답은 쓰지 않는다")
})

test("틱 안에서 캐시를 끈 열린 PR 조회 여럿은 틱 시작 뒤에 받은 공유 목록 하나를 나눠 쓰고 틱 전에 받은 목록은 다시 받는다", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "orch-open-prs-tick-")))
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const fields = openPrSnapshotArgs.at(-1)!
  const fake: Fake = {
    calls: [],
    answer: (args) => (args.includes(fields) ? JSON.stringify([row(2, "feature", "main"), row(1, "fix", "feature")]) : '[{"number":99}]'),
  }
  const env = { ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(repo, "machine"), ORCH_GH_CACHE: "1", ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const heads = ["pr", "list", "--state", "open", "--limit", "1000", "--json", "baseRefName,headRefName"]
  const numbers = ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,headRefName"]
  const merged = ["pr", "list", "--state", "merged", "--head", "feature", "--json", "number"]
  // 틱 전에 공유 목록을 받아 둔다(TTL 안)
  await invoke(fake, repo, env, numbers)
  await new Promise((resolve) => setTimeout(resolve, 5))
  let tickResults: unknown[] = []
  const done = await inProcess(
    () =>
      withGhTick(async () => {
        tickResults = [heads, numbers, merged].map((args) => ghJson(args, { cwd: repo, cache: false }))
        return 0
      }),
    { runner: runnerOf(fake), env: { GH: "gh", ...env } },
  )
  assert.equal(done.code, 0, done.stderr)
  assert.deepEqual(tickResults, [
    {
      ok: true,
      data: [
        { baseRefName: "main", headRefName: "feature" },
        { baseRefName: "feature", headRefName: "fix" },
      ],
    },
    {
      ok: true,
      data: [
        { number: 2, headRefName: "feature" },
        { number: 1, headRefName: "fix" },
      ],
    },
    { ok: true, data: [{ number: 99 }] },
  ])
  // 틱 밖의 캐시를 끈 조회는 원래 인자로 새로 읽는다
  assert.deepEqual(await invoke(fake, repo, env, heads, true), { ok: true, data: [{ number: 99 }] })
  assert.deepEqual(fake.calls, [openPrSnapshotArgs, openPrSnapshotArgs, merged, heads], "틱 안에서는 공유 목록을 한 번만 다시 받아야 한다")
})

// gh pr list 는 PR 마다 체크를 100개까지만 주고 gh pr view 는 모두 준다
function checkServer(total: number, view?: (args: string[]) => string): Fake {
  const checks = Array.from({ length: total }, (_, i) => ({ __typename: "CheckRun", name: `check-${i}`, status: "COMPLETED", conclusion: i === 100 ? "FAILURE" : "SUCCESS" }))
  const facts = (number: number, count: number) => ({ ...row(number, `b${number}`, "main"), headRefOid: "old", statusCheckRollup: number === 2 ? checks.slice(0, count) : [] })
  const pick = (value: Record<string, unknown>, args: string[]) => Object.fromEntries((args.at(-1) ?? "").split(",").map((field) => [field, value[field]]))
  return {
    calls: [],
    answer: (args) =>
      args[1] === "list" ? JSON.stringify([facts(2, 100), facts(1, 0)].map((one) => pick(one, args))) : (view?.(args) ?? JSON.stringify({ headRefOid: "new", statusCheckRollup: checks })),
  }
}

const cacheEnv = (repo: string) => ({ ORCH_DIR: join(repo, ".orch"), ORCH_MACHINE_DIR: join(repo, "machine"), ORCH_GH_CACHE: "1", ORCH_GH_CACHE_TTL_SECONDS: undefined })
const VIEW = ["pr", "view", "2", "--json", "statusCheckRollup,headRefOid"]
type Row = { number: number; headRefOid?: string; statusCheckRollup: { conclusion: string }[] }

test("열린 PR 목록의 체크가 100개에서 잘리면 그 PR 의 체크를 모두 다시 읽어 뒤쪽 실패를 놓치지 않는다", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "orch-open-prs-checks-")))
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const args = ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,headRefOid,statusCheckRollup"]
  // 공유 목록, 틱 안의 새 조회, 틱 밖의 새 조회(원래 인자)
  for (const [name, fresh, inTick, list] of [
    ["shared", false, false, openPrSnapshotArgs],
    ["tick", true, true, openPrSnapshotArgs],
    ["direct", true, false, args],
  ] as const) {
    const fake = checkServer(101)
    const got = (await invoke(fake, repo, cacheEnv(join(repo, name)), [...args], fresh, inTick)) as { ok: boolean; data: Row[] }
    assert.equal(got.ok, true, name)
    assert.deepEqual(fake.calls, [list, VIEW], name)
    // 다시 읽은 체크는 그 응답의 HEAD 것이다
    assert.equal(got.data[0].headRefOid, "new", name)
    assert.equal(got.data[0].statusCheckRollup.length, 101, name)
    assert.equal(got.data[0].statusCheckRollup.at(-1)?.conclusion, "FAILURE", name)
    assert.deepEqual(got.data[1], { number: 1, headRefOid: "old", statusCheckRollup: [] }, name)
  }
})

test("잘리지 않은 체크와 체크를 묻지 않은 조회는 다시 읽지 않는다", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "orch-open-prs-checks-")))
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const args = ["pr", "list", "--state", "open", "--json", "number,statusCheckRollup"]
  const few = checkServer(99)
  assert.equal(((await invoke(few, repo, cacheEnv(join(repo, "few")), args)) as { ok: boolean }).ok, true)
  assert.deepEqual(few.calls, [openPrSnapshotArgs])
  const unasked = checkServer(101)
  assert.deepEqual(await invoke(unasked, repo, cacheEnv(join(repo, "unasked")), ["pr", "list", "--state", "open", "--json", "number"]), { ok: true, data: [{ number: 2 }, { number: 1 }] })
  assert.deepEqual(unasked.calls, [openPrSnapshotArgs])
})

test("잘린 체크를 다시 읽지 못하면 한 번 더 읽고, 그래도 못 읽거나 연결 실패나 한도면 목록 조회를 실패로 돌려준다", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "orch-open-prs-checks-")))
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const args = ["pr", "list", "--state", "open", "--json", "number,headRefOid,statusCheckRollup"]
  const read = async (name: string, fake: Fake) => (await invoke(fake, repo, cacheEnv(join(repo, name)), args)) as { ok: boolean; data: Row[]; error?: string }
  // 한 번만 실패하면 다시 읽은 체크를 쓴다
  const once = checkServer(101)
  let views = 0
  const passing = once.answer
  once.answer = (args) => (args[1] === "view" && ++views === 1 ? "" : passing(args))
  const got = await read("once", once)
  assert.equal(got.ok, true)
  assert.equal(got.data[0].statusCheckRollup.length, 101)
  assert.match(
    (
      await read(
        "broken",
        checkServer(101, () => "{}"),
      )
    ).error ?? "",
    /PR 2 의 체크를 모두 읽지 못했다: 응답을 읽을 수 없다/,
  )
  const http = { ...checkServer(101), viewError: "HTTP 502: Bad Gateway (https://api.github.com/graphql)\n" }
  const failed = await read("http", http)
  assert.equal(failed.ok, false)
  assert.match(failed.error ?? "", /PR 2 의 체크를 모두 읽지 못했다: HTTP 502/)
  assert.deepEqual(http.calls, [openPrSnapshotArgs, VIEW, VIEW])
  for (const [name, viewError] of [
    ["offline", "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n"],
    ["limit", "HTTP 403: API rate limit exceeded\n"],
  ]) {
    const fake = { ...checkServer(101), viewError }
    assert.equal((await read(name, fake)).ok, false, name)
    assert.deepEqual(
      fake.calls.filter((args) => args[1] === "view"),
      [VIEW],
      name,
    )
  }
})
