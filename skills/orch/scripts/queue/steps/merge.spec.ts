// 머지 직전에 PR 브랜치를 받다가 다른 프로세스와 ref 잠금이 부딪히거나 이름이 같은 태그가 있어도 큐가 PR 을 빼지 않는지,
// 앞 PR 이 먼저 머지돼 같은 파일이 바뀌면 겹침 검사가 뒤 PR 을 막는지, 머지한 뒤 이름이 같은 원격 태그를 남기고 브랜치만 지우는지 본다.
// 한도를 기다린 뒤의 재판정, 머지 결과의 기록, 원격 브랜치 정리의 조건도 여기서 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 프로세스를 띄우지 않는다.
import { withReviewSource } from "../../lib/pr/fallback-review.ts"
import { evidence, skippedRetry, trust } from "../../../tests/fixtures/fallback-review.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { FAKE_GIT } from "../../../tests/fixtures/queue-fake-git.ts"
import { addToRecord, choice, recordEvents, recordFile } from "../../../tests/fixtures/verification-events.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import { both, CI, ok, pr, stepsWorld } from "../../../tests/helpers/queue-steps.ts"
import { queueIn, shell } from "../../../tests/helpers/queue-world.ts"
import type { HookFake } from "../../../tests/helpers/queue-world.ts"
import { ConfigError } from "../../lib/config.ts"
import { stopChildren } from "../../lib/proc.ts"
import type { RunResult } from "../../lib/proc.ts"
import { deleteBranch } from "./merge.ts"
import type { StepContext, StepState } from "./model.ts"
import { fakeWaits } from "../../../tests/helpers/fake-waits.ts"

const HEAD = "a".repeat(40)
const LOCK_LOST = `error: cannot lock ref 'refs/remotes/origin/feat': is at ${"1".repeat(40)} but expected ${"2".repeat(40)}`

// PR 하나를 머지하는 큐. PR 브랜치를 받는 fetch 는 앞의 failures 번을 stderr 로 끝낸다.
// 원격에 이름이 같은 태그가 있는 것으로 본다. 실제 git 처럼 refs/heads/ 로 받아야 origin/feat 이 PR 의 HEAD 로 옮겨 간다
async function merge(t: TestContext, failures: number, stderr: string) {
  const dir = tempDir("queue-fetch-", t)
  mkdirSync(join(dir, ".orch"))
  writeFileSync(join(dir, ".orch", "config.json"), "{}")
  const stateFile = join(dir, "state.json")
  const tries = join(dir, "fetches.txt")
  const pr = {
    state: "OPEN",
    headRefOid: HEAD,
    headRefName: "feat",
    baseRefName: "main",
    url: "https://git.example.com/owner/repo/pull/1",
    isCrossRepository: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }],
    mergeCommit: { oid: "c".repeat(40) },
  }
  writeFileSync(stateFile, JSON.stringify({ 1: pr }))
  const git = `if (process.argv[2] === 'fetch' && process.argv.at(-1) === 'refs/heads/feat') {
    const files = require('node:fs')
    files.appendFileSync(${JSON.stringify(tries)}, '.')
    if (files.readFileSync(${JSON.stringify(tries)}, 'utf8').length <= ${failures}) {
      files.writeSync(2, ${JSON.stringify(`${stderr}\n`)})
      process.exit(1)
    }
    const state = JSON.parse(files.readFileSync(process.env.FAKE_STATE, 'utf8'))
    files.writeFileSync(process.env.FAKE_STATE, JSON.stringify({ ...state, _remote_head: ${JSON.stringify(HEAD)} }))
  }
  ${FAKE_GIT}`
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FAKE_STATE: stateFile,
    FAKE_LOG: join(dir, "calls.txt"),
    FAKE_REMOTE_HEAD: "b".repeat(40),
    MERGE_QUEUE_FAKE_GIT: "",
    MERGE_QUEUE_SLEEP_SCALE: "0",
    ORCH_GH_CACHE: "0",
  }
  delete env.ORCH_DIR
  delete env.GH
  const done = await queueIn(["--repo", dir, "--threads-cmd", "echo 0", "--no-sweep", "1"], env, { git, bash: shell() })
  return { ...done, fetches: existsSync(tries) ? readFileSync(tries, "utf8").length : 0 }
}

test("PR 브랜치와 이름이 같은 태그가 있어도 머지 직전에 브랜치를 받아 머지한다", async (t) => {
  const r = await merge(t, 0, "")
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.equal(r.fetches, 1)
})

test("머지 직전의 PR 브랜치 fetch 가 ref 잠금 충돌로 실패하면 다시 받아 머지한다", async (t) => {
  const waits = fakeWaits(t)
  const r = await merge(t, 2, LOCK_LOST)
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^QUEUE-DONE$/m)
  assert.equal(r.fetches, 3)
  assert.deepEqual(waits, [100, 200])
})

test("머지 직전의 PR 브랜치 fetch 가 다른 이유로 실패하면 되풀이하지 않고 멈춘다", async (t) => {
  const r = await merge(t, 1, "fatal: couldn't find remote ref refs/heads/feat")
  assert.match(r.stdout, /1 원격 브랜치 fetch 실패/)
  assert.equal(r.fetches, 1)
})

const LINES = "1\n2\n3\n4\n5\n"

// main 에서 함께 갈라져 a.txt 를 바꾼 PR 1 과 2 를 --require-up-to-date 없이 차례로 거는 큐. git 은 메모리 모델이 실제 커밋으로 답한다.
// GitHub 의 머지는 PR 1 의 after-merge 자리에서 origin/main 을 PR 1 의 커밋으로 옮겨 흉내 낸다. 두 PR 은 a.txt 의 서로 다른 끝을 바꿔 충돌하지 않는다.
// 메모리 git 은 한 파일 안의 변경을 합치지 못해, 사본에서 합치는 명령은 성공했다고만 답한다.
// setUp 은 큐가 돌기 전에 저장소를 바꾸고 핸들러와 가짜를 정한다. answer 가 값을 돌려준 git 호출은 메모리 모델로 가지 않는다
type Git = (...call: string[]) => string
type EditPr = (n: string, change: object) => void
type World = { prs?: Record<string, object>; hooks?: Record<string, HookFake>; answer?: (args: string[], run: () => RunResult) => RunResult | undefined }

async function mergeTwo(t: TestContext, args: string[], setUp: (git: Git, editPr: EditPr) => World = () => ({}), keepBranch = true) {
  const dir = tempDir("queue-two-", t)
  const repo = join(dir, "repo")
  const model = new MemoryGit()
  memoryLoopRepo(model, repo, { "a.txt": LINES })
  const git: Git = (...call) => must(model, call, repo).trim()
  const prs: Record<string, unknown> = {}
  for (const n of [1, 2]) {
    git("checkout", "-q", "-b", `feat-${n}`, "main")
    writeFileSync(join(repo, "a.txt"), n === 1 ? `feat-1\n${LINES}` : `${LINES}feat-2\n`)
    git("add", "-A")
    git("commit", "-q", "-m", `feat-${n}`)
    git("push", "-q", "origin", `feat-${n}`)
    prs[n] = {
      state: "OPEN",
      headRefOid: git("rev-parse", "HEAD"),
      headRefName: `feat-${n}`,
      baseRefName: "main",
      url: `https://git.example.com/owner/repo/pull/${n}`,
      isCrossRepository: false,
      mergeable: "MERGEABLE",
      statusCheckRollup: [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }],
      mergeCommit: { oid: "c".repeat(40) },
    }
  }
  git("checkout", "-q", "main")
  // PR 과 겹치지 않는 변경이 기준 브랜치에 들어올 때 쓴다
  git("checkout", "-q", "-b", "other", "main")
  writeFileSync(join(repo, "b.txt"), "other\n")
  git("add", "-A")
  git("commit", "-q", "-m", "other")
  git("checkout", "-q", "main")
  const stateFile = join(dir, "state.json")
  const editPr: EditPr = (n, change) => {
    const state = JSON.parse(readFileSync(stateFile, "utf8"))
    writeFileSync(stateFile, JSON.stringify({ ...state, [n]: { ...state[n], ...change } }))
  }
  const { prs: changed = {}, hooks = {}, answer } = setUp(git, editPr)
  for (const [n, change] of Object.entries(changed)) Object.assign(prs[n] as object, change)
  const log = join(dir, "calls.txt")
  writeFileSync(stateFile, JSON.stringify(prs))
  const all: Record<string, HookFake> = {
    "after-merge.ts": (input) => {
      if (String(JSON.parse(input).pr.number) === "1") git("push", "-q", "origin", "feat-1:main")
      return { code: 0 }
    },
    ...hooks,
  }
  mkdirSync(join(repo, ".orch", "hooks"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), "{}")
  for (const file of Object.keys(all)) writeFileSync(join(repo, ".orch", "hooks", file), "")
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_STATE: stateFile, FAKE_LOG: log, TMPDIR: dir, MERGE_QUEUE_FAKE_GIT: "", MERGE_QUEUE_SLEEP_SCALE: "0", ORCH_GH_CACHE: "0" }
  delete env.ORCH_DIR
  delete env.GH
  let baseReads = 0
  const done = await queueIn(
    ["--repo", repo, "--threads-cmd", "echo 0", "--no-sweep", ...(keepBranch ? ["--keep-branch"] : []), ...args],
    env,
    {
      git: (argv, opts) => {
        const call = argv.slice(1)
        baseReads += Number(call[0] === "ls-remote" && call.at(-1) === "refs/heads/main")
        if (call.includes("merge") && call.includes("--no-edit")) return { code: 0, stdout: "", stderr: "", timedOut: false }
        const run = () => model.run(call, opts)
        return answer?.(call, run) ?? run()
      },
      bash: shell(),
    },
    { hooks: all },
  )
  const merged = [...readFileSync(log, "utf8").matchAll(/^pulls\.merge (\d+) /gm)].map((found) => found[1])
  const remote = git("ls-remote", "origin")
    .split("\n")
    .map((row) => row.split("\t")[1])
  return { ...done, merged, baseReads, remote, text: done.stdout + done.stderr }
}

test("--require-up-to-date 가 없어도 --stop-on-overlap 이면 앞 PR 이 먼저 머지돼 같은 파일이 바뀐 뒤 PR 을 막는다", async (t) => {
  const r = await mergeTwo(t, ["--stop-on-overlap", "1", "2"])
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(r.merged, ["1"], r.text)
  assert.match(r.stdout, /^STOP 2 겹침: a\.txt/m)
})

test("--require-up-to-date 가 없어도 verify-merged 핸들러가 있으면 앞 PR 의 변경과 합친 사본에서 뒤 PR 을 검사한다", async (t) => {
  const seen: { pr: string; overlap: string[] }[] = []
  const r = await mergeTwo(t, ["1", "2"], () => ({
    hooks: {
      "verify-merged.ts": (input) => {
        const { pr, overlap_files } = JSON.parse(input)
        seen.push({ pr: String(pr.number), overlap: overlap_files })
        return { code: 1 }
      },
    },
  }))
  assert.deepEqual(seen, [{ pr: "2", overlap: ["a.txt"] }], r.text)
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(r.merged, ["1"], r.text)
})

const MOVED = /판정한 뒤 base\(main\) 가 움직였다\. 새로 들어온 변경으로 다시 판정한다/g

// PR 2 의 겹침을 판정한 뒤 before-merge 가 도는 동안 branch 를 기준 브랜치에 올린다. 부른 횟수를 calls 에 센다
const moveBase =
  (git: Git, branch: string, calls: string[]): HookFake =>
  (input) => {
    calls.push(String(JSON.parse(input).pr.number))
    git("push", "-q", "origin", `${branch}:main`)
    return { code: 0 }
  }

test("겹침을 판정한 뒤 기준 브랜치에 같은 파일의 변경이 들어오면 다시 판정해 막는다", async (t) => {
  const calls: string[] = []
  const r = await mergeTwo(t, ["--stop-on-overlap", "2"], (git) => ({ hooks: { "before-merge.ts": moveBase(git, "feat-1", calls) } }))
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(calls, ["2"])
  assert.deepEqual(r.merged, [], r.text)
  assert.match(r.stdout, /^STOP 2 겹침: a\.txt/m)
})

test("겹침을 판정한 뒤 기준 브랜치에 같은 파일의 변경이 들어오면 verify-merged 를 내고 실패하면 막는다", async (t) => {
  const seen: string[][] = []
  const r = await mergeTwo(t, ["2"], (git) => ({
    hooks: {
      "before-merge.ts": moveBase(git, "feat-1", []),
      "verify-merged.ts": (input) => {
        seen.push(JSON.parse(input).overlap_files)
        return { code: 1 }
      },
    },
  }))
  assert.deepEqual(seen, [["a.txt"]], r.text)
  assert.equal(r.code, 1, r.text)
  assert.deepEqual(r.merged, [], r.text)
})

test("겹침을 판정한 뒤 겹치지 않는 변경이 들어오면 새 기준 브랜치로 한 번만 다시 판정하고 머지한다", async (t) => {
  const calls: string[] = []
  const r = await mergeTwo(t, ["--stop-on-overlap", "2"], (git) => ({ hooks: { "before-merge.ts": moveBase(git, "other", calls) } }))
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(r.merged, ["2"], r.text)
  assert.equal(r.stdout.match(MOVED)?.length, 1, r.text)
  assert.deepEqual(calls, ["2"])
})

test("--require-up-to-date 와 함께 켜면 최신화 판정과 겹침 판정 사이에 기준 브랜치가 움직인 것도 다시 판정한다", async (t) => {
  let moved = false
  const r = await mergeTwo(t, ["--required", "CI", "--require-up-to-date", "--stop-on-overlap", "2"], (git) => ({
    answer: (args, run) => {
      if (moved || args[0] !== "ls-remote" || args.at(-1) !== "refs/heads/main") return undefined
      // 최신화 판정이 처음 읽은 바로 뒤에 움직인다
      moved = true
      const before = run()
      git("push", "-q", "origin", "other:main")
      return before
    },
  }))
  assert.equal(r.code, 0, r.text)
  assert.deepEqual(r.merged, ["2"], r.text)
  assert.equal(r.stdout.match(MOVED)?.length, 1, r.text)
})

test("겹침 검사를 켜지 않은 큐는 기준 브랜치를 원격에서 읽지 않는다", async (t) => {
  const r = await mergeTwo(t, ["2"])
  assert.deepEqual(r.merged, ["2"], r.text)
  assert.equal(r.baseReads, 0)
})

// PR 2 의 기준 브랜치 stack 이 before-merge 가 도는 동안 main 에 머지되고 지워진다. GitHub 는 PR 2 의 기준을 main 으로 바꾼다
for (const [label, args] of [
  ["옵션 없음", []],
  ["겹침 검사", ["--stop-on-overlap"]],
  ["최신화와 겹침 검사", ["--required", "CI", "--require-up-to-date", "--stop-on-overlap"]],
] as const) {
  test(`판정한 뒤 PR 의 기준 브랜치가 머지되고 지워지면 새 기준으로 다시 판정해 머지한다: ${label}`, async (t) => {
    let calls = 0
    const r = await mergeTwo(t, [...args, "2"], (git, editPr) => {
      git("push", "-q", "origin", "other:refs/heads/stack")
      return {
        prs: { 2: { baseRefName: "stack" } },
        hooks: {
          "before-merge.ts": () => {
            calls += 1
            if (calls > 1) return { code: 0 }
            git("push", "-q", "origin", "other:main")
            git("push", "-q", "origin", ":refs/heads/stack")
            editPr("2", { baseRefName: "main" })
            return { code: 0 }
          },
        },
      }
    })
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(r.merged, ["2"], r.text)
    assert.match(r.stdout, /판정한 뒤 PR 의 기준 브랜치가 바뀌었다/)
  })
}

// 메모리 git 은 --delete 에 이름만 주면 브랜치로 읽는다. 실제 git 처럼 원격의 브랜치와 태그에서 찾게 한다.
// 둘 다 있으면 거절하고, 태그만 있으면 태그를 지운다(git 2.43 의 임시 저장소에서 확인했다)
function deleteLikeGit(git: Git, args: string[]): RunResult | undefined {
  const name = args.at(-1) ?? ""
  if (!args.includes("--delete") || name.startsWith("refs/")) return undefined
  const found = git("ls-remote", "origin", `refs/heads/${name}`, `refs/tags/${name}`).split("\n").filter(Boolean)
  if (found.length > 1) return { code: 1, stdout: "", stderr: `error: dst refspec ${name} matches more than one\n`, timedOut: false }
  if (found.length === 1) git("push", "-q", "origin", `:${found[0].split("\t")[1]}`)
  return { code: found.length === 1 ? 0 : 1, stdout: "", stderr: "", timedOut: false }
}

for (const gone of [false, true]) {
  test(`이름이 같은 태그가 있으면 머지한 뒤 태그를 남긴다: ${gone ? "GitHub 가 브랜치를 이미 지웠다" : "브랜치가 남아 있다"}`, async (t) => {
    const r = await mergeTwo(
      t,
      ["2"],
      (git) => {
        git("push", "-q", "origin", "main:refs/tags/feat-2")
        return {
          answer: (args) => {
            if (!args.includes("--delete")) return undefined
            if (gone) git("push", "-q", "origin", ":refs/heads/feat-2")
            return deleteLikeGit(git, args)
          },
        }
      },
      false,
    )
    assert.deepEqual(r.merged, ["2"], r.text)
    assert.ok(r.remote.includes("refs/tags/feat-2"), r.text)
    assert.ok(!r.remote.includes("refs/heads/feat-2"), r.text)
    assert.match(r.stdout, gone ? /원격 브랜치 feat-2 를 지우지 못했다/ : /원격 브랜치 삭제 feat-2/)
  })
}

test("같은 실행의 건너뛴 재시도에서 앞 시도 소진을 가져오면 머지 호출이 없다", async (t) => {
  const w = stepsWorld(t)
  w.env.FAKE_REMOTE_HEAD = HEAD
  const current = skippedRetry(evidence())
  current.check!.url = current.check!.url.replace("github.com", "git.example.com")
  const r = await withReviewSource({ trust: { ...trust, repository: "git.example.com/owner/repo" }, read: () => current }, () => w.run({ 1: pr(1, { headRefOid: HEAD }) }, "1"))
  assert.equal(w.count("pulls.merge"), 0, both(r))
  assert.match(r.stdout, /재시도/, both(r))
})

test("머지 직전 같은 커밋의 리뷰 스레드가 다시 열리면 앞 판정을 버리고 머지를 요청하지 않는다", async (t) => {
  const w = stepsWorld(t)
  w.env.FAKE_REMOTE_HEAD = HEAD
  const current = evidence()
  current.check!.url = current.check!.url.replace("github.com", "git.example.com")
  w.hook("before-merge", () => {
    current.unresolvedThreads++
    return { code: 0 }
  })
  const r = await withReviewSource({ trust: { ...trust, repository: "git.example.com/owner/repo" }, read: () => structuredClone(current) }, () =>
    w.run({ 1: pr(1, { headRefOid: HEAD }) }, "--review-timeout", "0", "1"),
  )
  assert.equal(current.unresolvedThreads, 1, both(r))
  assert.match(r.stdout, /미해결 리뷰 스레드/, both(r))
  assert.equal(w.count("pulls.merge"), 0)
})

test("일반 봇이 없어도 진행 중인 대체 작업을 다시 읽고 완료 뒤 머지한다", async (t) => {
  const w = stepsWorld(t)
  w.env.FAKE_REMOTE_HEAD = HEAD
  let reads = 0
  const r = await withReviewSource(
    {
      trust: { ...trust, repository: "git.example.com/owner/repo" },
      read: () => {
        const current = evidence()
        current.check!.url = current.check!.url.replace("github.com", "git.example.com")
        if (++reads === 1) current.request!.changes[0].body = current.request!.changes[0].body.replace("completed", "in_progress")
        return current
      },
    },
    () => w.run({ 1: pr(1, { headRefOid: HEAD }) }, "1"),
  )
  assert.ok(reads >= 3, both(r))
  assert.equal(w.count("pulls.merge"), 1, both(r))
})

const resetSoon = () => Math.floor(Date.now() / 1000) * 1000 + 20 * 60_000
// 판정을 마친 뒤 초안인지와 기준 브랜치를 다시 읽는 조회
const LAST_LOOK = "isDraft,baseRefName"
const FAILED = [{ ...CI[0], conclusion: "FAILURE" }]

describe("GitHub API 한도를 기다린 뒤", () => {
  test("앞 PR 이 끝까지 기다려도 풀리지 않았으면 뒤 PR 은 기다리지 않고 빼지만, 한도 없이 판정한 PR 이 나온 뒤에는 다시 기다려 머지한다", async (t) => {
    const w = stepsWorld(t)
    const limit = () => ({ at: "pulls.view state", reset_at: resetSoon() })
    let again = false
    w.before = (method, args) => {
      if (!again && method === "pulls.view" && args[0] === "4") {
        again = true
        w.set({ limits: [{ ...limit(), at: "checks.rollup" }] })
      }
    }
    const r = await w.run({ 1: pr(1), 2: pr(2), 3: pr(3, { statusCheckRollup: FAILED }), 4: pr(4), limits: Array.from({ length: 5 }, limit) }, "1", "2", "3", "4")
    const waits = [...r.stdout.matchAll(/API-WAIT (\d)/g)].map((found) => found[1])
    assert.deepEqual([waits, w.merged()], [["1", "1", "1", "4"], ["4 abc"]], both(r))
  })

  test("거절된 머지 요청의 결과를 끝까지 기다려도 읽지 못했으면 뒤 PR 도 기다리지 않고 뺀다", async (t) => {
    const w = stepsWorld(t)
    const limit = (at: string) => ({ at, reset_at: resetSoon() })
    w.before = (method) => {
      if (method === "pulls.merge") w.change(1, { state: "OPEN" })
    }
    const limits = [limit("pulls.merge"), ...["1", "2", "3"].map(() => limit("pulls.view state")), limit("checks.rollup")]
    const r = await w.run({ 1: pr(1), 2: pr(2), limits }, "1", "2")
    assert.match(r.stdout, /^STOP 1 GitHub API 한도로 머지 결과를 확인하지 못했다/m, both(r))
    assert.match(r.stdout, /^STOP 2 .*앞 PR 에서 기다렸지만/m, both(r))
    assert.equal(w.count("pulls.merge"), 1)
  })

  test("새 HEAD 가 아닌 PR 에 체크가 하나도 없으면 체크를 기다리지 않고 바로 뺀다", async (t) => {
    const w = stepsWorld(t)
    const r = await w.run({ 1: pr(1, { statusCheckRollup: [] }), limits: [{ at: "checks.rollup", reset_at: resetSoon() }] }, "1")
    assert.match(r.stdout, /API-RESUME 1 /, both(r))
    assert.match(r.stdout, /^STOP 1 PR 에 CI 체크가 하나도 없다/m, both(r))
  })

  test("머지 전 명령을 낸 PR 이 기다리는 동안에는 뒤 PR 을 먼저 머지하지 않는다", async (t) => {
    const w = stepsWorld(t)
    const r = await w.run({ 1: pr(1), 2: pr(2), limits: [{ at: `pulls.view ${LAST_LOOK}`, reset_at: resetSoon() }] }, "1:true", "2")
    assert.deepEqual(w.merged(), ["1 abc", "2 abc"], both(r))
  })

  test("기다리는 동안 먼저 보는 뒤 PR 에는 머지 전 명령을 내지 않고 제 차례에 낸다", async (t) => {
    const w = stepsWorld(t)
    const seen: number[] = []
    w.hook("before-merge", (input) => {
      seen.push(JSON.parse(input).pr.number)
      return { code: 0 }
    })
    const r = await w.run({ 1: pr(1), 2: pr(2), limits: [{ at: "checks.rollup", reset_at: resetSoon() }] }, "1", "2")
    assert.deepEqual(
      [seen, w.merged()],
      [
        [1, 2],
        ["1 abc", "2 abc"],
      ],
      both(r),
    )
  })

  test("기다리는 사이 새 커밋이 올라오고 머지까지 끝난 PR 은 보류로 알리지 않는다", async (t) => {
    const w = stepsWorld(t)
    const r = await w.run({ 1: pr(1), _log_rows: ["1234567 새 커밋"], limits: [{ at: "checks.rollup", reset_at: resetSoon(), pr: { state: "MERGED", headRefOid: "later" } }] }, "1")
    assert.equal(r.code, 0, both(r))
    assert.match(r.stdout, /1 이미 MERGED/)
    assert.deepEqual(w.merged(), [])
  })

  test("한도로 거절된 줄 알았던 머지 요청이 늦게 MERGED 로 보이면 다시 요청하지 않고 머지 뒤 처리를 한다", async (t) => {
    const w = stepsWorld(t)
    const after: number[] = []
    w.hook("after-merge", (input) => {
      after.push(JSON.parse(input).pr.number)
      return { code: 0 }
    })
    let looks = 0
    w.before = (method, args) => {
      if (method === "pulls.merge") w.change(1, { state: "OPEN" })
      // 결과를 확인하는 조회 세 번에는 열려 있고, 다시 판정하려고 읽을 때 MERGED 로 보인다
      if (method === "pulls.view" && args[1] === "state" && w.count("pulls.merge") > 0 && ++looks === 3) w.change(1, { state: "MERGED" })
    }
    const r = await w.run({ 1: pr(1), limits: [{ at: "pulls.merge", reset_at: resetSoon() }] }, "1")
    assert.deepEqual([r.code, after, w.count("pulls.merge")], [0, [1], 1], both(r))
  })
})

describe("앞에서 머지한 PR 의 base 브랜치", () => {
  // PR 1 을 stack 에 머지한 뒤 head 이름이 stack 인 PR 2 를 main 에 머지한다. 원격에서 stack 을 찾는 명령은 code 로 끝난다
  async function stacked(t: TestContext, code: number, cross: boolean) {
    const w = stepsWorld(t)
    const after: unknown[] = []
    w.hook("after-queue", (input) => {
      const { base, merged_prs } = JSON.parse(input)
      after.push([base, merged_prs])
      return { code: 0 }
    })
    w.git = (args) => (args.includes("--exit-code") ? { ...ok, code } : args.at(-1) === "origin/stack" ? { ...ok, stdout: "abc\n" } : undefined)
    const r = await w.run({ 1: pr(1, { baseRefName: "stack" }), 2: pr(2, { headRefName: "stack", isCrossRepository: cross }) }, "1", "2")
    return { r, after }
  }

  for (const [what, code, cross] of [
    ["원격을 읽지 못했으면", 128, false],
    ["이름이 같은 fork PR 이 머지됐으면", 2, true],
  ] as const) {
    test(`${what} 없어진 것으로 보지 않고, 거기에 머지한 PR 을 main 에 들어간 것으로 알리지 않는다`, async (t) => {
      const { r, after } = await stacked(t, code, cross)
      assert.deepEqual(
        after,
        [
          ["stack", [1]],
          ["main", [2]],
        ],
        both(r),
      )
    })
  }
})

describe("머지 요청의 결과", () => {
  const steps = (w: ReturnType<typeof stepsWorld>) => recordEvents(join(w.dir, ".orch"), "feat-1").flatMap((event) => (event.type === "merge" ? [event.step] : []))

  test("요청이 받아들여졌는데 PR 이 열린 채면 실패로 적어, 다음 등록이 이미 머지된 PR 로 읽지 않게 한다", async (t) => {
    const w = stepsWorld(t)
    const r = await w.run({ 1: pr(1, { merge_delay: 10 }) }, "1")
    assert.match(r.stdout, /^STOP 1 머지 실패/m, both(r))
    assert.deepEqual(steps(w), ["attempt", "done", "failed"])
  })

  test("요청이 거절되면 실패로 한 번만 적는다", async (t) => {
    const w = stepsWorld(t)
    w.before = (method, args) => {
      if (method === "pulls.view" && args[1] === LAST_LOOK) w.change(1, { headRefOid: "new" })
    }
    const r = await w.run({ 1: pr(1) }, "1")
    assert.match(r.stdout, /^STOP 1 머지 실패/m, both(r))
    assert.deepEqual(steps(w), ["attempt", "failed"])
  })

  test("요청이 한도로 거절되고 PR 이 열려 있으면 앞 요청을 실패로 적고 다시 요청한다", async (t) => {
    const w = stepsWorld(t)
    w.before = (method) => {
      if (method === "pulls.merge" && w.count("pulls.merge") < 2) w.change(1, { state: "OPEN" })
    }
    const r = await w.run({ 1: pr(1), limits: [{ at: "pulls.merge", reset_at: resetSoon() }] }, "1")
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(steps(w), ["attempt", "failed", "attempt", "done"])
  })

  test("머지되지 않은 PR 은 이어 할 기록에서 지워, 나중에 다른 곳이 머지해도 다음 큐가 자기 것으로 알리지 않는다", async (t) => {
    const w = stepsWorld(t)
    const after: number[][] = []
    w.hook("after-queue", (input) => {
      after.push(JSON.parse(input).merged_prs)
      return { code: 0 }
    })
    await w.run({ 1: pr(1, { merge_delay: 10 }) }, "1")
    const r = await w.run({ 1: pr(1, { state: "MERGED" }), 2: pr(2) }, "2")
    assert.deepEqual(after, [[2]], both(r))
  })

  test("머지를 부른 뒤 예상 못 한 오류가 나면 머지하지 않았다고 알리지 않는다", async (t) => {
    const w = stepsWorld(t)
    w.before = (method) => {
      if (method !== "pulls.merge") return
      w.change(1, { state: "MERGED" })
      throw new Error("연결이 끊겼다")
    }
    const r = await w.run({ 1: pr(1) }, "1")
    assert.match(r.stderr, /연결이 끊겼다/, both(r))
    assert.match(r.stdout, /^STOP 1 예상 못 한 오류/m, both(r))
    assert.doesNotMatch(r.stdout, /머지하지 않았다/)
  })

  // 마지막 판정이 검증 기록을 읽은 뒤, 머지 호출 전에 work 를 부른다
  const beforeMergeCall = (w: ReturnType<typeof stepsWorld>, work: () => void) => {
    let judged = false
    w.before = (method, args) => {
      if (method === "pulls.view" && args[1] === LAST_LOOK) judged = true
    }
    w.git = (args) => {
      if (judged && args.includes("worktree") && args.includes("list")) {
        judged = false
        work()
      }
      return undefined
    }
  }

  test("머지 직전에 검증 기록이 깨지면 머지하지 않고 그 이유로 보류한다", async (t) => {
    const w = stepsWorld(t)
    const orch = join(w.dir, ".orch")
    addToRecord(orch, "feat-1", choice(1))
    beforeMergeCall(w, () => writeFileSync(recordFile(orch, "feat-1"), "{"))
    const r = await w.run({ 1: pr(1) }, "1")
    assert.match(r.stdout, /^STOP 1 독립 검증 기록을 잠그거나 쓰지 못해 머지하지 않았다/m, both(r))
    assert.equal(w.count("pulls.merge"), 0)
  })

  test("판정할 때마다 검증 기록이 바뀌면 끝없이 다시 판정하지 않고 보류한다", async (t) => {
    const w = stepsWorld(t)
    let left = 8
    beforeMergeCall(w, () => {
      if (left-- > 0) addToRecord(join(w.dir, ".orch"), "feat-1", choice(1))
    })
    const r = await w.run({ 1: pr(1) }, "1")
    assert.match(r.stdout, /^STOP 1 판정하는 동안 독립 검증 기록이 5번 바뀌었다/m, both(r))
    assert.equal(w.count("pulls.merge"), 0)
  })
})

// full 라벨이 붙은 PR 은 e2e 도 통과해야 하는 저장소. e2e 는 그 라벨이 붙은 뒤 체크를 몇 번 더 읽을 때 나타난다
const LABEL_RULE = { queue: { required_rules: [{ when: { label: "full" }, require: "e2e" }] } }
const labeled = (left: number) => ({ labels: [{ name: "full" }], appear: { left, checks: [{ ...CI[0], name: "e2e" }] } })

describe("판정하는 동안 바뀐 기준 브랜치", () => {
  // 판정마다 마지막에 PR 브랜치를 받을 때 change 를 부른다
  const judging = (t: TestContext, change: (w: ReturnType<typeof stepsWorld>, time: number) => void, config = {}) => {
    const w = stepsWorld(t, config)
    let times = 0
    w.git = (args) => {
      if (args[0] === "fetch" && args.at(-1) === "refs/heads/feat-1") change(w, ++times)
      return undefined
    }
    return w
  }

  test("그 사이 필수 체크가 늘었으면 새 체크가 나타나기를 기다려 머지한다", async (t) => {
    const w = judging(t, (world, time) => time === 1 && world.change(1, { baseRefName: "release", ...labeled(11) }), LABEL_RULE)
    const r = await w.run({ 1: pr(1, { labels: [] }) }, "1")
    assert.match(r.stdout, /기준 브랜치가 바뀌었다/, both(r))
    assert.deepEqual(w.merged(), ["1 abc"], both(r))
  })

  test("머지 전 명령을 이미 냈어도 새 기준 브랜치로 다시 낸다", async (t) => {
    const w = judging(t, (world, time) => time === 1 && world.change(1, { baseRefName: "release" }))
    const bases: string[] = []
    w.hook("before-merge", (input) => {
      bases.push(JSON.parse(input).base)
      return { code: 0 }
    })
    const r = await w.run({ 1: pr(1) }, "1")
    assert.deepEqual([bases, w.merged()], [["main", "release"], ["1 abc"]], both(r))
  })

  test("판정할 때마다 바뀌면 끝없이 다시 판정하지 않고 멈춘다", async (t) => {
    const w = judging(t, (world, time) => time < 9 && world.change(1, { baseRefName: time % 2 ? "release" : "main" }))
    const r = await w.run({ 1: pr(1) }, "1")
    assert.match(r.stdout, /^STOP 1 판정하는 동안 기준 브랜치가 5번 바뀌었다/m, both(r))
    assert.deepEqual(w.merged(), [])
  })

  test("다시 읽을 때 이미 머지됐으면 다시 머지하지 않고 넘어간다", async (t) => {
    const w = judging(t, (world) => world.change(1, { baseRefName: "release" }))
    w.before = (method, args) => {
      if (method === "pulls.view" && args[1] === LAST_LOOK) w.change(1, { state: "MERGED" })
    }
    const r = await w.run({ 1: pr(1) }, "1")
    assert.equal(r.code, 0, both(r))
    assert.doesNotMatch(r.stdout, /^STOP/m, both(r))
    assert.equal(w.count("pulls.merge"), 0)
  })
})

test("한도를 기다리는 사이 필수 체크가 늘었으면 새 체크가 나타나기를 기다려 머지한다", async (t) => {
  const w = stepsWorld(t, LABEL_RULE)
  const limits = [{ at: `pulls.view ${LAST_LOOK}`, reset_at: resetSoon(), pr: labeled(9) }]
  const r = await w.run({ 1: pr(1, { labels: [] }), limits }, "1")
  assert.match(r.stdout, /API-RESUME/, both(r))
  assert.deepEqual(w.merged(), ["1 abc"], both(r))
})

test("머지 직전에는 체크를 공유 캐시 없이 다시 읽는다", async (t) => {
  const w = stepsWorld(t)
  const r = await w.run({ 1: pr(1) }, "1")
  assert.deepEqual(w.merged(), ["1 abc"], both(r))
  const reads = w.calls().filter((line) => line.startsWith("checks.rollup "))
  assert.match(reads.at(-1) ?? "", /"refresh":true/)
})

test("--stop-on-overlap 인데 바꾼 파일을 읽지 못하면 겹치지 않은 것으로 보지 않고 멈춘다", async (t) => {
  const w = stepsWorld(t)
  w.git = (args) => (args.includes("diff") ? { ...ok, code: 128 } : undefined)
  const r = await w.run({ 1: pr(1) }, "--stop-on-overlap", "1")
  assert.match(r.stdout, /^STOP 1 겹침 판정 실패/m, both(r))
  assert.deepEqual(w.merged(), [])
})

test("원격에 head 브랜치가 없는 fork PR 도 머지한다", async (t) => {
  const w = stepsWorld(t)
  w.git = (args) => (args[0] === "fetch" && args.at(-1) === "refs/heads/feat-1" ? { ...ok, code: 128 } : undefined)
  const r = await w.run({ 1: pr(1, { isCrossRepository: true }) }, "1")
  assert.deepEqual(w.merged(), ["1 abc"], both(r))
})

test("판정할 때마다 기준 브랜치에 새 커밋이 들어오면 끝없이 다시 판정하지 않고 멈춘다", async (t) => {
  const w = stepsWorld(t)
  let reads = 0
  w.git = (args) => (args[0] === "ls-remote" && args.at(-1) === "refs/heads/main" ? { ...ok, stdout: `base${Math.min(++reads, 30)}\trefs/heads/main\n` } : undefined)
  const r = await w.run({ 1: pr(1) }, "--stop-on-overlap", "1")
  assert.match(r.stdout, /^STOP 1 다시 판정을 5번 했는데도 base\(main\) 가 계속 움직인다/m, both(r))
  assert.deepEqual(w.merged(), [])
})

// 머지할 PR 1 의 브랜치를 base 로 둔 내 PR
const STACKED = { number: 7, url: "https://git.example.com/owner/repo/pull/7", author: { login: "me" } }

describe("머지한 PR 의 원격 브랜치 정리", () => {
  // PR 1 을 머지하고 브랜치를 정리하는 큐. based 는 그 브랜치를 base 로 둔 열린 PR 이다
  async function cleaned(t: TestContext, based: object[], setUp: (w: ReturnType<typeof stepsWorld>) => void = () => {}) {
    const w = stepsWorld(t)
    w.keepBranch = false
    const seen: { remote_branch_deleted: boolean; retargeted: number[] }[] = []
    w.hook("after-merge", (input) => {
      seen.push(JSON.parse(input))
      return { code: 0 }
    })
    setUp(w)
    const r = await w.run({ 1: pr(1), _based: based }, "1")
    assert.deepEqual(w.merged(), ["1 abc"], both(r))
    const pushed = w.calls().some((line) => line.startsWith("git push") && line.includes("--delete"))
    return { r, pushed, edited: w.count("pulls.editBase"), deleted: seen[0].remote_branch_deleted, retargeted: seen[0].retargeted }
  }

  for (const [what, based, setUp] of [
    ["작성자를 모르는 PR 이면", [{ ...STACKED, author: null }], undefined],
    ["GitHub 주소를 모르는 PR 이면", [{ ...STACKED, url: "" }], undefined],
    ["내 계정을 읽지 못했으면", [STACKED], (w: ReturnType<typeof stepsWorld>) => (w.fails = (method) => method === "repos.currentUser")],
  ] as const) {
    test(`쌓인 PR 이 ${what} 그 PR 의 base 를 바꾸지 않고 브랜치를 남긴다`, async (t) => {
      const got = await cleaned(t, [...based], setUp && ((w) => void setUp(w)))
      assert.deepEqual([got.edited, got.pushed, got.deleted], [0, false, false], both(got.r))
    })
  }

  test("쌓인 PR 의 base 를 옮기지 못하면 옮겼다고 알리지 않고 브랜치를 남긴다", async (t) => {
    const got = await cleaned(t, [STACKED], (w) => (w.fails = (method) => method === "pulls.editBase"))
    assert.deepEqual([got.pushed, got.retargeted], [false, []], both(got.r))
  })

  test("base 를 옮기는 사이 새로 쌓인 PR 이 있으면 그 PR 이 닫히지 않게 브랜치를 남긴다", async (t) => {
    const got = await cleaned(t, [STACKED], (w) => {
      w.before = (method) => {
        if (method === "pulls.editBase") w.set({ _based: [{ ...STACKED, number: 8 }] })
      }
    })
    assert.deepEqual([got.retargeted, got.pushed, got.deleted], [[7], false, false], both(got.r))
  })

  test("base 를 옮긴 뒤 쌓인 PR 을 다시 읽지 못하면 브랜치를 남긴다", async (t) => {
    const got = await cleaned(t, [STACKED], (w) => (w.fails = (method) => method === "pulls.list" && w.count("pulls.editBase") > 0))
    assert.deepEqual([got.retargeted, got.pushed, got.deleted], [[7], false, false], both(got.r))
  })

  // 원격이 삭제를 거절했고 브랜치 끝이 머지한 HEAD 와 다르다. cherry 는 git cherry 의 답이다
  const refused = (cherry: RunResult) => (w: ReturnType<typeof stepsWorld>) => {
    w.git = (args) => {
      if (args.includes("--delete")) return { ...ok, code: 1 }
      if (args.includes("cherry")) return cherry
      return args.at(-1) === "refs/remotes/origin/feat-1" ? { ...ok, stdout: `${"b".repeat(40)}\n` } : undefined
    }
  }

  test("남은 브랜치의 커밋을 읽지 못해도 머지한 PR 을 보류로 알리지 않는다", async (t) => {
    const got = await cleaned(t, [], refused({ ...ok, code: 128 }))
    assert.equal(got.r.code, 0, both(got.r))
    assert.doesNotMatch(got.r.stdout, /^STOP/m)
  })

  test("남은 브랜치에 머지한 뒤 새로 올라온 커밋이 없으면 새 커밋을 읽으라고 하지 않는다", async (t) => {
    const got = await cleaned(t, [], refused(ok))
    assert.equal(got.deleted, false, both(got.r))
    assert.doesNotMatch(got.r.stdout, /올라와 원격 브랜치/, both(got.r))
  })
})

describe("after-merge 를 내지 못한 PR", () => {
  test("예상 못 한 오류가 나도 머지한 PR 을 보류로 알리지 않고 핸들러 실패로 끝낸다", async (t) => {
    const w = stepsWorld(t)
    w.hook("after-merge", () => {
      throw new Error("핸들러를 띄우지 못했다")
    })
    const r = await w.run({ 1: pr(1) }, "1")
    assert.equal(r.code, 3, both(r))
    assert.match(r.stdout, /^HOOK-FAIL after-merge/m)
    assert.doesNotMatch(r.stdout, /^STOP/m)
  })

  test("설정 오류면 사용법 오류로 멈춘다", async (t) => {
    const w = stepsWorld(t)
    w.hook("after-merge", () => {
      throw new ConfigError("핸들러 설정이 틀렸다")
    })
    const r = await w.run({ 1: pr(1), 2: pr(2) }, "1", "2")
    assert.equal(r.code, 2, both(r))
    assert.deepEqual(w.merged(), ["1 abc"])
  })
})

test("남길 이유가 없는 PR 은 머지 기록에 재리뷰 상한이나 이어 쓴 검증을 적지 않는다", async (t) => {
  const w = stepsWorld(t)
  const r = await w.run({ 1: pr(1) }, "1")
  assert.deepEqual(w.merged(), ["1 abc"], both(r))
  assert.equal(existsSync(join(w.dir, ".orch", "queue", "merge-1.log")), false, both(r))
})

describe("검사 중 다른 곳이 기준 브랜치를 합친 PR", () => {
  // before-merge 가 도는 동안 기준 브랜치에 새 커밋이 들어오고 다른 곳이 그것을 PR 2 에 합친다. times 번까지 되풀이한다
  const followed = (t: TestContext, times: number, over: object = {}) => {
    let merges = 0
    return mergeTwo(t, ["2"], (git, editPr) => ({
      hooks: {
        "before-merge.ts": () => {
          if (merges++ >= times) return { code: 0 }
          const base = git("commit-tree", git("rev-parse", "origin/main^{tree}"), "-p", git("rev-parse", "origin/main"), "-m", `기준 ${merges}`)
          const head = git("rev-parse", "origin/feat-2")
          const merged = git("commit-tree", git("rev-parse", `${head}^{tree}`), "-p", head, "-p", base, "-m", "기준 브랜치를 합친다")
          git("push", "-q", "origin", `${base}:refs/heads/main`)
          git("push", "-q", "origin", `${merged}:refs/heads/feat-2`)
          editPr("2", { headRefOid: merged, ...over })
          return { code: 0 }
        },
      },
    }))
  }

  test("합칠 때마다 이어 검사하지만 5번을 넘으면 멈춘다", async (t) => {
    const some = await followed(t, 5)
    assert.deepEqual(some.merged, ["2"], some.text)
    assert.doesNotMatch(some.stdout, /^STOP/m)
    assert.match((await followed(t, 6)).stdout, /^STOP 2 검사 중 HEAD 가 바뀌었다/m)
  })

  test("그 사이 닫혔으면 새 HEAD 로 이어 검사하지 않는다", async (t) => {
    const r = await followed(t, 1, { state: "CLOSED" })
    assert.doesNotMatch(r.stdout, /에서 검사를 이어 간다/, r.text)
    assert.deepEqual(r.merged, [])
  })
})

// stopChildren 이 적은 신호는 이 프로세스에서 지워지지 않는다. 파일의 마지막에 둔다
describe("신호를 받아 끝내는 중인 큐", () => {
  test("판정을 마친 뒤 PR 을 머지하지 않는다", async (t) => {
    const w = stepsWorld(t)
    w.git = (args) => {
      if (args[0] === "rev-parse" && args.at(-1) === "origin/feat-1") void stopChildren("SIGTERM", 0)
      return undefined
    }
    const r = await w.run({ 1: pr(1) }, "1")
    assert.match(r.stdout, /^STOP 1 SIGTERM 를 받아 끝내는 중이라 멈춘다/m, both(r))
    assert.equal(w.count("pulls.merge"), 0)
  })

  for (const [what, based] of [
    ["쌓인 PR 의 base 를 옮기지", [STACKED]],
    ["원격 브랜치를 지우지", []],
  ] as const) {
    test(`머지한 PR 을 정리할 때 ${what} 않는다`, async (t) => {
      const w = stepsWorld(t)
      const p = { n: "1", ph: "abc", branch: "feat-1", base: "main" }
      const state = { o: {}, p, pr: p, repoDir: w.dir, authors: new Map() } as unknown as StepState
      const r = await w.within({ 1: pr(1), _based: based }, async () => {
        await stopChildren("SIGTERM", 0)
        assert.deepEqual(deleteBranch({} as StepContext, state), { retargeted: [], deleted: false })
        return 0
      })
      assert.match(r.stdout, /SIGTERM 를 받아 끝내는 중이라 남긴다/, both(r))
      assert.equal(w.count("pulls.editBase"), 0)
    })
  }
})
