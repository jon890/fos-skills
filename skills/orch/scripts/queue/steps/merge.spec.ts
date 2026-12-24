// 머지 직전에 PR 브랜치를 받다가 다른 프로세스와 ref 잠금이 부딪히거나 이름이 같은 태그가 있어도 큐가 PR 을 빼지 않는지,
// 앞 PR 이 먼저 머지돼 같은 파일이 바뀌면 겹침 검사가 뒤 PR 을 막는지, 머지한 뒤 이름이 같은 원격 태그를 남기고 브랜치만 지우는지 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { FAKE_GIT } from "../../../tests/fixtures/queue-fake-git.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import type { RunResult } from "../../lib/proc.ts"
import { queueIn, shell } from "../../../tests/helpers/queue-world.ts"
import type { HookFake } from "../../../tests/helpers/queue-world.ts"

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
  const r = await merge(t, 2, LOCK_LOST)
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^QUEUE-DONE$/m)
  assert.equal(r.fetches, 3)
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
