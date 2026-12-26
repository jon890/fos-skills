// 머지 큐의 base 최신화 단계가 합칠 PR 을 잘못 고르거나, 합치지 못한 PR 을 최신으로 보고 머지하지 않는지 본다.
// GitHub 는 메모리 모델, git 은 가짜가 답한다. 프로세스를 띄우지 않는다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { conflictGit } from "../../../tests/helpers/conflict-git.ts"
import { memoryLoopRepo, must } from "../../../tests/helpers/loop-tick.ts"
import { both, CI, ok, pr, stepsWorld } from "../../../tests/helpers/queue-steps.ts"
import type { Json } from "../../../tests/helpers/queue-steps.ts"
import { queueIn, shell } from "../../../tests/helpers/queue-world.ts"
import { stopChildren } from "../../lib/proc.ts"
import type { RunResult } from "../../lib/proc.ts"

const UP_TO_DATE = ["--required", "CI", "--require-up-to-date"]
// 차례 PR 이 체크를 기다리는 동안 준비된 뒤 PR 을 먼저 머지하는 큐
const OVERTAKE = [...UP_TO_DATE, "--up-to-date-when", "overlap"]

describe("base 최신화", () => {
  test("base 와의 비교를 조회하지 못하면 최신으로 보지 않고 머지하지 않는다", async (t) => {
    const w = stepsWorld(t)
    w.fails = (method) => method === "repos.behindBy"
    const r = await w.run({ 1: pr(1), _behind: 1 }, ...UP_TO_DATE, "1")
    assert.match(r.stdout, /^STOP 1 base 와 비교 실패/m, both(r))
    assert.deepEqual([w.merged(), w.count("pulls.updateBranch")], [[], 0])
  })

  for (const [what, args, times] of [
    ["항상 최신화하면 3번", UP_TO_DATE, 3],
    ["겹칠 때만 최신화하면 6번", OVERTAKE, 6],
  ] as const) {
    test(`base 가 합칠 때마다 다시 움직이면 끝없이 합치지 않고 멈춘다. ${what} 합친다`, async (t) => {
      const w = stepsWorld(t)
      const heads = ["h1", "h2", "h3", "h4", "h5", "h6", "h7", "h8"]
      const files = Object.fromEntries(["abc", "origin/main", ...heads].map((ref) => [ref, ["src/a.ts"]]))
      const given = { 1: pr(1, { after_update_heads: heads }), _behind: 1, _behind_after_update: 1, _diff_files: files }
      const r = await w.run(given, ...args, "1")
      assert.deepEqual([w.merged(), w.count("pulls.updateBranch")], [[], times], both(r))
      assert.match(r.stdout, /^STOP 1 .*base.* 가 계속 움직인다/m, both(r))
    })
  }

  test("합친 HEAD 를 한동안 읽지 못해도 이어 물어, 읽은 HEAD 로 머지한다", async (t) => {
    const w = stepsWorld(t)
    let left = 4
    w.fails = (method, args) => method === "pulls.view" && args[1] === "headRefOid" && w.count("pulls.updateBranch") > 0 && left-- > 0
    const r = await w.run({ 1: pr(1), _behind: 1 }, ...UP_TO_DATE, "1")
    assert.deepEqual([r.code, w.merged()], [0, ["1 new"]], both(r))
  })

  for (const [what, over, unreadable] of [
    ["바뀌지 않으면", { after_update_delay: 100 }, false],
    ["읽히지 않으면", {}, true],
  ] as const) {
    test(`합친 뒤 HEAD 가 끝내 ${what} 합치기 전 HEAD 로 이어 가지 않고 멈춘다`, async (t) => {
      const w = stepsWorld(t)
      w.fails = (method, args) => unreadable && method === "pulls.view" && args[1] === "headRefOid" && w.count("pulls.updateBranch") > 0
      const r = await w.run({ 1: pr(1, over), _behind: 1 }, ...UP_TO_DATE, "1")
      assert.match(r.stdout, /^STOP 1 update-branch 뒤 HEAD 가 바뀌지 않았다/m, both(r))
      assert.deepEqual(w.merged(), [])
    })
  }

  test("합친 PR 이 바꾼 파일을 읽지 못하면 겹치는지 알 수 없는 뒤 PR 을 먼저 머지하지 않는다", async (t) => {
    const w = stepsWorld(t)
    w.git = (args) => (args[0] === "diff" && args.at(-1) === "new" ? { ...ok, code: 128 } : undefined)
    const files = { one: ["src/a.ts"], "origin/main": ["src/a.ts"], abc: ["src/b.ts"] }
    const r = await w.run({ 1: pr(1, { headRefOid: "one" }), 2: pr(2), _behind: 1, _diff_files: files }, ...OVERTAKE, "1", "2")
    assert.deepEqual(w.merged(), ["1 new", "2 abc"], both(r))
  })

  test("검사 중 앞 커밋으로 되돌려 뺀 PR 을 큐 끝에서 다시 볼 때는, 그 HEAD 에 체크가 붙기를 기다려 머지한다", async (t) => {
    const w = stepsWorld(t)
    const back = { headRefOid: "old", statusCheckRollup: [], appear: { left: 11, checks: CI } }
    const r = await w.run({ 1: pr(1), transition: { after: 2, pr: back } }, "1")
    assert.match(r.stdout, /앞 커밋으로 되돌린|HEAD 가 바뀌었다/, both(r))
    assert.deepEqual([r.code, w.merged()], [0, ["1 old"]], both(r))
  })
})

describe("before-merge 의 합치기 요청", () => {
  // 처음 부른 before-merge 만 base 합치기를 요청한다
  const once = (w: ReturnType<typeof stepsWorld>) => {
    let asked = 0
    w.hook("before-merge", (input) => (JSON.parse(input).pr.number === 1 && ++asked === 1 ? { code: 11, stderr: "base 가 필요하다" } : { code: 0 }))
  }

  test("base 와의 비교를 조회하지 못하면 합치지 않고 보류한다", async (t) => {
    const w = stepsWorld(t)
    once(w)
    w.fails = (method) => method === "repos.behindBy"
    const r = await w.run({ 1: pr(1), _behind: 1 }, "--stop-on-hold", "1")
    assert.match(r.stdout, /^STOP 1 base 와 비교 실패/m, both(r))
    assert.deepEqual([w.merged(), w.count("pulls.updateBranch")], [[], 0])
  })

  test("합친 뒤 GitHub API 한도로 처음부터 다시 판정해도 새 HEAD 에 체크가 붙기를 기다려 머지한다", async (t) => {
    const w = stepsWorld(t)
    once(w)
    let limited = false
    const reset_at = Math.floor(Date.now() / 1000) * 1000 + 20 * 60_000
    w.fails = (method) => {
      if (!limited && method === "checks.rollup" && w.count("pulls.updateBranch") > 0) {
        limited = true
        w.set({ limits: [{ at: "checks.rollup", reset_at }] })
      }
      return false
    }
    const r = await w.run({ 1: pr(1, { after_update_left: 11 }), _behind: 1 }, "1")
    assert.match(r.stdout, /API-RESUME 1 /, both(r))
    assert.doesNotMatch(r.stdout, /^STOP /m, both(r))
    assert.deepEqual([r.code, w.merged()], [0, ["1 new"]], both(r))
  })

  test("체크가 없어도 되는 저장소는 합친 HEAD 에도 체크 없이 머지한다", async (t) => {
    const w = stepsWorld(t, { queue: { allow_no_checks: true } })
    once(w)
    const r = await w.run({ 1: pr(1, { statusCheckRollup: [], after_update: [] }), _behind: 1 }, "1")
    assert.deepEqual([r.code, w.merged()], [0, ["1 new"]], both(r))
  })
})

const DOCS = ["--required", "CI", "--update-docs-on-overlap", "--docs-glob", "*.md"]

describe("겹친 문서 PR 갱신", () => {
  test("겹치는지 판정하지 못하면 합치지 않은 채 머지하지 않는다", async (t) => {
    const w = stepsWorld(t)
    const r = await w.run({ 1: pr(1), _behind: 1, _diff_fails: "diff 실패" }, ...DOCS, "1")
    assert.match(r.stdout, /^STOP 1 문서 PR 의 겹침 판정 실패/m, both(r))
    assert.deepEqual(w.merged(), [])
  })

  test("--up-to-date-when overlap 이 문서 겹침을 최신화 대상으로 보지 않아도 합친다", async (t) => {
    const w = stepsWorld(t)
    const given = { 1: pr(1, { mergeStateStatus: "CLEAN" }), _behind: 1, _diff_files: { abc: ["a.md"], "origin/main": ["a.md"] } }
    const r = await w.run(given, ...DOCS, ...OVERTAKE, "1")
    assert.deepEqual([w.merged(), w.count("pulls.updateBranch")], [["1 new"], 1], both(r))
  })

  for (const [what, mine, merged] of [
    ["기준 브랜치와 겹치지 않은 문서 PR", ["b.md"], ["1 abc"]],
    ["코드도 함께 바꾼 PR", ["a.md", "a.ts"], []],
  ] as const) {
    test(`${what} 에는 base 를 합치지 않는다`, async (t) => {
      const w = stepsWorld(t)
      const r = await w.run({ 1: pr(1, { mergeStateStatus: "CLEAN" }), _behind: 1, _diff_files: { abc: mine, "origin/main": ["a.md"] } }, ...DOCS, "1")
      assert.deepEqual([w.merged(), w.count("pulls.updateBranch")], [merged, 0], both(r))
    })
  }
})

const CONTRACT = "계약 합치기"

// 계약 파일 머리만 기준 브랜치와 충돌하는 PR 1 의 큐. update-branch 는 충돌로 실패한다.
// git 이 값을 낸 호출은 메모리 git 으로 가지 않는다. 결과의 ran 은 합치기 명령을 돌린 횟수, moved 는 원격 PR 브랜치가 움직였는지다
type Contract = { paths?: string; over?: Json; git?: (args: string[], work: (file: string) => void) => RunResult | undefined }

async function contractQueue(t: TestContext, o: Contract = {}) {
  const dir = tempDir("queue-contract-", t)
  const repo = join(dir, "repo")
  const model = new MemoryGit()
  memoryLoopRepo(model, repo, { "contracts/a.yaml": "1\n", "a.ts": "1\n" })
  const git = (...args: string[]) => must(model, args, repo).trim()
  const edit = (body: string) => {
    writeFileSync(join(repo, "contracts", "a.yaml"), body)
    git("add", "-A")
    git("commit", "-q", "-m", body)
    git("push", "-q", "origin", "HEAD")
  }
  git("checkout", "-q", "-b", "feat-1")
  edit("PR\n")
  const head = git("rev-parse", "HEAD")
  git("checkout", "-q", "main")
  edit("기준\n")
  mkdirSync(join(repo, ".orch"))
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify(o.paths ? { contracts: { merge_command: CONTRACT, paths: o.paths } } : {}))
  const stateFile = join(dir, "state.json")
  const logFile = join(dir, "calls.txt")
  writeFileSync(stateFile, JSON.stringify({ 1: pr(1, { headRefOid: head, update_fails: "merge conflict", ...o.over }), _behind: 1 }))
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_STATE: stateFile, FAKE_LOG: logFile, TMPDIR: dir, MERGE_QUEUE_FAKE_GIT: "", MERGE_QUEUE_SLEEP_SCALE: "0", ORCH_GH_CACHE: "0" }
  for (const name of ["GH", "ORCH_DIR"]) delete env[name]
  const answer = conflictGit(model, join(dir, "index"))
  let ran = 0
  // worker 가 로컬 워크트리에서 고치기 시작한다
  const work = (file: string) => {
    git("worktree", "add", "-q", join(dir, "worker"), "feat-1")
    writeFileSync(join(dir, "worker", file), "고치는 중\n")
  }
  const bash = shell({
    [CONTRACT]: (_env, cwd) => {
      ran += 1
      writeFileSync(join(cwd!, "contracts/a.yaml"), "합침\n")
      return answer(["git", "add", "contracts/a.yaml"], { cwd })
    },
  })
  const r = await queueIn(["--repo", repo, "--threads-cmd", "echo 0", "--no-sweep", "--keep-branch", ...UP_TO_DATE, "1"], env, {
    bash,
    git: (argv, opts) => o.git?.(argv[1] === "-C" ? argv.slice(3) : argv.slice(1), work) ?? answer(argv, opts),
  })
  return { ...r, ran, moved: git("ls-remote", "origin", "refs/heads/feat-1").split("\t")[0] !== head, updates: (readFileSync(logFile, "utf8").match(/^pulls\.updateBranch /gm) ?? []).length }
}

describe("계약 머리 자동 합치기", () => {
  test("다른 저장소에서 온 PR 은 로컬에서 합쳐 이 저장소의 같은 이름 브랜치에 push 하지 않는다", async (t) => {
    const r = await contractQueue(t, { paths: "^contracts/", over: { isCrossRepository: true } })
    assert.deepEqual([r.ran, r.moved, r.updates], [0, false, 1], both(r))
    assert.match(r.stdout, /^CONFLICT 1 /m, both(r))
  })

  test("계약 파일을 설정하지 않은 저장소는 update-branch 로 합친다", async (t) => {
    const r = await contractQueue(t)
    assert.deepEqual([r.ran, r.moved, r.updates], [0, false, 1], both(r))
    assert.match(r.stdout, /^CONFLICT 1 /m, both(r))
  })

  test("기준 브랜치를 받지 못하면 앞서 받아 둔 옛 기준 브랜치를 합쳐 push 하지 않는다", async (t) => {
    const r = await contractQueue(t, { paths: "^contracts/", git: (args) => (args[0] === "fetch" && args.at(-1)?.endsWith(":refs/remotes/origin/main") ? { ...ok, code: 1 } : undefined) })
    assert.deepEqual([r.ran, r.moved, r.updates], [0, false, 1], both(r))
  })

  test("CI 를 기다리는 사이 worker 가 고치기 시작했으면 합치기 명령을 돌리지 않고 보류한다", async (t) => {
    let started = false
    const r = await contractQueue(t, {
      paths: "^contracts/",
      git: (args, work) => {
        if (!started && args[0] === "fetch" && args.at(-1)?.endsWith(":refs/remotes/origin/main")) {
          started = true
          work("a.ts")
        }
        return undefined
      },
    })
    assert.deepEqual([r.ran, r.moved, r.updates], [0, false, 0], both(r))
    assert.match(r.stdout, /커밋하지 않은 파일 1개가 있다/, both(r))
  })
})

// stopChildren 이 적은 신호는 이 프로세스에서 지워지지 않는다. 파일의 마지막 테스트로 둔다
test("base 가 뒤처진 것을 본 뒤 신호를 받으면 PR 브랜치에 base 를 합치지 않는다", async (t) => {
  const w = stepsWorld(t)
  w.before = (method) => {
    if (method === "repos.behindBy") void stopChildren("SIGTERM", 0)
  }
  const r = await w.run({ 1: pr(1), _behind: 1 }, ...UP_TO_DATE, "1")
  assert.match(r.stdout, /^STOP 1 SIGTERM 를 받아 끝내는 중이라 멈춘다/m, both(r))
  assert.equal(w.count("pulls.updateBranch"), 0)
})
