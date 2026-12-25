// 머지 큐의 겹침 판정과 합친 사본 검사를 메모리 git 과 GitHub 로 돌린다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { conflictGit } from "../../tests/helpers/conflict-git.ts"
import { memoryLoopRepo, must } from "../../tests/helpers/loop-tick.ts"
import { withPidTable } from "../lib/process.ts"
import { checkReadiness } from "../lib/pr/merge-readiness.ts"
import { readUnreadHolds, reviewableHeads } from "../lib/queue/unread-hold.ts"
import { BOT_SETTING, receipt } from "../../tests/fixtures/codex-review.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { memoryFromFakeState } from "../../tests/fixtures/github-memory.ts"
import { withDetached } from "../lib/proc.ts"
import { withGitHub } from "../lib/github/port.ts"
import { runBotPrs } from "../loop/steps/bot-prs.ts"
import type { StepContext, StepState } from "../loop/steps/context.ts"
import { callIn, queueIn, shell } from "../../tests/helpers/queue-world.ts"
import type { Done, HookFake } from "../../tests/helpers/queue-world.ts"
import { finishActiveQueue } from "./merge_queue.ts"

const SUCCESS = { status: "COMPLETED", conclusion: "SUCCESS" }
const CI = { name: "CI", ...SUCCESS }
const FIVE = "1\n2\n3\n4\n5\n"
type Json = Record<string, unknown>

function setup(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), "merge-queue-overlap-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const model = new MemoryGit()
  const repo = join(tmp, "repo")
  const { origin } = memoryLoopRepo(model, repo, { "a.txt": FIVE, "b.txt": "b\n", "contracts/a.yaml": "version: 1\n" })
  const git = (args: string[], cwd = repo, env?: Record<string, string>) => must(model, args, cwd, env).trim()
  const logFile = join(tmp, "log.txt")
  const stateFile = join(tmp, "state.json")
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_STATE: stateFile, FAKE_LOG: logFile, TMPDIR: tmp, MERGE_QUEUE_SLEEP_SCALE: "0" }
  for (const key of ["GH", "GIT", "ORCH_DIR", "MERGE_QUEUE_FAKE_GIT", "ORCH_QUEUE_CLAIM_TOKEN"]) delete env[key]

  const write = (files: Record<string, string>, message: string, dir = repo) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), text)
    }
    git(["add", "-A"], dir)
    git(["commit", "-q", "--allow-empty", "-m", message], dir)
  }
  const log = () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "")
  const state = () => JSON.parse(readFileSync(stateFile, "utf8")) as Json
  const writeState = (state: Json) => writeFileSync(stateFile, JSON.stringify(state))
  const hooks: Record<string, HookFake> = {}
  const contractGit = conflictGit(model, join(tmp, "contract-index"))
  const ok = { code: 0, stdout: "", stderr: "", timedOut: false }
  // 계약 합치기 명령이 도는 동안 일어나는 일
  // move 는 PR 2 의 머지 전 명령(2:MOVE)이 도는 동안 일어나는 일이다
  // broken 은 이 git 호출이 실패할 때의 stderr 다. null 이면 평소처럼 답한다
  const during: { resolve: () => void; move: () => void; fetch: () => void; broken: (args: string[]) => string | null } = { resolve: () => {}, move: () => {}, fetch: () => {}, broken: () => null }
  // 미해결 스레드 수를 묻는 명령(THREADS)의 답
  const threads: { count: (env: NodeJS.ProcessEnv) => number } = { count: () => 0 }
  const bash = shell({
    [MOVE]: () => during.move(),
    [THREADS]: (env) => ({ ...ok, stdout: `${threads.count(env)}\n` }),
    [RESOLVE]: (_env, cwd) => {
      assert.ok(cwd)
      during.resolve()
      writeFileSync(join(cwd, "contracts/a.yaml"), "version: 3\n")
      return contractGit(["git", "add", "contracts/a.yaml"], { cwd })
    },
  })
  git(["checkout", "-q", "-b", "feat"])
  return {
    tmp,
    repo,
    origin,
    model,
    env,
    git,
    state,
    writeState,
    log,
    hooks,
    during,
    threads,
    merged: () => log().includes("pulls.merge 1 "),
    worktreeCount: () =>
      git(["worktree", "list", "--porcelain"])
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length,
    branches: (feat: Record<string, string>, main: Record<string, string>, featDeletes: string[] = []) => {
      for (const name of featDeletes) unlinkSync(join(repo, name))
      write(feat, "feat")
      git(["push", "-q", "origin", "feat"])
      const head = git(["rev-parse", "HEAD"])
      git(["checkout", "-q", "main"])
      write(main, "main")
      git(["push", "-q", "origin", "main"])
      writeState({
        "1": {
          state: "OPEN",
          statusCheckRollup: [SUCCESS],
          mergeable: "MERGEABLE",
          url: "https://git.example.com/owner/repo/pull/1",
          headRefName: "feat",
          baseRefName: "main",
          headRefOid: head,
          isCrossRepository: false,
        },
      })
    },
    moveMain: (files: Record<string, string>) => {
      const other = join(tmp, "other")
      git(["clone", "-q", origin, other])
      write(files, "moved", other)
      git(["push", "-q", "origin", "HEAD:main"], other)
    },
    runQueue: (args: string[], after: string[] = []) =>
      withPidTable(
        {
          signal(pid, sig) {
            assert.equal(sig, 0)
            if (pid !== process.pid) throw Object.assign(new Error("죽은 프로세스"), { code: "ESRCH" })
          },
        },
        () =>
          queueIn(
            ["--repo", repo, "--threads-cmd", "echo 0", "--no-sweep", ...args, "1", ...after],
            env,
            {
              bash,
              git: (argv, opts) => {
                const args = argv.slice(1)
                // 누가 합쳤는지로 정하지 않는다. GitHub Enterprise 는 서버가 합친 커밋의 committer 주소가 저마다 다르다
                assert.ok(!args.some((arg) => arg.includes("%ce")), "committer 를 읽는다")
                // 이 픽스처에서 a.txt 양끝을 수정한 커밋의 합친 내용을 사본에 반영한다.
                // 충돌 여부는 MemoryGit 의 merge-tree 가 두 커밋을 대조해 결정한다.
                if (args.includes("merge") && args.includes("--no-edit") && args[0] === "-C") {
                  const cwd = args[1]
                  const head = args.at(-1)!
                  const trial = model.run(["merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", head], { cwd })
                  if (trial.code !== 0) return trial
                  const ours = model.run(["show", "HEAD:a.txt"], { cwd }).stdout
                  const theirs = model.run(["show", `${head}:a.txt`], { cwd }).stdout
                  if (ours === `main\n${FIVE}` && theirs === `${FIVE}feat\n`) {
                    writeFileSync(join(cwd, "a.txt"), `main\n${FIVE}feat\n`)
                    return ok
                  }
                  return model.run(
                    args.filter((arg) => arg !== "--no-edit"),
                    opts,
                  )
                }
                const broken = during.broken(args[0] === "-C" ? args.slice(2) : args)
                if (broken !== null) return { ...ok, code: 1, stderr: broken }
                const result = contractGit(argv, opts)
                if (args.join(" ").endsWith("fetch -q origin")) during.fetch()
                // GitHub 가 push 된 PR HEAD 를 다음 조회에 되돌려 준다.
                if (result.code === 0 && args.includes("push") && args.includes("--no-verify")) {
                  const fresh = state()
                  Object.assign(fresh["1"] as Json, { headRefOid: git(["rev-parse", "refs/heads/feat"], origin) })
                  fresh._behind = 0
                  writeState(fresh)
                }
                if (result.code === 129) throw new Error(`모르는 git 호출: ${args.join(" ")}\n${result.stderr}`)
                return result
              },
            },
            { hooks },
          ),
      ),
  }
}

type Ctx = ReturnType<typeof setup>
const MOVE = "move-head"
const THREADS = "count-threads"
const RESOLVE = "printf 'version: 3\\n' > contracts/a.yaml && git add contracts/a.yaml"

function both(r: Done): string {
  return `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
}

function has(text: string, part: string, detail = text): void {
  assert.ok(text.includes(part), `${JSON.stringify(part)} 가 없다:\n${detail}`)
}

function lacks(text: string, part: string, detail = text): void {
  assert.ok(!text.includes(part), `${JSON.stringify(part)} 가 있으면 안 된다:\n${detail}`)
}

function count(text: string, part: string): number {
  return text.split(part).length - 1
}

function hook(c: Ctx, event: string, body: HookFake): void {
  const dir = join(c.repo, ".orch", "hooks")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${event}.ts`), "")
  c.hooks[`${event}.ts`] = body
}

function recordInput(file: string, code = 0): HookFake {
  return (raw) => {
    writeFileSync(file, raw)
    return { code }
  }
}

function patchPr(c: Ctx, fields: Json, behind?: number): void {
  const state = c.state()
  Object.assign(state["1"] as Json, fields)
  if (behind !== undefined) state._behind = behind
  c.writeState(state)
}

describe("merge_queue 겹침", () => {
  test("--stop-on-overlap 은 겹친 파일만 찍고 멈춘다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n`, "c.txt": "c\n" }, { "a.txt": `main\n${FIVE}` })
    const r = await c.runQueue(["--stop-on-overlap"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 겹침: a.txt")
    lacks(r.stdout, "c.txt")
    assert.equal(c.merged(), false)
  })

  test("PR 이 지운 파일을 base 도 고쳤으면 겹침이다", async (t) => {
    const c = setup(t)
    c.branches({}, { "b.txt": "main\n" }, ["b.txt"])
    const r = await c.runQueue(["--stop-on-overlap"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 겹침: b.txt")
    assert.equal(c.merged(), false)
  })

  test("verify-merged 핸들러 입력에 지운 파일도 든다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "a.txt": `main\n${FIVE}` }, ["b.txt"])
    const seen = join(c.tmp, "environment.json")
    hook(c, "verify-merged", recordInput(seen))
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(seen, "utf8")) as Json
    assert.deepEqual(input.changed_files, ["a.txt", "b.txt"])
    assert.deepEqual(input.overlap_files, ["a.txt"])
  })

  test("STOP 줄은 겹친 파일을 공백 하나로 잇고 끝 공백이 없다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n`, "b.txt": "feat\n" }, { "a.txt": `main\n${FIVE}`, "b.txt": "main\n" })
    const r = await c.runQueue(["--stop-on-overlap"])
    has(`\n${r.stdout}`, "\nSTOP 1 겹침: a.txt b.txt. 다음: 이유를 고친 뒤 그 PR 만 다시 건다\n")
  })

  test("verify-merged 핸들러가 있으면 겹침 기록 줄은 끝 공백이 없다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n`, "b.txt": "feat\n" }, { "a.txt": `main\n${FIVE}`, "b.txt": "main\n" })
    hook(c, "verify-merged", () => ({ code: 0 }))
    const r = await c.runQueue([])
    assert.match(r.stdout, /^\d\d:\d\d 1 겹침: a\.txt b\.txt$/m)
  })

  test("fetch.prune 과 pruneTags 를 함께 켠 저장소에서도 머지한 뒤 모든 브랜치를 받으며 로컬 태그를 지우지 않게 한다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const all: string[] = []
    c.during.broken = (args) => {
      if (args.includes("fetch") && !args.includes("--prune") && args.at(-1) === "origin") all.push(args.join(" "))
      return null
    }
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(all, ["-c remote.origin.pruneTags=false fetch -q origin"])
  })

  test("pruneTags 를 켠 저장소에서도 머지한 뒤 push 하지 않은 로컬 태그를 지우지 않게 받는다", async (t) => {
    // 메모리 가짜는 태그를 정리하지 않는다. 실제 git 이 이 설정으로 태그를 지우지 않는 것은 부르는 인자로 본다
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const pruned: string[] = []
    c.during.broken = (args) => {
      if (args.includes("--prune") && args.includes("fetch")) pruned.push(args.join(" "))
      return null
    }
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    assert.deepEqual(pruned, ["-c remote.origin.pruneTags=false fetch -q --prune origin"])
  })

  test("겹치지 않으면 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "b.txt": "b2\n" })
    const r = await c.runQueue(["--stop-on-overlap"])
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, "겹침")
    assert.equal(c.merged(), true)
  })

  test("겹치지 않으면 verify-merged 핸들러를 돌리지 않는다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "b.txt": "b2\n" })
    hook(c, "verify-merged", () => ({ code: 1 }))
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.merged(), true)
  })

  test("base 와 충돌하면 멈추고 사본을 남기지 않는다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": "1\n2\nfeat\n4\n5\n" }, { "a.txt": "1\n2\nmain\n4\n5\n" })
    hook(c, "verify-merged", () => ({ code: 0 }))
    const r = await c.runQueue([])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 base(main) 와 합치면 충돌한다")
    assert.equal(c.merged(), false)
    assert.equal(c.worktreeCount(), 1)
  })
})
describe("merge_queue 합친 사본 검사", () => {
  test("합친 사본의 실경로에서 검사하고 끝나면 사본을 지운다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "a.txt": `main\n${FIVE}` })
    const seen = join(c.tmp, "seen.txt")
    hook(c, "verify-merged", (raw, _env, cwd) => {
      const input = JSON.parse(raw) as Json
      assert.equal(cwd, input.copy)
      assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), `main\n${FIVE}feat\n`)
      writeFileSync(seen, cwd)
      return { code: 0 }
    })
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 겹침: a.txt")
    has(r.stdout, "합친 사본의 검사 통과")
    assert.equal(c.merged(), true)
    const copy = readFileSync(seen, "utf8").trim()
    const real = realpathSync(c.tmp)
    assert.equal(dirname(copy), real)
    assert.match(copy, /\/merge-queue-pr1-\d+$/)
    assert.equal(existsSync(copy), false)
    assert.equal(c.worktreeCount(), 1)
  })

  test("hooks/verify-merged.ts 만 있어도 겹친 PR 의 사본에서 그 핸들러가 돈다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "a.txt": `main\n${FIVE}` })
    const seen = join(c.tmp, "verify.json")
    hook(c, "verify-merged", (raw, _env, cwd) => {
      writeFileSync(seen, JSON.stringify({ input: JSON.parse(raw), cwd }))
      return { code: 0 }
    })
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 겹침: a.txt")
    has(r.stdout, "합친 사본의 검사 통과")
    assert.equal(c.merged(), true)
    const { input, cwd } = JSON.parse(readFileSync(seen, "utf8")) as { input: Json; cwd: string }
    assert.equal(cwd, input.copy)
    assert.match(String(input.copy), /\/merge-queue-pr1-\d+$/)
    assert.deepEqual(input.overlap_files, ["a.txt"])
    assert.equal(input.base_head, c.git(["rev-parse", "main"]))
    assert.equal(existsSync(String(input.copy)), false)
  })

  test("hooks/verify-merged.ts 만 있어도 --verify-merged-when code 를 받고, 그 실패는 검사 실패다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "b.txt": "b2\n" })
    hook(c, "verify-merged", () => ({ code: 4 }))
    const r = await c.runQueue(["--verify-merged-when", "code"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "HOOK-FAIL verify-merged 4")
    has(r.stdout, "STOP 1 합친 사본의 검사 실패(종료 코드 4)")
    assert.equal(c.merged(), false)
    assert.equal(c.worktreeCount(), 1)
  })

  test("검사가 실패하면 멈추고 사본을 지운다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "a.txt": `main\n${FIVE}` })
    const seen = join(c.tmp, "seen.txt")
    hook(c, "verify-merged", recordInput(seen, 3))
    const r = await c.runQueue([])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 합친 사본의 검사 실패(종료 코드 3)")
    assert.equal(c.merged(), false)
    assert.equal(existsSync(String((JSON.parse(readFileSync(seen, "utf8")) as Json).copy)), false)
    assert.equal(c.worktreeCount(), 1)
  })

  test("verify-merged 핸들러는 PR, 바뀐 파일, 겹친 파일, 두 커밋 id, 사본 경로를 stdin으로 받는다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n`, "tests/new file.test.ts": "test\n" }, { "a.txt": `main\n${FIVE}` })
    const seen = join(c.tmp, "environment.json")
    hook(c, "verify-merged", recordInput(seen))
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(seen, "utf8")) as Json
    assert.equal((input.pr as Json).number, 1)
    assert.deepEqual(input.changed_files, ["a.txt", "tests/new file.test.ts"])
    assert.deepEqual(input.overlap_files, ["a.txt"])
    assert.equal(input.base_head, c.git(["rev-parse", "main"]))
    assert.equal(existsSync(String(input.copy)), false)
  })

  test("code 는 겹치지 않은 코드 PR 도 검사한다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "b.txt": "b2\n" })
    hook(c, "verify-merged", () => ({ code: 4 }))
    const r = await c.runQueue(["--verify-merged-when", "code"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "합친 사본의 검사 실패(종료 코드 4)")
    lacks(r.stdout, "겹침")
    assert.equal(c.merged(), false)
    assert.equal(c.worktreeCount(), 1)
  })

  test("문서만 바꾼 PR 은 겹쳐도 검사 없이 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "docs/a.md": "feat\n" }, { "docs/a.md": "main\n" })
    hook(c, "verify-merged", () => ({ code: 1 }))
    const r = await c.runQueue(["--docs-glob", "docs/*,*.txt"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 겹침: docs/a.md")
    has(r.stdout, "문서만 바꿨다")
    assert.equal(c.merged(), true)
  })

  test("--docs-glob 은 바뀐 파일을 모두 덮어야 문서 PR 이다", async (t) => {
    const c = setup(t)
    c.branches({ "docs/a.md": "feat\n", "c.py": "c\n" }, { "b.txt": "b2\n" })
    hook(c, "verify-merged", () => ({ code: 5 }))
    const r = await c.runQueue(["--verify-merged-when", "code", "--docs-glob", "docs/*"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "검사 실패(종료 코드 5)")
  })

  test("code 에서도 겹치지 않은 문서 PR 은 검사 없이 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "README.md": "x\n" }, { "b.txt": "b2\n" })
    hook(c, "verify-merged", () => ({ code: 1 }))
    const r = await c.runQueue(["--verify-merged-when", "code", "--docs-glob", "*.md"])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.merged(), true)
  })

  test("always 는 문서 PR 도 검사한다", async (t) => {
    const c = setup(t)
    c.branches({ "README.md": "x\n" }, { "b.txt": "b2\n" })
    hook(c, "verify-merged", () => ({ code: 6 }))
    const r = await c.runQueue(["--verify-merged-when", "always", "--docs-glob", "*.md"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "검사 실패(종료 코드 6)")
  })

  test("after-queue 핸들러의 code_prs 에서 문서 PR 을 뺀다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.txt")
    c.branches({ "docs/a.md": "x\n" }, { "b.txt": "b2\n" })
    hook(c, "after-queue", recordInput(seen))
    const r = await c.runQueue(["--docs-glob", "docs/*"])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(seen, "utf8")) as Json
    assert.deepEqual(input.merged_prs, [1])
    assert.deepEqual(input.code_prs, [])
  })

  test("after-queue 핸들러의 code_prs 에 코드 PR 이 든다", async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, "after.txt")
    c.branches({ "docs/a.md": "x\n", "c.py": "c\n" }, { "b.txt": "b2\n" })
    hook(c, "after-queue", recordInput(seen))
    const r = await c.runQueue(["--docs-glob", "docs/*"])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(seen, "utf8")) as Json
    assert.deepEqual(input.merged_prs, [1])
    assert.deepEqual(input.code_prs, [1])
  })

  test("시작할 때 죽은 실행이 남긴 사본만 지운다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "b.txt": "b2\n" })
    const gonePid = 2_147_483_647
    const real = realpathSync(c.tmp)
    const dead = join(real, `merge-queue-pr9-${gonePid}`)
    const alive = join(real, `merge-queue-pr8-${process.pid}`)
    for (const copy of [dead, alive]) c.git(["worktree", "add", "-q", "--detach", copy, "main"])
    const r = await c.runQueue(["--stop-on-overlap"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, `끝난 실행(pid ${gonePid})이 남긴 사본을 지웠다: ${dead}`)
    assert.equal(existsSync(dead), false)
    assert.equal(existsSync(alive), true)
    assert.equal(c.worktreeCount(), 2)
  })

  test("검사 중 SIGTERM 을 처리하면 사본을 지운 뒤 종료 코드 143 을 낸다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "a.txt": `main\n${FIVE}` })
    const exits: number[] = []
    hook(c, "verify-merged", async (_raw, _env, cwd) => {
      assert.equal(existsSync(cwd), true)
      await finishActiveQueue(
        "SIGTERM",
        async (signal) => {
          assert.equal(signal, "SIGTERM")
          assert.equal(existsSync(cwd), true)
        },
        (code) => {
          assert.equal(existsSync(cwd), false)
          exits.push(code)
        },
      )
      return { code: 143 }
    })
    const r = await c.runQueue([])
    assert.deepEqual(exits, [143], both(r))
    assert.equal(c.worktreeCount(), 1)
    assert.equal(c.merged(), false)
  })

  test("--copy-dir 의 상대경로는 --repo 기준이다", async (t) => {
    const c = setup(t)
    c.branches({ "a.txt": `${FIVE}feat\n` }, { "a.txt": `main\n${FIVE}` })
    const seen = join(c.tmp, "seen.txt")
    hook(c, "verify-merged", (_raw, _env, cwd) => {
      writeFileSync(seen, cwd)
      return { code: 0 }
    })
    const r = await c.runQueue(["--copy-dir", "worktrees/repo"])
    assert.equal(r.code, 0, both(r))
    assert.equal(dirname(readFileSync(seen, "utf8").trim()), realpathSync(join(c.repo, "worktrees", "repo")))
  })
})

describe("merge_queue 문서 PR 갱신", () => {
  // update-branch 가 돌려줄 실제 커밋을 준비한다. 처음 조회하는 PR HEAD 는 갱신 전 값이다
  function docsOverlap(c: Ctx, clean = "CLEAN"): void {
    c.branches({ "a.txt": `${FIVE}shared\n` }, { "a.txt": `${FIVE}shared\n`, "b.txt": "main\n" })
    c.git(["checkout", "-q", "feat"])
    c.git(["merge", "-q", "main"])
    c.git(["push", "-q", "origin", "feat"])
    const next = c.git(["rev-parse", "HEAD"])
    // 준비한 커밋이 로컬에만 있는 변경으로 보이지 않게 PR 브랜치에서 나온다
    c.git(["checkout", "-q", "main"])
    patchPr(c, { mergeStateStatus: clean, after_update_head: next, statusCheckRollup: [CI], after_update: [CI] }, 1)
  }

  test("겹친 문서 PR 은 CLEAN 일 때 검사한 HEAD 로 base 를 합치고 새 CI 를 기다려 머지한다", async (t) => {
    const c = setup(t)
    docsOverlap(c)
    const old = (c.state()["1"] as Json).headRefOid as string
    const r = await c.runQueue(["--update-docs-on-overlap", "--docs-glob", "*.txt", "--required", "CI", "--stop-on-overlap"])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "update-branch 후 체크를 다시 기다린다")
    has(c.log(), `pulls.updateBranch {"slug":"owner/repo","host":"git.example.com"} 1 ${old}\n`)
    assert.equal(count(c.log(), "pulls.updateBranch "), 1, c.log())
    assert.equal(c.merged(), true)
  })

  test("CLEAN 이 아니면 합치지 않고 멈춘다", async (t) => {
    const c = setup(t)
    docsOverlap(c, "BLOCKED")
    const r = await c.runQueue(["--update-docs-on-overlap", "--docs-glob", "*.txt", "--required", "CI"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "STOP 1 문서 PR 을 갱신하려면 GitHub CLEAN 이 필요하다(현재 BLOCKED)")
    lacks(c.log(), "pulls.updateBranch")
    assert.equal(c.merged(), false)
  })

  test("필수 체크 목록이 없으면 멈춘다", async (t) => {
    const c = setup(t)
    docsOverlap(c)
    const r = await c.runQueue(["--update-docs-on-overlap", "--docs-glob", "*.txt"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "필수 체크 목록이 필요하다")
    assert.equal(c.merged(), false)
  })

  test("합친 뒤 새 CI 가 실패하면 멈춘다", async (t) => {
    const c = setup(t)
    docsOverlap(c)
    patchPr(c, { after_update: [{ ...CI, conclusion: "FAILURE" }] })
    const r = await c.runQueue(["--update-docs-on-overlap", "--docs-glob", "*.txt", "--required", "CI"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "실패한 체크")
    assert.equal(c.merged(), false)
  })
})

describe("merge_queue 와 진짜 판정 명령", () => {
  function judgeQueue(c: Ctx, extra: string[] = []): Promise<Done> {
    return c.runQueue(["--required", "CI", "--require-up-to-date", "--up-to-date-when", "overlap", ...extra])
  }

  test("단위가 다르면 갱신 없이 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "modules/api/A.java": "a\n" }, { "modules/web/W.java": "w\n" })
    patchPr(c, { statusCheckRollup: [CI] }, 1)
    const r = await judgeQueue(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 판정: 바로 머지")
    lacks(c.log(), "pulls.updateBranch")
    assert.equal(c.merged(), true)
  })

  test("머지 직전에 origin 이 움직이면 다시 판정한다", async (t) => {
    const c = setup(t)
    c.branches({ "modules/api/A.java": "a\n" }, { "modules/web/W.java": "w\n" })
    patchPr(c, { statusCheckRollup: [CI] }, 1)
    hook(c, "before-merge", () => {
      c.moveMain({ "modules/db/D.java": "d\n" })
      return { code: 0 }
    })
    const r = await judgeQueue(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 판정한 뒤 base(main) 가 움직였다. 새로 들어온 변경으로 다시 판정한다")
    assert.equal(count(r.stdout, "1 판정: 바로 머지"), 2, r.stdout)
    lacks(c.log(), "pulls.updateBranch")
    assert.equal(c.merged(), true)
  })

  test("단위가 겹치면 갱신하고 새 HEAD 로 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "modules/api/A.java": "a\n" }, { "modules/api/B.java": "b\n" })
    // update-branch 가 돌려줄 실제 커밋을 준비한다
    c.git(["checkout", "-q", "feat"])
    c.git(["merge", "-q", "main"])
    c.git(["push", "-q", "origin", "feat"])
    const next = c.git(["rev-parse", "HEAD"])
    c.git(["checkout", "-q", "main"])
    patchPr(c, { statusCheckRollup: [CI], after_update_head: next, after_update: [CI] }, 1)
    const r = await judgeQueue(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 판정: 갱신 필요(단위 겹침: api)")
    assert.equal(count(c.log(), "pulls.updateBranch"), 1, c.log())
    has(c.log(), `pulls.merge 1 {"method":"merge","matchHead":"${next}"}`)
  })
})

// 계약 머리 자동 합치기(lib/pr/contract-merge.ts). 차례가 온 PR 이 뒤처졌고 충돌 파일이 계약 파일뿐이면 update-branch 대신 로컬에서 합쳐 push 한다
describe("merge_queue 계약 머리 자동 합치기", () => {
  // 설정은 branches 뒤에 쓴다. 먼저 쓰면 feat 커밋에 들어가 main 으로 돌아올 때 사라진다
  function contracts(c: Ctx, command = RESOLVE): void {
    mkdirSync(join(c.repo, ".orch"), { recursive: true })
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ contracts: { merge_command: command, paths: "^contracts/" } }))
  }
  const run = (c: Ctx) => c.runQueue(["--required", "CI", "--require-up-to-date"])

  test("계약 파일만 충돌하면 로컬에서 합쳐 push 하고 새 HEAD 로 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "contracts/a.yaml": "version: 2-feat\n" }, { "contracts/a.yaml": "version: 2-main\n" })
    contracts(c)
    const { origin } = c
    patchPr(c, { update_fails: "merge conflict", statusCheckRollup: [CI] }, 1)
    const before = (c.state()["1"] as Json).headRefOid as string
    const r = await run(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "CONTRACT-MERGED")
    lacks(c.log(), "pulls.updateBranch")
    // 머지 뒤 큐가 원격 브랜치를 지우므로 가짜 gh 가 읽어 둔 HEAD 를 본다
    const head = (c.state()["1"] as Json).headRefOid as string
    assert.notEqual(head, before)
    assert.equal(c.git(["-C", origin, "rev-list", "--parents", "-n", "1", head]).split(" ").length, 3)
    assert.equal(c.git(["-C", origin, "show", `${head}:contracts/a.yaml`]), "version: 3")
    has(c.log(), `pulls.merge 1 {"method":"merge","matchHead":"${head}"}`)
    assert.equal(c.worktreeCount(), 1)
  })

  test("합쳐 push 한 직후 조회가 GitHub API 한도로 거절되면 기다린 뒤 큐가 push 한 HEAD 로 알아보고 이어서 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "contracts/a.yaml": "version: 2-feat\n" }, { "contracts/a.yaml": "version: 2-main\n" })
    contracts(c)
    patchPr(c, { update_fails: "merge conflict", statusCheckRollup: [CI] }, 1)
    // 첫 headRefOid 조회는 차례를 시작할 때의 것이다
    c.writeState({ ...c.state(), limits: [{ at: "pulls.view headRefOid", skip: 1, reset_at: Date.now() + 60_000 }] })
    const r = await run(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "API-RESUME 1")
    assert.equal(count(r.stdout, "CONTRACT-MERGED"), 1, r.stdout)
    const head = (c.state()["1"] as Json).headRefOid as string
    has(c.log(), `pulls.merge 1 {"method":"merge","matchHead":"${head}"}`)
  })

  test("합쳐 push 한 뒤 기준 브랜치를 한 번 받지 못해도 큐가 push 한 커밋을 읽지 않은 커밋으로 보지 않고, 정리 전에 다시 판정해 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "contracts/a.yaml": "version: 2-feat\n" }, { "contracts/a.yaml": "version: 2-main\n" })
    contracts(c)
    patchPr(c, { update_fails: "merge conflict", statusCheckRollup: [CI] }, 1)
    const headNow = () => (c.state()["1"] as Json).headRefOid as string
    const before = headNow()
    // 큐가 push 한 뒤 다른 곳에서 기준 브랜치를 한 번 더 합쳤다
    let next = ""
    let failed = 0
    c.during.broken = (args) => {
      const pushed = headNow()
      if (pushed !== before && next === "") {
        c.moveMain({ "z.txt": "z\n" })
        c.git(["fetch", "-q", "origin"])
        const tree = c.git(["merge-tree", "--write-tree", "--name-only", "--no-messages", pushed, "origin/main"])
        next = c.git(["commit-tree", tree, "-p", pushed, "-p", "origin/main", "-m", "Merge"])
        c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
        patchPr(c, { headRefOid: next })
      }
      if (next === "" || failed > 0 || args.at(-1) !== "+refs/heads/main:refs/remotes/origin/main") return null
      failed += 1
      return "fatal: unable to access"
    }
    const r = await run(c)
    assert.equal(failed, 1, both(r))
    has(r.stdout, "STOP 1 기준 브랜치를 합치는 동안 HEAD 가 바뀌었다")
    assert.equal(r.code, 0, both(r))
    assert.equal(c.merged(), true)
    assert.deepEqual(readUnreadHolds(c.repo), {})
  })

  test("합치기 명령이 도는 사이 worker 가 고치기 시작하면 push 도 update-branch 도 하지 않고 보류한다", async (t) => {
    const c = setup(t)
    c.branches({ "contracts/a.yaml": "version: 2-feat\n" }, { "contracts/a.yaml": "version: 2-main\n" })
    contracts(c)
    patchPr(c, { update_fails: "merge conflict", statusCheckRollup: [CI] }, 1)
    const before = (c.state()["1"] as Json).headRefOid as string
    c.during.resolve = () => {
      const tree = join(c.tmp, "worker")
      c.git(["worktree", "add", "-q", tree, "feat"])
      writeFileSync(join(tree, "a.txt"), "고치는 중\n")
    }
    const r = await run(c)
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "커밋하지 않은 파일 1개가 있다")
    lacks(r.stdout, "CONTRACT-MERGED")
    lacks(c.log(), "pulls.updateBranch")
    assert.equal(c.git(["-C", c.origin, "rev-parse", "refs/heads/feat"]), before)
    // 주 checkout 과 worker 워크트리만 남고 합치기용 임시 워크트리는 지워진다
    assert.equal(c.worktreeCount(), 2)
  })

  test("다른 파일도 충돌하면 합치지 않고 지금처럼 update-branch 충돌로 멈춘다", async (t) => {
    const c = setup(t)
    c.branches({ "contracts/a.yaml": "version: 2-feat\n", "a.txt": "1\n2\nfeat\n4\n5\n" }, { "contracts/a.yaml": "version: 2-main\n", "a.txt": "1\n2\nmain\n4\n5\n" })
    contracts(c)
    patchPr(c, { update_fails: "merge conflict", statusCheckRollup: [CI] }, 1)
    const r = await run(c)
    assert.equal(r.code, 1, both(r))
    lacks(r.stdout, "CONTRACT-MERGED")
    has(c.log(), "pulls.updateBranch")
    has(r.stdout, "CONFLICT 1 update-branch 가 충돌로 실패했다")
  })

  test("합치기 명령이 실패하면 CONTRACT-MERGE-FAIL 을 남기고 update-branch 로 간다", async (t) => {
    const c = setup(t)
    c.branches({ "contracts/a.yaml": "version: 2-feat\n" }, { "contracts/a.yaml": "version: 2-main\n" })
    contracts(c, "exit 1")
    patchPr(c, { update_fails: "merge conflict", statusCheckRollup: [CI] }, 1)
    const r = await run(c)
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "CONTRACT-MERGE-FAIL 합치기 명령이 종료 코드 1 로 끝났다")
    has(r.stdout, "CONFLICT 1 update-branch 가 충돌로 실패했다")
    assert.equal(c.worktreeCount(), 1)
  })
})

describe("merge_queue 검사 중 들어온 기준 브랜치 합치기", () => {
  // 검사하던 HEAD 위에 커밋을 만든다(push 는 하지 않는다). merge 는 base 를 자동으로 합친 커밋, edited 는 합치면서 내용을 바꾼 커밋, fix 는 고침 커밋이다
  type Added = "merge" | "edited" | "fix"
  function baseMerge(c: Ctx, added: Added): string {
    const head = (c.state()["1"] as Json).headRefOid as string
    c.git(["checkout", "-q", "feat"])
    if (added === "fix") c.git(["commit", "-q", "--allow-empty", "-m", "fix"])
    else c.git(["merge", "-q", "main"])
    if (added === "edited") {
      const main = c.git(["rev-parse", "main"])
      writeFileSync(join(c.repo, "c.txt"), "합치면서 바꿨다\n")
      c.git(["add", "-A"])
      c.git(["commit", "-q", "-m", "edited"])
      const tree = c.git(["rev-parse", "HEAD^{tree}"])
      c.git(["reset", "-q", "--hard", c.git(["commit-tree", tree, "-p", head, "-p", main, "-m", "Merge"])])
    }
    const next = c.git(["rev-parse", "HEAD"])
    assert.notEqual(next, head)
    c.git(["checkout", "-q", "main"])
    return next
  }

  function moveHeadOnce(c: Ctx, sha: string): void {
    let moved = false
    hook(c, "before-merge", () => {
      if (!moved) {
        c.git(["push", "-q", "origin", `${sha}:refs/heads/feat`])
        patchPr(c, { headRefOid: sha })
        moved = true
      }
      return { code: 0 }
    })
  }

  test("기준 브랜치만 합친 커밋으로 HEAD 가 바뀌면 떨어뜨리지 않고 새 HEAD 로 검사를 이어 가 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const old = (c.state()["1"] as Json).headRefOid as string
    const merged = baseMerge(c, "merge")
    moveHeadOnce(c, merged)
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, `1 기준 브랜치만 합친 HEAD ${merged.slice(0, 8)} 에서 검사를 이어 간다(검사하던 HEAD ${old.slice(0, 8)})`)
    lacks(r.stdout, "검사 중 HEAD 가 바뀌었다")
    has(c.log(), `pulls.merge 1 {"method":"merge","matchHead":"${merged}"}`)
  })

  for (const [who, added, merges] of [
    ["기준 브랜치만 합치면 새 HEAD 로 다시 판정해 머지한다", "merge", true],
    ["기준 브랜치를 합치며 내용을 바꿔 push 하면 빼고 머지하지 않는다", "edited", false],
  ] as const) {
    test(`GitHub API 한도를 기다리는 동안 ${who}`, async (t) => {
      const c = setup(t)
      c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
      const next = baseMerge(c, added)
      c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
      c.writeState({ ...c.state(), limits: [{ at: "checks.rollup", reset_at: Date.now() + 60_000, pr: { headRefOid: next } }] })
      const r = await c.runQueue([])
      assert.equal(r.code, merges ? 0 : 1, both(r))
      has(r.stdout, "API-RESUME 1")
      if (merges) has(c.log(), `pulls.merge 1 {"method":"merge","matchHead":"${next}"}`)
      else has(r.stdout, "기다리는 동안 HEAD 가 바뀌었다")
      assert.equal(c.merged(), merges)
    })
  }

  test("기준 브랜치를 합치며 내용을 바꾼 커밋을 push 하면 검사 중 HEAD 변경으로 떨어뜨린다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const old = (c.state()["1"] as Json).headRefOid as string
    const merged = baseMerge(c, "edited")
    moveHeadOnce(c, merged)
    // --stop-on-hold 로 보류 뒤 다시 판정하지 않게 해, 이 HEAD 변경으로 떨어뜨렸는지만 본다
    const r = await c.runQueue(["--stop-on-hold"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, `STOP 1 검사 중 HEAD 가 바뀌었다 checked=${old.slice(0, 8)} now=${merged.slice(0, 8)}`)
    lacks(r.stdout, "검사를 이어 간다")
    assert.equal(c.merged(), false)
  })

  test("worker 나 사람이 내용을 바꾼 커밋을 push 하면 지금처럼 검사 중 HEAD 변경으로 떨어뜨린다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const old = (c.state()["1"] as Json).headRefOid as string
    const pushed = baseMerge(c, "fix")
    moveHeadOnce(c, pushed)
    const r = await c.runQueue(["--stop-on-hold"])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, `STOP 1 검사 중 HEAD 가 바뀌었다 checked=${old.slice(0, 8)} now=${pushed.slice(0, 8)}`)
    lacks(r.stdout, "검사를 이어 간다")
    assert.equal(c.merged(), false)
  })

  // 2026-12 의 사고 그대로다. STOP 을 낸 PR 을 정리 전 재판정이 새 HEAD 로 머지했다
  for (const [who, added, subject] of [
    ["고침 커밋을 push", "fix", "fix"],
    ["기준 브랜치를 합치며 내용을 바꿔 push", "edited", "Merge"],
  ] as const) {
    test(`검사하는 동안 worker 가 ${who}하면 정리 전 재판정도 머지하지 않고 새 커밋을 적어 보류한 채 끝낸다`, async (t) => {
      const c = setup(t)
      c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
      const old = (c.state()["1"] as Json).headRefOid as string
      const pushed = baseMerge(c, added)
      moveHeadOnce(c, pushed)
      const r = await c.runQueue([])
      assert.equal(r.code, 1, both(r))
      has(r.stdout, `STOP 1 검사 중 HEAD 가 바뀌었다 checked=${old.slice(0, 8)} now=${pushed.slice(0, 8)}`)
      has(r.stdout, `${pushed.slice(0, 7)} ${subject}`)
      has(r.stdout, "새 커밋을 읽고 `orch queue merge 1` 로 다시 건다")
      has(r.stdout, "QUEUE-HELD 1")
      lacks(r.stdout, "1 MERGED")
      lacks(r.stdout, "보류 사유를 다시 판정한다")
      assert.equal(c.merged(), false)
      // 상주 루프가 앞 커밋의 리뷰로 다시 걸지 않게 적고, 사람이 다시 걸어 머지하면 지운다
      const { at, ...hold } = readUnreadHolds(c.repo)["1"]
      assert.deepEqual(hold, { checked: old, head: pushed })
      assert.ok(Number.isFinite(Date.parse(at)))
      const again = await c.runQueue([])
      assert.equal(again.code, 0, both(again))
      assert.deepEqual(readUnreadHolds(c.repo), {})
    })
  }

  // 미해결 스레드로 뺀 PR 은 정리 전에 다시 판정한다. 첫 조회 뒤 HEAD 를 옮기고 스레드를 푼다
  for (const [who, added, merges] of [
    ["worker 가 새 커밋을 올렸으면 머지하지 않는다", "fix", false],
    ["기준 브랜치만 합쳤으면 머지한다", "merge", true],
  ] as const) {
    test(`미해결 스레드로 뺀 PR 을 다시 판정할 때 그 사이 ${who}`, async (t) => {
      const c = setup(t)
      c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
      const old = (c.state()["1"] as Json).headRefOid as string
      const next = baseMerge(c, added)
      c.git(["push", "-q", "origin", "main:refs/heads/feat-2"])
      const state = c.state()
      c.writeState({ ...state, "2": { ...(state["1"] as Json), url: "https://git.example.com/owner/repo/pull/2", headRefName: "feat-2", headRefOid: c.git(["rev-parse", "main"]) } })
      let unresolved = true
      c.threads.count = (env) => (env.PR === "1" && unresolved ? 1 : 0)
      c.during.move = () => {
        unresolved = false
        c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
        patchPr(c, { headRefOid: next })
      }
      const r = await c.runQueue(["--threads-cmd", THREADS], [`2:${MOVE}`])
      has(r.stdout, "STOP 1 미해결 리뷰 스레드 1 개")
      has(r.stdout, "보류 사유를 다시 판정한다")
      assert.equal(r.code, merges ? 0 : 1, both(r))
      assert.equal(c.merged(), merges)
      if (!merges) has(r.stdout, `STOP 1 처음 확인한 뒤 HEAD 가 바뀌었다 checked=${old.slice(0, 8)} now=${next.slice(0, 8)}`)
    })
  }

  test("update-branch 를 부른 뒤 worker 의 커밋이 함께 올라왔으면 머지하지 않는다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const old = (c.state()["1"] as Json).headRefOid as string
    const merged = baseMerge(c, "merge")
    c.git(["checkout", "-q", "feat"])
    c.git(["commit", "-q", "--allow-empty", "-m", "late fix"])
    const next = c.git(["rev-parse", "HEAD"])
    c.git(["checkout", "-q", "main"])
    c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
    patchPr(c, { after_update_head: next, after_update: [CI], statusCheckRollup: [CI] }, 1)
    const r = await c.runQueue(["--required", "CI", "--require-up-to-date"])
    assert.equal(r.code, 1, both(r))
    has(c.log(), "pulls.updateBranch")
    has(r.stdout, `STOP 1 기준 브랜치를 합치는 동안 HEAD 가 바뀌었다 checked=${old.slice(0, 8)} now=${next.slice(0, 8)}`)
    has(r.stdout, `더해진 커밋 2개: ${next.slice(0, 7)} late fix, ${merged.slice(0, 7)} `)
    assert.equal(c.merged(), false)
  })
  test("원격 브랜치를 지우기 전에 새 커밋이 올라왔으면 지우지 않고 그 커밋을 낸다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const next = baseMerge(c, "fix")
    // 머지한 바로 뒤의 일이다. after-merge 는 삭제 뒤에 나므로 삭제 앞에서 도는 fetch 를 쓴다
    c.during.fetch = () => {
      if (c.merged()) c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
    }
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, "1 MERGED")
    has(r.stdout, `경고: 1 머지한 뒤 커밋 1개(${next.slice(0, 7)} fix)가 올라와 원격 브랜치 feat 를 지우지 않았다. 커밋을 읽고 필요한 고침이면 새 PR 로 연다`)
    assert.equal(c.git(["rev-parse", "refs/heads/feat"], c.origin), next)
  })

  test("큐를 걸 때 읽은 HEAD 뒤에 차례가 오기 전 worker 가 커밋을 올렸으면 머지하지 않는다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const old = (c.state()["1"] as Json).headRefOid as string
    c.git(["push", "-q", "origin", `${old}:refs/pull/1/head`])
    const next = baseMerge(c, "fix")
    c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
    patchPr(c, { headRefOid: next })
    const r = await c.runQueue([])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, `STOP 1 처음 확인한 뒤 HEAD 가 바뀌었다 checked=${old.slice(0, 8)} now=${next.slice(0, 8)}. 더해진 커밋 1개: ${next.slice(0, 7)} fix`)
    assert.equal(c.merged(), false)
  })

  // 상주 루프의 봇 PR 단계를 한 틱 돌린다. 띄운 큐의 인자를 돌려준다
  const BOT = "app/release-bot"
  async function botTick(c: Ctx, commits: Json[]): Promise<{ args: string[] | null; out: string }> {
    const row = c.state()["1"] as Json
    const other = {
      number: 1,
      author: BOT,
      branch: "feat",
      base: "main",
      head: row.headRefOid,
      draft: false,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "",
      url: "https://git.example.com/owner/repo/pull/1",
    }
    const ctx = {
      repo: c.repo,
      primary: null,
      botPrs: [{ author: "release-bot", head: /^feat$/, afterMin: 0 }],
      autoMerge: { review: {} },
      sweepArgs: [],
      previous: {},
      skipPeerPr: () => false,
    } as unknown as StepContext
    let args: string[] | null = null
    const memory = new MemoryGitHub({ prs: { "1": row }, rest: { "repos/owner/repo/pulls/1/commits?per_page=100": [commits] } })
    const launcher = async (argv: string[]) => {
      args = argv
      return { ok: true as const, pid: 900_000 }
    }
    const step = async () => {
      await withGitHub(memory, () => withDetached(launcher, () => runBotPrs(ctx, { prs: { ok: true, mine: [], others: [other] } } as unknown as StepState)))
      return 0
    }
    const failed = { code: 1, stdout: "", stderr: "", timedOut: false }
    const done = await callIn(step, c.env, { git: (argv, opts) => ({ ...c.model.run(argv.slice(1), { ...opts, cwd: opts.cwd ?? c.repo }), timedOut: false }), orca: () => failed })
    return { args, out: both(done) }
  }

  function answerCommits(t: TestContext, rows: () => unknown): void {
    type Answer = (method: string, args: unknown[], call: unknown, host: string, value: () => unknown) => unknown
    const model = MemoryGitHub.prototype as unknown as { answer: Answer }
    const answer = model.answer
    t.mock.method(model, "answer", function (this: unknown, method: string, args: unknown[], call: unknown, host: string, value: () => unknown) {
      const asked = method === "repos.rest" && String(args[1]).endsWith("/pulls/1/commits?per_page=100")
      return answer.call(this, method, args, call, host, asked ? rows : value)
    })
  }

  for (const [who, login, type, merges] of [
    ["그 봇이 스스로 올린 커밋이면 다시 걸어 머지한다", "release-bot[bot]", "Bot", true],
    ["worker 의 커밋이면 걸지 않는다", "worker", "User", false],
  ] as const) {
    test(`건너뛴 리뷰로 통과하는 봇 PR 을 큐가 보류한 다음 틱에 봇 PR 단계는, 새 커밋이 ${who}`, async (t) => {
      const c = setup(t)
      c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
      mkdirSync(join(c.repo, ".orch"), { recursive: true })
      writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { review_checks: ["review"], skip_authors: ["release-bot"] } } }))
      const old = (c.state()["1"] as Json).headRefOid as string
      patchPr(c, { author: { login: BOT, is_bot: true }, statusCheckRollup: [CI, { name: "review", status: "COMPLETED", conclusion: "SKIPPED" }] })
      // 새 커밋 위에 GitHub 가 기준 브랜치를 합쳤다. 이 합치기의 작성자는 봇이 아니어도 된다
      const fix = baseMerge(c, "fix")
      c.git(["checkout", "-q", "feat"])
      c.git(["merge", "-q", "main"])
      const next = c.git(["rev-parse", "HEAD"])
      c.git(["checkout", "-q", "main"])
      hook(c, "before-merge", () => {
        c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
        patchPr(c, { headRefOid: next })
        return { code: 0 }
      })
      const bot = { login: "release-bot[bot]", type: "Bot" }
      const commits = [
        { sha: old, author: bot, committer: bot, parents: [{ sha: "0".repeat(40) }] },
        { sha: fix, author: { login, type }, committer: { login, type }, parents: [{ sha: old }] },
        { sha: next, author: { login: "someone", type: "User" }, committer: { login: "web-flow", type: "User" }, parents: [{ sha: fix }, { sha: c.git(["rev-parse", "main"]) }] },
      ]
      // 큐도 건너뛴 리뷰를 인정하기 전에 커밋 작성자를 읽는다. 큐의 GitHub 모형에는 REST 응답을 둘 자리가 없어 여기서 답한다
      answerCommits(t, () => [(c.state()["1"] as Json).headRefOid === old ? commits.slice(0, 1) : commits])
      const first = await c.runQueue([])
      assert.equal(first.code, 1, both(first))
      has(first.stdout, "STOP 1 검사 중 HEAD 가 바뀌었다")
      assert.equal(readUnreadHolds(c.repo)["1"].head, next)

      const tick = await botTick(c, commits)
      assert.equal(tick.args !== null, merges, tick.out)
      if (!merges) {
        has(tick.out, "다른 작성자(worker)의 커밋")
        assert.equal(readUnreadHolds(c.repo)["1"].head, next)
        return
      }
      const given = tick.args as string[] | null
      const at = given?.indexOf("--read-head") ?? -1
      const again = await c.runQueue(given?.slice(at, at + 2) ?? [])
      assert.equal(again.code, 0, both(again))
      assert.equal(c.merged(), true)
    })
  }

  const isFetch = (args: string[]) => args.includes("fetch") && !args.includes("--prune")
  // 기준 브랜치를 받는 fetch. 모든 브랜치를 받는 것도 든다
  const takesBase = (args: string[]) => isFetch(args) && (args.at(-1) === "origin" || args.at(-1) === "+refs/heads/main:refs/remotes/origin/main")
  const OFFLINE = "fatal: unable to access 'https://git.example.com/': Could not resolve host"
  const now = (c: Ctx) => (c.state()["1"] as Json).headRefOid as string
  // HEAD 가 next 로 옮겨 간 뒤 머지하기 전까지 기준 브랜치를 받는 fetch 를 times 번 실패시킨다. 실패할 때의 보류 기록을 모은다
  function offline(c: Ctx, next: string, times: number): { failed: () => number } {
    let failed = 0
    c.during.broken = (args) => {
      if (now(c) !== next || c.merged() || !takesBase(args) || failed >= times) return null
      failed += 1
      return OFFLINE
    }
    return { failed: () => failed }
  }

  // 원격이 돌아온 뒤 상주 루프가 앞 커밋(commit)의 봇 영수증으로 PR 1 을 다시 걸 수 있는가
  async function requeued(c: Ctx, commit: string): Promise<boolean> {
    c.during.broken = () => null
    c.git(["fetch", "-q", "origin"])
    mkdirSync(join(c.repo, ".orch"), { recursive: true })
    writeFileSync(join(c.repo, ".orch", "config.json"), JSON.stringify({ queue: { auto_review: { trusted_bots: [BOT_SETTING] } } }))
    const row = c.state()["1"] as Json
    const head = now(c)
    const memory = memoryFromFakeState({ "1": { ...row, bot_review: { comments: [receipt(commit)], commits: [commit, head] } } }, "0")
    let passed: boolean | null = null
    const failed = { code: 1, stdout: "", stderr: "", timedOut: false }
    const done = await callIn(
      async () => {
        const pr = { number: 1, head, base: "main", branch: "feat", host: "git.example.com", slug: "owner/repo" }
        const unread = reviewableHeads(c.repo, readUnreadHolds(c.repo), pr)
        const judged = await withGitHub(memory, () =>
          checkReadiness({ ...pr, repo: c.repo, draft: false }, { scope: "light", auto: { attempted: false, unread }, only: ["review"], stopAtFirst: true }),
        )
        passed = judged.reasons.length === 0
        if (!passed) assert.equal(judged.reasons[0].code, "review-unread", JSON.stringify(judged.reasons))
        return 0
      },
      c.env,
      { git: (argv, opts) => ({ ...c.model.run(argv.slice(1), { ...opts, cwd: opts.cwd ?? c.repo }), timedOut: false }), orca: () => failed },
      { cwd: c.repo },
    )
    assert.equal(done.code, 0, both(done))
    assert.notEqual(passed, null)
    return passed!
  }

  // PR 2 를 더한다. PR 1 을 뺀 뒤 제 차례를 받는다
  function second(c: Ctx): void {
    const state = c.state()
    c.git(["push", "-q", "origin", "main:refs/heads/feat-2"])
    c.writeState({ ...state, "2": { ...(state["1"] as Json), url: "https://git.example.com/owner/repo/pull/2", headRefName: "feat-2", headRefOid: c.git(["rev-parse", "main"]) } })
  }

  const holdOf = (c: Ctx) => {
    const hold = readUnreadHolds(c.repo)["1"]
    return hold ? { checked: hold.checked, head: hold.head } : null
  }

  for (const [who, added, again] of [
    ["기준 브랜치만 합친 PR 은 앞 리뷰로 다시 걸린다", "merge", true],
    ["내용을 바꿔 합친 PR 은 앞 리뷰로 걸리지 않는다", "edited", false],
  ] as const) {
    test(`확인하지 못해 뺀 뒤 뒤 PR 의 차례에서 SIGTERM 으로 끝나도 기록이 남아, ${who}`, async (t) => {
      const c = setup(t)
      c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
      const old = now(c)
      const next = baseMerge(c, added)
      offline(c, next, 1)
      second(c)
      let left: ReturnType<typeof holdOf> | undefined
      hook(c, "before-merge", async (raw) => {
        if ((JSON.parse(raw) as { pr: { number: number } }).pr.number === 1) {
          c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
          patchPr(c, { headRefOid: next })
          return { code: 0 }
        }
        // 실제로는 exit 에서 프로세스가 끝난다. 그 순간의 기록을 본다
        await finishActiveQueue(
          "SIGTERM",
          async () => {},
          () => (left = holdOf(c)),
        )
        // 이 테스트에서는 본문이 이어 도므로 더 판정하지 못하게 모든 git 을 막는다
        c.during.broken = () => OFFLINE
        return { code: 143 }
      })
      const r = await c.runQueue([], ["2"])
      assert.deepEqual(left, { checked: old, head: old }, both(r))
      assert.equal(c.merged(), false)
      assert.equal(await requeued(c, old), again)
    })
  }

  for (const [who, added, again] of [
    ["기준 브랜치만 합친 PR 은 앞 리뷰로 다시 걸린다", "merge", true],
    ["내용을 바꿔 합친 PR 은 앞 리뷰로 걸리지 않는다", "edited", false],
    ["worker 의 커밋이 올라온 PR 은 앞 리뷰로 걸리지 않는다", "fix", false],
  ] as const) {
    test(`재판정까지 두 번 받지 못한 뒤 원격이 돌아왔을 때, ${who}`, async (t) => {
      const c = setup(t)
      c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
      const old = now(c)
      const next = baseMerge(c, added)
      moveHeadOnce(c, next)
      let failed = 0
      // 새 HEAD 의 커밋도 아직 받지 못했다
      c.during.broken = (args) => {
        if (now(c) !== next) return null
        if (takesBase(args)) failed += 1
        else if (args.includes("push") || !(args.some((arg) => arg.includes(next)) || (isFetch(args) && args.at(-1) === "refs/heads/feat"))) return null
        return OFFLINE
      }
      const r = await c.runQueue([])
      assert.equal(failed, 2, both(r))
      assert.equal(c.merged(), false)
      assert.deepEqual(holdOf(c), { checked: old, head: old }, both(r))
      assert.equal(await requeued(c, old), again)
    })
  }

  for (const [who, added, again] of [
    ["기준 브랜치만 더 합친 PR 은 보통 리뷰 규칙으로 다시 걸린다", "merge", true],
    ["내용을 바꿔 합친 PR 은 걸리지 않는다", "edited", false],
    ["worker 의 커밋이 올라온 PR 은 걸리지 않는다", "fix", false],
  ] as const) {
    test(`리뷰를 읽은 HEAD 보다 앞 커밋이 받았어도, 두 번 받지 못한 뒤 원격이 돌아왔을 때 ${who}`, async (t) => {
      const c = setup(t)
      c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
      const reviewed = now(c)
      // 큐를 걸 때는 이미 리뷰받은 커밋에 기준 브랜치를 합친 HEAD 다
      const read = baseMerge(c, "merge")
      c.git(["push", "-q", "origin", `${read}:refs/heads/feat`])
      patchPr(c, { headRefOid: read })
      writeFileSync(join(c.repo, "e.txt"), "e\n")
      c.git(["add", "-A"])
      c.git(["commit", "-q", "-m", "main 2"])
      c.git(["push", "-q", "origin", "main"])
      const next = baseMerge(c, added)
      moveHeadOnce(c, next)
      const net = offline(c, next, 2)
      const r = await c.runQueue([])
      assert.equal(c.merged(), false)
      if (added !== "fix") {
        assert.equal(net.failed(), 2, both(r))
        assert.deepEqual(holdOf(c), { checked: read, head: read }, both(r))
      } else assert.deepEqual(holdOf(c), { checked: read, head: next }, both(r))
      assert.equal(await requeued(c, reviewed), again)
    })
  }

  test("다른 브랜치의 이름이 겹쳐 모든 브랜치를 받지 못해도, 기준 브랜치만 합친 PR 을 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const merged = baseMerge(c, "merge")
    moveHeadOnce(c, merged)
    c.during.broken = (args) =>
      isFetch(args) && args.at(-1) === "origin" ? "error: cannot lock ref 'refs/remotes/origin/other/x': 'refs/remotes/origin/other' exists; cannot create 'refs/remotes/origin/other/x'" : null
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.merged(), true)
    assert.deepEqual(readUnreadHolds(c.repo), {})
  })

  for (const [who, added, merges] of [
    ["기준 브랜치만 합쳤으면 머지한다", "merge", true],
    ["내용을 바꿔 합쳤으면 새 HEAD 로 적어 보류한다", "edited", false],
  ] as const) {
    test(`기준 브랜치를 한 번 받지 못하면 읽은 HEAD 로 적고 빼 두었다가 정리 전에 다시 판정해, ${who}`, async (t) => {
      const c = setup(t)
      c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
      const old = now(c)
      const next = baseMerge(c, added)
      moveHeadOnce(c, next)
      const net = offline(c, next, 1)
      // PR 2 는 PR 1 을 뺀 뒤 제 차례에 멈춘다. 그때의 보류 기록을 본다
      second(c)
      let between: unknown = null
      c.threads.count = (env) => {
        if (env.PR !== "2") return 0
        between ??= holdOf(c)
        return 1
      }
      const r = await c.runQueue(["--threads-cmd", THREADS], ["2"])
      assert.equal(net.failed(), 1, both(r))
      has(r.stdout, `STOP 1 검사 중 HEAD 가 바뀌었다 checked=${old.slice(0, 8)} now=${next.slice(0, 8)}. 원격을 받지 못해 새 커밋을 확인하지 못했다`)
      has(r.stdout, "1 보류 사유를 다시 판정한다")
      assert.deepEqual(between, { checked: old, head: old }, both(r))
      assert.equal(c.merged(), merges, both(r))
      assert.equal(readUnreadHolds(c.repo)["1"]?.head, merges ? undefined : next)
    })
  }

  test("GitHub API 한도를 기다린 뒤 기준 브랜치를 한 번 받지 못해도 정리 전에 다시 판정해 머지한다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const next = baseMerge(c, "merge")
    c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
    c.writeState({ ...c.state(), limits: [{ at: "checks.rollup", reset_at: Date.now() + 60_000, pr: { headRefOid: next } }] })
    const net = offline(c, next, 1)
    const r = await c.runQueue([])
    assert.equal(net.failed(), 1, both(r))
    has(r.stdout, "STOP 1 GitHub API 한도가 풀리기를 기다리는 동안 HEAD 가 바뀌었다")
    assert.equal(r.code, 0, both(r))
    assert.equal(c.merged(), true)
    assert.deepEqual(readUnreadHolds(c.repo), {})
  })

  // 적지 않고 끝나면 상주 루프가 새 HEAD 를 앞 커밋의 리뷰로 다시 걸어, 읽지 않은 커밋이 머지될 수 있다
  for (const [when, args] of [
    ["정리 전 재판정에서도", []],
    ["재판정이 없는 --stop-on-hold 에서", ["--stop-on-hold"]],
  ] as const) {
    test(`${when} 기준 브랜치를 받지 못하면 머지하지 않고, 읽은 HEAD 로 적는다`, async (t) => {
      const c = setup(t)
      c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
      const old = now(c)
      const next = baseMerge(c, "edited")
      moveHeadOnce(c, next)
      offline(c, next, Infinity)
      const r = await c.runQueue([...args])
      assert.equal(r.code, 1, both(r))
      has(r.stdout, "원격을 받지 못해 새 커밋을 확인하지 못했다")
      assert.equal(c.merged(), false)
      assert.deepEqual(holdOf(c), { checked: old, head: old })
    })
  }

  test("다시 판정하다 확인하기 전에 다른 까닭으로 멈춰도, 확인하지 못한 커밋을 적어 둔다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const old = now(c)
    const next = baseMerge(c, "edited")
    moveHeadOnce(c, next)
    c.during.broken = (args) => {
      if (now(c) !== next || !takesBase(args)) return null
      // 재판정의 PR 조회가 실패한다
      patchPr(c, { state: "" })
      return OFFLINE
    }
    const r = await c.runQueue([])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, "1 보류 사유를 다시 판정한다")
    assert.equal(c.merged(), false)
    assert.deepEqual(holdOf(c), { checked: old, head: old }, both(r))
  })

  test("기준 브랜치를 받지 못해도 PR 에 합치기가 아닌 커밋이 있으면 지금처럼 바로 적어 보류한다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const next = baseMerge(c, "fix")
    moveHeadOnce(c, next)
    offline(c, next, 1)
    const r = await c.runQueue([])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, `더해진 커밋 1개: ${next.slice(0, 7)} fix`)
    lacks(r.stdout, "보류 사유를 다시 판정한다")
    assert.equal(c.merged(), false)
    assert.equal(readUnreadHolds(c.repo)["1"].head, next)
  })

  test("--read-head 로 준 HEAD 를 처음 확인한 것으로 써, 판정과 큐 시작 사이에 올라온 커밋을 머지하지 않는다", async (t) => {
    const c = setup(t)
    c.branches({ "c.txt": "c\n" }, { "d.txt": "d\n" })
    const judged = (c.state()["1"] as Json).headRefOid as string
    const next = baseMerge(c, "fix")
    c.git(["push", "-q", "origin", `${next}:refs/heads/feat`])
    c.git(["push", "-q", "origin", `${next}:refs/pull/1/head`])
    patchPr(c, { headRefOid: next })
    const r = await c.runQueue(["--read-head", `1:${judged}`])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, `STOP 1 처음 확인한 뒤 HEAD 가 바뀌었다 checked=${judged.slice(0, 8)} now=${next.slice(0, 8)}`)
    assert.equal(c.merged(), false)
    assert.equal(readUnreadHolds(c.repo)["1"].head, next)
  })
})
